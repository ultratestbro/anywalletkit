/**
 * UniswapX as a same-chain swap2 provider: a gasless order filled by a filler, priced by an auction. The account
 * approves Permit2 once and signs one Permit2 `PermitWitnessTransferFrom` whose witness is the order; the filler pays
 * the gas and the reactor pulls exactly the input when it pays the output.
 *
 * - `POST /quote` (Uniswap Trading API, UniswapX routing only) returns the order as `encodedOrder`; it is decoded on the
 *   device (canonical encoding only), its hash compared with the API's `orderId`, and held to the request by
 *   {@link checkUniswapXOrder} before it is shown: a pinned reactor, the account as swapper, exactly the input, one
 *   output of the requested token to the recipient, a floor at or above the minimum, a near deadline.
 * - The payload the account signs is rebuilt from the decoded order; the engine checks its money side again
 *   (`readPermit2WitnessOrder`).
 * - `registerSignedOrder` posts it to `POST /order` only when the signature recovers to the swapper; `GET /orders`
 *   tracks it.
 *
 * The API key stays on a server: under React Native the provider refuses one. The app runs
 * `remoteProvider({name: "uniswapx", baseUrl, ...uniswapXPins})`. Native-coin sales are not supported (Permit2 moves
 * ERC-20s); a native-coin output is paid by the reactor as the coin.
 */
import {getAddress, hashStruct, recoverTypedDataAddress, type Hex} from "viem";
import {PERMIT2_ADDRESS} from "@anywalletkit/protocol-swap2-core";
import {evmRef, isEvm, sourceAssetOf, timeoutSignal} from "@anywalletkit/protocol-swap2-core/util";
import {httpRefusal, refusal, refusalNotes, refusalOf, type Swap2RefusalInfo, type Swap2RefusalReason} from "@anywalletkit/protocol-swap2-core/errors";
import {slippageFloor} from "@anywalletkit/protocol-swap2-core/validate";
import type {Asset, CrossChainProvider, IntentRef, IntentStatus, Quote, QuoteParams, RemotePins, UnsignedTx} from "@anywalletkit/protocol-swap2-core/types";
import {
  UNISWAPX_WITNESS_TYPES, checkUniswapXOrder, decodeUniswapXOrder, uniswapXOrderFromTypedData, uniswapXTypedData,
  type UniswapXOrder, type UniswapXOrderType,
} from "./orders.js";

export const UNISWAPX_PROVIDER = "uniswapx";
export const UNISWAPX_DEFAULT_BASE_URL = "https://trade-api.gateway.uniswap.org/v1";
const ZERO = "0x0000000000000000000000000000000000000000";

/**
 * The reactors an order may name, per chain and order type: the addresses of `@uniswap/uniswapx-sdk`'s
 * `REACTOR_ADDRESS_MAPPING` and UniswapX's `deployments.md`, each with code on its chain (checked 2026-12-03; the V3
 * reactors share one bytecode). Permit2 is the canonical deployment on every one of them.
 */
export const UNISWAPX_REACTORS: Readonly<Record<number, Readonly<Partial<Record<UniswapXOrderType, string>>>>> = Object.freeze({
  1: {Dutch_V2: "0x00000011F84B9aa48e5f8aA8B9897600006289Be", Dutch_V3: "0x0000000015757c461808EA25Eb309638B62681cf"},
  8453: {Dutch_V3: "0x000000008a8330B5d1F43A62Bf4C673A49f27ba0", Priority: "0x000000001Ec5656dcdB24D90DFa42742738De729"},
  56: {Dutch_V3: "0x00000000a55e50C71b70Db3C8B58749cd1E18eB2"},
  137: {Dutch_V3: "0x00000000bAB6E234db8AD638B6A6395b7c499Bc4"},
  4663: {Dutch_V3: "0x000000007A1C8e570011EeDF86A2A35593013cBA"},
});
const ROUTING_TYPES: Readonly<Record<string, UniswapXOrderType>> = {DUTCH_V2: "Dutch_V2", DUTCH_V3: "Dutch_V3", PRIORITY: "Priority"};
/** The longest an order may stay fillable from now. */
const MAX_LIFETIME_S = 600;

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

/** An order between `getQuote` and its registration. */
interface OrderContext {
  chainId: number;
  order: UniswapXOrder;
  orderHash: Hex;
  routing: string;
  quote: ApiQuote;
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

/** The engine's state for an order from `GET /orders`. */
export function uniswapXIntentStatus(order: {orderStatus?: unknown; txHash?: unknown}): IntentStatus {
  const tx = typeof order.txHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(order.txHash) ? order.txHash : undefined;
  switch (order.orderStatus) {
    case "filled": return {state: "completed", ...(tx ? {destTxHash: tx} : {})};
    case "expired": return {state: "expired"};
    case "cancelled": return {state: "cancelled"};
    case "error":
    case "insufficient-funds": return {state: "failed"};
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

  type Answer = {ok: true; body: unknown} | {ok: false; why: string; info?: Swap2RefusalReason | Swap2RefusalInfo};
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
      return {ok: false, why: `API unreachable (${e instanceof Error ? e.name : "error"})`, ...(signal?.aborted ? {} : {info: "upstream_unavailable" as const})};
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
      return {ok: false, why: `HTTP ${res.status}${msg ? `: ${msg}` : ""}`, ...(info ? {info} : {})};
    }
    return {ok: true, body};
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
    // Permit2 moves ERC-20s only: a native-coin sale is a wrap first.
    supportsRoute: (from: Asset, to: Asset) => from.chain === to.chain && chainIdOf(from.chain) !== null && sourceAssetOf({sourceChain: from.chain, sourceToken: from.token} as QuoteParams)?.contract != null,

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
          chainId, reactor, swapper, tokenIn, amountIn, tokenOut, recipient,
          minAmountOut: params.minAmountOut !== undefined ? BigInt(params.minAmountOut) : 1n, now, maxLifetime: MAX_LIFETIME_S,
        }));
      } catch (e) {
        const info = refusalOf(e);
        return refuse(e instanceof Error ? e.message.replace(/^uniswapx: /, "") : String(e), info ?? "policy_refused");
      }
      const orderHash = uniswapXOrderHash(order, chainId);
      if (typeof apiQuote.orderId !== "string" || !same(apiQuote.orderId, orderHash)) return refuse("the API's orderId is not the hash of the order it encoded", "policy_refused");
      // Expected: where a Dutch auction starts (the API sets the floor at the user's slippage under it; its own
      // `output.amount` estimate sits a few bps above the start, live 2026-12-04). A Priority order's amount is its
      // floor: the API's estimate, never under it.
      const out = order.outputs[0]!;
      const expected = "amount" in out ? uintOf(apiQuote.expectedAmountOut) ?? uintOf(apiQuote.output?.amount) ?? out.amount : out.startAmount;
      const destAmount = expected > floor ? expected : floor;
      if (bps !== undefined && floor < slippageFloor(destAmount, bps)) {
        return refuse(`the order pays at worst ${((destAmount - floor) * 10_000n) / destAmount} bps under the quote, beyond the ${bps} bps slippage`, "price_check_failed");
      }
      const intentId = `${UNISWAPX_PROVIDER}:${chainId}:${orderHash}`;
      if (!dry) {
        for (const [k, v] of contexts) if (Date.now() - v.at > MAX_LIFETIME_S * 1000) contexts.delete(k);
        contexts.set(intentId, {chainId, order, orderHash, routing: body!.routing as string, quote: apiQuote, placed: false, at: Date.now()});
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
        etaSeconds: type === "Priority" ? 10 : 60,
        reliability: 0.9,
        validUntilMs: Math.min(Date.now() + 60_000, deadline * 1000),
        providerData: {orderType: type, reactor, orderHash, swapper, deadline: String(deadline)},
      };
    },

    async buildDeposit(quote: Quote): Promise<UnsignedTx> {
      const ctx = contextOf(quote.intentId);
      if (ctx.placed) throw refusal("policy_refused", "uniswapx: this order was placed already");
      return {
        chain: `eip155:${ctx.chainId}`, to: ctx.order.info.reactor, value: "0", chainId: ctx.chainId,
        // Permit2 holds the allowance; the signature lets the reactor (the spender) pull exactly the input once.
        approvalAddress: PERMIT2_ADDRESS,
        typedData: JSON.stringify(uniswapXTypedData(ctx.order, ctx.chainId)),
      };
    },

    async registerSignedOrder(intentId: string, signature: string): Promise<void> {
      const ctx = contextOf(intentId);
      if (ctx.placed) return;
      // The API takes a 65-byte signature only.
      if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature)) throw refusal("policy_refused", "uniswapx: the signature is not 65 bytes (the Trading API takes no other)");
      const td = uniswapXTypedData(ctx.order, ctx.chainId);
      const signer = await recoverTypedDataAddress({...td, signature} as never).catch(() => null);
      if (!signer || !same(signer, ctx.order.info.swapper)) throw refusal("policy_refused", `uniswapx: the order is not signed by its swapper ${ctx.order.info.swapper}`);
      if (Number(ctx.order.info.deadline.toString()) - Math.floor(Date.now() / 1000) < 15) throw refusal("quote_expired", "uniswapx: the order would expire before a filler can fill it — refresh the quote");
      const r = await api("/order", {method: "POST", body: {signature, quote: ctx.quote, routing: ctx.routing}});
      if (!r.ok) throw refusal(typeof r.info === "string" ? r.info : r.info?.reason ?? "upstream_unavailable", `uniswapx: the API refused the order (${r.why})`);
      ctx.placed = true;
    },

    async trackIntent(ref: IntentRef): Promise<IntentStatus> {
      const m = /^uniswapx:(\d{1,10}):(0x[0-9a-fA-F]{64})$/.exec(ref.intentId);
      if (!m) return {state: "pending"};
      const r = await api(`/orders?orderId=${m[2]}`, {method: "GET"});
      const orders = r.ok && r.body && typeof r.body === "object" ? (r.body as {orders?: unknown}).orders : undefined;
      const order = Array.isArray(orders) ? (orders as {orderId?: unknown}[]).find((o) => typeof o?.orderId === "string" && same(o.orderId, m[2]!)) : undefined;
      return order ? uniswapXIntentStatus(order as {orderStatus?: unknown; txHash?: unknown}) : {state: "pending"};
    },
  };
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
    if (typeof tx.typedData !== "string") return notes.note("the build is not a UniswapX order", "policy_refused");
    if (!tx.approvalAddress || !same(tx.approvalAddress, PERMIT2_ADDRESS)) return notes.note("the order asks to approve another spender than Permit2", "vault_mismatch");
    const order = uniswapXOrderFromTypedData(tx.typedData, chainId);
    const reactor = reactors[order.type];
    if (!reactor || !same(tx.to, reactor)) return notes.note("the build names another reactor", "vault_mismatch");
    const swapper = params.sender ?? quote.providerData?.swapper;
    if (!isAddr(swapper)) return notes.note("the signing account is not known", "policy_refused");
    const min = BigInt(quote.minDestAmount);
    if (params.minAmountOut !== undefined && min < BigInt(params.minAmountOut)) return notes.note("the order's minimum is under the floor", "price_check_failed");
    const {floor} = checkUniswapXOrder(order, {
      chainId, reactor, swapper, tokenIn: src.contract, amountIn: BigInt(params.amountIn), tokenOut: isNative(params.destToken) ? ZERO : params.destToken,
      recipient: params.destAddress, minAmountOut: min, now: Math.floor(Date.now() / 1000), maxLifetime: MAX_LIFETIME_S,
    });
    if (floor !== min) return notes.note("the order's floor is not the quote's minimum", "price_check_failed");
    return null;
  } catch (e) {
    const text = e instanceof Error ? e.message.replace(/^uniswapx: /, "") : String(e);
    const info = refusalOf(e);
    return info ? notes.note(text, info) : text;
  }
}

/**
 * The app's side of UniswapX behind a backend: `remoteProvider({name: "uniswapx", baseUrl, ...uniswapXPins})`. The
 * backend (with the key) quotes, builds and submits; the app signs only an order its own {@link uniswapXVerifyBuild}
 * accepted. Orders call nothing: no call targets; Permit2 is the only spender.
 */
export const uniswapXPins: RemotePins = Object.freeze({
  callTargets: (_chain: string): readonly string[] => [],
  spenders: (chain: string): readonly string[] => (UNISWAPX_REACTORS[chainIdOfCaip(chain)] ? [PERMIT2_ADDRESS] : []),
  verifyBuild: uniswapXVerifyBuild,
  reasonOf: (refusalText: string) => notes.reasonOf(refusalText),
});
