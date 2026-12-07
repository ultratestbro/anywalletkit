/**
 * UniswapX as a same-chain swap2 provider: a gasless order filled by a filler, priced by an auction. The account
 * approves Permit2 once and signs one Permit2 `PermitWitnessTransferFrom` whose witness is the order; the filler pays
 * the gas and the reactor pulls exactly the input when it pays the output.
 *
 * - `POST /quote` (Uniswap Trading API, UniswapX routing only) returns the order as `encodedOrder`; it is decoded on the
 *   device (canonical encoding only), its hash compared with the API's `orderId`, and held to the request by
 *   {@link checkUniswapXOrder} before it is shown: a pinned reactor and cosigner, the account as swapper, exactly the
 *   input, one output of the requested token to the recipient, a floor at or above the minimum, a near deadline.
 * - The engine checks the money side of the payload the account signs (`readPermit2WitnessOrder`), then hands the
 *   order to {@link uniswapXVerifyPermit2Order}, which holds it to the swap again and returns the witness rebuilt from
 *   this module's own types: that is what is signed. Only the reactors pinned here may be its spender.
 * - The Permit2 allowance is shared with the account's other open orders: the build asks for the input plus what this
 *   provider's placed, unexpired orders of the same token still need (`approvalAmount`).
 * - `registerSignedOrder` posts it to `POST /order` only when the signature recovers to the swapper; `GET /orders`
 *   tracks it, and an order past its deadline that the API cannot report on is expired. `buildCancel` invalidates its
 *   Permit2 nonce (`invalidateUnorderedNonces`). The intent id carries the order's hash, deadline and nonce
 *   ({@link uniswapXIntentId}), so the status and the cancellation need no memory of the order: they also work for an
 *   order whose registration never reached this server, and after a restart.
 *
 * The API key stays on a server: under React Native the provider refuses one. The app runs
 * `remoteProvider({name: "uniswapx", baseUrl, ...uniswapXPins})`. Native-coin sales are not supported (Permit2 moves
 * ERC-20s); a native-coin output is paid by the reactor as the coin, except on Arc, where the coin is USDC in 18
 * decimals and the swap names its 6-decimal ERC-20: a native output is refused there (`UNISWAPX_NO_NATIVE_OUTPUT`).
 */
import {getAddress, hashStruct, recoverTypedDataAddress, type Hex} from "viem";
import type {ActivityItem, ChainTx, DescribeActivityContext} from "@anywalletkit/core";
import {PERMIT2_ADDRESS, permit2InvalidateNonceData, type Permit2OrderWitness, type Permit2WitnessOrder} from "@anywalletkit/protocol-swap2-core";
import {evmRef, isEvm, sourceAssetOf, timeoutSignal} from "@anywalletkit/protocol-swap2-core/util";
import {httpRefusal, refusal, refusalNotes, refusalOf, type Swap2RefusalInfo, type Swap2RefusalReason} from "@anywalletkit/protocol-swap2-core/errors";
import {slippageFloor} from "@anywalletkit/protocol-swap2-core/validate";
import type {Asset, CrossChainProvider, IntentRef, IntentStatus, Permit2OrderExpectation, Quote, QuoteParams, RemotePins, UnsignedTx} from "@anywalletkit/protocol-swap2-core/types";
import {
  UNISWAPX_WITNESS_TYPES, checkUniswapXOrder, decodeUniswapXOrder, uniswapXNativeOutputRefused, uniswapXOrderFromTypedData, uniswapXPermittedAmount, uniswapXTypedData,
  type UniswapXOrder, type UniswapXOrderType,
} from "./orders.js";
import {UNISWAPX_COSIGNERS, UNISWAPX_REACTORS} from "./reactors.js";
import {describeUniswapXActivity} from "./activity.js";

export {UNISWAPX_COSIGNERS, UNISWAPX_NO_NATIVE_OUTPUT, UNISWAPX_REACTORS} from "./reactors.js";
export {UNISWAPX_FILL_SELECTORS, UNISWAPX_MODULE, describeUniswapXActivity} from "./activity.js";

export const UNISWAPX_PROVIDER = "uniswapx";
export const UNISWAPX_DEFAULT_BASE_URL = "https://trade-api.gateway.uniswap.org/v1";
const ZERO = "0x0000000000000000000000000000000000000000";

const ROUTING_TYPES: Readonly<Record<string, UniswapXOrderType>> = {DUTCH_V2: "Dutch_V2", DUTCH_V3: "Dutch_V3"};
/** The longest an order may stay fillable from now. */
const MAX_LIFETIME_S = 600;
/** How long past its deadline an order the API cannot report on is still `pending` before it is reported `expired`. */
const EXPIRY_MARGIN_S = 120;

export type UniswapXApiKey = string | (() => string | undefined) | undefined;

export interface UniswapXProviderConfig {
  enabled?: boolean;
  /** Uniswap Trading API key, or a getter. Keep it on a server: under React Native the provider refuses one. */
  apiKey?: UniswapXApiKey;
  /** Override the API origin (default {@link UNISWAPX_DEFAULT_BASE_URL}). https only (http for localhost). */
  baseUrl?: string;
  /** Chains to quote on (default: every chain with a pinned reactor). */
  enabledChains?: readonly number[];
  timeoutMs?: number;
}

interface ApiQuote {
  encodedOrder?: unknown;
  orderId?: unknown;
  quoteId?: unknown;
  expectedAmountOut?: unknown;
  output?: {amount?: unknown};
  [k: string]: unknown;
}

/**
 * An order from `getQuote` until a while after its deadline. In memory: quote, build, registration (and the open-order
 * sum and the cancellation, which read the placed ones) must reach the same server process.
 */
interface OrderContext {
  chainId: number;
  order: UniswapXOrder;
  orderHash: Hex;
  routing: string;
  quote: ApiQuote;
  /** Signed and sent to `POST /order`: it may be live (its answer may have been lost), so it counts, expires and can be cancelled. */
  signed: boolean;
  /** The API confirmed it. */
  placed: boolean;
  at: number;
}

const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const uintOf = (v: unknown): bigint | null => (typeof v === "string" && /^\d{1,78}$/.test(v) ? BigInt(v) : null);
const short = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").slice(0, 120);
const isNative = (t: string) => /^0x0{40}$/i.test(t) || /^0xe{40}$/i.test(t);

/** The key for one request: printable ASCII without spaces, or nothing. A throwing getter is "no key". */
function readKey(source: UniswapXApiKey): string | undefined {
  let key: unknown = source;
  if (typeof source === "function") {
    try { key = source(); } catch { return undefined; }
  }
  return typeof key === "string" && /^[\x21-\x7e]{1,200}$/.test(key) ? key : undefined;
}
function onReactNative(): boolean {
  const g = globalThis as {HermesInternal?: unknown; navigator?: {product?: unknown}};
  return g.HermesInternal !== undefined || g.navigator?.product === "ReactNative";
}
function apiOrigin(baseUrl: string | undefined): string {
  const url = (baseUrl ?? UNISWAPX_DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
  if (/^https:\/\/[^\s/?#@]+(?:\/[^\s?#]*)?$/i.test(url)) return url;
  if (/^http:\/\/(?:localhost|127\.0\.0\.1)(?::[0-9]{1,5})?(?:\/[^\s?#]*)?$/i.test(url)) return url;
  throw new Error("uniswapx: baseUrl must be an https:// origin (http only for localhost) — the API key is sent to it");
}

/** The UniswapX order hash (the reactor's `orderHash`, the API's `orderId`): the witness struct's EIP-712 hash. */
export function uniswapXOrderHash(order: UniswapXOrder, chainId: number): Hex {
  const td = uniswapXTypedData(order, chainId);
  const w = UNISWAPX_WITNESS_TYPES[order.type];
  return hashStruct({types: w.types, primaryType: w.name, data: td.message.witness} as never);
}

/**
 * The intent id of an order: `uniswapx:<chainId>:<orderHash>:<deadline>:<nonce>`. The deadline and the nonce are the
 * order's own, so the status and the cancellation can be answered from the id alone.
 */
export function uniswapXIntentId(order: UniswapXOrder, chainId: number): string {
  return `${UNISWAPX_PROVIDER}:${chainId}:${uniswapXOrderHash(order, chainId)}:${order.info.deadline}:${order.info.nonce}`;
}

/** An intent id read back (a backend's intent token after `~` is allowed and ignored), or null. */
function readIntentId(id: unknown): {chainId: number; orderHash: string; deadline: bigint; nonce: bigint} | null {
  const m = typeof id === "string" ? /^uniswapx:([1-9]\d{0,9}):(0x[0-9a-fA-F]{64}):(0|[1-9]\d{0,11}):(0|[1-9]\d{0,77})(?:~[0-9a-f]{32})?$/.exec(id) : null;
  if (!m) return null;
  const nonce = BigInt(m[4]!);
  return nonce >> 256n === 0n ? {chainId: Number(m[1]), orderHash: m[2]!, deadline: BigInt(m[3]!), nonce} : null;
}

/** Why `order` is not the order `quote` was given for (its id names another hash, deadline or nonce), or null. */
function notTheQuotedOrder(quote: {intentId?: unknown} | undefined, order: UniswapXOrder, chainId: number): string | null {
  const id = readIntentId(quote?.intentId);
  if (!id) return "the quote's id is not a UniswapX order id";
  if (id.chainId !== chainId || !same(id.orderHash, uniswapXOrderHash(order, chainId))) return "the order is not the one the quote was given for";
  if (id.deadline !== order.info.deadline || id.nonce !== order.info.nonce) return "the quote's id names another deadline or nonce than its order";
  return null;
}

/** What a quote shows as expected for an order: where its auction starts, never under its floor. */
const expectedOut = (order: UniswapXOrder, floor: bigint): bigint => {
  const start = order.outputs[0]!.startAmount;
  return start > floor ? start : floor;
};

/** The engine's state for an order from `GET /orders`. */
export function uniswapXIntentStatus(order: {orderStatus?: unknown; txHash?: unknown}): IntentStatus {
  const tx = typeof order.txHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(order.txHash) ? order.txHash : undefined;
  switch (order.orderStatus) {
    case "filled": return {state: "completed", ...(tx ? {destTxHash: tx} : {})};
    case "expired": return {state: "expired"};
    case "cancelled": return {state: "cancelled"};
    case "error": return {state: "failed"};
    // Not final: the order service keeps checking it, and it may still fill once the balance or allowance is there.
    // The deadline fallback in trackIntent ends it.
    case "insufficient-funds": return {state: "pending"};
    default: return {state: "pending"};
  }
}

export function uniswapXProvider(config: UniswapXProviderConfig = {}): CrossChainProvider {
  if (config.apiKey !== undefined && onReactNative()) {
    throw new Error("uniswapx: the Uniswap API key belongs on a server — in a React Native app it would ship in the bundle. Run uniswapXProvider({apiKey}) on your backend and remoteProvider({name: \"uniswapx\", baseUrl, ...uniswapXPins}) in the app.");
  }
  const origin = apiOrigin(config.baseUrl);
  const timeoutMs = config.timeoutMs ?? 10_000;
  const enabledChains = config.enabledChains ? new Set(config.enabledChains) : null;
  const contexts = new Map<string, OrderContext>();

  const chainIdOf = (caip2: string): number | null => {
    if (!isEvm(caip2)) return null;
    const id = evmRef(caip2);
    return UNISWAPX_REACTORS[id] && (!enabledChains || enabledChains.has(id)) ? id : null;
  };

  /** `unknown`: no answer, or a 5xx — a POST may still have been taken. `cause`: the original error. */
  type Answer = {ok: true; body: unknown} | {ok: false; why: string; info?: Swap2RefusalReason | Swap2RefusalInfo; unknown?: boolean; cause?: unknown};
  async function api(path: string, init: {method: "GET" | "POST"; body?: unknown}, signal?: AbortSignal): Promise<Answer> {
    const key = readKey(config.apiKey);
    if (!key) return {ok: false, why: "no API key configured", info: "policy_refused"};
    let res: Response;
    try {
      res = await fetch(`${origin}${path}`, {
        method: init.method, redirect: "error", signal: signal ?? timeoutSignal(timeoutMs),
        headers: {"x-api-key": key, accept: "application/json", ...(init.body !== undefined ? {"content-type": "application/json"} : {})},
        ...(init.body !== undefined ? {body: JSON.stringify(init.body)} : {}),
      });
    } catch (e) {
      return {ok: false, why: `API unreachable (${e instanceof Error ? e.name : "error"})`, unknown: true, cause: e, ...(signal?.aborted ? {} : {info: "upstream_unavailable" as const})};
    }
    if (res.redirected) return {ok: false, why: "the API answered through a redirect", info: "policy_refused"};
    const text = await res.text().catch(() => "");
    let body: unknown = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = null; }
    if (res.status === 429) return {ok: false, why: "rate limited (HTTP 429)", info: httpRefusal(429, res.headers?.get?.("retry-after")) ?? "rate_limited"};
    if (res.status === 401 || res.status === 403) return {ok: false, why: `API key rejected (HTTP ${res.status})`, info: httpRefusal(res.status) ?? "policy_refused"};
    if (!res.ok) {
      const b = (body ?? {}) as {detail?: unknown; errorCode?: unknown; message?: unknown};
      const msg = short(b.detail ?? b.message ?? b.errorCode ?? text);
      const info = res.status >= 500 ? "upstream_unavailable" as const
        : b.errorCode === "UniswapXNotSupportedOnChainError" ? "unsupported_pair" as const
          : res.status === 404 || /no quotes? available|no route|liquidity/i.test(msg) ? "no_route" as const : undefined;
      return {ok: false, why: `HTTP ${res.status}${msg ? `: ${msg}` : ""}`, ...(info ? {info} : {}), ...(res.status >= 500 ? {unknown: true} : {})};
    }
    return {ok: true, body};
  }

  /** Drop orders well past their deadline (an unplaced one after its own lifetime). */
  function prune(): void {
    const now = Math.floor(Date.now() / 1000);
    for (const [k, v] of contexts) {
      if (v.signed ? Number(v.order.info.deadline.toString()) + EXPIRY_MARGIN_S + 3600 < now : Date.now() - v.at > MAX_LIFETIME_S * 1000) contexts.delete(k);
    }
  }
  /** What the swapper's other placed, unexpired orders of `token` on `chainId` may still pull through Permit2. */
  function openNeed(chainId: number, swapper: string, token: string, except: string): bigint {
    const now = BigInt(Math.floor(Date.now() / 1000));
    let need = 0n;
    for (const [k, v] of contexts) {
      if (k !== except && v.signed && v.chainId === chainId && same(v.order.info.swapper, swapper) && same(v.order.input.token, token) && v.order.info.deadline > now) need += uniswapXPermittedAmount(v.order);
    }
    return need;
  }

  function contextOf(intentId: string): OrderContext {
    const ctx = contexts.get(intentId);
    if (!ctx) throw refusal("policy_refused", "uniswapx: this order is not one this provider quoted (a dry quote cannot be executed); refresh the quote");
    return ctx;
  }

  return {
    name: UNISWAPX_PROVIDER,
    supportsSameChain: true,
    enabled: () => (config.enabled ?? true) && readKey(config.apiKey) !== undefined,
    supportsChain: (caip2: string) => chainIdOf(caip2) !== null,
    supportsChainPair: (from: string, to: string) => from === to && chainIdOf(from) !== null,
    // Permit2 moves ERC-20s only: a native-coin sale is a wrap first. Arc's native coin is not an output.
    supportsRoute: (from: Asset, to: Asset) => from.chain === to.chain && chainIdOf(from.chain) !== null && sourceAssetOf({sourceChain: from.chain, sourceToken: from.token} as QuoteParams)?.contract != null
      && uniswapXNativeOutputRefused(chainIdOf(from.chain)!, to.token) === undefined,

    async getQuote(params: QuoteParams, signal?: AbortSignal): Promise<Quote | null> {
      const refuse = (why: string, info?: Swap2RefusalReason | Swap2RefusalInfo): null => {
        params.onRefusal?.(`uniswapx: ${why}`, typeof info === "string" ? {reason: info} : info);
        return null;
      };
      if (params.flex) return refuse("amount-flexible deposits are not supported", "unsupported_pair");
      if (params.sourceChain !== params.destChain) return refuse("same-chain swaps only", "unsupported_pair");
      const chainId = chainIdOf(params.sourceChain);
      if (chainId === null) return refuse(`UniswapX is not enabled for ${params.sourceChain}`, "unsupported_pair");
      const src = sourceAssetOf(params);
      if (!src) return refuse(`unknown source token ${params.sourceToken}`, "unsupported_pair");
      if (!src.contract) return refuse("selling the native coin through UniswapX is not supported; sell its wrapped token", "unsupported_pair");
      const tokenIn = getAddress(src.contract);
      const nativeOut = isNative(params.destToken);
      if (!nativeOut && !isAddr(params.destToken)) return refuse("destination token must be an EVM address", "unsupported_pair");
      // Arc: the coin is USDC in 18 decimals. Refused here, before the API is asked.
      const noNative = uniswapXNativeOutputRefused(chainId, params.destToken);
      if (noNative) return refuse(noNative, "unsupported_pair");
      const tokenOut = nativeOut ? ZERO : getAddress(params.destToken);
      if (same(tokenIn, tokenOut)) return refuse("same token in and out", "unsupported_pair");
      let amountIn: bigint;
      try { amountIn = BigInt(params.amountIn); } catch { return refuse("amount is not an integer"); }
      if (amountIn <= 0n) return refuse("amount must be positive");
      if (!isAddr(params.destAddress)) return refuse("recipient must be an EVM address", "recipient_mismatch");
      if (!readKey(config.apiKey)) return refuse("no API key configured (the Trading API needs one; keep it on a server)", "policy_refused");
      const bps = params.slippageBps;
      const dry = params.dry !== false;
      // The swapper signs: the engine's account on an execution quote; on a dry quote the refund address or the recipient.
      const swapper = getAddress(isAddr(params.sender) ? params.sender : isAddr(params.refundAddress) ? params.refundAddress : params.destAddress);
      const recipient = getAddress(params.destAddress);

      const r = await api("/quote", {method: "POST", body: {
        type: "EXACT_INPUT", amount: amountIn.toString(), tokenInChainId: chainId, tokenOutChainId: chainId, tokenIn, tokenOut, swapper,
        ...(same(recipient, swapper) ? {} : {recipient}),
        ...(bps !== undefined && Number.isInteger(bps) && bps > 0 && bps <= 5000 ? {slippageTolerance: bps / 100} : {}),
        // The API takes one UniswapX protocol per request (a list of two is a 400); LATEST is the chain's own: Dutch V2 on
        // Ethereum, Dutch V3 elsewhere (live 2026-12-04).
        routingPreference: "BEST_PRICE", protocols: ["UNISWAPX_LATEST"],
      }}, signal);
      if (!r.ok) return refuse(`quote: ${r.why}`, r.info);
      const body = r.body as {routing?: unknown; quote?: ApiQuote} | null;
      const type = typeof body?.routing === "string" ? ROUTING_TYPES[body.routing] : undefined;
      if (!type) return refuse(`the API routed the swap as ${short(body?.routing)}, not a UniswapX order`, "no_route");
      const reactor = UNISWAPX_REACTORS[chainId]![type];
      if (!reactor) return refuse(`no pinned ${type} reactor on chain ${chainId}`, "vault_mismatch");
      const apiQuote = body!.quote;
      if (!apiQuote || typeof apiQuote !== "object" || typeof apiQuote.encodedOrder !== "string") return refuse("malformed quote", "upstream_unavailable");

      let order: UniswapXOrder;
      let floor: bigint;
      const now = Math.floor(Date.now() / 1000);
      try {
        order = decodeUniswapXOrder(type, apiQuote.encodedOrder);
        ({floor} = checkUniswapXOrder(order, {
          chainId, reactor, cosigner: UNISWAPX_COSIGNERS[chainId]!, swapper, tokenIn, amountIn, tokenOut, recipient,
          minAmountOut: params.minAmountOut !== undefined ? BigInt(params.minAmountOut) : 1n, now, maxLifetime: MAX_LIFETIME_S,
        }));
      } catch (e) {
        const info = refusalOf(e);
        return refuse(e instanceof Error ? e.message.replace(/^uniswapx: /, "") : String(e), info ?? "policy_refused");
      }
      const orderHash = uniswapXOrderHash(order, chainId);
      if (typeof apiQuote.orderId !== "string" || !same(apiQuote.orderId, orderHash)) return refuse("the API's orderId is not the hash of the order it encoded", "policy_refused");
      // Expected: where the Dutch auction starts, a value of the order itself (the API sets the floor at the user's
      // slippage under it; its own `output.amount` estimate sits a few bps above the start, live 2026-12-04).
      const destAmount = expectedOut(order, floor);
      if (bps !== undefined && floor < slippageFloor(destAmount, bps)) {
        return refuse(`the order pays at worst ${((destAmount - floor) * 10_000n) / destAmount} bps under the quote, beyond the ${bps} bps slippage`, "price_check_failed");
      }
      const intentId = uniswapXIntentId(order, chainId);
      if (!dry) {
        prune();
        contexts.set(intentId, {chainId, order, orderHash, routing: body!.routing as string, quote: apiQuote, signed: false, placed: false, at: Date.now()});
      }
      const deadline = Number(order.info.deadline.toString());
      return {
        provider: UNISWAPX_PROVIDER,
        intentId,
        depositAddress: "",
        depositMemo: null,
        sourceAmount: amountIn.toString(),
        destAmount: destAmount.toString(),
        minDestAmount: floor.toString(),
        // The filler pays the gas and prices it into the output; nothing is taken on top of the input.
        feeUsd: 0,
        fees: [],
        gasless: true,
        etaSeconds: 60,
        reliability: 0.9,
        validUntilMs: Math.min(Date.now() + 60_000, deadline * 1000),
        providerData: {orderType: type, reactor, orderHash, swapper, deadline: String(deadline)},
      };
    },

    async buildDeposit(quote: Quote): Promise<UnsignedTx> {
      const ctx = contextOf(quote.intentId);
      if (ctx.signed) throw refusal("policy_refused", "uniswapx: this order was signed and sent already");
      // Permit2's allowance for the token serves this order and the swapper's other open ones: it must cover them all.
      const need = openNeed(ctx.chainId, ctx.order.info.swapper, ctx.order.input.token, quote.intentId);
      return {
        chain: `eip155:${ctx.chainId}`, to: ctx.order.info.reactor, value: "0", chainId: ctx.chainId,
        // Permit2 holds the allowance; the signature lets the reactor (the spender) pull exactly the input once.
        approvalAddress: PERMIT2_ADDRESS,
        ...(need > 0n ? {approvalAmount: (uniswapXPermittedAmount(ctx.order) + need).toString()} : {}),
        typedData: JSON.stringify(uniswapXTypedData(ctx.order, ctx.chainId)),
      };
    },

    verifyPermit2Order: uniswapXVerifyPermit2Order,
    permit2OrderSpenders: uniswapXPermit2OrderSpenders,

    async registerSignedOrder(intentId: string, signature: string): Promise<void> {
      const ctx = contextOf(intentId);
      if (ctx.placed) return;
      // The API takes a 65-byte signature only.
      if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature)) throw refusal("policy_refused", "uniswapx: the signature is not 65 bytes (the Trading API takes no other)");
      const td = uniswapXTypedData(ctx.order, ctx.chainId);
      const signer = await recoverTypedDataAddress({...td, signature} as never).catch(() => null);
      if (!signer || !same(signer, ctx.order.info.swapper)) throw refusal("policy_refused", `uniswapx: the order is not signed by its swapper ${ctx.order.info.swapper}`);
      if (Number(ctx.order.info.deadline.toString()) - Math.floor(Date.now() / 1000) < 15) throw refusal("quote_expired", "uniswapx: the order would expire before a filler can fill it — refresh the quote");
      ctx.signed = true;
      const r = await api("/order", {method: "POST", body: {signature, quote: ctx.quote, routing: ctx.routing}});
      if (r.ok) {
        ctx.placed = true;
        return;
      }
      if (!r.unknown) {
        // A 4xx: the API answered and refused it, nothing is live. Marked as an answer (`answered`), so that the engine
        // never reads the API's own words ("… timed out") as a lost answer and keeps an allowance for no order.
        ctx.signed = false;
        throw Object.assign(refusal(typeof r.info === "string" ? r.info : r.info?.reason ?? "policy_refused", `uniswapx: the API refused the order (${r.why})`), {answered: true});
      }
      // No answer, or a 5xx: the order may have been taken. Ask once; if it is not there, it may still be: the engine
      // reports it as maybe placed (tracked by its id, never signed again), and the context keeps it for the status,
      // the open-order allowance and the cancellation.
      const known = await api(`/orders?orderId=${ctx.orderHash}`, {method: "GET"});
      const orders = known.ok && known.body && typeof known.body === "object" ? (known.body as {orders?: unknown}).orders : undefined;
      if (Array.isArray(orders) && orders.some((o: {orderId?: unknown}) => typeof o?.orderId === "string" && same(o.orderId, ctx.orderHash))) {
        ctx.placed = true;
        return;
      }
      throw Object.assign(new Error(`uniswapx: the order may have been placed — POST /order got no answer (${r.why})`), {maybeSent: true, ...(r.cause !== undefined ? {cause: r.cause} : {})});
    },

    async trackIntent(ref: IntentRef): Promise<IntentStatus> {
      const id = readIntentId(ref.intentId);
      if (!id) return {state: "pending"};
      const r = await api(`/orders?orderId=${id.orderHash}`, {method: "GET"});
      const orders = r.ok && r.body && typeof r.body === "object" ? (r.body as {orders?: unknown}).orders : undefined;
      const order = Array.isArray(orders) ? (orders as {orderId?: unknown}[]).find((o) => typeof o?.orderId === "string" && same(o.orderId, id.orderHash)) : undefined;
      const status = order ? uniswapXIntentStatus(order as {orderStatus?: unknown; txHash?: unknown}) : {state: "pending" as const};
      // The API not answering, or not knowing the order, must not leave it pending forever: an order nobody filled by its
      // deadline (plus a margin for a late fill to be indexed) can no longer be filled. The deadline is the id's own, so
      // this also ends an order whose registration never reached this server (the app was told "maybe placed"), and
      // one this process no longer remembers.
      if (status.state === "pending" && id.deadline + BigInt(EXPIRY_MARGIN_S) < BigInt(Math.floor(Date.now() / 1000))) return {state: "expired"};
      return status;
    },

    /**
     * Cancel by transaction: Permit2's `invalidateUnorderedNonces` for the order's nonce, sent by the swapper (UniswapX
     * has no off-chain cancellation). Null once the order has passed its deadline. Built from the id alone, so an order
     * whose registration never reached this server (the app was told "maybe placed") can be cancelled too. The call
     * only ever spends a nonce of the account that sends it: for another account's order it changes nothing of theirs.
     */
    async buildCancel(ref: IntentRef, options: {owner: string; onchain: boolean}): Promise<UnsignedTx | null> {
      const id = readIntentId(ref.intentId);
      if (!id || !UNISWAPX_REACTORS[id.chainId]) throw refusal("policy_refused", "uniswapx: not the id of a UniswapX order on a chain with a pinned reactor");
      const ctx = contexts.get(ref.intentId);
      if (ctx && !same(ctx.order.info.swapper, options.owner)) throw refusal("policy_refused", "uniswapx: the order belongs to another account");
      if (id.deadline <= BigInt(Math.floor(Date.now() / 1000))) return null;
      return {chain: `eip155:${id.chainId}`, to: PERMIT2_ADDRESS, value: "0", chainId: id.chainId, data: permit2InvalidateNonceData(id.nonce)};
    },
    cancelTargets: uniswapXCancelTargets,

    describeActivity: (tx: ChainTx, ctx: DescribeActivityContext): ActivityItem | null => describeUniswapXActivity(tx, ctx),
  };
}

/** The reactors a UniswapX order may name as its Permit2 spender on `chain` (CAIP-2): the pinned ones. */
export function uniswapXPermit2OrderSpenders(chain: string): readonly string[] {
  return Object.values(UNISWAPX_REACTORS[chainIdOfCaip(chain)] ?? {});
}

/** A UniswapX cancellation calls Permit2 only. */
export function uniswapXCancelTargets(chain: string): readonly string[] {
  return UNISWAPX_REACTORS[chainIdOfCaip(chain)] ? [PERMIT2_ADDRESS] : [];
}

/**
 * The reactors a signing policy should know as Permit2 spenders on `chainId`, labelled: `knownSpenders` for
 * wallet-evm's `describeTypedData`, and the addresses a kit allowlist needs next to Permit2 and the token.
 */
export function uniswapXKnownSpenders(chainId: number, label = "UniswapX reactor"): Record<string, string> {
  return Object.fromEntries(Object.values(UNISWAPX_REACTORS[chainId] ?? {}).map((reactor) => [reactor, label]));
}

/**
 * The engine's hook for a UniswapX order (`verifyPermit2Order`), on the provider and in {@link uniswapXPins}: the order
 * read back from the witness the engine checked (exactly the payload this module builds for it), held by
 * {@link checkUniswapXOrder} to the swap — the pinned reactor for its type and the pinned cosigner, this account as
 * swapper, exactly the input, one output of the destination token to the recipient with a floor at or above the
 * quote's minimum, a near deadline — and returned as this module's own witness. The order must be the quoted one: its
 * hash, deadline and nonce are the quote id's, and the quote's expected amount is where its auction starts. Throws a
 * refusal otherwise.
 */
export function uniswapXVerifyPermit2Order(order: Permit2WitnessOrder, expect: Permit2OrderExpectation): Permit2OrderWitness {
  const chainId = expect.chainId;
  // The reactor pays the outputs on the source chain: a swap that asks for delivery elsewhere is not a UniswapX order
  // (an output named by the destination token's address would be paid to that address on this chain).
  if (expect.destChain !== `eip155:${chainId}`) throw refusal("unsupported_pair", `uniswapx: same-chain orders only (the swap delivers on ${String(expect.destChain).slice(0, 40)})`);
  const noNative = uniswapXNativeOutputRefused(chainId, expect.destToken);
  if (noNative) throw refusal("unsupported_pair", `uniswapx: ${noNative}`);
  const parsed = uniswapXOrderFromTypedData(JSON.stringify({domain: order.domain, types: order.types, primaryType: order.primaryType, message: order.message}), chainId);
  const reactor = UNISWAPX_REACTORS[chainId]?.[parsed.type];
  const cosigner = UNISWAPX_COSIGNERS[chainId];
  if (!reactor || !cosigner) throw refusal("vault_mismatch", `uniswapx: no pinned ${parsed.type} reactor on chain ${chainId}`);
  const {floor} = checkUniswapXOrder(parsed, {
    chainId, reactor, cosigner, swapper: expect.self, tokenIn: expect.sourceToken, amountIn: expect.amount,
    tokenOut: isNative(expect.destToken) ? ZERO : expect.destToken, recipient: expect.recipient, minAmountOut: expect.minDestAmount,
    now: expect.now, maxLifetime: MAX_LIFETIME_S,
  });
  // A backend may not swap the quoted order for another with the same money terms (a lower auction start, its own nonce).
  const other = notTheQuotedOrder(expect.quote, parsed, chainId);
  if (other) throw refusal("policy_refused", `uniswapx: ${other}`);
  if (uintOf(expect.quote.destAmount) !== expectedOut(parsed, floor)) throw refusal("price_check_failed", "uniswapx: the quote's expected amount is not where the order's auction starts");
  const w = UNISWAPX_WITNESS_TYPES[parsed.type];
  return {type: w.name, types: w.types as unknown as Permit2OrderWitness["types"], witness: uniswapXTypedData(parsed, chainId).message.witness};
}

const notes = refusalNotes();
const chainIdOfCaip = (caip2: string): number => (/^eip155:[0-9]+$/.test(caip2) ? Number(caip2.slice(7)) : NaN);

/**
 * The app's own check of an order a backend built (`remoteProvider` `verifyBuild`): the order is read back from the
 * typed data (which must be exactly the payload this module builds for it) and held by {@link checkUniswapXOrder} to
 * this app's request. The reason it fails, or null.
 */
export function uniswapXVerifyBuild(quote: Quote, tx: UnsignedTx, params?: QuoteParams): string | null {
  if (!params) return notes.note("the build cannot be matched to this app's request", "policy_refused");
  try {
    const chainId = chainIdOfCaip(params.sourceChain);
    const reactors = UNISWAPX_REACTORS[chainId];
    const src = sourceAssetOf(params);
    if (!reactors || !src?.contract || params.sourceChain !== params.destChain) return notes.note("unsupported request", "unsupported_pair");
    const noNative = uniswapXNativeOutputRefused(chainId, params.destToken);
    if (noNative) return notes.note(noNative, "unsupported_pair");
    if (typeof tx.typedData !== "string") return notes.note("the build is not a UniswapX order", "policy_refused");
    if (!tx.approvalAddress || !same(tx.approvalAddress, PERMIT2_ADDRESS)) return notes.note("the order asks to approve another spender than Permit2", "vault_mismatch");
    const order = uniswapXOrderFromTypedData(tx.typedData, chainId);
    const reactor = reactors[order.type];
    if (!reactor || !same(tx.to, reactor)) return notes.note("the build names another reactor", "vault_mismatch");
    const swapper = params.sender;
    if (!isAddr(swapper)) return notes.note("the signing account is not known", "policy_refused");
    const min = BigInt(quote.minDestAmount);
    if (params.minAmountOut !== undefined && min < BigInt(params.minAmountOut)) return notes.note("the order's minimum is under the floor", "price_check_failed");
    const {floor} = checkUniswapXOrder(order, {
      chainId, reactor, cosigner: UNISWAPX_COSIGNERS[chainId]!, swapper, tokenIn: src.contract, amountIn: BigInt(params.amountIn), tokenOut: isNative(params.destToken) ? ZERO : params.destToken,
      recipient: params.destAddress, minAmountOut: min, now: Math.floor(Date.now() / 1000), maxLifetime: MAX_LIFETIME_S,
    });
    if (floor !== min) return notes.note("the order's floor is not the quote's minimum", "price_check_failed");
    // The order that is signed is the order that was quoted: same hash, and the expected amount the quote showed is
    // where its auction starts (a backend could otherwise build a second order with the same floor and a lower start).
    const other = notTheQuotedOrder(quote, order, chainId);
    if (other) return notes.note(other, "policy_refused");
    if (uintOf(quote.destAmount) !== expectedOut(order, floor)) return notes.note("the quote's expected amount is not where the order's auction starts", "price_check_failed");
    return null;
  } catch (e) {
    const text = e instanceof Error ? e.message.replace(/^uniswapx: /, "") : String(e);
    const info = refusalOf(e);
    return info ? notes.note(text, info) : text;
  }
}

/**
 * The app's side of UniswapX behind a backend: `remoteProvider({name: "uniswapx", baseUrl, ...uniswapXPins})`. The
 * backend (with the key) quotes, builds, submits and builds cancellations; the app signs only an order its own
 * {@link uniswapXVerifyBuild} and {@link uniswapXVerifyPermit2Order} accepted, with a reactor pinned here as spender.
 * Orders call nothing: no call targets; Permit2 is the only allowance spender and the only cancel target.
 */
export const uniswapXPins: RemotePins & {cancelTargets: (chain: string) => readonly string[]} = Object.freeze({
  callTargets: (_chain: string): readonly string[] => [],
  spenders: (chain: string): readonly string[] => (UNISWAPX_REACTORS[chainIdOfCaip(chain)] ? [PERMIT2_ADDRESS] : []),
  verifyBuild: uniswapXVerifyBuild,
  verifyPermit2Order: uniswapXVerifyPermit2Order,
  permit2OrderSpenders: uniswapXPermit2OrderSpenders,
  cancelTargets: uniswapXCancelTargets,
  reasonOf: (refusalText: string) => notes.reasonOf(refusalText),
});
