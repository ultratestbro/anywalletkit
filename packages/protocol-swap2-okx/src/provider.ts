import {encodeFunctionData, getAddress, keccak256, parseAbi, type Hex} from "viem";
import {evmRef, isEvm, sourceAssetOf, timeoutSignal} from "@anywalletkit/protocol-swap2-core/util";
import {httpRefusal, refusal, refusalOf, withReason, type Swap2RefusalInfo, type Swap2RefusalReason} from "@anywalletkit/protocol-swap2-core/errors";
import {slippageFloor} from "@anywalletkit/protocol-swap2-core/validate";
import type {Asset, CrossChainProvider, IntentRef, IntentStatus, Quote, QuoteParams, UnsignedTx} from "@anywalletkit/protocol-swap2-core/types";
import {ccAssetByToken} from "@anywalletkit/swap2-assets";
import {WRAPPED_NATIVE} from "@anywalletkit/protocol-swap2-wrap/provider";
import {apiOrigin, okxHeaders, onReactNative, readCredentials, type OkxCredentials} from "./api.js";
import {
  OKX_DEFAULT_SLIPPAGE_BPS, OKX_MAX_SLIPPAGE_BPS, OKX_MIN_RETURN_TEXT, OKX_NATIVE, checkOkxTransaction, okxChain, okxExactAllowanceOnly,
} from "./router.js";

export {OKX_DEFAULT_BASE_URL} from "./api.js";

/**
 * OKX DEX aggregator (Onchain OS Trade API v6) as a same-chain swap2 provider: exact-input swaps on the chains in
 * `OKX_CHAINS`, routed by OKX through on-chain liquidity and settled through the pinned DexRouter.
 *
 * Every quote, dry or for execution, is `GET /api/v6/dex/aggregator/swap` with `disableRFQ=true` (no time-sensitive
 * market-maker quotes), so the calldata is checked (`checkOkxTransaction`) before a price is shown. An execution quote
 * also reads the router's code hash, and is simulated from the account before the user pays for an approval and again
 * right before signing; with no RPC answering, the swap is refused.
 *
 * The API needs a key, its secret and a passphrase (every request is signed). They belong on a server: under React
 * Native the provider refuses to be built with them. In the app, `remoteProvider({name: "okx", baseUrl, ...okxPins})`
 * checks the backend's quotes. No partner fee is ever asked for. On a key without one OKX keeps any output above its
 * quote (at most 10 %) as its fee: the quote says so, and the user is never paid less than the quote shown because of it.
 */

export const OKX_PROVIDER = "okx";
const ZERO = "0x0000000000000000000000000000000000000000";
const DEFAULT_TTL_MS = 30_000;
const DRY_CACHE_MS = 5_000;

export interface OkxProviderConfig extends Partial<OkxCredentials> {
  enabled?: boolean;
  /** Override the API origin (`{baseUrl}/api/v6/dex/aggregator/swap`). https only (http for localhost). */
  baseUrl?: string;
  /** JSON-RPC endpoints per chain id: required for execution (code hash, simulation before signing) and receipts. */
  rpcUrls?: Readonly<Record<number, readonly string[]>>;
  /** Chains to quote on (default: every chain in `OKX_CHAINS`). */
  enabledChains?: readonly number[];
  defaultSlippageBps?: number;
  quoteTtlMs?: number;
  timeoutMs?: number;
}

const uint = (v: unknown): bigint | null => (typeof v === "string" && /^\d{1,78}$/.test(v) ? BigInt(v) : typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null);
const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const same = (a: unknown, b: string): boolean => isAddr(a) && a.toLowerCase() === b.toLowerCase();
const sameText = (a: string, b: string): boolean => a.length === b.length && a.toLowerCase() === b.toLowerCase();
const sameAmount = (a: string, b: string): boolean => /^\d{1,80}$/.test(a) && /^\d{1,80}$/.test(b) && BigInt(a) === BigInt(b);
const apiToken = (t: string): string => (t === ZERO ? OKX_NATIVE : t);
const short = (s: unknown): string => String(s ?? "").replace(/\s+/g, " ").slice(0, 120);
/** Basis points as the API's percent: 50 → "0.5". */
const percentOf = (bps: number): string => (bps / 100).toString();

function mintOkxIntentId(chainId: number): string {
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(8));
  return `${OKX_PROVIDER}:${chainId}:${Array.from(nonce, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** The API's gas figure as canonical digits, or undefined: execution never reads it (the account estimates the call). */
export function okxGasEstimate(gas: unknown): string | undefined {
  const g = uint(gas);
  return g !== null && g > 0n && g < 10_000_000_000n ? g.toString() : undefined;
}

const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function allowance(address, address) view returns (uint256)", "function approve(address, uint256) returns (bool)"]);

function revertText(e: unknown): string | null {
  const m = e instanceof Error ? /execution reverted:?\s*([^\n]{1,160})/.exec(e.message) : null;
  return m ? m[1]! : e instanceof Error && e.message ? e.message.slice(0, 160) : null;
}
const isMinimumRevert = (e: unknown): boolean => e instanceof Error && e.message.includes(OKX_MIN_RETURN_TEXT);

export function okxProvider(config: OkxProviderConfig = {}): CrossChainProvider {
  if ((config.apiKey !== undefined || config.secretKey !== undefined || config.passphrase !== undefined) && onReactNative()) {
    throw new Error("okx: the OKX API credentials belong on a server — in a React Native app they would ship in the bundle. Run okxProvider({apiKey, secretKey, passphrase}) on your backend (createSwap2Handler) and remoteProvider({name: \"okx\", baseUrl, ...okxPins}) in the app.");
  }
  const origin = apiOrigin(config.baseUrl);
  const slippageDefault = config.defaultSlippageBps ?? OKX_DEFAULT_SLIPPAGE_BPS;
  if (!Number.isInteger(slippageDefault) || slippageDefault <= 0 || slippageDefault >= OKX_MAX_SLIPPAGE_BPS) throw new Error("okx: defaultSlippageBps must be an integer from 1 to 1999");
  const ttl = config.quoteTtlMs ?? DEFAULT_TTL_MS;
  const timeoutMs = config.timeoutMs ?? 10_000;
  const enabledChains = config.enabledChains ? new Set(config.enabledChains) : null;
  const dryCache = new Map<string, {at: number; value: Promise<SwapResult>}>();
  const codeChecked = new Map<number, number>();

  const chainIdOf = (caip2: string): number | null => {
    if (!isEvm(caip2)) return null;
    const id = evmRef(caip2);
    return okxChain(id) && (!enabledChains || enabledChains.has(id)) ? id : null;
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
    throw withReason(new Error(`okx: no RPC answered on chain ${chainId} (${lastErr instanceof Error ? lastErr.message : String(lastErr ?? "none configured")})`), refusalOf(lastErr) ?? "upstream_unavailable");
  }

  type Refusal = {ok: false; why: string; info?: Swap2RefusalReason | Swap2RefusalInfo};
  type SwapResult = {ok: true; dstAmount: bigint; tx: {to: string; data: string; value: bigint; gas: unknown}} | Refusal;

  /** One signed `GET {origin}{path}?{query}`: no redirects, HTTP and API failures classified. */
  async function apiGet(path: string, query: URLSearchParams, signal?: AbortSignal): Promise<{ok: true; data: Record<string, unknown>} | Refusal> {
    const creds = readCredentials(config);
    if (!creds) return {ok: false, why: "no API credentials configured", info: "policy_refused"};
    const requestPath = `${path}?${query}`;
    let res: Response;
    try {
      res = await fetch(`${origin}${requestPath}`, {method: "GET", redirect: "error", headers: await okxHeaders(creds, requestPath), signal: signal ?? timeoutSignal(timeoutMs)});
    } catch (e) {
      return {ok: false, why: `API unreachable (${e instanceof Error ? e.name : "error"})`, ...(signal?.aborted ? {} : {info: "upstream_unavailable" as const})};
    }
    if (res.redirected) return {ok: false, why: "the API answered through a redirect", info: "policy_refused"};
    let body: {code?: unknown; msg?: unknown; data?: unknown} | null;
    try {
      const parsed: unknown = await res.json();
      body = parsed && typeof parsed === "object" ? (parsed as typeof body) : null;
    } catch {
      body = null;
    }
    if (res.status === 429) return {ok: false, why: "rate limited (HTTP 429)", info: httpRefusal(429, res.headers?.get?.("retry-after")) ?? "rate_limited"};
    if (res.status === 401 || res.status === 403) return {ok: false, why: `API credentials rejected (HTTP ${res.status})`, info: httpRefusal(res.status) ?? "policy_refused"};
    if (!res.ok) return {ok: false, why: `HTTP ${res.status}${body?.msg ? `: ${short(body.msg)}` : ""}`, ...(res.status >= 500 ? {info: "upstream_unavailable" as const} : {})};
    // OKX answers HTTP 200 with its own code: "0" is success.
    if (!body || body.code !== "0") {
      const msg = short(body?.msg);
      const code = String(body?.code ?? "");
      const reason: Swap2RefusalReason | undefined = code === "50011" ? "rate_limited" : /liquidity|no route|insufficient/i.test(msg) ? "insufficient_liquidity" : /not support|unsupported|invalid token/i.test(msg) ? "unsupported_pair" : /too small|minimum/i.test(msg) ? "amount_too_small" : undefined;
      return {ok: false, why: `API code ${short(code)}${msg ? `: ${msg}` : ""}`, ...(reason ? {info: reason} : {})};
    }
    const first = Array.isArray(body.data) ? (body.data[0] as unknown) : undefined;
    if (!first || typeof first !== "object") return {ok: false, why: "malformed API response (no data)", info: "upstream_unavailable"};
    return {ok: true, data: first as Record<string, unknown>};
  }

  async function swapCall(chainId: number, q: {tokenIn: string; tokenOut: string; amountIn: bigint; from: string; receiver: string; bps: number}, signal?: AbortSignal): Promise<SwapResult> {
    const query = new URLSearchParams({
      chainIndex: String(chainId), amount: q.amountIn.toString(), swapMode: "exactIn",
      fromTokenAddress: apiToken(q.tokenIn), toTokenAddress: apiToken(q.tokenOut),
      slippagePercent: percentOf(q.bps), userWalletAddress: q.from, disableRFQ: "true",
      ...(same(q.receiver, q.from) ? {} : {swapReceiverAddress: q.receiver}),
    });
    const r = await apiGet("/api/v6/dex/aggregator/swap", query, signal);
    if (!r.ok) return r;
    const tx = r.data.tx as Record<string, unknown> | undefined;
    const router = r.data.routerResult as Record<string, unknown> | undefined;
    const dstAmount = uint(router?.toTokenAmount);
    if (!tx || typeof tx !== "object" || typeof tx.data !== "string" || typeof tx.to !== "string") return {ok: false, why: "malformed API response (no transaction)", info: "upstream_unavailable"};
    if (tx.from !== undefined && tx.from !== "" && !same(tx.from, q.from)) return {ok: false, why: "the transaction is built for another sender", info: "policy_refused"};
    if (uint(router?.fromTokenAmount) !== q.amountIn) return {ok: false, why: "the route prices another amount", info: "price_check_failed"};
    const value = uint(tx.value === "" || tx.value === undefined ? "0" : tx.value);
    if (value === null) return {ok: false, why: "malformed API response (value)", info: "upstream_unavailable"};
    if (dstAmount === null || dstAmount <= 0n) return {ok: false, why: "the route pays nothing", info: "no_route"};
    return {ok: true, dstAmount, tx: {to: tx.to, data: tx.data, value, gas: tx.gas}};
  }

  /** The router's runtime code must still be the pinned build (read at most once a minute per chain). */
  async function checkRouterCode(chainId: number): Promise<string | null> {
    const at = codeChecked.get(chainId);
    if (at !== undefined && Date.now() - at < 60_000) return null;
    const chain = okxChain(chainId)!;
    const code = await rpc(chainId, "eth_getCode", [chain.router, "latest"]);
    if (typeof code !== "string" || code === "0x" || keccak256(code as Hex) !== chain.routerCodeHash) return `the OKX router on ${chain.name} is not the pinned build`;
    codeChecked.set(chainId, Date.now());
    return null;
  }

  function refuseRevert(e: unknown): {why: string; reason: Swap2RefusalReason} {
    const why = revertText(e);
    return {why: `the route does not execute on-chain right now${why ? ` (${short(why)})` : ""}`, reason: isMinimumRevert(e) ? "price_check_failed" : "simulation_failed"};
  }

  /** As 1inch's: the exact call against the latest block, with the approval simulated in the same block when it is missing. */
  async function tokenSwapCheck(chainId: number, sender: string, token: string, amount: bigint, data: Hex): Promise<{refusal: {why: string; reason: Swap2RefusalReason} | null; simulated: string}> {
    const chain = okxChain(chainId)!;
    const router = chain.router as Hex, spender = chain.tokenApprove as Hex;
    const word = (v: unknown): bigint | null => (typeof v === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(v) ? BigInt(v) : null);
    const read = (call: Hex) => rpc(chainId, "eth_call", [{to: token, data: call}, "latest"]);
    const [balance, allowance] = (await Promise.all([
      read(encodeFunctionData({abi: ERC20, functionName: "balanceOf", args: [sender as Hex]})),
      read(encodeFunctionData({abi: ERC20, functionName: "allowance", args: [sender as Hex, spender]})),
    ])).map(word);
    if (balance == null || allowance == null || balance < amount) return {refusal: null, simulated: "none"};
    if (allowance >= amount) {
      try {
        await rpc(chainId, "eth_call", [{from: sender, to: router, data, value: "0x0"}, "latest"]);
        return {refusal: null, simulated: "swap"};
      } catch (e) {
        if ((e as {rpc?: boolean}).rpc) return {refusal: refuseRevert(e), simulated: "swap"};
        throw e;
      }
    }
    const approve = (n: bigint) => ({from: sender, to: token, data: encodeFunctionData({abi: ERC20, functionName: "approve", args: [spender, n]})});
    const calls = [...(allowance > 0n ? [approve(0n)] : []), approve(amount), {from: sender, to: router, data, value: "0x0"}];
    let result: unknown;
    try {
      result = await rpc(chainId, "eth_simulateV1", [{blockStateCalls: [{calls}], validation: false}, "latest"]);
    } catch {
      return {refusal: null, simulated: "none"};
    }
    type Call = {status?: unknown; error?: {message?: unknown}};
    const out = (Array.isArray(result) ? (result[0] as {calls?: Call[]} | undefined)?.calls : undefined) ?? [];
    if (out.length !== calls.length || out.slice(0, -1).some((c) => c.status !== "0x1")) return {refusal: null, simulated: "none"};
    const swap = out[out.length - 1]!;
    if (swap.status === "0x1") return {refusal: null, simulated: "approve+swap"};
    return {refusal: refuseRevert(new Error(typeof swap.error?.message === "string" ? swap.error.message : "")), simulated: "approve+swap"};
  }

  return {
    name: OKX_PROVIDER,
    supportsSameChain: true,
    ownGasEstimate: true,
    exactAllowanceOnly: okxExactAllowanceOnly,
    enabled: () => (config.enabled ?? true) && readCredentials(config) !== null,
    supportsChain: (caip2: string) => chainIdOf(caip2) !== null,
    supportsChainPair: (from: string, to: string) => from === to && chainIdOf(from) !== null,
    supportsRoute: (from: Asset, to: Asset) => {
      if (from.chain !== to.chain) return false;
      const id = chainIdOf(from.chain);
      if (id === null) return false;
      // Native ↔ wrapped is a wrap (the Wrap provider's): no request is spent on it.
      const wrapped = Object.prototype.hasOwnProperty.call(WRAPPED_NATIVE, id) ? WRAPPED_NATIVE[id]!.address : null;
      const isNative = (t: string) => /^0x0+$/.test(t) || same(t, OKX_NATIVE) || t === ccAssetByToken(from.chain, ZERO)?.symbol;
      const isWrapped = (t: string) => !!wrapped && (same(t, wrapped) || t === WRAPPED_NATIVE[id]!.symbol);
      return !((isNative(from.token) && isWrapped(to.token)) || (isWrapped(from.token) && isNative(to.token)));
    },

    async getQuote(params: QuoteParams, signal?: AbortSignal): Promise<Quote | null> {
      const refuse = (why: string, info?: Swap2RefusalReason | Swap2RefusalInfo): null => {
        params.onRefusal?.(`okx: ${why}`, typeof info === "string" ? {reason: info} : info);
        return null;
      };
      if (params.flex) return refuse("amount-flexible deposits are not supported", "unsupported_pair");
      if (params.sourceChain !== params.destChain) return refuse("same-chain swaps only", "unsupported_pair");
      const chainId = chainIdOf(params.sourceChain);
      if (chainId === null) return refuse(`OKX is not enabled for ${params.sourceChain}`, "unsupported_pair");
      const chain = okxChain(chainId)!;
      const src = sourceAssetOf(params);
      if (!src) return refuse(`unknown source token ${params.sourceToken}`, "unsupported_pair");
      const tokenIn = src.contract ? getAddress(src.contract) : ZERO;
      const nativeOut = /^0x0+$/.test(params.destToken) || same(params.destToken, OKX_NATIVE);
      if (!nativeOut && !isAddr(params.destToken)) return refuse("destination token must be an EVM address", "unsupported_pair");
      const tokenOut = nativeOut ? ZERO : getAddress(params.destToken);
      if (tokenIn === tokenOut) return refuse("same token in and out", "unsupported_pair");
      let amountIn: bigint;
      try {
        amountIn = BigInt(params.amountIn);
      } catch {
        return refuse("amount is not an integer");
      }
      if (amountIn <= 0n) return refuse("amount must be positive");
      const bps = params.slippageBps ?? slippageDefault;
      if (!Number.isInteger(bps) || bps <= 0 || bps >= OKX_MAX_SLIPPAGE_BPS) return refuse("invalid slippage (this module accepts under 20%)", "price_check_failed");
      let floor = 0n;
      if (params.minAmountOut !== undefined) {
        const f = uint(params.minAmountOut);
        if (f === null) return refuse("minimum output is not an integer");
        floor = f;
      }
      if (!isAddr(params.destAddress)) return refuse("recipient must be an EVM address", "recipient_mismatch");
      const dry = params.dry !== false;
      if (!dry && !config.rpcUrls?.[chainId]?.length) return refuse(`no RPC configured for ${chain.name}: an OKX swap is simulated before it is signed`, "upstream_unavailable");
      if (!readCredentials(config)) return refuse("no API credentials configured (OKX needs a key, its secret and passphrase; keep them on a server)", "policy_refused");

      const receiver = getAddress(params.destAddress);
      const signer = isAddr(params.sender) ? params.sender : isAddr(params.refundAddress) ? params.refundAddress : params.destAddress;
      const sender = getAddress(signer);
      const ask = () => swapCall(chainId, {tokenIn, tokenOut, amountIn, from: sender, receiver, bps}, signal);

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

      const least = slippageFloor(r.dstAmount, bps);
      if (least <= 0n) return refuse("the output is too small to carry a minimum", "amount_too_small");
      let decoded;
      try {
        decoded = checkOkxTransaction(r.tx, {chainId, tokenIn, tokenOut, amountIn, sender, receiver, minAmountOut: least > floor ? least : floor, quotedAmountOut: r.dstAmount, now: Math.floor(Date.now() / 1000)});
      } catch (e) {
        return refuse(e instanceof Error ? e.message.replace(/^okx: /, "") : String(e), refusalOf(e));
      }
      if (decoded.minReturnAmount > r.dstAmount) return refuse("the minimum is above the quoted output", "price_check_failed");

      const gasEstimate = okxGasEstimate(r.tx.gas);
      const outToken = tokenOut === ZERO ? "native" : tokenOut;
      const base = {
        provider: OKX_PROVIDER,
        intentId: mintOkxIntentId(chainId),
        depositAddress: "",
        depositMemo: null,
        sourceAmount: amountIn.toString(),
        destAmount: r.dstAmount.toString(),
        minDestAmount: decoded.minReturnAmount.toString(),
        feeUsd: 0,
        // OKX's trim takes nothing from the quote: only what the swap gives above it, so its amount here is 0.
        fees: decoded.trim
          ? [{type: "protocol" as const, amount: "0", token: outToken, included: true, description: `OKX keeps any output above this quote, at most ${(decoded.trim.rate / 10n).toString()}.${(decoded.trim.rate % 10n).toString()}% of the output (its fee on keys without a partner fee)`}]
          : [],
        ...(gasEstimate !== undefined ? {gasEstimate, gasEstimateSource: "venue" as const} : {}),
        etaSeconds: 15,
        reliability: 0.95,
        validUntilMs: Date.now() + ttl,
      } satisfies Partial<Quote>;
      const providerData: Record<string, string> = {
        dstAmount: r.dstAmount.toString(), minOut: decoded.minReturnAmount.toString(), sender, entry: decoded.entry,
        inputToken: tokenIn === ZERO ? "native" : tokenIn,
        ...(decoded.trim ? {trimAbove: decoded.trim.expectAmountOut.toString(), trimRatePerMille: decoded.trim.rate.toString()} : {}),
      };
      const txRequest = {
        to: chain.router,
        data: r.tx.data,
        value: r.tx.value.toString(),
        chainId,
        ...(tokenIn === ZERO ? {} : {approvalAddress: chain.tokenApprove}),
      };
      if (dry) return {...base, providerData: tokenIn === ZERO ? providerData : {...providerData, approvalAddress: chain.tokenApprove}};

      try {
        const bad = await checkRouterCode(chainId);
        if (bad) return refuse(bad, "vault_mismatch");
      } catch (e) {
        return refuse(e instanceof Error ? e.message.replace(/^okx: /, "") : String(e), refusalOf(e) ?? "upstream_unavailable");
      }
      let simulated = "swap";
      try {
        if (tokenIn !== ZERO) {
          const check = await tokenSwapCheck(chainId, sender, tokenIn, amountIn, r.tx.data as Hex);
          if (check.refusal) return refuse(check.refusal.why, check.refusal.reason);
          simulated = check.simulated;
        } else {
          await rpc(chainId, "eth_call", [{from: sender, to: chain.router, data: r.tx.data, value: `0x${r.tx.value.toString(16)}`}, "latest", {[sender]: {balance: `0x${(r.tx.value + 10n ** 18n).toString(16)}`}}]);
        }
      } catch (e) {
        if ((e as {rpc?: boolean}).rpc) {
          const why = refuseRevert(e);
          return refuse(why.why, why.reason);
        }
        return refuse(e instanceof Error ? e.message.replace(/^okx: /, "") : String(e), refusalOf(e) ?? "upstream_unavailable");
      }
      return {...base, txRequest, providerData: {...providerData, simulated}};
    },

    /** The exact quoted transaction from the account at the latest block; refused when it would revert or no RPC answers. */
    async preflightDeposit(quote: Quote, tx: UnsignedTx): Promise<void> {
      const chainId = Number(quote.intentId.split(":")[1]);
      const chain = okxChain(chainId);
      const sender = quote.providerData?.sender;
      const quoted = quote.txRequest;
      if (!chain || !isAddr(sender) || quote.providerData?.simulated === undefined) throw refusal("policy_refused", "okx: the quote is not an execution quote. Nothing was sent; refresh the quote.");
      if (!quoted?.to || !quoted.data || !sameText(quoted.to, chain.router) || !sameText(tx.to, quoted.to) || !sameText(tx.data ?? "", quoted.data) || !sameAmount(tx.value || "0", quoted.value ?? "0")) {
        throw refusal("policy_refused", "okx: the transaction is not the quoted swap. Nothing was sent; refresh the quote.");
      }
      try {
        await rpc(chainId, "eth_call", [{from: sender, to: quoted.to, data: quoted.data, value: `0x${BigInt(quoted.value ?? "0").toString(16)}`}, "latest"]);
      } catch (e) {
        if ((e as {rpc?: boolean}).rpc) {
          if (isMinimumRevert(e)) throw refusal("price_check_failed", "okx: the price moved past your minimum. Nothing was sent; refresh the quote.");
          throw refusal("simulation_failed", `okx: the swap would revert now (${short(revertText(e) ?? "revert")}). Nothing was sent; refresh the quote.`);
        }
        throw withReason(new Error("okx: the swap cannot be simulated (no RPC answered). Nothing was sent; try again."), refusalOf(e) ?? "upstream_unavailable");
      }
    },

    async buildDeposit(quote: Quote): Promise<UnsignedTx> {
      const tx = quote.txRequest;
      if (!tx?.to || !tx.data || quote.providerData?.simulated === undefined) throw refusal("policy_refused", "swap2: OKX quote is not an execution quote (a dry quote cannot be executed)");
      return {chain: "", to: tx.to, value: tx.value ?? "0", data: tx.data, ...(tx.chainId !== undefined ? {chainId: tx.chainId} : {}), ...(tx.approvalAddress ? {approvalAddress: tx.approvalAddress} : {})};
    },

    async trackIntent(ref: IntentRef): Promise<IntentStatus> {
      if (!ref.sourceTxHash) return {state: "pending"};
      const chainId = Number(ref.intentId.split(":")[1]);
      if (!okxChain(chainId) || !config.rpcUrls?.[chainId]?.length) return {state: "pending"};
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
