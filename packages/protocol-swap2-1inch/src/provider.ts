import {decodeErrorResult, encodeFunctionData, getAddress, parseAbi, type Hex} from "viem";
import {evmRef, isEvm, timeoutSignal, sourceAssetOf} from "@anywalletkit/protocol-swap2-core/util";
import {httpRefusal, refusal, refusalOf, withReason, type Swap2RefusalInfo, type Swap2RefusalReason} from "@anywalletkit/protocol-swap2-core/errors";
import type {Asset, CrossChainProvider, IntentRef, IntentStatus, Quote, QuoteParams, UnsignedTx} from "@anywalletkit/protocol-swap2-core/types";
import {ccAssetByToken} from "@anywalletkit/swap2-assets";
import {WRAPPED_NATIVE} from "@anywalletkit/protocol-swap2-wrap/provider";
import {describeOneInchActivity} from "./activity.js";
import {
  ONEINCH_DEFAULT_SLIPPAGE_BPS as DEFAULT_SLIPPAGE_BPS, ONEINCH_MAX_SLIPPAGE_BPS as MAX_SLIPPAGE_BPS, ONEINCH_NATIVE, ONEINCH_RETURN_NOT_ENOUGH,
  checkOneInchTransaction, oneInchChain, oneInchRouter, oneInchExactAllowanceOnly, oneInchMinimumFloor, oneInchNativeSwaps,
} from "./router.js";
import {oneInchEthCall, verifyOneInchPools} from "./pools.js";
import {ONEINCH_DEFAULT_BASE_URL, apiOrigin, onReactNative, readKey, type OneInchApiKey} from "./api-key.js";

export {ONEINCH_DEFAULT_BASE_URL};

/**
 * 1inch Classic Swap API v6.1 (business.1inch.com) as a same-chain swap2 provider: exact-input swaps on the chains in
 * `ONEINCH_CHAINS`, routed by 1inch and settled through the pinned Aggregation Router V6.
 *
 * Every quote, dry or for execution, is `GET /swap` (with `disableEstimate=true`: the wallet simulates on its own RPC),
 * so the calldata is checked (`checkOneInchTransaction`) before a price is shown: a route 1inch encodes through an
 * entry point this module refuses (`unoswap*`, `clipperSwap*`) never wins an auction it cannot execute. Nothing in the
 * API's answer is taken on trust. An execution quote is simulated from the account before the user pays for an
 * approval, and again right before signing; with no RPC answering, the swap is refused.
 *
 * The API needs a key (`Authorization: Bearer`). It belongs on a server: under React Native the provider refuses to be
 * built with one. In the app, `remoteProvider({name: "oneinch", baseUrl, ...oneInchPins})` checks the backend's quotes.
 * No partner fee is ever asked for (`fee` / `referrer` are never sent); 1inch's own fee, when it charges one, is inside
 * the quoted output.
 */

export const ONEINCH_PROVIDER = "oneinch";
const ZERO = "0x0000000000000000000000000000000000000000";
/** How long a quote stays executable for the engine: the user's review fits, an approval mined meanwhile gets one re-quote. */
const DEFAULT_TTL_MS = 30_000;
/** A dry quote is reused this long for the same request. */
const DRY_CACHE_MS = 5_000;

export interface OneInchProviderConfig {
  enabled?: boolean;
  /**
   * 1inch Business API key (`Authorization: Bearer …`), or a getter read on every request. Keep it on a server: under
   * React Native the provider throws when one is given. Without a key (or with one that is not printable ASCII without
   * spaces) the provider serves no route.
   */
  apiKey?: OneInchApiKey;
  /** Override the API origin (`{baseUrl}/swap/v6.1/{chainId}/swap`). https only (http for localhost): the key is sent to it. */
  baseUrl?: string;
  /** JSON-RPC endpoints per chain id: required for execution (simulation before signing) and receipts. */
  rpcUrls?: Readonly<Record<number, readonly string[]>>;
  /** Chains to quote on (default: every chain in `ONEINCH_CHAINS`). */
  enabledChains?: readonly number[];
  defaultSlippageBps?: number;
  quoteTtlMs?: number;
  timeoutMs?: number;
  /** Leave PMM (private market maker) liquidity out of routes: short-lived quotes (default true). */
  excludePMMs?: boolean;
  /** 1inch liquidity-source ids to leave out of routes (`excludedProtocols`). */
  excludedProtocols?: readonly string[];
}

const uint = (v: unknown): bigint | null => (typeof v === "string" && /^\d{1,78}$/.test(v) ? BigInt(v) : typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null);
const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const same = (a: unknown, b: string): boolean => isAddr(a) && a.toLowerCase() === b.toLowerCase();
const sameText = (a: string, b: string): boolean => a.length === b.length && a.toLowerCase() === b.toLowerCase();
const sameAmount = (a: string, b: string): boolean => /^\d{1,80}$/.test(a) && /^\d{1,80}$/.test(b) && BigInt(a) === BigInt(b);
const apiToken = (t: string): string => (t === ZERO ? ONEINCH_NATIVE : t);
/** An API text as it may appear in a refusal: one line, at most 120 characters. */
const short = (s: unknown): string => String(s ?? "").replace(/\s+/g, " ").slice(0, 120);

/**
 * A fresh intent id per quote, `oneinch:<chainId>:<nonce>`: a stub behind a backend remembers each request by its id, so
 * a later quote on the same chain (a route list refreshing) must not replace the request a swap in flight is checked against.
 */
function mintOneInchIntentId(chainId: number): string {
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(8));
  return `${ONEINCH_PROVIDER}:${chainId}:${Array.from(nonce, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * A quote's `gasEstimate`: the API's `tx.gas` as canonical digits. Undefined when it states none, zero, or a figure past
 * ten digits: no figure is made up. Execution never reads it (the account estimates the exact call).
 */
export function oneInchGasEstimate(gas: unknown): string | undefined {
  const g = uint(gas);
  return g !== null && g > 0n && g < 10_000_000_000n ? g.toString() : undefined;
}

const ERC20_READS = parseAbi(["function balanceOf(address) view returns (uint256)", "function allowance(address, address) view returns (uint256)", "function approve(address, uint256) returns (bool)"]);

/** The revert data an RPC error carries, at most 4 KB of it. */
function revertData(e: unknown): Hex | null {
  const err = e as {data?: unknown};
  const nested = err.data && typeof err.data === "object" ? (err.data as {data?: unknown}).data : undefined;
  for (const v of [err.data, nested]) if (typeof v === "string" && /^0x(?:[0-9a-fA-F]{2}){4,4096}$/.test(v)) return v as Hex;
  return null;
}

/** Whether a revert is the router's minimum check (`ReturnAmountIsNotEnough`). */
function isMinimumRevert(e: unknown): boolean {
  const data = revertData(e);
  if (data && data.slice(0, 10).toLowerCase() === ONEINCH_RETURN_NOT_ENOUGH) return true;
  return e instanceof Error && /ReturnAmountIsNotEnough|return amount is not enough/i.test(e.message);
}

/** `Error(string)` from revert data, a named router error, or the node's text. */
function revertString(e: unknown): string | null {
  if (isMinimumRevert(e)) return "ReturnAmountIsNotEnough";
  const data = revertData(e);
  if (data) {
    try {
      // viem knows Error(string) and Panic(uint256) without an ABI.
      const r = decodeErrorResult({abi: [], data});
      if (r.errorName === "Error" && typeof r.args?.[0] === "string") return r.args[0].slice(0, 200);
    } catch {
      return `custom error ${data.slice(0, 10)}`;
    }
  }
  const m = e instanceof Error ? /execution reverted:?\s*([^\n]{1,160})/.exec(e.message) : null;
  return m ? m[1]! : null;
}

/** 1inch's own fee on a quote: base units of the input token and the percent it was taken at. */
export interface OneInchFee {
  amount: bigint;
  /** As the API states it, e.g. "0.30". */
  percent: string;
}

/**
 * The fee 1inch takes on a swap, read from `GET /quote` (`/swap` does not state it): `feeAmount` of `feeToken` at
 * `feePercent`. Taken from the input inside the swap, so the quoted output is already net of it. Strict on purpose — a
 * quote whose fee cannot be read is refused, never shown as free: the fee token must be the input token (1inch's native
 * sentinel for the native coin), the percent at most 3, and the amount exactly `floor(amount × percent / 100)` (one
 * unit either way for rounding; every live answer on the five chains pinned then matched to the unit, 2026-12-03). The reason
 * otherwise.
 */
export function oneInchFee(body: Record<string, unknown> | null, tokenIn: string, amountIn: bigint): OneInchFee | string {
  if (!body) return "the fee quote is malformed";
  const amount = uint(body.feeAmount);
  const percent = body.feePercent;
  if (amount === null || typeof percent !== "string" || !isAddr(body.feeToken)) return "the fee quote does not say what 1inch charges";
  if (!same(body.feeToken, apiToken(tokenIn))) return "1inch states its fee in another token than the input";
  const micro = feeMicro(percent);
  if (typeof micro === "string") return micro;
  const expected = (amountIn * micro) / 100_000_000n;
  const diff = amount > expected ? amount - expected : expected - amount;
  if (diff > 1n || amount > amountIn) return `1inch's fee amount ${amount} does not match ${percent}% of ${amountIn}`;
  return {amount, percent};
}

/** A fee percent as the API states it ("0.30"), × 10^6 as an integer (so the checks stay in bigint); the reason otherwise. */
function feeMicro(percent: string): bigint | string {
  const m = /^(\d{1,2})(?:\.(\d{1,6}))?$/.exec(percent);
  if (!m) return "the fee percent cannot be read";
  const micro = BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"));
  return micro > 3_000_000n ? `1inch states a fee of ${percent}%, above 3%` : micro;
}

/** How long a pair's fee percent read from `/quote` serves dry quotes (it changes rarely; an execution reads it afresh). */
const FEE_CACHE_MS = 10 * 60_000;

export function oneInchProvider(config: OneInchProviderConfig = {}): CrossChainProvider {
  if (config.apiKey !== undefined && onReactNative()) {
    throw new Error("1inch: the 1inch API key belongs on a server — in a React Native app it would ship in the bundle, and React Native's fetch follows redirects with the key attached. Run oneInchProvider({apiKey}) on your backend (createSwap2Handler) and remoteProvider({name: \"oneinch\", baseUrl, ...oneInchPins}) in the app.");
  }
  const origin = apiOrigin(config.baseUrl, "1inch");
  const slippageDefault = config.defaultSlippageBps ?? DEFAULT_SLIPPAGE_BPS;
  const ttl = config.quoteTtlMs ?? DEFAULT_TTL_MS;
  const timeoutMs = config.timeoutMs ?? 10_000;
  const enabledChains = config.enabledChains ? new Set(config.enabledChains) : null;
  const dryCache = new Map<string, {at: number; value: Promise<SwapResult>}>();
  const feeCache = new Map<string, {at: number; percent: string}>();

  const chainIdOf = (caip2: string): number | null => {
    if (!isEvm(caip2)) return null;
    const id = evmRef(caip2);
    return oneInchChain(id) && (!enabledChains || enabledChains.has(id)) ? id : null;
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
    throw withReason(new Error(`1inch: no RPC answered on chain ${chainId} (${lastErr instanceof Error ? lastErr.message : String(lastErr ?? "none configured")})`), refusalOf(lastErr) ?? "upstream_unavailable");
  }

  type Refusal = {ok: false; why: string; info?: Swap2RefusalReason | Swap2RefusalInfo};
  type SwapResult = {ok: true; dstAmount: bigint; tx: {to: string; data: string; value: bigint; gas: unknown}; fee: OneInchFee} | Refusal;

  /** One `GET {origin}/swap/v6.1/{chainId}/{action}`: the key, no redirects, HTTP failures classified. */
  async function apiGet(chainId: number, action: "swap" | "quote", query: URLSearchParams, signal?: AbortSignal): Promise<{ok: true; body: Record<string, unknown> | null} | Refusal> {
    const key = readKey(config.apiKey);
    if (!key) return {ok: false, why: "no API key configured", info: "policy_refused"};
    if (config.excludePMMs ?? true) query.set("excludePMMs", "true");
    if (config.excludedProtocols?.length) query.set("excludedProtocols", config.excludedProtocols.join(","));
    let res: Response;
    try {
      res = await fetch(`${origin}/swap/v6.1/${chainId}/${action}?${query}`, {method: "GET", redirect: "error", headers: {authorization: `Bearer ${key}`, accept: "application/json"}, signal: signal ?? timeoutSignal(timeoutMs)});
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
    // 1inch names the wait in X-RateLimit-Retry-After (its API FAQ); a plain Retry-After is read too.
    if (res.status === 429) return {ok: false, why: "rate limited (HTTP 429)", info: httpRefusal(429, res.headers?.get?.("x-ratelimit-retry-after") ?? res.headers?.get?.("retry-after")) ?? "rate_limited"};
    if (res.status === 401 || res.status === 403) return {ok: false, why: `API key rejected (HTTP ${res.status})`, info: httpRefusal(res.status) ?? "policy_refused"};
    if (!res.ok) {
      const text = short(body?.description ?? body?.error ?? body?.message ?? "");
      const reason: Swap2RefusalReason | undefined = res.status >= 500 ? "upstream_unavailable" : /liquidity/i.test(text) ? "insufficient_liquidity" : /not supported|unsupported|invalid token/i.test(text) ? "unsupported_pair" : undefined;
      return {ok: false, why: `${action === "quote" ? "fee quote: " : ""}HTTP ${res.status}${text ? `: ${text}` : ""}`, ...(reason ? {info: reason} : {})};
    }
    return {ok: true, body};
  }

  /**
   * The request's quote and its 1inch fee: `GET /swap` (the transaction) and `GET /quote` (the fee, which `/swap` does
   * not state) in parallel, with the same tokens, amount and liquidity filters.
   */
  async function swapCall(chainId: number, q: {tokenIn: string; tokenOut: string; amountIn: bigint; from: string; receiver: string; bps: number}, fresh: boolean, signal?: AbortSignal): Promise<SwapResult> {
    const swapQuery = new URLSearchParams({
      src: apiToken(q.tokenIn), dst: apiToken(q.tokenOut), amount: q.amountIn.toString(),
      from: q.from, origin: q.from, receiver: q.receiver,
      // Percent, as the API takes it: 50 bps → "0.5".
      slippage: (q.bps / 100).toString(),
      disableEstimate: "true", allowPartialFill: "false",
    });
    const quoteQuery = new URLSearchParams({src: apiToken(q.tokenIn), dst: apiToken(q.tokenOut), amount: q.amountIn.toString()});
    // A dry quote takes the pair's fee percent from a recent /quote (one API call instead of two); an execution quote
    // always reads it afresh.
    const feeKey = `${chainId}|${q.tokenIn}|${q.tokenOut}`.toLowerCase();
    const cached = fresh ? undefined : feeCache.get(feeKey);
    const known = cached && Date.now() - cached.at < FEE_CACHE_MS ? cached.percent : undefined;
    const [swapped, quoted] = await Promise.all([apiGet(chainId, "swap", swapQuery, signal), known === undefined ? apiGet(chainId, "quote", quoteQuery, signal) : null]);
    if (!swapped.ok) return swapped;
    let fee: OneInchFee | string;
    if (quoted === null) {
      const micro = feeMicro(known!);
      fee = typeof micro === "string" ? micro : {amount: (q.amountIn * micro) / 100_000_000n, percent: known!};
    } else {
      if (!quoted.ok) return quoted;
      fee = oneInchFee(quoted.body, q.tokenIn, q.amountIn);
      if (typeof fee !== "string") {
        feeCache.set(feeKey, {at: Date.now(), percent: fee.percent});
        if (feeCache.size > 256) for (const [k, v] of feeCache) if (Date.now() - v.at >= FEE_CACHE_MS) feeCache.delete(k);
      }
    }
    if (typeof fee === "string") return {ok: false, why: fee, info: "upstream_unavailable"};
    const body = swapped.body;
    const tx = body?.tx as Record<string, unknown> | undefined;
    const dstAmount = uint(body?.dstAmount);
    if (!tx || typeof tx !== "object" || typeof tx.data !== "string" || typeof tx.to !== "string") return {ok: false, why: "malformed API response (no transaction)", info: "upstream_unavailable"};
    if (tx.from !== undefined && !same(tx.from, q.from)) return {ok: false, why: "the transaction is built for another sender", info: "policy_refused"};
    const value = uint(tx.value ?? "0");
    if (value === null) return {ok: false, why: "malformed API response (value)", info: "upstream_unavailable"};
    if (dstAmount === null || dstAmount <= 0n) return {ok: false, why: "the route pays nothing", info: "no_route"};
    return {ok: true, dstAmount, tx: {to: tx.to, data: tx.data, value, gas: tx.gas}, fee};
  }

  /** Why the swap reverts for `sender` now: the price (the router's minimum check), the wallet's input, or the revert as it is. */
  async function revertReason(chainId: number, sender: string, input: {token: string; amount: bigint}, e: unknown): Promise<Error> {
    if (isMinimumRevert(e)) return refusal("price_check_failed", "1inch: the price moved past your minimum. Nothing was sent; refresh the quote.");
    const lack = await inputShortfall(chainId, sender, input).catch(() => null);
    if (lack) return refusal("simulation_failed", lack);
    return refusal("simulation_failed", `1inch: the swap would revert now (${short(revertString(e) ?? (e instanceof Error ? e.message : "revert"))}). Nothing was sent; refresh the quote.`);
  }

  /** Why the wallet cannot pay the input now (balance, or an approval not visible yet); `input.token` "native" or an address. */
  async function inputShortfall(chainId: number, sender: string, input: {token: string; amount: bigint}): Promise<string | null> {
    const desc = {srcToken: input.token === "native" ? ONEINCH_NATIVE : input.token, amount: input.amount};
    const word = (v: unknown): bigint | null => (typeof v === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(v) ? BigInt(v) : null);
    if (same(desc.srcToken, ONEINCH_NATIVE)) {
      const balance = word(await rpc(chainId, "eth_getBalance", [sender, "latest"]));
      return balance !== null && balance < desc.amount ? `1inch: the wallet's balance is below the amount (${balance} < ${desc.amount}). Nothing was sent.` : null;
    }
    const read = (data: Hex) => rpc(chainId, "eth_call", [{to: desc.srcToken, data}, "latest"]);
    const [balance, allowance] = (await Promise.all([
      read(encodeFunctionData({abi: ERC20_READS, functionName: "balanceOf", args: [sender as Hex]})),
      read(encodeFunctionData({abi: ERC20_READS, functionName: "allowance", args: [sender as Hex, oneInchRouter(chainId)! as Hex]})),
    ])).map(word);
    if (balance != null && balance < desc.amount) return `1inch: the wallet's balance is below the amount (${balance} < ${desc.amount}). Nothing was sent.`;
    if (allowance != null && allowance < desc.amount) return "1inch: the token approval is not visible on-chain yet. Nothing was sent; try again in a moment.";
    return null;
  }

  function refuseRevert(e: unknown): {why: string; reason: Swap2RefusalReason} {
    const why = revertString(e);
    return {why: `the route does not execute on-chain right now${why ? ` (${short(why)})` : ""}`, reason: isMinimumRevert(e) ? "price_check_failed" : "simulation_failed"};
  }

  /**
   * A token sale is checked before the user pays for an approval: with the allowance already in place the exact call
   * runs against the latest block; without it the approval and the swap run as one simulated block (eth_simulateV1),
   * so a route that reverts never asks for an approval. A wallet without the input, or an RPC that cannot simulate a
   * block, skips the check (`simulated: "none"`) — preflightDeposit still simulates before signing.
   */
  async function tokenSwapCheck(chainId: number, sender: string, token: string, amount: bigint, data: Hex): Promise<{refusal: {why: string; reason: Swap2RefusalReason} | null; simulated: string}> {
    const router = oneInchRouter(chainId)! as Hex;
    const word = (v: unknown): bigint | null => (typeof v === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(v) ? BigInt(v) : null);
    const read = (call: Hex) => rpc(chainId, "eth_call", [{to: token, data: call}, "latest"]);
    const [balance, allowance] = (await Promise.all([
      read(encodeFunctionData({abi: ERC20_READS, functionName: "balanceOf", args: [sender as Hex]})),
      read(encodeFunctionData({abi: ERC20_READS, functionName: "allowance", args: [sender as Hex, router]})),
    ])).map(word);
    if (balance == null || allowance == null) return {refusal: null, simulated: "none"};
    if (balance < amount) return {refusal: null, simulated: "none"};
    if (allowance >= amount) {
      try {
        await rpc(chainId, "eth_call", [{from: sender, to: router, data, value: "0x0"}, "latest"]);
        return {refusal: null, simulated: "swap"};
      } catch (e) {
        if ((e as {rpc?: boolean}).rpc) return {refusal: refuseRevert(e), simulated: "swap"};
        throw e;
      }
    }
    const approve = (n: bigint) => ({from: sender, to: token, data: encodeFunctionData({abi: ERC20_READS, functionName: "approve", args: [router, n]})});
    // A token that refuses to change a non-zero allowance (USDT) is reset first, as the wallet's own approval does.
    const calls = [...(allowance > 0n ? [approve(0n)] : []), approve(amount), {from: sender, to: router, data, value: "0x0"}];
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
    const err = Object.assign(new Error(typeof swap.error?.message === "string" ? swap.error.message : ""), {data: swap.error?.data ?? swap.returnData});
    return {refusal: refuseRevert(err), simulated: "approve+swap"};
  }

  return {
    name: ONEINCH_PROVIDER,
    describeActivity: describeOneInchActivity,
    supportsSameChain: true,
    // The account's own estimate of the exact call, never the API's gas model.
    ownGasEstimate: true,
    // The router is also the Limit Order Protocol: no allowance may outlive the swap.
    exactAllowanceOnly: oneInchExactAllowanceOnly,
    enabled: () => (config.enabled ?? true) && readKey(config.apiKey) !== undefined,
    supportsChain: (caip2: string) => chainIdOf(caip2) !== null,
    supportsChainPair: (from: string, to: string) => from === to && chainIdOf(from) !== null,
    supportsRoute: (from: Asset, to: Asset) => {
      if (from.chain !== to.chain) return false;
      const id = chainIdOf(from.chain);
      if (id === null) return false;
      // Native ↔ wrapped is a wrap (the Wrap provider's): no request is spent on it.
      const wrapped = Object.prototype.hasOwnProperty.call(WRAPPED_NATIVE, id) ? WRAPPED_NATIVE[id]!.address : null;
      const isNative = (t: string) => /^0x0+$/.test(t) || same(t, ONEINCH_NATIVE) || t === ccAssetByToken(from.chain, ZERO)?.symbol;
      const isWrapped = (t: string) => !!wrapped && (same(t, wrapped) || t === WRAPPED_NATIVE[id]!.symbol);
      return !((isNative(from.token) && isWrapped(to.token)) || (isWrapped(from.token) && isNative(to.token)));
    },

    async getQuote(params: QuoteParams, signal?: AbortSignal): Promise<Quote | null> {
      const refuse = (why: string, info?: Swap2RefusalReason | Swap2RefusalInfo): null => {
        params.onRefusal?.(`1inch: ${why}`, typeof info === "string" ? {reason: info} : info);
        return null;
      };
      if (params.flex) return refuse("amount-flexible deposits are not supported", "unsupported_pair");
      if (params.sourceChain !== params.destChain) return refuse("same-chain swaps only", "unsupported_pair");
      const chainId = chainIdOf(params.sourceChain);
      if (chainId === null) return refuse(`1inch is not enabled for ${params.sourceChain}`, "unsupported_pair");
      const chain = oneInchChain(chainId)!;
      const src = sourceAssetOf(params);
      if (!src) return refuse(`unknown source token ${params.sourceToken}`, "unsupported_pair");
      const tokenIn = src.contract ? getAddress(src.contract) : ZERO;
      const nativeOut = /^0x0+$/.test(params.destToken) || same(params.destToken, ONEINCH_NATIVE);
      if (!nativeOut && !isAddr(params.destToken)) return refuse("destination token must be an EVM address", "unsupported_pair");
      const tokenOut = nativeOut ? ZERO : getAddress(params.destToken);
      // Refused before any request: a useless call spends the key's quota.
      if (tokenIn === tokenOut) return refuse("same token in and out", "unsupported_pair");
      if ((tokenIn === ZERO || tokenOut === ZERO) && !oneInchNativeSwaps(chainId)) return refuse(`the native coin on ${chain.name} is not a catalog asset here; swap its ERC-20 instead`, "unsupported_pair");
      let amountIn: bigint;
      try {
        amountIn = BigInt(params.amountIn);
      } catch {
        return refuse("amount is not an integer");
      }
      if (amountIn <= 0n) return refuse("amount must be positive");
      const bps = params.slippageBps ?? slippageDefault;
      if (!Number.isInteger(bps) || bps <= 0 || bps >= MAX_SLIPPAGE_BPS) return refuse("invalid slippage (this module accepts under 20%)", "price_check_failed");
      let floor = 0n;
      if (params.minAmountOut !== undefined) {
        const f = uint(params.minAmountOut);
        if (f === null) return refuse("minimum output is not an integer");
        floor = f;
      }
      if (!isAddr(params.destAddress)) return refuse("recipient must be an EVM address", "recipient_mismatch");
      const dry = params.dry !== false;
      if (!dry && !config.rpcUrls?.[chainId]?.length) return refuse(`no RPC configured for ${chain.name}: a 1inch swap is simulated before it is signed`, "upstream_unavailable");
      if (!readKey(config.apiKey)) return refuse("no API key configured (1inch needs one; keep it on a server)", "policy_refused");

      const receiver = getAddress(params.destAddress);
      // The account that sends: the engine's on an execution quote; on a dry quote the refund address or the recipient.
      const signer = isAddr(params.sender) ? params.sender : isAddr(params.refundAddress) ? params.refundAddress : params.destAddress;
      const sender = getAddress(signer);
      const ask = () => swapCall(chainId, {tokenIn, tokenOut, amountIn, from: sender, receiver, bps}, !dry, signal);

      // Dry quotes for the same request share one answer for a few seconds; an execution quote always asks afresh.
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

      const least = oneInchMinimumFloor(r.dstAmount, bps);
      if (least <= 0n) return refuse("the output is too small to carry a minimum", "amount_too_small");
      let decoded;
      try {
        decoded = checkOneInchTransaction(r.tx, {chainId, tokenIn, tokenOut, amountIn, sender, receiver, minAmountOut: least > floor ? least : floor});
      } catch (e) {
        return refuse(e instanceof Error ? e.message.replace(/^1inch: /, "") : String(e), refusalOf(e));
      }
      if (decoded.minReturnAmount > r.dstAmount) return refuse("the minimum is above the quoted output", "price_check_failed");
      // An unoswap route names no output token and the router trusts its pools: every pool is proven a genuine pool of
      // a pinned factory, chained from the input to the output, before the quote is shown (dry quotes too).
      let poolNames: string | undefined;
      if (decoded.kind === "unoswap") {
        const urls = config.rpcUrls?.[chainId] ?? [];
        if (!urls.length) return refuse(`no RPC configured for ${chain.name}: an ${decoded.entry.name}() route's pools are verified on-chain`, "upstream_unavailable");
        try {
          const pools = await verifyOneInchPools(oneInchEthCall(urls), chainId, decoded, tokenIn, tokenOut);
          poolNames = pools.map((p) => `${p.factoryName} ${p.pool}`).join(", ");
        } catch (e) {
          return refuse(e instanceof Error ? e.message.replace(/^1inch: /, "") : String(e), refusalOf(e) ?? "upstream_unavailable");
        }
      }

      // The API's own gas figure, for comparing routes; execution still sends the account's own estimate.
      const gasEstimate = oneInchGasEstimate(r.tx.gas);
      const base = {
        provider: ONEINCH_PROVIDER,
        intentId: mintOneInchIntentId(chainId),
        depositAddress: "",
        depositMemo: null,
        sourceAmount: amountIn.toString(),
        destAmount: r.dstAmount.toString(),
        minDestAmount: decoded.minReturnAmount.toString(),
        // Like 0x: the fee is itemized (and held to the app's maxProtocolFeeBps by the engine), already out of the
        // quoted output, so the routes compare on their output and feeUsd stays 0.
        feeUsd: 0,
        fees: r.fee.amount > 0n
          ? [{type: "protocol" as const, amount: r.fee.amount.toString(), token: tokenIn === ZERO ? "native" : tokenIn, included: true, description: `1inch fee (${r.fee.percent}%, taken from the input inside the swap, already out of the quoted output)`}]
          : [],
        ...(gasEstimate !== undefined ? {gasEstimate, gasEstimateSource: "venue" as const} : {}),
        etaSeconds: 15,
        reliability: 0.95,
        validUntilMs: Date.now() + ttl,
      } satisfies Partial<Quote>;
      const providerData: Record<string, string> = {
        dstAmount: r.dstAmount.toString(), minOut: decoded.minReturnAmount.toString(), sender, feePercent: r.fee.percent,
        inputToken: tokenIn === ZERO ? "native" : tokenIn,
        ...(decoded.kind === "swap" ? {entry: "swap", executor: decoded.executor} : {entry: decoded.entry.name, pools: poolNames!}),
      };
      const router = chain.router;
      const txRequest = {
        to: router,
        data: r.tx.data,
        value: r.tx.value.toString(),
        chainId,
        ...(tokenIn === ZERO ? {} : {approvalAddress: router}),
      };
      if (dry) {
        // The calldata was checked above, but a dry quote carries no transaction: execution always quotes afresh.
        // A token sale approves the router first; the auction's gas estimate reads the spender from here.
        return {...base, providerData: tokenIn === ZERO ? providerData : {...providerData, approvalAddress: router}};
      }

      // Native input needs no allowance: the exact call runs against the latest block now (balance overridden), so a
      // route that would revert never reaches the user. Token input is checked the same way before any approval.
      let simulated = "swap";
      if (tokenIn !== ZERO) {
        try {
          const check = await tokenSwapCheck(chainId, sender, tokenIn, amountIn, r.tx.data as Hex);
          if (check.refusal) return refuse(check.refusal.why, check.refusal.reason);
          simulated = check.simulated;
        } catch (e) {
          return refuse(e instanceof Error ? e.message.replace(/^1inch: /, "") : String(e), refusalOf(e) ?? "upstream_unavailable");
        }
      } else {
        try {
          await rpc(chainId, "eth_call", [{from: sender, to: router, data: r.tx.data, value: `0x${r.tx.value.toString(16)}`}, "latest", {[sender]: {balance: `0x${(r.tx.value + 10n ** 18n).toString(16)}`}}]);
        } catch (e) {
          if ((e as {rpc?: boolean}).rpc) {
            const why = refuseRevert(e);
            return refuse(why.why, why.reason);
          }
          return refuse(e instanceof Error ? e.message.replace(/^1inch: /, "") : String(e), refusalOf(e) ?? "upstream_unavailable");
        }
      }
      return {...base, txRequest, providerData: {...providerData, simulated}};
    },

    /**
     * Simulate the exact quoted transaction from the account at the latest block (approval in place) and refuse when
     * it would revert or when no RPC answers — the API is not trusted, so an unsimulated swap is not sent.
     * Only the quote's own transaction is simulated, never a caller's.
     */
    async preflightDeposit(quote: Quote, tx: UnsignedTx): Promise<void> {
      const chainId = Number(quote.intentId.split(":")[1]);
      const sender = quote.providerData?.sender;
      const quoted = quote.txRequest;
      if (!oneInchChain(chainId) || !isAddr(sender) || quote.providerData?.simulated === undefined) {
        throw refusal("policy_refused", "1inch: the quote is not an execution quote. Nothing was sent; refresh the quote.");
      }
      if (!quoted?.to || !quoted.data || !sameText(quoted.to, oneInchRouter(chainId)!) || !sameText(tx.to, quoted.to) || !sameText(tx.data ?? "", quoted.data) || !sameAmount(tx.value || "0", quoted.value ?? "0")) {
        throw refusal("policy_refused", "1inch: the transaction is not the quoted swap. Nothing was sent; refresh the quote.");
      }
      try {
        await rpc(chainId, "eth_call", [{from: sender, to: quoted.to, data: quoted.data, value: `0x${BigInt(quoted.value ?? "0").toString(16)}`}, "latest"]);
      } catch (e) {
        const amount = uint(quote.sourceAmount);
        const token = quote.providerData?.inputToken;
        if ((e as {rpc?: boolean}).rpc) {
          if (amount === null || (token !== "native" && !isAddr(token))) throw refusal("simulation_failed", `1inch: the swap would revert now (${short(revertString(e) ?? "revert")}). Nothing was sent; refresh the quote.`);
          throw await revertReason(chainId, sender, {token, amount}, e);
        }
        throw withReason(new Error("1inch: the swap cannot be simulated (no RPC answered). Nothing was sent; try again."), refusalOf(e) ?? "upstream_unavailable");
      }
    },

    async buildDeposit(quote: Quote): Promise<UnsignedTx> {
      const tx = quote.txRequest;
      if (!tx?.to || !tx.data || quote.providerData?.simulated === undefined) throw refusal("policy_refused", "swap2: 1inch quote is not an execution quote (a dry quote cannot be executed)");
      return {chain: "", to: tx.to, value: tx.value ?? "0", data: tx.data, ...(tx.chainId !== undefined ? {chainId: tx.chainId} : {}), ...(tx.approvalAddress ? {approvalAddress: tx.approvalAddress} : {})};
    },

    async trackIntent(ref: IntentRef): Promise<IntentStatus> {
      if (!ref.sourceTxHash) return {state: "pending"};
      const chainId = Number(ref.intentId.split(":")[1]);
      if (!oneInchChain(chainId) || !config.rpcUrls?.[chainId]?.length) return {state: "pending"};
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
