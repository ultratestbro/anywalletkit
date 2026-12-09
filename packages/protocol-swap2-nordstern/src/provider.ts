import {getAddress} from "viem";
import {evmRef, isEvm, timeoutSignal, sourceAssetOf} from "@anywalletkit/protocol-swap2-core/util";
import {validVenueGas} from "@anywalletkit/protocol-swap2-core/validate";
import {httpRefusal, refusalOf, type Swap2RefusalInfo} from "@anywalletkit/protocol-swap2-core/errors";
import type {Asset, CrossChainProvider, IntentRef, IntentStatus, Quote, QuoteParams, UnsignedTx} from "@anywalletkit/protocol-swap2-core/types";
import {ccAssetByToken} from "@anywalletkit/swap2-assets";
import {WRAPPED_NATIVE} from "@anywalletkit/protocol-swap2-wrap/provider";
import {describeNordsternActivity} from "./activity.js";
import {NordsternRevert, nordsternOnChain, revertString, short, type NordsternRpcUrls} from "./chain.js";
import {NORDSTERN_NATIVE, NORDSTERN_TRADE_TOPIC, nordsternChain} from "./pins.js";
import {NordsternRefusal, fail} from "./refusal.js";
import {NORDSTERN_DEFAULT_SLIPPAGE_BPS, NORDSTERN_MAX_SLIPPAGE_BPS, checkNordsternTransaction, decodeNordsternHeader, nordsternExactAllowanceOnly, nordsternMinimum, nordsternNativeSwaps, nordsternSlippageParam, nordsternToken} from "./router.js";

/**
 * Nordstern (nordstern.finance) as a same-chain swap2 provider: exact-input swaps on the chains in `NORDSTERN_CHAINS`,
 * routed by Nordstern's API and settled through its router.
 *
 * One `GET /aggregator/{chainId}` answers a route and a ready transaction. A dry quote reads the amounts only. An
 * execution quote (the engine's, with `dry: false`) takes the transaction and trusts none of it: the packed header is
 * decoded and held to the request (`checkNordsternTransaction`), the router's code hash and the executor's code are
 * read on-chain, and the swap is simulated from the account. Before the transaction is signed all of it runs again at
 * the latest block; with no RPC answering, the swap is refused.
 *
 * Keyless. No integrator fee is ever asked for, and an answer that carries one is refused. Nordstern keeps any output
 * above the quote (positive slippage). See the README for what this module cannot check.
 */

const ZERO = "0x0000000000000000000000000000000000000000";
const PUBLIC_BASE_URL = "https://api.nordstern.finance";
/** How long a quote stays executable for the engine: the user's review fits, an approval mined meanwhile gets one re-quote. */
const DEFAULT_TTL_MS = 30_000;
/** A dry quote is reused this long for the same request, so a route list that refreshes does not ask twice. */
const DRY_CACHE_MS = 5_000;
/** Prices a dry quote that names no recipient (the API requires one). Never part of a transaction: a dry quote carries none. */
const EVM_PLACEHOLDER = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";

export interface NordsternProviderConfig {
  /** Off unless `true`: the module has not been run with funds yet. */
  enabled?: boolean;
  /**
   * Sent as the `Referer` header of every API request when set: Nordstern attributes traffic by it and limits callers
   * without one more tightly. There is no default — the module never names an app on its own. An http(s) URL. A
   * browser page cannot set this header; its own origin is sent instead.
   */
  referer?: string;
  /** Override the API base (`{baseUrl}/aggregator/{chainId}`): your own proxy. */
  baseUrl?: string;
  /** JSON-RPC endpoints per chain id: required for execution (code hash, simulation) and receipts. */
  rpcUrls?: NordsternRpcUrls;
  /** Chains to quote on (default: every chain in `NORDSTERN_CHAINS`). */
  enabledChains?: readonly number[];
  /** Slippage when the request names none, in bps (default 50; 0 to 5000). */
  defaultSlippageBps?: number;
  quoteTtlMs?: number;
  timeoutMs?: number;
}

const uint = (v: unknown): bigint | null => (typeof v === "string" && /^\d{1,78}$/.test(v) ? BigInt(v) : null);
const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const same = (a: unknown, b: string): boolean => isAddr(a) && a.toLowerCase() === b.toLowerCase();
const sameText = (a: string, b: string): boolean => a.length === b.length && a.toLowerCase() === b.toLowerCase();
const sameAmount = (a: string, b: string): boolean => /^\d{1,80}$/.test(a) && /^\d{1,80}$/.test(b) && BigInt(a) === BigInt(b);
const validSlippage = (bps: unknown): bps is number => typeof bps === "number" && Number.isInteger(bps) && bps >= 0 && bps <= NORDSTERN_MAX_SLIPPAGE_BPS;

/** What the module keeps of a 200 answer of `GET /aggregator/{chainId}`. */
export interface NordsternAnswer {
  toAmount: bigint;
  minToAmount: bigint;
  /** The API's own gas figure for the call, as it states it; undefined when it states none. */
  gasEstimate?: string;
  /** The block the API simulated the route at; undefined when it names none (a wrap carries none). */
  simulationBlock?: number;
  /** The pool types of the route (`uniswap_v3`, `metric_pmm_v2`…), at most six. Information only. */
  sources: string[];
  tx: {to: string; data: string; value: bigint};
}

/**
 * Reads a 200 answer and holds it to the request: it must echo the request's tokens and amount, carry no fee field of
 * any kind (the module asks for no fee), name a positive output and a minimum at or under it, and a transaction with
 * hex calldata. The calldata itself is {@link checkNordsternTransaction}'s.
 * @throws {@link NordsternRefusal}
 */
export function readNordsternAnswer(body: unknown, want: {tokenIn: string; tokenOut: string; amountIn: bigint}): NordsternAnswer {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw fail("response-shape", "the API answered in another shape than a quote", "upstream_unavailable");
  const b = body as Record<string, unknown>;
  // `convenienceFee`, `convenienceFeeAmount`, `convenienceFeeRecipient` — or any field of a fee the API adds later.
  const fee = Object.keys(b).find((k) => /fee/i.test(k));
  if (fee !== undefined) throw fail("fee-field", "the answer carries a fee field — this module asks for no fee and accepts none", "policy_refused");
  if (!same(b.src, nordsternToken(want.tokenIn))) throw fail("echo-src", "the answer is for another input token than requested", "policy_refused");
  if (!same(b.dst, nordsternToken(want.tokenOut))) throw fail("echo-dst", "the answer is for another output token than requested", "policy_refused");
  if (uint(b.fromAmount) !== want.amountIn) throw fail("echo-amount", "the answer prices another amount than requested", "price_check_failed");
  const toAmount = uint(b.toAmount), minToAmount = uint(b.minToAmount);
  if (toAmount === null || minToAmount === null) throw fail("response-shape", "the answer's amounts are not integers", "upstream_unavailable");
  if (toAmount <= 0n || minToAmount > toAmount) throw fail("response-amounts", "the answer names no output, or a minimum above it", "price_check_failed");
  const tx = b.tx as {to?: unknown; data?: unknown; value?: unknown} | null | undefined;
  const value = tx && typeof tx === "object" ? uint(tx.value) : null;
  if (!tx || typeof tx !== "object" || typeof tx.to !== "string" || typeof tx.data !== "string" || value === null) throw fail("response-shape", "the answer carries no transaction", "upstream_unavailable");
  const gas = uint(b.gasEstimate);
  const block = b.simulationBlock;
  const hops = Array.isArray(b.swaps) ? b.swaps.flatMap((s) => (s && typeof s === "object" && Array.isArray((s as {route?: unknown}).route) ? (s as {route: unknown[]}).route : [])) : [];
  const sources = [...new Set(hops.map((h) => (h && typeof h === "object" ? (h as {type?: unknown}).type : undefined)).filter((t): t is string => typeof t === "string" && /^[\w.-]{1,40}$/.test(t)))].slice(0, 6);
  return {
    toAmount,
    minToAmount,
    ...(gas !== null && gas > 0n && gas < 10_000_000_000n ? {gasEstimate: gas.toString()} : {}),
    ...(typeof block === "number" && Number.isSafeInteger(block) && block > 0 ? {simulationBlock: block} : {}),
    sources,
    tx: {to: tx.to, data: tx.data, value},
  };
}

/** A fresh intent id per quote, `nordstern:<chainId>:<nonce>`: a stub behind a backend remembers each request by its id. */
function mintIntentId(chainId: number): string {
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(8));
  return `nordstern:${chainId}:${Array.from(nonce, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}
const chainOfIntent = (intentId: unknown): number => (typeof intentId === "string" && /^nordstern:[0-9]{1,12}:[0-9a-f]{16}$/.test(intentId) ? Number(intentId.split(":")[1]) : NaN);

/** A revert of the simulated swap as a refusal: the router's own minimum check, or the revert as it is. */
function revertRefusal(e: NordsternRevert): NordsternRefusal {
  const text = revertString(e);
  if (text && /insufficient output/i.test(text)) return fail("simulation-minimum", "the swap pays less than its minimum on-chain right now; refresh the quote", "price_check_failed");
  return fail("simulation-reverted", `the swap does not execute on-chain right now${text ? ` (${short(text)})` : ""}`, "simulation_failed");
}

export function nordsternProvider(config: NordsternProviderConfig = {}): CrossChainProvider {
  const referer = config.referer;
  if (referer !== undefined && (typeof referer !== "string" || !/^https?:\/\/[\x21-\x7e]{1,200}$/.test(referer))) throw new TypeError("nordstern: referer must be an http(s) URL");
  const slippageDefault = config.defaultSlippageBps ?? NORDSTERN_DEFAULT_SLIPPAGE_BPS;
  if (!validSlippage(slippageDefault)) throw new TypeError(`nordstern: defaultSlippageBps must be an integer from 0 to ${NORDSTERN_MAX_SLIPPAGE_BPS}`);
  const baseUrl = (config.baseUrl ?? PUBLIC_BASE_URL).replace(/\/+$/, "");
  const ttl = config.quoteTtlMs ?? DEFAULT_TTL_MS;
  const timeoutMs = config.timeoutMs ?? 10_000;
  const enabledChains = config.enabledChains ? new Set(config.enabledChains) : null;
  // Nothing identifies the app unless it set `referer` itself.
  const headers: Record<string, string> = {accept: "application/json", ...(referer !== undefined ? {Referer: referer} : {})};
  const chain = nordsternOnChain(config.rpcUrls);
  const dryCache = new Map<string, {at: number; value: Promise<NordsternAnswer>}>();

  const chainIdOf = (caip2: string): number | null => {
    if (!isEvm(caip2)) return null;
    const id = evmRef(caip2);
    return nordsternChain(id) && (!enabledChains || enabledChains.has(id)) ? id : null;
  };

  /** One `GET /aggregator/{chainId}`, read by {@link readNordsternAnswer}. Fee parameters are never sent. */
  async function ask(chainId: number, tokenIn: string, tokenOut: string, amountIn: bigint, recipient: string, bps: number, signal?: AbortSignal): Promise<NordsternAnswer> {
    const q = new URLSearchParams({src: nordsternToken(tokenIn), dst: nordsternToken(tokenOut), amount: amountIn.toString(), recipient, slippage: nordsternSlippageParam(bps)});
    let res: Response;
    try {
      res = await fetch(`${baseUrl}/aggregator/${chainId}?${q}`, {method: "GET", headers, signal: signal ?? timeoutSignal(timeoutMs)});
    } catch (e) {
      const error = new NordsternRefusal("api-unreachable", `API unreachable (${e instanceof Error ? e.name : "error"})`, "upstream_unavailable");
      // A request the caller aborted is not the venue failing: no classification.
      if (signal?.aborted) throw new Error(error.message);
      throw error;
    }
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (res.ok) return readNordsternAnswer(body, {tokenIn, tokenOut, amountIn});
    // The API's own words are data: a short, single line of them goes into the refusal, never the 429 body.
    const text = body && typeof body === "object" && typeof (body as {error?: unknown}).error === "string" ? (body as {error: string}).error.slice(0, 1_000) : "";
    const said = short(text);
    if (res.status === 429) throw fail("api-rate-limited", "rate limited (HTTP 429)", httpRefusal(429, res.headers?.get?.("retry-after")) ?? "rate_limited");
    if (res.status === 404) throw fail("api-chain", "Nordstern does not serve this chain (HTTP 404)", "unsupported_pair");
    if (res.status === 422 && /simulation reverted/i.test(text)) throw fail("api-simulation", `Nordstern's own simulation of the route reverted: ${said}`, "simulation_failed");
    if (res.status === 422 && /no known liquidity for (?:src|dst) token/i.test(text)) throw fail("api-unknown-token", `no route: ${said}`, "unsupported_pair");
    if (res.status === 422 && /capacity|reduce the amount/i.test(text)) throw fail("api-liquidity", `not enough liquidity: ${said}`, "insufficient_liquidity");
    if (res.status === 422) throw fail("api-no-route", `no route${said ? `: ${said}` : " (HTTP 422)"}`, "no_route");
    if (res.status === 400 || res.status === 403) throw fail("api-refused", `the API refused the request (HTTP ${res.status})${said ? `: ${said}` : ""}`, "policy_refused");
    throw fail("api-error", `HTTP ${res.status}${said ? `: ${said}` : ""}`, {reason: "upstream_unavailable", httpStatus: res.status});
  }

  interface Request {
    chainId: number;
    tokenIn: string;
    tokenOut: string;
    amountIn: bigint;
    bps: number;
    floor?: bigint;
  }

  /** The request as the module holds it, or a refusal before any network call. */
  function requestOf(params: QuoteParams): Request {
    if (params.flex) throw fail("request-invalid", "amount-flexible deposits are not supported", "unsupported_pair");
    if (params.sourceChain !== params.destChain) throw fail("request-invalid", "same-chain swaps only", "unsupported_pair");
    const chainId = chainIdOf(params.sourceChain);
    if (chainId === null) throw fail("chain-unpinned", `Nordstern is not enabled for ${String(params.sourceChain).slice(0, 40)}`, "unsupported_pair");
    const pinned = nordsternChain(chainId)!;
    const src = sourceAssetOf(params);
    if (!src) throw fail("request-invalid", `unknown source token ${String(params.sourceToken).slice(0, 64)}`, "unsupported_pair");
    const tokenIn = src.contract ? getAddress(src.contract) : ZERO;
    const nativeOut = /^0x0+$/.test(params.destToken) || same(params.destToken, NORDSTERN_NATIVE);
    if (!nativeOut && !isAddr(params.destToken)) throw fail("request-invalid", "the destination token must be an EVM address", "unsupported_pair");
    const tokenOut = nativeOut ? ZERO : getAddress(params.destToken);
    // Refused before any request: a useless call spends the shared keyless quota.
    if (tokenIn === tokenOut) throw fail("same-token", "same token in and out", "unsupported_pair");
    if ((tokenIn === ZERO || tokenOut === ZERO) && !nordsternNativeSwaps(chainId)) throw fail("native-unsupported", `the native coin on ${pinned.name} is not a catalog asset here; swap its ERC-20 instead`, "unsupported_pair");
    if (isWrap(chainId, tokenIn, tokenOut)) throw fail("wrap", "native ↔ wrapped is a wrap, not a swap (the Wrap provider's)", "unsupported_pair");
    const amountIn = uint(params.amountIn);
    if (amountIn === null || amountIn <= 0n) throw fail("request-invalid", "the amount must be a positive integer", "price_check_failed");
    if (amountIn >= 1n << 128n) throw fail("amount-too-large", "the amount does not fit the router's 128-bit field", "amount_too_large");
    const bps = params.slippageBps ?? slippageDefault;
    if (!validSlippage(bps)) throw fail("slippage-invalid", `invalid slippage (0 to ${NORDSTERN_MAX_SLIPPAGE_BPS} bps)`, "policy_refused");
    if (params.minAmountOut === undefined) return {chainId, tokenIn, tokenOut, amountIn, bps};
    const floor = uint(params.minAmountOut);
    if (floor === null || floor <= 0n) throw fail("floor-invalid", "the minimum output is not a positive integer", "policy_refused");
    return {chainId, tokenIn, tokenOut, amountIn, bps, floor};
  }

  /** Native ↔ wrapped native: a wrap, which the Wrap provider does one to one, without a route or a slippage. */
  function isWrap(chainId: number, tokenIn: string, tokenOut: string): boolean {
    const wrapped = Object.prototype.hasOwnProperty.call(WRAPPED_NATIVE, chainId) ? WRAPPED_NATIVE[chainId]!.address : null;
    return !!wrapped && ((tokenIn === ZERO && same(tokenOut, wrapped)) || (same(tokenIn, wrapped) && tokenOut === ZERO));
  }

  async function quote(params: QuoteParams, signal?: AbortSignal): Promise<Quote> {
    const r = requestOf(params);
    const pinned = nordsternChain(r.chainId)!;
    const dry = params.dry !== false;
    if (!dry && (!isAddr(params.destAddress) || same(params.destAddress, ZERO))) throw fail("recipient-zero", "the recipient must be an EVM address", "recipient_mismatch");
    if (!dry && same(params.destAddress, pinned.router)) throw fail("recipient-is-router", "the recipient is the router itself", "recipient_mismatch");
    if (!dry && !config.rpcUrls?.[r.chainId]?.length) throw fail("no-rpc", `no RPC configured for ${pinned.name}: a Nordstern swap is checked on-chain and simulated before it is signed`, "upstream_unavailable");

    // Dry quotes for the same request share one answer for a few seconds; an execution quote always asks afresh.
    const recipient = isAddr(params.destAddress) && !same(params.destAddress, ZERO) ? getAddress(params.destAddress) : EVM_PLACEHOLDER;
    let a: NordsternAnswer;
    if (dry) {
      const key = `${r.chainId}|${r.tokenIn}|${r.tokenOut}|${r.amountIn}|${r.bps}|${recipient}`;
      const hit = dryCache.get(key);
      if (hit && Date.now() - hit.at < DRY_CACHE_MS) a = await hit.value;
      else {
        const value = ask(r.chainId, r.tokenIn, r.tokenOut, r.amountIn, recipient, r.bps, signal);
        dryCache.set(key, {at: Date.now(), value});
        if (dryCache.size > 64) for (const [k, v] of dryCache) if (Date.now() - v.at >= DRY_CACHE_MS) dryCache.delete(k);
        value.catch(() => dryCache.delete(key));
        a = await value;
      }
    } else a = await ask(r.chainId, r.tokenIn, r.tokenOut, r.amountIn, recipient, r.bps, signal);

    const slippageMinimum = nordsternMinimum(a.toAmount, r.bps);
    if (a.minToAmount <= 0n) throw fail("minimum-zero", "the answer guarantees nothing (minimum 0)", "price_check_failed");
    if (a.minToAmount < slippageMinimum) throw fail("minimum-slippage", `the answer's minimum ${a.minToAmount} allows more slippage than requested (${slippageMinimum})`, "price_check_failed");
    if (r.floor !== undefined && a.minToAmount < r.floor) throw fail("minimum-floor", `floor breach (min=${a.minToAmount} < floor=${r.floor})`, "price_check_failed");

    const base = {
      provider: "nordstern",
      intentId: mintIntentId(r.chainId),
      depositAddress: "",
      depositMemo: null,
      sourceAmount: r.amountIn.toString(),
      destAmount: a.toAmount.toString(),
      minDestAmount: a.minToAmount.toString(),
      feeUsd: 0,
      // The API's own figure for the call, for comparing routes. Execution builds its limit on the account's own
      // estimate, with this figure (`venueGas`) as a floor.
      ...(a.gasEstimate !== undefined ? {gasEstimate: a.gasEstimate, gasEstimateSource: "venue" as const} : {}),
      etaSeconds: 15,
      reliability: 0.95,
      validUntilMs: Date.now() + ttl,
    } satisfies Partial<Quote>;
    const providerData: Record<string, string> = {
      toAmount: a.toAmount.toString(),
      minOut: a.minToAmount.toString(),
      ...(a.simulationBlock !== undefined ? {simulationBlock: String(a.simulationBlock)} : {}),
      ...(a.sources.length ? {sources: a.sources.join(",")} : {}),
    };
    // A token sale approves the router first; the auction's gas estimate reads the spender from here. The pinned
    // router, never an address of the answer.
    if (dry) return {...base, providerData: r.tokenIn === ZERO ? providerData : {...providerData, approvalAddress: pinned.router}};

    const signer = isAddr(params.sender) ? params.sender : isAddr(params.refundAddress) ? params.refundAddress : params.destAddress;
    const sender = getAddress(signer);
    const header = checkNordsternTransaction(a.tx, {chainId: r.chainId, tokenIn: r.tokenIn, tokenOut: r.tokenOut, amountIn: r.amountIn, recipient, slippageMinimum, ...(r.floor !== undefined ? {floor: r.floor} : {}), minToAmount: a.minToAmount});
    await Promise.all([chain.assertRouterCode(r.chainId), chain.assertExecutorCode(r.chainId, header.executor)]);
    // The exact call, run before the user pays for anything: a native input with the sender funded for the run, a
    // token input with its approval (simulateTokenSwap). A route that reverts never reaches the review.
    let out: bigint | null = null, simulated = "none";
    try {
      if (r.tokenIn === ZERO) {
        out = await chain.callSwap(r.chainId, sender, pinned.router, a.tx.data, a.tx.value, true);
        simulated = "swap";
      } else {
        const ran = await chain.simulateTokenSwap(r.chainId, sender, r.tokenIn, r.amountIn, pinned.router, a.tx.data);
        if (ran) ({out, simulated} = ran);
      }
    } catch (e) {
      if (e instanceof NordsternRevert) throw revertRefusal(e);
      throw e;
    }
    if (out !== null && out < header.minAmountOut) throw fail("simulation-output", `the simulated swap paid ${out}, under its minimum ${header.minAmountOut}`, "price_check_failed");
    const venueGas = validVenueGas(a.gasEstimate) ? a.gasEstimate : undefined;
    return {
      ...base,
      // What the simulation paid when that is under the quoted output: the user gets at most the quote (Nordstern
      // keeps what is above it), and a few units less a block later.
      destAmount: (out !== null && out < a.toAmount ? out : a.toAmount).toString(),
      minDestAmount: header.minAmountOut.toString(),
      txRequest: {
        to: pinned.router,
        data: a.tx.data,
        value: a.tx.value.toString(),
        chainId: r.chainId,
        ...(venueGas !== undefined ? {venueGas} : {}),
        ...(r.tokenIn === ZERO ? {} : {approvalAddress: pinned.router}),
      },
      providerData: {...providerData, sender, executor: header.executor, simulated, ...(out !== null ? {simulatedOut: out.toString()} : {})},
    };
  }

  return {
    name: "nordstern",
    describeActivity: describeNordsternActivity,
    supportsSameChain: true,
    // The account's own estimate of the exact call, dry-run before broadcast: the limit is built on it (× 1.3 + 100 000),
    // with the API's gas figure as a floor (`venueGas`), never the API's figure alone.
    ownGasEstimate: true,
    // An ownerless router that pulls from msg.sender alone: an allowance left on it is not exposed to anyone else.
    exactAllowanceOnly: nordsternExactAllowanceOnly,
    enabled: () => config.enabled === true,
    supportsChain: (caip2: string) => chainIdOf(caip2) !== null,
    supportsChainPair: (from: string, to: string) => from === to && chainIdOf(from) !== null,
    supportsRoute: (from: Asset, to: Asset) => {
      if (from.chain !== to.chain) return false;
      const id = chainIdOf(from.chain);
      if (id === null) return false;
      // Native ↔ wrapped is a wrap (the Wrap provider's): no request is spent on it.
      const wrapped = Object.prototype.hasOwnProperty.call(WRAPPED_NATIVE, id) ? WRAPPED_NATIVE[id]! : null;
      const isNative = (t: string) => /^0x0+$/.test(t) || same(t, NORDSTERN_NATIVE) || (ccAssetByToken(from.chain, ZERO) !== undefined && t === ccAssetByToken(from.chain, ZERO)!.symbol);
      const isWrapped = (t: string) => !!wrapped && (same(t, wrapped.address) || t === wrapped.symbol);
      if ((isNative(from.token) || isNative(to.token)) && !nordsternNativeSwaps(id)) return false;
      return !((isNative(from.token) && isWrapped(to.token)) || (isWrapped(from.token) && isNative(to.token)));
    },

    async getQuote(params: QuoteParams, signal?: AbortSignal): Promise<Quote | null> {
      try {
        return await quote(params, signal);
      } catch (e) {
        const info: Swap2RefusalInfo | undefined = refusalOf(e);
        params.onRefusal?.(e instanceof Error ? (e.message.startsWith("nordstern: ") ? e.message : `nordstern: ${short(e.message)}`) : "nordstern: refused", info);
        return null;
      }
    },

    /**
     * Right before the wallet signs: the transaction must be the quoted one, to the pinned router, whose code hash and
     * the executor's code are read again; then the exact call is simulated from the account at the latest block (the
     * approval in place, the wallet's own balance). A revert, an output under the minimum, or no RPC answering refuses
     * the swap — the API is not trusted, so an unsimulated swap is not sent.
     */
    async preflightDeposit(quote: Quote, tx: UnsignedTx): Promise<void> {
      const chainId = chainOfIntent(quote.intentId);
      const pinned = nordsternChain(chainId);
      const sender = quote.providerData?.sender;
      const quoted = quote.txRequest;
      if (!pinned || !isAddr(sender) || !quoted?.to || !quoted.data) throw fail("quote-not-executable", "the quote is not an execution quote. Nothing was sent; refresh the quote", "policy_refused");
      if (!sameText(tx.to, quoted.to) || !sameText(tx.data ?? "", quoted.data) || !sameAmount(tx.value || "0", quoted.value ?? "0")) throw fail("tx-mismatch", "the transaction is not the quoted swap. Nothing was sent; refresh the quote", "policy_refused");
      if (!same(quoted.to, pinned.router)) throw fail("router-mismatch", `the transaction targets another contract than the Nordstern router on ${pinned.name}. Nothing was sent`, "vault_mismatch");
      const header = decodeNordsternHeader(quoted.data);
      const value = BigInt(quoted.value ?? "0");
      const nativeIn = same(header.tokenIn, NORDSTERN_NATIVE);
      if (header.minAmountOut !== uint(quote.minDestAmount)) throw fail("minimum-mismatch", "the calldata's minimum is not the quote's. Nothing was sent; refresh the quote", "price_check_failed");
      if (nativeIn && value !== header.amountIn) throw fail("native-value", "the transaction's value is not its native-coin input. Nothing was sent; refresh the quote", "price_check_failed");
      if (!nativeIn && value !== 0n) throw fail("token-value", "a token swap must not send the native coin. Nothing was sent; refresh the quote", "price_check_failed");
      await Promise.all([chain.assertRouterCode(chainId), chain.assertExecutorCode(chainId, header.executor)]);
      let out: bigint;
      try {
        out = await chain.callSwap(chainId, sender, pinned.router, quoted.data, value, false);
      } catch (e) {
        // The router's own minimum check ran, so the input was there: it is the price.
        if (e instanceof NordsternRevert && /insufficient output/i.test(revertString(e) ?? "")) throw revertRefusal(e);
        // Otherwise the wallet's own input comes first: a token reverts on a missing balance or allowance, and a node
        // answers a call the sender cannot fund without running it.
        const lack = e instanceof NordsternRevert || (e instanceof NordsternRefusal && e.code === "rpc-unavailable") ? await chain.inputShortfall(chainId, sender, nativeIn ? null : header.tokenIn, header.amountIn, pinned.router).catch(() => null) : null;
        if (lack) throw fail("simulation-input", `${lack}. Nothing was sent`, "simulation_failed");
        if (e instanceof NordsternRevert) throw revertRefusal(e);
        throw e;
      }
      if (out < header.minAmountOut) throw fail("simulation-output", `the simulated swap paid ${out}, under its minimum ${header.minAmountOut}. Nothing was sent`, "price_check_failed");
    },

    async buildDeposit(quote: Quote): Promise<UnsignedTx> {
      const tx = quote.txRequest;
      if (!tx?.to || !tx.data) throw fail("quote-not-executable", "the quote has no transaction request (a dry quote cannot be executed)", "policy_refused");
      return {chain: "", to: tx.to, value: tx.value ?? "0", data: tx.data, ...(tx.chainId !== undefined ? {chainId: tx.chainId} : {}), ...(tx.venueGas !== undefined ? {venueGas: tx.venueGas} : {}), ...(tx.approvalAddress ? {approvalAddress: tx.approvalAddress} : {})};
    },

    /**
     * By the receipt: `completed` only for a successful transaction to the pinned router that carries the router's
     * `AggregatedTrade` event (the router emits it after its minimum check); a successful transaction without it was
     * not a swap and reads `failed`.
     */
    async trackIntent(ref: IntentRef): Promise<IntentStatus> {
      if (!ref.sourceTxHash) return {state: "pending"};
      const chainId = chainOfIntent(ref.intentId);
      const pinned = nordsternChain(chainId);
      if (!pinned || !config.rpcUrls?.[chainId]?.length) return {state: "pending"};
      try {
        const receipt = (await chain.rpc(chainId, "eth_getTransactionReceipt", [ref.sourceTxHash])) as {status?: string; logs?: {address?: unknown; topics?: unknown}[]} | null;
        if (!receipt) return {state: "pending"};
        if (receipt.status !== "0x1") return {state: "failed"};
        const traded = Array.isArray(receipt.logs) && receipt.logs.some((l) => same(l?.address, pinned.router) && Array.isArray(l.topics) && typeof l.topics[0] === "string" && l.topics[0].toLowerCase() === NORDSTERN_TRADE_TOPIC);
        return traded ? {state: "completed", destTxHash: ref.sourceTxHash} : {state: "failed"};
      } catch {
        return {state: "pending"};
      }
    },
  };
}
