import {encodeFunctionData, getAddress, keccak256, parseAbi, toFunctionSelector, type Hex} from "viem";
import {evmRef, isEvm, sourceAssetOf, timeoutSignal} from "@anywalletkit/protocol-swap2-core/util";
import {httpRefusal, refusal, refusalOf, withReason, type Swap2RefusalInfo, type Swap2RefusalReason} from "@anywalletkit/protocol-swap2-core/errors";
import {slippageFloor} from "@anywalletkit/protocol-swap2-core/validate";
import type {Asset, CrossChainProvider, IntentRef, IntentStatus, Quote, QuoteParams, UnsignedTx} from "@anywalletkit/protocol-swap2-core/types";
import {ccAssetByToken} from "@anywalletkit/swap2-assets";
import {WRAPPED_NATIVE} from "@anywalletkit/protocol-swap2-wrap/provider";
import {
  VELORA_AUGUSTUS_V6_2, VELORA_DEFAULT_MAX_FEE_BPS, VELORA_DEFAULT_SLIPPAGE_BPS, VELORA_MAX_SLIPPAGE_BPS, VELORA_NATIVE,
  checkVeloraTransaction, isVeloraRfqExchange, veloraChain, veloraExactAllowanceOnly, veloraNetOut,
} from "./router.js";

/**
 * Velora (formerly ParaSwap) Market API as a same-chain swap2 provider: exact-input swaps on the chains in
 * `VELORA_CHAINS`, routed by Velora through on-chain liquidity and settled through Augustus v6.2.
 *
 * Every quote, dry or for execution, is `GET /prices` (version 6.2, `swapExactAmountIn` only, `excludeRFQ=true` unless
 * `rfq: "include"`) then
 * `POST /transactions/{chainId}` for the account, so the calldata is checked (`checkVeloraTransaction`) before a price
 * is shown. An execution quote also reads Augustus's code hash and is simulated from the account before the user pays
 * for an approval and again right before signing.
 *
 * The API needs no key, so the provider runs in the app as well as on a server. Unless `partner` is set, Velora's
 * anonymous partner takes 1 bp of the output (the user keeps any output above the quote); with a `partner` and no fee,
 * Velora keeps the output above the quote instead, at most 1 % of it. The quote shows what the account is paid after it.
 */

export const VELORA_PROVIDER = "velora";
export const VELORA_DEFAULT_BASE_URL = "https://api.velora.xyz";
const ZERO = "0x0000000000000000000000000000000000000000";
const DEFAULT_TTL_MS = 30_000;
const DRY_CACHE_MS = 5_000;

export interface VeloraProviderConfig {
  enabled?: boolean;
  /** Override the API origin. https only (http for localhost). */
  baseUrl?: string;
  /** Velora partner API key (`x-api-key`), for higher rate limits. Not needed; when given, keep it on a server. */
  apiKey?: string | (() => string | undefined);
  /**
   * A partner name to send with `partnerFeeBps=0`: no fee, and Velora keeps the output above the quote (at most 1 % of
   * it) instead of its anonymous partner's 1 bp. Unset: the anonymous partner's fee.
   */
  partner?: string;
  /**
   * RFQ market makers (Bebop, Dexalot, Hashflow, Native, Velora's own pools…), whose signed quote is filled inside the
   * swap. Default "exclude": `excludeRFQ=true` is sent and a route naming one is refused. "include" lets them in: their
   * quotes are short-lived, so such a swap reverts more often when it is signed late.
   */
  rfq?: VeloraSourceSetting;
  /** The highest anonymous-partner fee accepted, in bps (default 1). */
  maxFeeBps?: number;
  /** JSON-RPC endpoints per chain id: required for execution (code hash, simulation before signing) and receipts. */
  rpcUrls?: Readonly<Record<number, readonly string[]>>;
  enabledChains?: readonly number[];
  defaultSlippageBps?: number;
  quoteTtlMs?: number;
  timeoutMs?: number;
}

export type VeloraSourceSetting = "exclude" | "include";

const uint = (v: unknown): bigint | null => (typeof v === "string" && /^\d{1,78}$/.test(v) ? BigInt(v) : typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null);
const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const same = (a: unknown, b: string): boolean => isAddr(a) && a.toLowerCase() === b.toLowerCase();
const sameText = (a: string, b: string): boolean => a.length === b.length && a.toLowerCase() === b.toLowerCase();
const sameAmount = (a: string, b: string): boolean => /^\d{1,80}$/.test(a) && /^\d{1,80}$/.test(b) && BigInt(a) === BigInt(b);
const apiToken = (t: string): string => (t === ZERO ? VELORA_NATIVE : t);
const short = (s: unknown): string => String(s ?? "").replace(/\s+/g, " ").slice(0, 120);

function readKey(source: VeloraProviderConfig["apiKey"]): string | undefined {
  let v: unknown = source;
  if (typeof source === "function") {
    try {
      v = source();
    } catch {
      return undefined;
    }
  }
  return typeof v === "string" && /^[\x21-\x7e]{1,200}$/.test(v) ? v : undefined;
}
function onReactNative(): boolean {
  const g = globalThis as {HermesInternal?: unknown; navigator?: {product?: unknown}};
  return g.HermesInternal !== undefined || g.navigator?.product === "ReactNative";
}
function apiOrigin(baseUrl: string | undefined): string {
  const url = (baseUrl ?? VELORA_DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
  if (/^https:\/\/[^\s/?#@]+(?:\/[^\s?#]*)?$/i.test(url)) return url;
  if (/^http:\/\/(?:localhost|127\.0\.0\.1)(?::[0-9]{1,5})?(?:\/[^\s?#]*)?$/i.test(url)) return url;
  throw new Error("velora: baseUrl must be an https:// origin (http only for localhost)");
}

function mintIntentId(chainId: number): string {
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(8));
  return `${VELORA_PROVIDER}:${chainId}:${Array.from(nonce, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function allowance(address, address) view returns (uint256)", "function approve(address, uint256) returns (bool)"]);
/** Augustus's `InsufficientReturnAmount()`. */
const MIN_REVERT = toFunctionSelector("function InsufficientReturnAmount()");

function revertText(e: unknown): string | null {
  const m = e instanceof Error ? /execution reverted:?\s*([^\n]{1,160})/.exec(e.message) : null;
  return m ? m[1]! : e instanceof Error && e.message ? e.message.slice(0, 160) : null;
}
function isMinimumRevert(e: unknown): boolean {
  const data = (e as {data?: unknown}).data;
  return (typeof data === "string" && data.toLowerCase().startsWith(MIN_REVERT)) || (e instanceof Error && /InsufficientReturnAmount/.test(e.message));
}

export function veloraProvider(config: VeloraProviderConfig = {}): CrossChainProvider {
  if (config.apiKey !== undefined && onReactNative()) {
    throw new Error("velora: a Velora API key belongs on a server — in a React Native app it would ship in the bundle. The API needs no key: drop it in the app, or run veloraProvider({apiKey}) on your backend and remoteProvider({name: \"velora\", baseUrl, ...veloraPins}) in the app.");
  }
  if (config.rfq !== undefined && config.rfq !== "exclude" && config.rfq !== "include") throw new TypeError("velora: rfq must be \"exclude\" or \"include\"");
  const excludeRfq = config.rfq !== "include";
  if (config.partner !== undefined && !/^[A-Za-z0-9_.-]{1,64}$/.test(config.partner)) throw new Error("velora: partner must be 1 to 64 letters, digits, '_', '.' or '-'");
  const maxFeeBps = config.maxFeeBps ?? VELORA_DEFAULT_MAX_FEE_BPS;
  if (!Number.isInteger(maxFeeBps) || maxFeeBps < 0 || maxFeeBps > 200) throw new Error("velora: maxFeeBps must be an integer from 0 to 200");
  const origin = apiOrigin(config.baseUrl);
  const slippageDefault = config.defaultSlippageBps ?? VELORA_DEFAULT_SLIPPAGE_BPS;
  if (!Number.isInteger(slippageDefault) || slippageDefault <= 0 || slippageDefault >= VELORA_MAX_SLIPPAGE_BPS) throw new Error("velora: defaultSlippageBps must be an integer from 1 to 1999");
  const ttl = config.quoteTtlMs ?? DEFAULT_TTL_MS;
  const timeoutMs = config.timeoutMs ?? 10_000;
  const enabledChains = config.enabledChains ? new Set(config.enabledChains) : null;
  const dryCache = new Map<string, {at: number; value: Promise<SwapResult>}>();
  const codeChecked = new Map<number, number>();

  const chainIdOf = (caip2: string): number | null => {
    if (!isEvm(caip2)) return null;
    const id = evmRef(caip2);
    return veloraChain(id) && (!enabledChains || enabledChains.has(id)) ? id : null;
  };

  async function rpc(chainId: number, method: string, params: unknown[]): Promise<unknown> {
    let lastErr: unknown;
    for (const url of config.rpcUrls?.[chainId] ?? []) {
      try {
        const res = await fetch(url, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({jsonrpc: "2.0", id: 1, method, params}), signal: timeoutSignal(12_000)});
        if (!res.ok) {
          const error = new Error(`HTTP ${res.status}`);
          const info = httpRefusal(res.status, res.headers?.get?.("retry-after"));
          throw info ? withReason(error, info) : error;
        }
        const body = (await res.json()) as {result?: unknown; error?: {message?: string; data?: unknown}};
        if (body.error) throw Object.assign(new Error(body.error.message ?? "rpc error"), {rpc: true, data: body.error.data});
        return body.result ?? null;
      } catch (e) {
        if ((e as {rpc?: boolean}).rpc) throw e;
        lastErr = e;
      }
    }
    throw withReason(new Error(`velora: no RPC answered on chain ${chainId} (${lastErr instanceof Error ? lastErr.message : String(lastErr ?? "none configured")})`), refusalOf(lastErr) ?? "upstream_unavailable");
  }

  type Refusal = {ok: false; why: string; info?: Swap2RefusalReason | Swap2RefusalInfo};
  type SwapResult = {ok: true; destAmount: bigint; tx: {to: string; data: string; value: bigint}; gas: unknown} | Refusal;

  async function call(path: string, init: {method: "GET" | "POST"; body?: unknown}, signal?: AbortSignal): Promise<{ok: true; body: Record<string, unknown>} | Refusal> {
    const key = readKey(config.apiKey);
    let res: Response;
    try {
      res = await fetch(`${origin}${path}`, {
        method: init.method, redirect: "error", signal: signal ?? timeoutSignal(timeoutMs),
        headers: {accept: "application/json", ...(key ? {"x-api-key": key} : {}), ...(init.body !== undefined ? {"content-type": "application/json"} : {})},
        ...(init.body !== undefined ? {body: JSON.stringify(init.body)} : {}),
      });
    } catch (e) {
      return {ok: false, why: `API unreachable (${e instanceof Error ? e.name : "error"})`, ...(signal?.aborted ? {} : {info: "upstream_unavailable" as const})};
    }
    if (res.redirected) return {ok: false, why: "the API answered through a redirect", info: "policy_refused"};
    let body: Record<string, unknown> | null;
    try {
      const parsed: unknown = await res.json();
      body = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    } catch {
      body = null;
    }
    if (res.status === 429) return {ok: false, why: "rate limited (HTTP 429)", info: httpRefusal(429, res.headers?.get?.("retry-after")) ?? "rate_limited"};
    if (!res.ok || !body) {
      const text = short(body?.error ?? body?.message ?? "");
      const reason: Swap2RefusalReason | undefined = res.status >= 500 ? "upstream_unavailable" : /no routes?|liquidity/i.test(text) ? "insufficient_liquidity" : /too small|amount/i.test(text) ? "amount_too_small" : /token|network|not supported/i.test(text) ? "unsupported_pair" : undefined;
      return {ok: false, why: `HTTP ${res.status}${text ? `: ${text}` : ""}`, ...(reason ? {info: reason} : {})};
    }
    return {ok: true, body};
  }

  async function swapCall(chainId: number, q: {tokenIn: string; decIn: number; tokenOut: string; decOut: number; amountIn: bigint; from: string; receiver: string; bps: number}, signal?: AbortSignal): Promise<SwapResult> {
    const query = new URLSearchParams({
      srcToken: apiToken(q.tokenIn), srcDecimals: String(q.decIn), destToken: apiToken(q.tokenOut), destDecimals: String(q.decOut),
      amount: q.amountIn.toString(), side: "SELL", network: String(chainId), version: "6.2", userAddress: q.from,
      includeContractMethods: "swapExactAmountIn", ...(excludeRfq ? {excludeRFQ: "true"} : {}),
      ...(config.partner ? {partner: config.partner, partnerFeeBps: "0"} : {}),
    });
    const priced = await call(`/prices?${query}`, {method: "GET"}, signal);
    if (!priced.ok) return priced;
    const route = priced.body.priceRoute as Record<string, unknown> | undefined;
    if (!route || typeof route !== "object") return {ok: false, why: "malformed API response (no route)", info: "upstream_unavailable"};
    if (route.version !== "6.2" || route.contractMethod !== "swapExactAmountIn" || !same(route.contractAddress, VELORA_AUGUSTUS_V6_2)) return {ok: false, why: "the route is not an Augustus v6.2 swapExactAmountIn", info: "policy_refused"};
    if (uint(route.srcAmount) !== q.amountIn) return {ok: false, why: "the route prices another amount", info: "price_check_failed"};
    const exchanges = Array.isArray(route.bestRoute) ? (route.bestRoute as {swaps?: {swapExchanges?: {exchange?: unknown}[]}[]}[]).flatMap((b) => (b.swaps ?? []).flatMap((s) => (s.swapExchanges ?? []).map((x) => String(x.exchange ?? "")))) : [];
    const rfq = excludeRfq ? exchanges.find(isVeloraRfqExchange) : undefined;
    if (rfq) return {ok: false, why: `the route fills from a market maker (${short(rfq)})`, info: "policy_refused"};
    const destAmount = uint(route.destAmount);
    if (destAmount === null || destAmount <= 0n) return {ok: false, why: "the route pays nothing", info: "no_route"};
    const built = await call(`/transactions/${chainId}?ignoreChecks=true&ignoreGasEstimate=true`, {method: "POST", body: {
      srcToken: apiToken(q.tokenIn), srcDecimals: q.decIn, destToken: apiToken(q.tokenOut), destDecimals: q.decOut, srcAmount: q.amountIn.toString(),
      slippage: q.bps, priceRoute: route, userAddress: q.from, ...(same(q.receiver, q.from) ? {} : {receiver: q.receiver}),
      ...(config.partner ? {partner: config.partner, partnerFeeBps: "0"} : {}),
    }}, signal);
    if (!built.ok) return built;
    const tx = built.body;
    if (typeof tx.data !== "string" || typeof tx.to !== "string") return {ok: false, why: "malformed API response (no transaction)", info: "upstream_unavailable"};
    if (tx.from !== undefined && !same(tx.from, q.from)) return {ok: false, why: "the transaction is built for another sender", info: "policy_refused"};
    if (tx.chainId !== undefined && Number(tx.chainId) !== chainId) return {ok: false, why: "the transaction is built for another chain", info: "policy_refused"};
    const value = uint(tx.value ?? "0");
    if (value === null) return {ok: false, why: "malformed API response (value)", info: "upstream_unavailable"};
    return {ok: true, destAmount, tx: {to: tx.to, data: tx.data, value}, gas: route.gasCost};
  }

  async function checkCode(chainId: number): Promise<string | null> {
    const at = codeChecked.get(chainId);
    if (at !== undefined && Date.now() - at < 60_000) return null;
    const chain = veloraChain(chainId)!;
    const code = await rpc(chainId, "eth_getCode", [VELORA_AUGUSTUS_V6_2, "latest"]);
    if (typeof code !== "string" || code === "0x" || keccak256(code as Hex) !== chain.codeHash) return `Augustus v6.2 on ${chain.name} is not the pinned build`;
    codeChecked.set(chainId, Date.now());
    return null;
  }

  function refuseRevert(e: unknown): {why: string; reason: Swap2RefusalReason} {
    const why = revertText(e);
    return {why: `the route does not execute on-chain right now${why ? ` (${short(why)})` : ""}`, reason: isMinimumRevert(e) ? "price_check_failed" : "simulation_failed"};
  }

  async function tokenSwapCheck(chainId: number, sender: string, token: string, amount: bigint, data: Hex): Promise<{refusal: {why: string; reason: Swap2RefusalReason} | null; simulated: string}> {
    const augustus = VELORA_AUGUSTUS_V6_2 as Hex;
    const word = (v: unknown): bigint | null => (typeof v === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(v) ? BigInt(v) : null);
    const read = (c: Hex) => rpc(chainId, "eth_call", [{to: token, data: c}, "latest"]);
    const [balance, allowance] = (await Promise.all([
      read(encodeFunctionData({abi: ERC20, functionName: "balanceOf", args: [sender as Hex]})),
      read(encodeFunctionData({abi: ERC20, functionName: "allowance", args: [sender as Hex, augustus]})),
    ])).map(word);
    if (balance == null || allowance == null || balance < amount) return {refusal: null, simulated: "none"};
    if (allowance >= amount) {
      try {
        await rpc(chainId, "eth_call", [{from: sender, to: augustus, data, value: "0x0"}, "latest"]);
        return {refusal: null, simulated: "swap"};
      } catch (e) {
        if ((e as {rpc?: boolean}).rpc) return {refusal: refuseRevert(e), simulated: "swap"};
        throw e;
      }
    }
    const approve = (n: bigint) => ({from: sender, to: token, data: encodeFunctionData({abi: ERC20, functionName: "approve", args: [augustus, n]})});
    const calls = [...(allowance > 0n ? [approve(0n)] : []), approve(amount), {from: sender, to: augustus, data, value: "0x0"}];
    let result: unknown;
    try {
      result = await rpc(chainId, "eth_simulateV1", [{blockStateCalls: [{calls}], validation: false}, "latest"]);
    } catch {
      return {refusal: null, simulated: "none"};
    }
    type Call = {status?: unknown; returnData?: unknown; error?: {message?: unknown; data?: unknown}};
    const out = (Array.isArray(result) ? (result[0] as {calls?: Call[]} | undefined)?.calls : undefined) ?? [];
    if (out.length !== calls.length || out.slice(0, -1).some((c) => c.status !== "0x1")) return {refusal: null, simulated: "none"};
    const swap = out[out.length - 1]!;
    if (swap.status === "0x1") return {refusal: null, simulated: "approve+swap"};
    return {refusal: refuseRevert(Object.assign(new Error(typeof swap.error?.message === "string" ? swap.error.message : ""), {data: swap.error?.data ?? swap.returnData})), simulated: "approve+swap"};
  }

  return {
    name: VELORA_PROVIDER,
    supportsSameChain: true,
    ownGasEstimate: true,
    exactAllowanceOnly: veloraExactAllowanceOnly,
    enabled: () => config.enabled ?? true,
    supportsChain: (caip2: string) => chainIdOf(caip2) !== null,
    supportsChainPair: (from: string, to: string) => from === to && chainIdOf(from) !== null,
    supportsRoute: (from: Asset, to: Asset) => {
      if (from.chain !== to.chain) return false;
      const id = chainIdOf(from.chain);
      if (id === null) return false;
      const wrapped = Object.prototype.hasOwnProperty.call(WRAPPED_NATIVE, id) ? WRAPPED_NATIVE[id]!.address : null;
      const isNative = (t: string) => /^0x0+$/.test(t) || same(t, VELORA_NATIVE) || t === ccAssetByToken(from.chain, ZERO)?.symbol;
      const isWrapped = (t: string) => !!wrapped && (same(t, wrapped) || t === WRAPPED_NATIVE[id]!.symbol);
      return !((isNative(from.token) && isWrapped(to.token)) || (isWrapped(from.token) && isNative(to.token)));
    },

    async getQuote(params: QuoteParams, signal?: AbortSignal): Promise<Quote | null> {
      const refuse = (why: string, info?: Swap2RefusalReason | Swap2RefusalInfo): null => {
        params.onRefusal?.(`velora: ${why}`, typeof info === "string" ? {reason: info} : info);
        return null;
      };
      if (params.flex) return refuse("amount-flexible deposits are not supported", "unsupported_pair");
      if (params.sourceChain !== params.destChain) return refuse("same-chain swaps only", "unsupported_pair");
      const chainId = chainIdOf(params.sourceChain);
      if (chainId === null) return refuse(`Velora is not enabled for ${params.sourceChain}`, "unsupported_pair");
      const chain = veloraChain(chainId)!;
      const src = sourceAssetOf(params);
      if (!src) return refuse(`unknown source token ${params.sourceToken}`, "unsupported_pair");
      const tokenIn = src.contract ? getAddress(src.contract) : ZERO;
      const nativeOut = /^0x0+$/.test(params.destToken) || same(params.destToken, VELORA_NATIVE);
      if (!nativeOut && !isAddr(params.destToken)) return refuse("destination token must be an EVM address", "unsupported_pair");
      const tokenOut = nativeOut ? ZERO : getAddress(params.destToken);
      if (tokenIn === tokenOut) return refuse("same token in and out", "unsupported_pair");
      const dst = nativeOut ? ccAssetByToken(params.destChain, ZERO) : ccAssetByToken(params.destChain, tokenOut);
      const decOut = dst?.decimals;
      if (decOut === undefined) return refuse("unknown destination token decimals", "unsupported_pair");
      let amountIn: bigint;
      try {
        amountIn = BigInt(params.amountIn);
      } catch {
        return refuse("amount is not an integer");
      }
      if (amountIn <= 0n) return refuse("amount must be positive");
      const bps = params.slippageBps ?? slippageDefault;
      if (!Number.isInteger(bps) || bps <= 0 || bps >= VELORA_MAX_SLIPPAGE_BPS) return refuse("invalid slippage (this module accepts under 20%)", "price_check_failed");
      let floor = 0n;
      if (params.minAmountOut !== undefined) {
        const f = uint(params.minAmountOut);
        if (f === null) return refuse("minimum output is not an integer");
        floor = f;
      }
      if (!isAddr(params.destAddress)) return refuse("recipient must be an EVM address", "recipient_mismatch");
      const dry = params.dry !== false;
      if (!dry && !config.rpcUrls?.[chainId]?.length) return refuse(`no RPC configured for ${chain.name}: a Velora swap is simulated before it is signed`, "upstream_unavailable");

      const receiver = getAddress(params.destAddress);
      const signer = isAddr(params.sender) ? params.sender : isAddr(params.refundAddress) ? params.refundAddress : params.destAddress;
      const sender = getAddress(signer);
      const ask = () => swapCall(chainId, {tokenIn, decIn: src.decimals, tokenOut, decOut, amountIn, from: sender, receiver, bps}, signal);

      let r: SwapResult;
      if (dry) {
        const key = `${chainId}|${tokenIn}|${tokenOut}|${amountIn}|${sender}|${receiver}|${bps}`;
        const hit = dryCache.get(key);
        if (hit && Date.now() - hit.at < DRY_CACHE_MS) r = await hit.value;
        else {
          const value = ask();
          dryCache.set(key, {at: Date.now(), value});
          if (dryCache.size > 64) for (const [k, v] of dryCache) if (Date.now() - v.at >= DRY_CACHE_MS) dryCache.delete(k);
          r = await value;
          if (!r.ok) dryCache.delete(key);
        }
      } else r = await ask();
      if (!r.ok) return refuse(r.why, r.info);

      // The floor is taken on what the account is paid at the quote, after Velora's fee.
      let decoded;
      try {
        const probe = checkVeloraTransaction(r.tx, {chainId, tokenIn, tokenOut, amountIn, sender, receiver, minAmountOut: 1n, quotedAmountOut: r.destAmount, maxFeeBps});
        const shown = veloraNetOut(r.destAmount, probe.feeBps);
        const least = slippageFloor(shown, bps);
        if (least <= 0n) return refuse("the output is too small to carry a minimum", "amount_too_small");
        decoded = checkVeloraTransaction(r.tx, {chainId, tokenIn, tokenOut, amountIn, sender, receiver, minAmountOut: least > floor ? least : floor, quotedAmountOut: r.destAmount, maxFeeBps});
      } catch (e) {
        return refuse(e instanceof Error ? e.message.replace(/^velora: /, "") : String(e), refusalOf(e));
      }
      const shown = veloraNetOut(r.destAmount, decoded.feeBps);
      const outToken = tokenOut === ZERO ? "native" : tokenOut;
      const feeAmount = r.destAmount - shown;
      const base = {
        provider: VELORA_PROVIDER,
        intentId: mintIntentId(chainId),
        depositAddress: "",
        depositMemo: null,
        sourceAmount: amountIn.toString(),
        destAmount: shown.toString(),
        minDestAmount: decoded.paidAtLeast.toString(),
        feeUsd: 0,
        fees: decoded.feeModel === "anon-fee"
          ? [{type: "protocol" as const, amount: feeAmount.toString(), token: outToken, included: true, description: `Velora fee (${decoded.feeBps} bp of the output, already out of the quoted output)`}]
          : [{type: "protocol" as const, amount: "0", token: outToken, included: true, description: "Velora keeps any output above this quote, at most 1% of the quote"}],
        ...(uint(r.gas) !== null && uint(r.gas)! > 0n ? {gasEstimate: uint(r.gas)!.toString(), gasEstimateSource: "venue" as const} : {}),
        etaSeconds: 15,
        reliability: 0.95,
        validUntilMs: Date.now() + ttl,
      } satisfies Partial<Quote>;
      const providerData: Record<string, string> = {
        quotedAmount: r.destAmount.toString(), minOut: decoded.paidAtLeast.toString(), sender, executor: decoded.executor, feeModel: decoded.feeModel,
        inputToken: tokenIn === ZERO ? "native" : tokenIn,
      };
      const txRequest = {to: VELORA_AUGUSTUS_V6_2, data: r.tx.data, value: r.tx.value.toString(), chainId, ...(tokenIn === ZERO ? {} : {approvalAddress: VELORA_AUGUSTUS_V6_2})};
      if (dry) return {...base, providerData: tokenIn === ZERO ? providerData : {...providerData, approvalAddress: VELORA_AUGUSTUS_V6_2}};

      try {
        const bad = await checkCode(chainId);
        if (bad) return refuse(bad, "vault_mismatch");
      } catch (e) {
        return refuse(e instanceof Error ? e.message.replace(/^velora: /, "") : String(e), refusalOf(e) ?? "upstream_unavailable");
      }
      let simulated = "swap";
      try {
        if (tokenIn !== ZERO) {
          const check = await tokenSwapCheck(chainId, sender, tokenIn, amountIn, r.tx.data as Hex);
          if (check.refusal) return refuse(check.refusal.why, check.refusal.reason);
          simulated = check.simulated;
        } else {
          await rpc(chainId, "eth_call", [{from: sender, to: VELORA_AUGUSTUS_V6_2, data: r.tx.data, value: `0x${r.tx.value.toString(16)}`}, "latest", {[sender]: {balance: `0x${(r.tx.value + 10n ** 18n).toString(16)}`}}]);
        }
      } catch (e) {
        if ((e as {rpc?: boolean}).rpc) {
          const why = refuseRevert(e);
          return refuse(why.why, why.reason);
        }
        return refuse(e instanceof Error ? e.message.replace(/^velora: /, "") : String(e), refusalOf(e) ?? "upstream_unavailable");
      }
      return {...base, txRequest, providerData: {...providerData, simulated}};
    },

    async preflightDeposit(quote: Quote, tx: UnsignedTx): Promise<void> {
      const chainId = Number(quote.intentId.split(":")[1]);
      const sender = quote.providerData?.sender;
      const quoted = quote.txRequest;
      if (!veloraChain(chainId) || !isAddr(sender) || quote.providerData?.simulated === undefined) throw refusal("policy_refused", "velora: the quote is not an execution quote. Nothing was sent; refresh the quote.");
      if (!quoted?.to || !quoted.data || !sameText(quoted.to, VELORA_AUGUSTUS_V6_2) || !sameText(tx.to, quoted.to) || !sameText(tx.data ?? "", quoted.data) || !sameAmount(tx.value || "0", quoted.value ?? "0")) {
        throw refusal("policy_refused", "velora: the transaction is not the quoted swap. Nothing was sent; refresh the quote.");
      }
      try {
        await rpc(chainId, "eth_call", [{from: sender, to: quoted.to, data: quoted.data, value: `0x${BigInt(quoted.value ?? "0").toString(16)}`}, "latest"]);
      } catch (e) {
        if ((e as {rpc?: boolean}).rpc) {
          if (isMinimumRevert(e)) throw refusal("price_check_failed", "velora: the price moved past your minimum. Nothing was sent; refresh the quote.");
          throw refusal("simulation_failed", `velora: the swap would revert now (${short(revertText(e) ?? "revert")}). Nothing was sent; refresh the quote.`);
        }
        throw withReason(new Error("velora: the swap cannot be simulated (no RPC answered). Nothing was sent; try again."), refusalOf(e) ?? "upstream_unavailable");
      }
    },

    async buildDeposit(quote: Quote): Promise<UnsignedTx> {
      const tx = quote.txRequest;
      if (!tx?.to || !tx.data || quote.providerData?.simulated === undefined) throw refusal("policy_refused", "swap2: Velora quote is not an execution quote (a dry quote cannot be executed)");
      return {chain: "", to: tx.to, value: tx.value ?? "0", data: tx.data, ...(tx.chainId !== undefined ? {chainId: tx.chainId} : {}), ...(tx.approvalAddress ? {approvalAddress: tx.approvalAddress} : {})};
    },

    async trackIntent(ref: IntentRef): Promise<IntentStatus> {
      if (!ref.sourceTxHash) return {state: "pending"};
      const chainId = Number(ref.intentId.split(":")[1]);
      if (!veloraChain(chainId) || !config.rpcUrls?.[chainId]?.length) return {state: "pending"};
      try {
        const receipt = (await rpc(chainId, "eth_getTransactionReceipt", [ref.sourceTxHash])) as {status?: string} | null;
        if (!receipt) return {state: "pending"};
        return receipt.status === "0x1" ? {state: "completed", destTxHash: ref.sourceTxHash} : {state: "failed"};
      } catch {
        return {state: "pending"};
      }
    },
  };
}
