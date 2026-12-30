/**
 * 1inch Fusion+ as a cross-chain swap2 provider: EVM → EVM, gasless for the maker. The account approves the router once
 * and signs a Limit Order Protocol v4 order (EIP-712); a whitelisted resolver fills it into a source escrow and funds a
 * destination escrow for the receiver; the maker's secret then opens both.
 *
 * - `GET /fusion-plus/quoter/v1.2/quote/receive` prices it: auction presets, both chains' escrow factories, the
 *   timelocks, the safety deposits, the resolver whitelist and fee.
 * - The order is built on the device from those values exactly as 1inch's SDK builds it (`order.ts`), locked with the
 *   hash of a secret drawn here, and checked (`checkFusionPlusOrder`) before it is shown: the pinned factory, the user as
 *   maker, the receiver, the destination chain and token, the minimum, one fill, no extra call, bounded timelocks.
 * - `registerSignedOrder` keeps the secret in the {@link FusionPlusOrderStore} first, then sends the order to
 *   `POST /fusion-plus/relayer/v1.2/submit`, only when the signature recovers to the maker.
 * - `trackIntent` reads `GET /fusion-plus/orders/v1.2/order/status/{orderHash}`. While the order is pending it asks which
 *   fills are ready for the secret, proves each on both chains over this provider's own RPCs (`checkFusionPlusEscrows`)
 *   and only then sends the secret (`POST /fusion-plus/relayer/v1.2/submit/secret`).
 *
 * The provider runs where the secret lives: on the device. The secret is drawn there, kept in the app's
 * {@link FusionPlusOrderStore} (its secure storage) under the order hash before the order leaves, and handed out by the
 * device after its own RPCs proved both escrows. The API key stays on the app's backend: the device's `baseUrl` is a
 * proxy that adds it ({@link oneInchFusionPlusProxy} from `./server`), and under React Native the provider refuses a key.
 *
 * The secret is what completes the swap: without it the resolver cannot take the input and the receiver is not paid; the
 * input goes back to the maker when the source escrow is cancelled (after its cancellation stage). So `trackIntent` must
 * keep being called until the swap is final. The maker has no call on the escrows: a refund is the resolver's, or anyone's
 * with 1inch's access token after the public cancellation stage.
 */
import {getAddress, keccak256, recoverTypedDataAddress, toHex, type Hex} from "viem";
import {evmRef, isEvm, sourceAssetOf, timeoutSignal} from "@anywalletkit/protocol-swap2-core/util";
import {httpRefusal, refusal, refusalOf, type Swap2RefusalInfo, type Swap2RefusalReason} from "@anywalletkit/protocol-swap2-core/errors";
import {slippageFloor} from "@anywalletkit/protocol-swap2-core/validate";
import type {Asset, CrossChainProvider, IntentRef, IntentStatus, Quote, QuoteParams, UnsignedTx} from "@anywalletkit/protocol-swap2-core/types";
import {ccAssetByToken} from "@anywalletkit/swap2-assets";
import {fusionOrderStruct, fusionTypedData, type LopOrder} from "@anywalletkit/protocol-swap2-1inch/fusion";
import {fusionWhitelist} from "@anywalletkit/protocol-swap2-1inch/fusion-provider";
import {ONEINCH_NATIVE, oneInchChain, oneInchExactAllowanceOnly} from "@anywalletkit/protocol-swap2-1inch/router";
import {buildFusionPlusOrder, checkFusionPlusOrder, packTimelocks, type FusionPlusTimelocks} from "./order.js";
import {checkFusionPlusEscrows, type FusionPlusRpc} from "./escrow.js";

export const ONEINCH_FUSION_PLUS_PROVIDER = "oneinch_fusion_plus";
export const ONEINCH_FUSION_PLUS_DEFAULT_BASE_URL = "https://api.1inch.com";
const ZERO = "0x0000000000000000000000000000000000000000";

export interface FusionPlusChain {
  /** The escrow factory: the source factory of orders from this chain, the destination factory of orders to it. */
  factory: string;
  srcImplementation: string;
  dstImplementation: string;
  /** The order's stand-in taker asset (its `transferFrom` succeeds without moving anything). */
  trueErc20: string;
  /** Confirmations an escrow's deployment needs here before the secret is handed out. */
  confirmations: number;
}

const FACTORY = "0x03a25b3215A0e5c15cF23AC4D2e5Cf86C0ff7EfA";
const SRC_IMPL = "0x30476B0Bf2f73F78A75488742920Da7Ff76c0Ca0";
const DST_IMPL = "0x5cD822f1C70469C36898aA98516A48F4aa04c73A";
const TRUE_ERC20 = "0xDa0000d4000015A526378bB6faFc650Cea5966F8";
const chain = (confirmations: number): FusionPlusChain => ({factory: FACTORY, srcImplementation: SRC_IMPL, dstImplementation: DST_IMPL, trueErc20: TRUE_ERC20, confirmations});

/**
 * The chains Fusion+ escrows are pinned on (1inch cross-chain SDK 2.2.4 `deployments.ts`). Read on 2026-12-12 from two
 * RPC operators per chain: the factory's runtime code is the same 11,325 bytes on eleven chains, its
 * `ESCROW_SRC_IMPLEMENTATION()` and `ESCROW_DST_IMPLEMENTATION()` return the implementations pinned here (each with
 * code), the chain's Aggregation Router V6 is in its code (its Limit Order Protocol), and `TrueERC20` has code. Sourcify
 * records the factory (cross-chain-swap `EscrowFactory`, solc 0.8.23) on Ethereum, Base and Arbitrum.
 * Robinhood Chain, Monad, HyperEVM and Arc have their own deployments in the SDK, and zkSync another factory: not
 * pinned. The first version enables five of the eleven: Ethereum, BNB Chain, Polygon, Base and Arbitrum. `confirmations`
 * are this module's: how deep a deployment must be before it counts.
 */
export const FUSION_PLUS_CHAINS: Readonly<Record<number, FusionPlusChain>> = Object.freeze({
  1: chain(3),
  56: chain(15),
  137: chain(32),
  8453: chain(20),
  42161: chain(20),
});

/** The slippage an order's minimum is held to when the request names none. */
export const FUSION_PLUS_DEFAULT_SLIPPAGE_BPS = 100;
/** The highest slippage accepted (bps), as for Classic and Fusion. */
export const FUSION_PLUS_MAX_SLIPPAGE_BPS = 2000;
/** The longest an order may stay fillable from now: its auction plus 12 s. */
const MAX_LIFETIME_S = 1800;
/** The default for {@link OneInchFusionPlusProviderConfig.maxLockSeconds}. */
export const FUSION_PLUS_DEFAULT_MAX_LOCK_S = 86_400;
/** The secret is not handed out this close to the destination escrow's cancellation. */
export const FUSION_PLUS_DISCLOSURE_MARGIN_S = 60;
/** Orders kept between quote and registration (oldest dropped first). */
const MAX_CONTEXTS = 1000;

export type FusionPlusPreset = "fast" | "medium" | "slow" | "recommended";

/**
 * Where the provider keeps a placed order and its secret until the swap is final: by order hash, a JSON string. The
 * secret opens the escrows — keep it as you would keep a key (the app's secure storage, never logged or backed up in
 * plain), and durable: a device that loses it before the fill leaves the input locked until the source escrow's
 * cancellation. The default is in memory, for tests and a Node process only: under React Native an execution quote is
 * refused without a store, since the swap must survive the app being closed.
 */
export interface FusionPlusOrderStore {
  save(orderHash: string, valueJson: string): void | Promise<void>;
  load(orderHash: string): string | undefined | Promise<string | undefined>;
  clear(orderHash: string): void | Promise<void>;
}
export function inMemoryFusionPlusStore(): FusionPlusOrderStore {
  const map = new Map<string, string>();
  return {save: (k, v) => void map.set(k.toLowerCase(), v), load: (k) => map.get(k.toLowerCase()), clear: (k) => void map.delete(k.toLowerCase())};
}

export type OneInchApiKey = string | (() => string | undefined) | undefined;

export interface OneInchFusionPlusProviderConfig {
  enabled?: boolean;
  /** 1inch Business API key, or a getter: a Node process only (under React Native the provider refuses one). */
  apiKey?: OneInchApiKey;
  /**
   * The API origin (`{baseUrl}/fusion-plus/...`). In an app: the backend's proxy that adds the key
   * ({@link oneInchFusionPlusProxy}); with a `baseUrl` and no key, requests go out without one. https only (http for localhost).
   */
  baseUrl?: string;
  /** Chains to quote between (default: every chain in {@link FUSION_PLUS_CHAINS}). */
  enabledChains?: readonly number[];
  /**
   * JSON-RPC endpoints per chain id, for both chains of a swap: the escrows are proven over them before the secret is
   * handed out. An execution quote is refused without them.
   */
  rpcUrls?: Readonly<Record<number, readonly string[]>>;
  /** Replaces the JSON-RPC transport (tests, a custom client). */
  rpc?: FusionPlusRpc;
  /** Where placed orders and their secrets live until the swap is final: the app's secure storage (default: in memory, not under React Native). */
  store?: FusionPlusOrderStore;
  /** Which auction preset to sign (default: the one 1inch recommends). Single-fill presets only. */
  preset?: FusionPlusPreset;
  /** The highest resolver fee accepted, in basis points (default 100 = 1 %). */
  maxResolverFeeBps?: number;
  /** The slippage the auction's end is held to when the request names none (default {@link FUSION_PLUS_DEFAULT_SLIPPAGE_BPS}). */
  defaultSlippageBps?: number;
  /**
   * The longest the input may sit in the source escrow before anyone may return it to the maker, in seconds (the order's
   * `srcPublicCancellation` stage; default {@link FUSION_PLUS_DEFAULT_MAX_LOCK_S}).
   */
  maxLockSeconds?: number;
  /** Confirmations per chain id, replacing {@link FUSION_PLUS_CHAINS}' (at least 1). */
  confirmations?: Readonly<Record<number, number>>;
  /** Why a ready fill was not given the secret (never the secret itself): wire it to your logs. */
  onDisclosureRefused?: (orderHash: string, reason: string, details?: Record<string, string>) => void;
  /** How long any one API or RPC request may take (default 10 000 ms). */
  timeoutMs?: number;
}

interface PresetData {
  auctionDuration: number;
  startAuctionIn: number;
  initialRateBump: number;
  auctionStartAmount: string;
  auctionEndAmount: string;
  points: {delay: number; coefficient: number}[];
  allowPartialFills: boolean;
  allowMultipleFills: boolean;
  gasCost: {gasBumpEstimate: number; gasPriceEstimate: string};
  exclusiveResolver: string | null;
  secretsCount: number;
}
interface QuoterResponse {
  quoteId: string | null;
  srcTokenAmount: string;
  dstTokenAmount: string;
  presets: Record<string, PresetData | undefined>;
  srcEscrowFactory: string;
  dstEscrowFactory: string;
  recommendedPreset: string;
  whitelist: string[];
  timeLocks: Record<keyof FusionPlusTimelocks, number>;
  srcSafetyDeposit: string;
  dstSafetyDeposit: string;
  feeInfo?: {resolverFee?: {receiver: string; bps: number; whitelistDiscountPercent: number}; integratorFee?: {receiver: string; bps: number; share: number}};
}

/** A placed order as the store keeps it: what proving its escrows and opening them needs. */
interface FusionPlusRecord {
  v: 1;
  srcChainId: number;
  dstChainId: number;
  orderHash: Hex;
  secret: Hex;
  hashlock: Hex;
  maker: string;
  makerAsset: string;
  makingAmount: string;
  receiver: string;
  dstToken: string;
  minAmountOut: string;
  srcSafetyDeposit: string;
  dstSafetyDeposit: string;
  timelocks: string;
  expiration: string;
  disclosed: boolean;
}

/** An order between `getQuote` and its registration. */
interface FusionPlusContext {
  record: FusionPlusRecord;
  router: string;
  order: LopOrder;
  extension: Hex;
  quoteId: string;
  placed: boolean;
  at: number;
}

const STAGE_KEYS = ["srcWithdrawal", "srcPublicWithdrawal", "srcCancellation", "srcPublicCancellation", "dstWithdrawal", "dstPublicWithdrawal", "dstCancellation"] as const;
const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const uintOf = (v: unknown): bigint | null => (typeof v === "string" && /^\d{1,78}$/.test(v) ? BigInt(v) : typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null);
const short = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").slice(0, 120);
const randomHex = (bytes: number): Hex => {
  const b = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(b);
  return toHex(b);
};
const isNativeToken = (t: string) => /^0x0{40}$/.test(t) || same(t, ONEINCH_NATIVE);
const validSlippage = (bps: number) => Number.isInteger(bps) && bps > 0 && bps < FUSION_PLUS_MAX_SLIPPAGE_BPS;

/** The key for one request: printable ASCII without spaces, or nothing. A throwing getter is "no key". */
function readKey(source: OneInchApiKey): string | undefined {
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
  const url = (baseUrl ?? ONEINCH_FUSION_PLUS_DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
  if (/^https:\/\/[^\s/?#@]+(?:\/[^\s?#]*)?$/i.test(url)) return url;
  if (/^http:\/\/(?:localhost|127\.0\.0\.1)(?::[0-9]{1,5})?(?:\/[^\s?#]*)?$/i.test(url)) return url;
  throw new Error("1inch fusion+: baseUrl must be an https:// origin (http only for localhost) — the API key is sent to it");
}

/** The swap's id: both chains and the order hash. */
export function fusionPlusIntentId(srcChainId: number, dstChainId: number, orderHash: string): string {
  return `${ONEINCH_FUSION_PLUS_PROVIDER}:${srcChainId}:${dstChainId}:${orderHash.toLowerCase()}`;
}
function readIntentId(id: string): {srcChainId: number; dstChainId: number; orderHash: Hex} | null {
  const m = /^oneinch_fusion_plus:(\d{1,10}):(\d{1,10}):(0x[0-9a-f]{64})$/.exec(id);
  return m ? {srcChainId: Number(m[1]), dstChainId: Number(m[2]), orderHash: m[3] as Hex} : null;
}

/**
 * The engine's state for a Fusion+ order status (`GET /order/status`). An order with a fill is never final until it is
 * executed or refunded: its input sits in a source escrow.
 */
export function fusionPlusIntentStatus(body: {status?: unknown; fills?: unknown}): IntentStatus {
  const fills = Array.isArray(body.fills) ? (body.fills as {escrowEvents?: unknown}[]) : [];
  const events = fills.flatMap((f) => (Array.isArray(f?.escrowEvents) ? (f.escrowEvents as {transactionHash?: unknown; side?: unknown; action?: unknown}[]) : []));
  const payout = events.find((e) => e?.side === "dst" && e?.action === "withdrawn" && typeof e.transactionHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(e.transactionHash))?.transactionHash as string | undefined;
  switch (body.status) {
    case "executed": return {state: "completed", ...(payout ? {destTxHash: payout} : {})};
    case "refunded": return {state: "refunded"};
    case "refunding": return {state: "refund-pending"};
    case "expired": return fills.length ? {state: "pending", depositReceived: true} : {state: "expired"};
    case "cancelled": return fills.length ? {state: "pending", depositReceived: true} : {state: "cancelled"};
    default: return fills.length ? {state: "pending", depositReceived: true} : {state: "pending"};
  }
}

const isFinal = (s: IntentStatus) => s.state === "completed" || s.state === "refunded" || s.state === "expired" || s.state === "cancelled";

export function oneInchFusionPlusProvider(config: OneInchFusionPlusProviderConfig = {}): CrossChainProvider {
  if (config.apiKey !== undefined && onReactNative()) {
    throw new Error("1inch fusion+: the 1inch API key belongs on a server — in a React Native app it would ship in the bundle. Put oneInchFusionPlusProxy({apiKey}) on your backend and give the app's provider its URL as baseUrl.");
  }
  // Without a key the API is reached only through a proxy that adds one.
  const proxied = config.baseUrl !== undefined;
  const keyOk = () => proxied || readKey(config.apiKey) !== undefined;
  const origin = apiOrigin(config.baseUrl);
  const timeoutMs = config.timeoutMs ?? 10_000;
  const enabledChains = config.enabledChains ? new Set(config.enabledChains) : null;
  const maxResolverFee = BigInt(config.maxResolverFeeBps ?? 100) * 10n;
  const maxLockSeconds = config.maxLockSeconds ?? FUSION_PLUS_DEFAULT_MAX_LOCK_S;
  if (config.defaultSlippageBps !== undefined && !validSlippage(config.defaultSlippageBps)) throw new Error(`1inch fusion+: defaultSlippageBps must be an integer from 1 to ${FUSION_PLUS_MAX_SLIPPAGE_BPS - 1}`);
  if (!Number.isSafeInteger(maxLockSeconds) || maxLockSeconds <= 0) throw new Error("1inch fusion+: maxLockSeconds must be a positive integer");
  for (const [id, n] of Object.entries(config.confirmations ?? {})) if (!Number.isSafeInteger(n) || n < 1) throw new Error(`1inch fusion+: confirmations for chain ${id} must be a positive integer`);
  const durable = config.store !== undefined;
  const store = config.store ?? inMemoryFusionPlusStore();
  const contexts = new Map<string, FusionPlusContext>();

  const chainIdOf = (caip2: string): number | null => {
    if (!isEvm(caip2)) return null;
    const id = evmRef(caip2);
    return FUSION_PLUS_CHAINS[id] && oneInchChain(id) && (!enabledChains || enabledChains.has(id)) ? id : null;
  };
  const hasRpc = (id: number) => !!config.rpc || !!config.rpcUrls?.[id]?.length;
  const confirmationsOf = (id: number) => config.confirmations?.[id] ?? FUSION_PLUS_CHAINS[id]!.confirmations;

  /** JSON-RPC over the configured endpoints, the first that answers. */
  const rpc: FusionPlusRpc = config.rpc ?? (async (chainId, method, params) => {
    let last: unknown;
    for (const url of config.rpcUrls?.[chainId] ?? []) {
      try {
        const res = await fetch(url, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({jsonrpc: "2.0", id: 1, method, params}), signal: timeoutSignal(timeoutMs)});
        const body = await res.json() as {result?: unknown; error?: {message?: unknown}};
        if (body.error) throw new Error(short(body.error.message));
        return body.result ?? null;
      } catch (e) {
        last = e;
      }
    }
    throw last instanceof Error ? last : new Error(`1inch fusion+: no RPC for chain ${chainId}`);
  });

  type Answer = {ok: true; body: unknown} | {ok: false; why: string; status?: number; unknown?: boolean; cause?: unknown; info?: Swap2RefusalReason | Swap2RefusalInfo};
  async function api(path: string, init: {method: "GET" | "POST"; body?: unknown}, signal?: AbortSignal): Promise<Answer> {
    const key = readKey(config.apiKey);
    if (!key && !proxied) return {ok: false, why: "no API key configured", info: "policy_refused"};
    let res: Response;
    try {
      res = await fetch(`${origin}/fusion-plus${path}`, {
        method: init.method, redirect: "error", signal: signal ?? timeoutSignal(timeoutMs),
        headers: {...(key ? {authorization: `Bearer ${key}`} : {}), accept: "application/json", ...(init.body !== undefined ? {"content-type": "application/json"} : {})},
        ...(init.body !== undefined ? {body: JSON.stringify(init.body)} : {}),
      });
    } catch (e) {
      return {ok: false, why: `API unreachable (${e instanceof Error ? e.name : "error"})`, unknown: true, cause: e, ...(signal?.aborted ? {} : {info: "upstream_unavailable" as const})};
    }
    if (res.redirected) return {ok: false, why: "the API answered through a redirect", info: "policy_refused"};
    const text = await res.text().catch(() => "");
    let body: unknown = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = null; }
    if (res.status === 429) return {ok: false, status: 429, why: "rate limited (HTTP 429)", info: httpRefusal(429, res.headers?.get?.("retry-after")) ?? "rate_limited"};
    if (res.status === 401 || res.status === 403) return {ok: false, status: res.status, why: `API key rejected (HTTP ${res.status})`, info: httpRefusal(res.status) ?? "policy_refused"};
    if (!res.ok) {
      const b = (body ?? {}) as {description?: unknown; error?: unknown; message?: unknown};
      const msg = short(b.description ?? b.error ?? b.message ?? text);
      const info = res.status >= 500 ? "upstream_unavailable" as const : /liquidity|amount is too small|not enough|no quotes?/i.test(msg) ? "insufficient_liquidity" as const : undefined;
      return {ok: false, status: res.status, why: `HTTP ${res.status}${msg ? `: ${msg}` : ""}`, ...(info ? {info} : {}), ...(res.status >= 500 ? {unknown: true} : {})};
    }
    return {ok: true, body};
  }

  function contextOf(intentId: string): FusionPlusContext {
    const ctx = contexts.get(intentId);
    if (!ctx) throw refusal("policy_refused", "1inch fusion+: this order is not one this provider built (a dry quote cannot be executed); refresh the quote");
    return ctx;
  }
  async function loadRecord(orderHash: string): Promise<FusionPlusRecord | undefined> {
    try {
      const raw = await store.load(orderHash);
      const r = raw ? JSON.parse(raw) as FusionPlusRecord : undefined;
      return r && r.v === 1 && same(r.orderHash, orderHash) ? r : undefined;
    } catch {
      return undefined;
    }
  }

  /** Hands the secret to the relayer for each ready fill the chain proves; never throws. */
  async function disclose(record: FusionPlusRecord): Promise<void> {
    if (record.disclosed) return;
    const refused = (reason: string, details?: Record<string, string>) => {
      try { config.onDisclosureRefused?.(record.orderHash, reason, details); } catch { /* diagnostics never break tracking */ }
    };
    const ready = await api(`/orders/v1.2/order/ready-to-accept-secret-fills/${record.orderHash}`, {method: "GET"});
    if (!ready.ok) return;
    const fills = (ready.body as {fills?: unknown} | null)?.fills;
    if (!Array.isArray(fills) || !fills.length) return;
    // One secret, one fill: anything else is not this order's.
    const fill = fills[0] as {idx?: unknown; srcEscrowDeployTxHash?: unknown; dstEscrowDeployTxHash?: unknown};
    if (fills.length !== 1 || fill?.idx !== 0 || typeof fill.srcEscrowDeployTxHash !== "string" || typeof fill.dstEscrowDeployTxHash !== "string") return refused("fill-shape");
    const src = FUSION_PLUS_CHAINS[record.srcChainId], dst = FUSION_PLUS_CHAINS[record.dstChainId];
    if (!src || !dst) return refused("chain-not-pinned");
    const check = await checkFusionPlusEscrows(rpc, {srcTx: fill.srcEscrowDeployTxHash, dstTx: fill.dstEscrowDeployTxHash}, {
      srcChainId: record.srcChainId, dstChainId: record.dstChainId, orderHash: record.orderHash, hashlock: record.hashlock, maker: record.maker, makerAsset: record.makerAsset,
      makingAmount: BigInt(record.makingAmount), receiver: record.receiver, dstToken: record.dstToken, minAmountOut: BigInt(record.minAmountOut),
      srcSafetyDeposit: BigInt(record.srcSafetyDeposit), dstSafetyDeposit: BigInt(record.dstSafetyDeposit), timelocks: BigInt(record.timelocks),
    }, {srcFactory: src.factory, srcImplementation: src.srcImplementation, dstFactory: dst.factory, dstImplementation: dst.dstImplementation, srcConfirmations: confirmationsOf(record.srcChainId), dstConfirmations: confirmationsOf(record.dstChainId)},
    Math.floor(Date.now() / 1000), FUSION_PLUS_DISCLOSURE_MARGIN_S);
    if (!check.ok) return refused(check.reason, check.details);
    const sent = await api("/relayer/v1.2/submit/secret", {method: "POST", body: {orderHash: record.orderHash, secret: record.secret}});
    if (!sent.ok) return refused("relayer-refused-secret", {why: sent.why});
    record.disclosed = true;
    try { await store.save(record.orderHash, JSON.stringify(record)); } catch { /* sent: a second send is harmless */ }
  }

  return {
    name: ONEINCH_FUSION_PLUS_PROVIDER,
    // The router is also Classic's and Fusion's spender: an allowance left on it could be spent by any order the account signs.
    exactAllowanceOnly: oneInchExactAllowanceOnly,
    enabled: () => (config.enabled ?? true) && keyOk(),
    supportsChain: (caip2: string) => chainIdOf(caip2) !== null,
    supportsChainPair: (from: string, to: string) => from !== to && chainIdOf(from) !== null && chainIdOf(to) !== null,
    supportsRoute: (from: Asset, to: Asset) => {
      if (from.chain === to.chain || chainIdOf(from.chain) === null || chainIdOf(to.chain) === null) return false;
      // A native-coin sale needs 1inch's native order factory: not supported.
      return !(isNativeToken(from.token) || from.token === ccAssetByToken(from.chain, ZERO)?.symbol);
    },

    async getQuote(params: QuoteParams, signal?: AbortSignal): Promise<Quote | null> {
      const refuse = (why: string, info?: Swap2RefusalReason | Swap2RefusalInfo): null => {
        params.onRefusal?.(`1inch fusion+: ${why}`, typeof info === "string" ? {reason: info} : info);
        return null;
      };
      if (params.flex) return refuse("amount-flexible deposits are not supported", "unsupported_pair");
      if (params.sourceChain === params.destChain) return refuse("cross-chain swaps only", "unsupported_pair");
      const srcChainId = chainIdOf(params.sourceChain), dstChainId = chainIdOf(params.destChain);
      if (srcChainId === null || dstChainId === null) return refuse(`Fusion+ is not enabled between ${params.sourceChain} and ${params.destChain}`, "unsupported_pair");
      const src = sourceAssetOf(params);
      if (!src) return refuse(`unknown source token ${params.sourceToken}`, "unsupported_pair");
      if (!src.contract) return refuse("selling the native coin through Fusion+ is not supported; sell its wrapped token", "unsupported_pair");
      const tokenIn = getAddress(src.contract);
      const nativeOut = isNativeToken(params.destToken);
      if (!nativeOut && !isAddr(params.destToken)) return refuse("destination token must be an EVM address", "unsupported_pair");
      if (nativeOut && !ccAssetByToken(params.destChain, ZERO)) return refuse(`the native coin on chain ${dstChainId} is not a catalog asset here`, "unsupported_pair");
      const dstToken = nativeOut ? ZERO : getAddress(params.destToken);
      let amountIn: bigint;
      try { amountIn = BigInt(params.amountIn); } catch { return refuse("amount is not an integer"); }
      if (amountIn <= 0n) return refuse("amount must be positive");
      if (!isAddr(params.destAddress)) return refuse("recipient must be an EVM address", "recipient_mismatch");
      if (!keyOk()) return refuse("no API key and no proxy configured (1inch needs a key; keep it on a server)", "policy_refused");
      const dry = params.dry !== false;
      if (!dry && (!hasRpc(srcChainId) || !hasRpc(dstChainId))) return refuse("no RPC configured for both chains: the escrows are proven on chain before the secret is handed out", "upstream_unavailable");
      if (!dry && !durable && onReactNative()) return refuse("no order store configured: the secret must outlive the app being closed", "policy_refused");
      const bps = params.slippageBps ?? config.defaultSlippageBps ?? FUSION_PLUS_DEFAULT_SLIPPAGE_BPS;
      if (!validSlippage(bps)) return refuse(`invalid slippage (this module accepts under ${FUSION_PLUS_MAX_SLIPPAGE_BPS / 100}%)`, "price_check_failed");
      // The maker signs: the engine's account on an execution quote; on a dry quote the refund address or the recipient.
      const makerRaw = isAddr(params.sender) ? params.sender : isAddr(params.refundAddress) ? params.refundAddress : params.destAddress;
      const maker = getAddress(makerRaw), receiver = getAddress(params.destAddress);
      const srcPins = FUSION_PLUS_CHAINS[srcChainId]!, dstPins = FUSION_PLUS_CHAINS[dstChainId]!;
      const router = oneInchChain(srcChainId)!.router;

      const q = new URLSearchParams({
        srcChain: String(srcChainId), dstChain: String(dstChainId), srcTokenAddress: tokenIn, dstTokenAddress: nativeOut ? ONEINCH_NATIVE : dstToken,
        amount: amountIn.toString(), walletAddress: maker, enableEstimate: "true", isPermit2: "false",
      });
      const r = await api(`/quoter/v1.2/quote/receive?${q}`, {method: "GET"}, signal);
      if (!r.ok) return refuse(`quote: ${r.why}`, r.info);
      const body = r.body as QuoterResponse | null;
      if (!body || typeof body !== "object" || !body.presets || typeof body.presets !== "object" || !body.timeLocks) return refuse("malformed quote", "upstream_unavailable");
      if (typeof body.quoteId !== "string" || !body.quoteId) return refuse("the quote has no id (it cannot be placed)", "upstream_unavailable");
      if (!isAddr(body.srcEscrowFactory) || !same(body.srcEscrowFactory, srcPins.factory)) return refuse(`the quote names source escrow factory ${short(body.srcEscrowFactory)}, not the pinned one`, "vault_mismatch");
      if (!isAddr(body.dstEscrowFactory) || !same(body.dstEscrowFactory, dstPins.factory)) return refuse(`the quote names destination escrow factory ${short(body.dstEscrowFactory)}, not the pinned one`, "vault_mismatch");
      if (uintOf(body.srcTokenAmount) !== amountIn) return refuse("the quote prices another amount", "price_check_failed");
      if (!Array.isArray(body.whitelist) || !body.whitelist.length || body.whitelist.length > 64 || !body.whitelist.every(isAddr)) return refuse("malformed resolver whitelist", "upstream_unavailable");
      const stages = {} as FusionPlusTimelocks;
      for (const k of STAGE_KEYS) {
        const v = uintOf(body.timeLocks[k]);
        if (v === null) return refuse("malformed timelocks", "upstream_unavailable");
        stages[k] = v;
      }
      const srcDeposit = uintOf(body.srcSafetyDeposit), dstDeposit = uintOf(body.dstSafetyDeposit);
      if (srcDeposit === null || dstDeposit === null) return refuse("malformed safety deposits", "upstream_unavailable");
      const integrator = body.feeInfo?.integratorFee;
      if (integrator && (integrator.bps ?? 0) !== 0) return refuse("the quote carries an integrator fee — this module asks for none", "policy_refused");
      const resolver = body.feeInfo?.resolverFee;
      const resolverBps = resolver ? uintOf(resolver.bps) : 0n;
      const discount = resolver ? uintOf(resolver.whitelistDiscountPercent) : 0n;
      if (resolverBps === null || discount === null || discount > 100n || (resolverBps > 0n && !isAddr(resolver?.receiver))) return refuse("malformed resolver fee", "upstream_unavailable");

      // A single-fill preset: the one asked for, else the recommended one, else the first single-fill one.
      const single = (p: PresetData | undefined): p is PresetData => !!p && p.secretsCount === 1 && p.allowPartialFills === false && p.allowMultipleFills === false;
      const asked = config.preset && config.preset !== "recommended" ? config.preset : undefined;
      const presetName = asked ?? (single(body.presets[body.recommendedPreset]) ? body.recommendedPreset : ["fast", "medium", "slow"].find((n) => single(body.presets[n])));
      const preset = presetName ? body.presets[presetName] : undefined;
      if (!presetName || !preset) return refuse(asked ? `the quote has no ${asked} preset` : "every preset fills in parts (one secret per part): not supported", asked ? "upstream_unavailable" : "unsupported_pair");
      if (!single(preset)) return refuse(`the ${presetName} preset fills in parts (one secret per part): not supported`, "unsupported_pair");
      const takingAmount = uintOf(preset.auctionEndAmount), startAmount = uintOf(preset.auctionStartAmount), quoted = uintOf(body.dstTokenAmount);
      if (takingAmount === null || startAmount === null || takingAmount <= 0n) return refuse(`malformed ${presetName} preset`, "upstream_unavailable");
      // What the user can expect: the auction's start, never above the quote's estimate; the end is the minimum.
      const top = quoted !== null && quoted < startAmount ? quoted : startAmount;
      const destAmount = top > takingAmount ? top : takingAmount;
      if (params.minAmountOut !== undefined && takingAmount < BigInt(params.minAmountOut)) return refuse("the auction ends under the caller's floor", "price_check_failed");
      if (takingAmount < slippageFloor(destAmount, bps)) return refuse(`the auction ends ${((destAmount - takingAmount) * 10_000n) / destAmount} bps under the quote, beyond the ${bps} bps slippage`, "price_check_failed");

      const now = BigInt(Math.floor(Date.now() / 1000));
      const secret = randomHex(32);
      const hashlock = keccak256(secret);
      const hasFees = resolverBps > 0n;
      let built: {order: LopOrder; extension: Hex};
      let checked;
      try {
        const startTime = now + BigInt(preset.startAuctionIn);
        built = buildFusionPlusOrder({
          maker, receiver, makerAsset: tokenIn, makingAmount: amountIn, takingAmount, trueErc20: srcPins.trueErc20, now, startAuctionIn: BigInt(preset.startAuctionIn),
          saltBase: BigInt(randomHex(8)), nonce: BigInt(randomHex(5)),
          extension: {
            factory: srcPins.factory,
            auction: {
              gasBumpEstimate: BigInt(preset.gasCost.gasBumpEstimate), gasPriceEstimate: BigInt(preset.gasCost.gasPriceEstimate), duration: BigInt(preset.auctionDuration),
              initialRateBump: BigInt(preset.initialRateBump), points: preset.points.map((p) => ({coefficient: BigInt(p.coefficient), delay: BigInt(p.delay)})),
            },
            fees: {integratorFee: 0n, integratorShare: 0n, resolverFee: resolverBps * 10n, whitelistDiscountNumerator: 100n - (hasFees ? discount : 0n)},
            integratorFeeRecipient: ZERO, protocolFeeRecipient: hasFees ? getAddress(resolver!.receiver) : ZERO,
            whitelist: fusionWhitelist(body.whitelist, now, startTime, preset.exclusiveResolver),
            hashlock, dstChainId: BigInt(dstChainId), dstToken, srcSafetyDeposit: srcDeposit, dstSafetyDeposit: dstDeposit, timelocks: stages,
          },
        });
        checked = checkFusionPlusOrder(built.order, built.extension, {
          srcChainId, router, factory: srcPins.factory, trueErc20: srcPins.trueErc20, maker, tokenIn, amountIn, dstChainId, dstToken, receiver,
          minAmountOut: params.minAmountOut !== undefined ? BigInt(params.minAmountOut) : takingAmount, hashlock, now: Number(now.toString()), maxLifetime: MAX_LIFETIME_S, maxResolverFee, maxLockSeconds,
        });
      } catch (e) {
        return refuse(e instanceof Error ? e.message.replace(/^1inch fusion\+: /, "") : String(e), refusalOf(e) ?? "policy_refused");
      }
      const intentId = fusionPlusIntentId(srcChainId, dstChainId, checked.orderHash);
      if (!dry) {
        for (const [k, v] of contexts) if (Date.now() - v.at > MAX_LIFETIME_S * 1000) contexts.delete(k);
        contexts.set(intentId, {
          router, order: built.order, extension: built.extension, quoteId: body.quoteId, placed: false, at: Date.now(),
          record: {
            v: 1, srcChainId, dstChainId, orderHash: checked.orderHash, secret, hashlock, maker, makerAsset: tokenIn, makingAmount: amountIn.toString(), receiver, dstToken,
            minAmountOut: takingAmount.toString(), srcSafetyDeposit: srcDeposit.toString(), dstSafetyDeposit: dstDeposit.toString(), timelocks: packTimelocks(stages).toString(),
            expiration: checked.expiration.toString(), disclosed: false,
          },
        });
        while (contexts.size > MAX_CONTEXTS) contexts.delete(contexts.keys().next().value!);
      }
      const eta = preset.startAuctionIn + preset.auctionDuration + body.timeLocks.dstWithdrawal;
      return {
        provider: ONEINCH_FUSION_PLUS_PROVIDER,
        intentId,
        depositAddress: "",
        depositMemo: null,
        sourceAmount: amountIn.toString(),
        destAmount: destAmount.toString(),
        minDestAmount: takingAmount.toString(),
        // The resolver pays the fees out of what it adds above the minimum: nothing is taken from the input.
        feeUsd: 0,
        fees: [],
        gasless: true,
        etaSeconds: Number.isSafeInteger(eta) && eta > 0 ? eta : 300,
        reliability: 0.85,
        // A unix time in seconds (40 bits): exact as a Number.
        validUntilMs: Math.min(Date.now() + 60_000, Number(checked.expiration.toString()) * 1000),
        providerData: {
          quoteId: body.quoteId, preset: presetName, orderHash: checked.orderHash, maker, expiration: checked.expiration.toString(),
          srcEscrowFactory: srcPins.factory, dstEscrowFactory: dstPins.factory, resolverFeeBps: resolverBps.toString(),
          // How long the input may stay in the source escrow before anyone may return it, if the swap does not complete.
          refundAfterSeconds: stages.srcPublicCancellation.toString(),
        },
      };
    },

    async buildDeposit(quote: Quote): Promise<UnsignedTx> {
      const ctx = contextOf(quote.intentId);
      if (ctx.placed) throw refusal("policy_refused", "1inch fusion+: this order was placed already");
      if (quote.sourceAmount !== ctx.order.makingAmount.toString() || quote.minDestAmount !== ctx.order.takingAmount.toString()) throw refusal("policy_refused", "1inch fusion+: the quote does not match its order");
      return {
        chain: `eip155:${ctx.record.srcChainId}`, to: ctx.router, value: "0", chainId: ctx.record.srcChainId,
        // The router (the Limit Order Protocol) pulls the input into the source escrow when a resolver fills the order.
        approvalAddress: ctx.router,
        typedData: JSON.stringify(fusionTypedData(ctx.record.srcChainId, ctx.router, ctx.order)),
        orderExtension: ctx.extension,
      };
    },

    async registerSignedOrder(intentId: string, signature: string): Promise<void> {
      const ctx = contextOf(intentId);
      if (ctx.placed) return;
      if (typeof signature !== "string" || !/^0x(?:[0-9a-fA-F]{2}){64,65}$/.test(signature)) throw refusal("policy_refused", "1inch fusion+: the signature is malformed");
      const {record} = ctx;
      const td = fusionTypedData(record.srcChainId, ctx.router, ctx.order);
      // Only the maker's own signature over this exact order leaves the device.
      const signer = await recoverTypedDataAddress({domain: td.domain, types: td.types, primaryType: "Order", message: td.message, signature} as never).catch(() => null);
      if (!signer || !same(signer, ctx.order.maker)) throw refusal("policy_refused", `1inch fusion+: the order is not signed by its maker ${ctx.order.maker}`);
      if (BigInt(record.expiration) - BigInt(Math.floor(Date.now() / 1000)) < 30n) throw refusal("quote_expired", "1inch fusion+: the order would expire before a resolver can fill it — refresh the quote");
      // The secret is kept before the order leaves: a placed order whose secret is lost cannot complete.
      try {
        await store.save(record.orderHash, JSON.stringify(record));
      } catch (e) {
        throw refusal("upstream_unavailable", `1inch fusion+: the order's secret could not be stored (${e instanceof Error ? e.message : String(e)}); nothing was sent`);
      }
      const r = await api("/relayer/v1.2/submit", {method: "POST", body: {order: fusionOrderStruct(ctx.order), signature, quoteId: ctx.quoteId, extension: ctx.extension, srcChainId: record.srcChainId}});
      if (r.ok) {
        ctx.placed = true;
        return;
      }
      if (!r.unknown) {
        // The API answered and refused it: nothing is live.
        await Promise.resolve(store.clear(record.orderHash)).catch(() => {});
        throw Object.assign(refusal(typeof r.info === "string" ? r.info : r.info?.reason ?? "policy_refused", `1inch fusion+: the relayer refused the order (${r.why})`), {answered: true});
      }
      // No answer, or a 5xx: the order may have been taken. Ask once; if it is not known, it may still be: the engine
      // reports it as maybe placed and tracks it by its id, and the store keeps its secret.
      const known = await api(`/orders/v1.2/order/status/${record.orderHash}`, {method: "GET"});
      if (known.ok && known.body && typeof known.body === "object" && same(String((known.body as {orderHash?: unknown}).orderHash ?? ""), record.orderHash)) {
        ctx.placed = true;
        return;
      }
      throw Object.assign(new Error(`1inch fusion+: the order may have been placed — the relayer gave no answer (${r.why})`), {maybeSent: true, ...(r.cause !== undefined ? {cause: r.cause} : {})});
    },

    async trackIntent(ref: IntentRef): Promise<IntentStatus> {
      const id = readIntentId(ref.intentId);
      if (!id) return {state: "pending"};
      const record = await loadRecord(id.orderHash);
      const r = await api(`/orders/v1.2/order/status/${id.orderHash}`, {method: "GET"});
      if (!r.ok || !r.body || typeof r.body !== "object") {
        // An order the relayer never took (its registration got no answer) expires with its order.
        if (!r.ok && r.status === 404 && record && BigInt(record.expiration) + 600n < BigInt(Math.floor(Date.now() / 1000))) {
          await Promise.resolve(store.clear(id.orderHash)).catch(() => {});
          return {state: "expired"};
        }
        return {state: "pending"};
      }
      const status = fusionPlusIntentStatus(r.body as {status?: unknown; fills?: unknown});
      if (isFinal(status)) {
        if (record) await Promise.resolve(store.clear(id.orderHash)).catch(() => {});
        return status;
      }
      if (record && status.state === "pending" && (r.body as {status?: unknown}).status === "pending") await disclose(record).catch(() => {});
      return status;
    },
  };
}
