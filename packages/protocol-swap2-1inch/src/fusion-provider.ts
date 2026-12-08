/**
 * 1inch Fusion as a same-chain swap2 provider: a gasless Dutch-auction order. The account signs a Limit Order Protocol
 * v4 order (EIP-712) and approves the router once; a whitelisted resolver fills it and pays the gas.
 *
 * - `GET /fusion/quoter/v2.0/{chain}/quote/receive` prices it: presets of the auction (start and end amounts, duration,
 *   points), the settlement contract, the resolver whitelist, the resolver fee and the surplus share.
 * - The order is built on the device from those values exactly as 1inch's SDK builds it (`fusion.ts`), and checked
 *   (`checkFusionOrder`) before it is shown: a pinned settlement, the user as maker and as receiver, the minimum, no
 *   extra call. The minimum is the auction's end amount: the contracts never pay the receiver less.
 * - `registerSignedOrder` sends it to `POST /fusion/relayer/v2.0/{chain}/order/submit` only when the signature recovers
 *   to the maker; `GET /fusion/orders/v2.0/{chain}/order/status/{orderHash}` tracks it.
 *
 * The key stays on a server, as for Classic: under React Native the provider refuses one. Sales of the native coin
 * (1inch's native order factory) are not supported; a native-coin output is paid as the wrapped coin, unwrapped.
 */
import {getAddress, keccak256, recoverTypedDataAddress, toHex, type Hex} from "viem";
import {evmRef, isEvm, sourceAssetOf, timeoutSignal} from "@anywalletkit/protocol-swap2-core/util";
import {httpRefusal, refusal, refusalNotes, refusalOf, type Swap2RefusalInfo, type Swap2RefusalReason} from "@anywalletkit/protocol-swap2-core/errors";
import {slippageFloor} from "@anywalletkit/protocol-swap2-core/validate";
import type {Asset, CrossChainProvider, IntentRef, IntentStatus, Quote, QuoteParams, RemotePins, UnsignedTx} from "@anywalletkit/protocol-swap2-core/types";
import {ccAssetByToken} from "@anywalletkit/swap2-assets";
import {
  checkFusionOrder, encodeFusionExtension, fusionMakerTraits, fusionOrderStruct, fusionSalt, fusionTypedData,
  type FusionExtensionData, type FusionWhitelistEntry, type LopOrder,
} from "./fusion.js";
import {ONEINCH_MAX_SLIPPAGE_BPS, ONEINCH_NATIVE, oneInchChain, oneInchExactAllowanceOnly} from "./router.js";
import {apiOrigin, onReactNative, readKey, type OneInchApiKey} from "./api-key.js";

export const ONEINCH_FUSION_PROVIDER = "oneinch_fusion";
const ZERO = "0x0000000000000000000000000000000000000000";
const UINT256_MAX = (1n << 256n) - 1n;

/**
 * The settlement contracts a Fusion order may name, per chain: the one 1inch's quoter names there (live 2026-12-03),
 * each verified on Sourcify as limit-order-settlement's `SimpleSettlement` (exact match), with `postInteraction` in its
 * code and the chain's pinned router built in as its Limit Order Protocol. Ethereum's is a newer deployment than the
 * repository's `Settlement` at 0x2Ad5…; Robinhood Chain's is bound to its chain-specific router.
 *
 * Arbitrum, Optimism, Gnosis and Linea (added 2026-12-08): the quoter names 0x2Ad5… on each (live 2026-12-08), the
 * address 1inch's fusion-protocol repository records for them (`deployments/{arbitrum,optimistic,xdai,linea}`). On each
 * it is an exact match on Sourcify (creation and runtime code) as `SimpleSettlement`, built with the canonical router,
 * the access token 0xAccE55…C507 and the chain's wrapped native coin (constructor arguments and immutables of the
 * Sourcify record). Read on 2026-12-08 from two RPC operators per chain: `postInteraction` and both amount getters are
 * in its code, and so is the router's address.
 *
 * Avalanche, Sonic, Unichain, Monad, HyperEVM and Arc (added 2026-12-08): the quoter names 0x2Ad5… on Avalanche, Sonic
 * and Unichain, and 0x6549…B30F on Monad, HyperEVM and Arc (live 2026-12-08). Sourcify has no record of any of the six,
 * so the runtime code of each is proven instead (2026-12-08, from two RPC operators per chain):
 * - Sonic, Unichain, Monad, HyperEVM: Base's verified `SimpleSettlement` byte for byte, metadata hash included, outside
 *   its three immutables (`scripts/verify-twins.mjs`).
 * - Avalanche: Linea's verified `SimpleSettlement` byte for byte outside the immutables and the 32-byte metadata hash,
 *   and that hash is the hash of the verified metadata with `evmVersion` "paris": the same sources and settings for
 *   another EVM version (`scripts/verify-twins.mjs`).
 * - Arc: the verified `SimpleSettlement` sources with their `pragma solidity 0.8.23;` lines moved to 0.8.30, compiled
 *   with solc 0.8.30 and the record's settings: byte for byte, metadata hash included, outside the immutables
 *   (`scripts/verify-builds.mjs`). 1inch's fusion-protocol repository moved to 0.8.30 the same way (pull request 232).
 * On each the three immutables are the chain's pinned router, its wrapped native coin and an access token:
 * 0xAccE55…C507 on Avalanche, Sonic and Unichain, the "Resolver Access Token" 0x826F…E533 on Monad, HyperEVM and Arc.
 */
export const FUSION_SETTLEMENTS: Readonly<Record<number, readonly string[]>> = Object.freeze({
  1: ["0x399740157391A9f1bF4E9921a8834f9Bc8f2678e"],
  8453: ["0x2Ad5004c60e16E54d5007C80CE329Adde5B51Ef5"],
  56: ["0x2Ad5004c60e16E54d5007C80CE329Adde5B51Ef5"],
  137: ["0x2Ad5004c60e16E54d5007C80CE329Adde5B51Ef5"],
  4663: ["0xb55ba9617DAfaE1236313C3Cb7806439CEefBD13"],
  42161: ["0x2Ad5004c60e16E54d5007C80CE329Adde5B51Ef5"],
  10: ["0x2Ad5004c60e16E54d5007C80CE329Adde5B51Ef5"],
  100: ["0x2Ad5004c60e16E54d5007C80CE329Adde5B51Ef5"],
  59144: ["0x2Ad5004c60e16E54d5007C80CE329Adde5B51Ef5"],
  43114: ["0x2Ad5004c60e16E54d5007C80CE329Adde5B51Ef5"],
  146: ["0x2Ad5004c60e16E54d5007C80CE329Adde5B51Ef5"],
  130: ["0x2Ad5004c60e16E54d5007C80CE329Adde5B51Ef5"],
  143: ["0x65497E56Cf49c51f1c1d54dc9005a7b38B98B30F"],
  999: ["0x65497E56Cf49c51f1c1d54dc9005a7b38B98B30F"],
  5042: ["0x65497E56Cf49c51f1c1d54dc9005a7b38B98B30F"],
});
/** The SDK's delay between the auction's end and the order's expiry (seconds). */
const EXPIRATION_DELAY = 12n;
/**
 * The slippage an order's minimum is held to when the request names none: the quoter's own auction spread when it is
 * not asked for one (live 2026-12-03: 0.5 % on Base, about 0.55 % on Ethereum, 1 % on BNB Chain and Polygon pairs).
 */
export const FUSION_DEFAULT_SLIPPAGE_BPS = 100;
/**
 * The longest a Fusion order may stay fillable from now: its auction ends within 15 minutes, and it expires within
 * `FUSION_MAX_EXPIRY_AFTER_AUCTION_S` of that end (the builder: 12 s).
 */
const MAX_LIFETIME_S = 900;
/** Orders kept between quote and registration (oldest dropped first). */
const MAX_CONTEXTS = 1000;

export type FusionPreset = "fast" | "medium" | "slow" | "recommended";

export interface OneInchFusionProviderConfig {
  enabled?: boolean;
  /** 1inch Business API key, or a getter. Keep it on a server: under React Native the provider refuses one. */
  apiKey?: OneInchApiKey;
  /** Override the API origin (`{baseUrl}/fusion/...`). https only (http for localhost). */
  baseUrl?: string;
  /** Chains to quote on (default: every chain with a pinned settlement). */
  enabledChains?: readonly number[];
  /** Which auction preset to sign (default: the one 1inch recommends). */
  preset?: FusionPreset;
  /** The highest resolver fee accepted, in basis points (default 100 = 1 %). */
  maxResolverFeeBps?: number;
  /** The slippage the auction's end is held to when the request names none (default {@link FUSION_DEFAULT_SLIPPAGE_BPS}). */
  defaultSlippageBps?: number;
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
}
interface QuoterResponse {
  quoteId: string | null;
  toTokenAmount: string;
  marketAmount: string;
  settlementAddress: string;
  whitelist: string[];
  presets: Record<string, PresetData | undefined>;
  recommended_preset: string;
  fee: {receiver: string; bps: number; whitelistDiscountPercent: number};
  surplusFee?: number;
  integratorFee?: number;
  source?: string;
}

/** An order between `getQuote` and its registration. */
interface FusionContext {
  chainId: number;
  router: string;
  order: LopOrder;
  extension: Hex;
  orderHash: Hex;
  quoteId: string;
  placed: boolean;
  at: number;
}

const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const uintOf = (v: unknown): bigint | null => (typeof v === "string" && /^\d{1,78}$/.test(v) ? BigInt(v) : typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null);
const short = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").slice(0, 120);
const randomBits = (bits: number): bigint => {
  const bytes = new Uint8Array(Math.ceil(bits / 8));
  globalThis.crypto.getRandomValues(bytes);
  return BigInt(toHex(bytes)) & ((1n << BigInt(bits)) - 1n);
};

/** The SDK's track code for a `source` (`injectTrackCode`): a 4-byte hex as is, else the first 4 bytes of its keccak. */
export function fusionTrackCode(source: string | undefined): bigint {
  if (!source) return 0n;
  if (/^0x[0-9a-fA-F]{8}$/.test(source)) return BigInt(source);
  if (/^0x[0-9a-fA-F]{64}$/.test(source)) return BigInt(source.slice(0, 10));
  return BigInt(keccak256(new TextEncoder().encode(source)).slice(0, 10));
}

/**
 * The SDK's whitelist (`Whitelist.fromNow`): every resolver from `now`, the exclusive one (if any) from the start and
 * the others from the auction start, ordered by time, each with its delay after the previous one.
 */
export function fusionWhitelist(resolvers: readonly string[], now: bigint, auctionStart: bigint, exclusive: string | null): FusionWhitelistEntry[] {
  let sum = 0n;
  return resolvers
    .map((r) => {
      const allowFrom = exclusive ? (same(r, exclusive) ? 0n : auctionStart) : 0n;
      return {addressHalf: r.toLowerCase().slice(-20), allowFrom: allowFrom < now ? now : allowFrom};
    })
    .sort((a, b) => (a.allowFrom < b.allowFrom ? -1 : a.allowFrom > b.allowFrom ? 1 : 0))
    .map((v) => {
      const delay = v.allowFrom - now - sum;
      sum += delay;
      return {addressHalf: v.addressHalf, delay};
    });
}

export interface BuildFusionOrderInput {
  maker: string;
  receiver: string;
  makerAsset: string;
  /** ERC-20 bought, or the wrapped native coin when `unwrapWeth`. */
  takerAsset: string;
  unwrapWeth: boolean;
  makingAmount: bigint;
  quote: QuoterResponse;
  preset: PresetData;
  now: bigint;
  /** The salt's 96 random bits and, when a nonce is needed, its 40 (the SDK draws both). */
  saltBase: bigint;
  nonce: bigint;
}

/** The order and extension 1inch's SDK builds from a quote (`Quote.createFusionOrder`). */
export function buildFusionOrder(i: BuildFusionOrderInput): {order: LopOrder; extension: Hex} {
  const p = i.preset;
  const takingAmount = BigInt(p.auctionEndAmount);
  const startTime = i.now + BigInt(p.startAuctionIn);
  const resolverBps = BigInt(i.quote.fee.bps);
  const surplusFee = BigInt(i.quote.surplusFee ?? 0);
  const hasFees = resolverBps !== 0n || surplusFee > 0n;
  const market = BigInt(i.quote.marketAmount);
  const custom = !same(i.receiver, i.maker);
  const ext: FusionExtensionData = {
    settlement: i.quote.settlementAddress,
    auction: {
      gasBumpEstimate: BigInt(p.gasCost.gasBumpEstimate), gasPriceEstimate: BigInt(p.gasCost.gasPriceEstimate), startTime, duration: BigInt(p.auctionDuration),
      initialRateBump: BigInt(p.initialRateBump), points: p.points.map((pt) => ({coefficient: BigInt(pt.coefficient), delay: BigInt(pt.delay)})),
    },
    // Resolver fee in 1e5 (bps × 10); the whitelist discount as 100 − percent. No integrator fee.
    fees: {integratorFee: 0n, integratorShare: 0n, resolverFee: hasFees ? resolverBps * 10n : 0n, whitelistDiscountNumerator: 100n - (hasFees ? BigInt(i.quote.fee.whitelistDiscountPercent) : 0n)},
    integratorFeeRecipient: ZERO,
    protocolFeeRecipient: hasFees ? i.quote.fee.receiver : ZERO,
    ...(custom ? {customReceiver: i.receiver} : {}),
    resolvingStartTime: i.now,
    whitelist: fusionWhitelist(i.quote.whitelist, i.now, startTime, p.exclusiveResolver),
    surplus: market > takingAmount ? {estimatedTakingAmount: market, protocolFeePercent: surplusFee} : {estimatedTakingAmount: UINT256_MAX, protocolFeePercent: 0n},
  };
  const extension = encodeFusionExtension(ext);
  const needsNonce = !p.allowPartialFills || !p.allowMultipleFills;
  const makerTraits = fusionMakerTraits({
    expiration: startTime + BigInt(p.auctionDuration) + EXPIRATION_DELAY, allowPartialFills: p.allowPartialFills, allowMultipleFills: p.allowMultipleFills,
    unwrapWeth: i.unwrapWeth, ...(needsNonce ? {nonce: i.nonce} : {}),
  });
  const receiver = hasFees || ext.surplus.protocolFeePercent !== 0n ? ext.settlement : custom ? i.receiver : ZERO;
  const order: LopOrder = {
    salt: fusionSalt(extension, i.saltBase, fusionTrackCode(i.quote.source)), maker: i.maker, receiver, makerAsset: i.makerAsset, takerAsset: i.takerAsset,
    makingAmount: i.makingAmount, takingAmount, makerTraits,
  };
  return {order, extension};
}

/** The engine's state for a Fusion order status (`GET /order/status`). */
export function fusionIntentStatus(body: {status?: unknown; fills?: unknown}): IntentStatus {
  const fills = Array.isArray(body.fills) ? (body.fills as {txHash?: unknown}[]) : [];
  const lastFill = [...fills].reverse().find((f) => typeof f?.txHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(f.txHash as string))?.txHash as string | undefined;
  switch (body.status) {
    case "filled": return {state: "completed", ...(lastFill ? {destTxHash: lastFill} : {})};
    case "pending": return {state: "pending"};
    case "partially-filled": return {state: "pending", depositReceived: true};
    case "expired": return fills.length ? {state: "partial", ...(lastFill ? {destTxHash: lastFill} : {})} : {state: "expired"};
    case "cancelled": return fills.length ? {state: "partial", ...(lastFill ? {destTxHash: lastFill} : {})} : {state: "cancelled"};
    case "not-enough-balance-or-allowance":
    case "false-predicate":
    case "wrong-permit":
    case "invalid-signature": return {state: "failed"};
    default: return {state: "pending"};
  }
}

export function oneInchFusionProvider(config: OneInchFusionProviderConfig = {}): CrossChainProvider {
  if (config.apiKey !== undefined && onReactNative()) {
    throw new Error("1inch fusion: the 1inch API key belongs on a server — in a React Native app it would ship in the bundle. Run oneInchFusionProvider({apiKey}) on your backend and remoteProvider({name: \"oneinch_fusion\", baseUrl, ...oneInchFusionPins}) in the app.");
  }
  const origin = apiOrigin(config.baseUrl, "1inch fusion");
  const timeoutMs = config.timeoutMs ?? 10_000;
  const enabledChains = config.enabledChains ? new Set(config.enabledChains) : null;
  const maxResolverFee = BigInt(config.maxResolverFeeBps ?? 100) * 10n;
  if (config.defaultSlippageBps !== undefined && !validSlippage(config.defaultSlippageBps)) {
    throw new Error(`1inch fusion: defaultSlippageBps must be an integer from 1 to ${ONEINCH_MAX_SLIPPAGE_BPS - 1}`);
  }
  const contexts = new Map<string, FusionContext>();

  const chainIdOf = (caip2: string): number | null => {
    if (!isEvm(caip2)) return null;
    const id = evmRef(caip2);
    return oneInchChain(id) && FUSION_SETTLEMENTS[id]?.length && (!enabledChains || enabledChains.has(id)) ? id : null;
  };

  type Answer = {ok: true; body: unknown} | {ok: false; why: string; info?: Swap2RefusalReason | Swap2RefusalInfo};
  async function api(path: string, init: {method: "GET" | "POST"; body?: unknown}, signal?: AbortSignal): Promise<Answer> {
    const key = readKey(config.apiKey);
    if (!key) return {ok: false, why: "no API key configured", info: "policy_refused"};
    let res: Response;
    try {
      res = await fetch(`${origin}${path}`, {
        method: init.method, redirect: "error", signal: signal ?? timeoutSignal(timeoutMs),
        headers: {authorization: `Bearer ${key}`, accept: "application/json", ...(init.body !== undefined ? {"content-type": "application/json"} : {})},
        ...(init.body !== undefined ? {body: JSON.stringify(init.body)} : {}),
      });
    } catch (e) {
      return {ok: false, why: `API unreachable (${e instanceof Error ? e.name : "error"})`, ...(signal?.aborted ? {} : {info: "upstream_unavailable" as const})};
    }
    if (res.redirected) return {ok: false, why: "the API answered through a redirect", info: "policy_refused"};
    const text = await res.text().catch(() => "");
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (res.status === 429) return {ok: false, why: "rate limited (HTTP 429)", info: httpRefusal(429, res.headers?.get?.("x-ratelimit-retry-after") ?? res.headers?.get?.("retry-after")) ?? "rate_limited"};
    if (res.status === 401 || res.status === 403) return {ok: false, why: `API key rejected (HTTP ${res.status})`, info: httpRefusal(res.status) ?? "policy_refused"};
    if (!res.ok) {
      const b = (body ?? {}) as {description?: unknown; error?: unknown; message?: unknown};
      const msg = short(b.description ?? b.error ?? b.message ?? text);
      return {ok: false, why: `HTTP ${res.status}${msg ? `: ${msg}` : ""}`, ...(res.status >= 500 ? {info: "upstream_unavailable" as const} : /liquidity|amount is too small|not enough/i.test(msg) ? {info: "insufficient_liquidity" as const} : {})};
    }
    return {ok: true, body};
  }

  function contextOf(intentId: string): FusionContext {
    const ctx = contexts.get(intentId);
    if (!ctx) throw refusal("policy_refused", "1inch fusion: this order is not one this provider built (a dry quote cannot be executed); refresh the quote");
    return ctx;
  }

  return {
    name: ONEINCH_FUSION_PROVIDER,
    supportsSameChain: true,
    // The router is also Classic's spender: an allowance left on it could be spent by any order the account signs.
    exactAllowanceOnly: oneInchExactAllowanceOnly,
    enabled: () => (config.enabled ?? true) && readKey(config.apiKey) !== undefined,
    supportsChain: (caip2: string) => chainIdOf(caip2) !== null,
    supportsChainPair: (from: string, to: string) => from === to && chainIdOf(from) !== null,
    supportsRoute: (from: Asset, to: Asset) => {
      if (from.chain !== to.chain || chainIdOf(from.chain) === null) return false;
      // A native-coin sale needs 1inch's native order factory: not supported.
      return !(/^0x0+$/.test(from.token) || same(from.token, ONEINCH_NATIVE) || from.token === ccAssetByToken(from.chain, ZERO)?.symbol);
    },

    async getQuote(params: QuoteParams, signal?: AbortSignal): Promise<Quote | null> {
      const refuse = (why: string, info?: Swap2RefusalReason | Swap2RefusalInfo): null => {
        params.onRefusal?.(`1inch fusion: ${why}`, typeof info === "string" ? {reason: info} : info);
        return null;
      };
      if (params.flex) return refuse("amount-flexible deposits are not supported", "unsupported_pair");
      if (params.sourceChain !== params.destChain) return refuse("same-chain swaps only", "unsupported_pair");
      const chainId = chainIdOf(params.sourceChain);
      if (chainId === null) return refuse(`Fusion is not enabled for ${params.sourceChain}`, "unsupported_pair");
      const chain = oneInchChain(chainId)!;
      const src = sourceAssetOf(params);
      if (!src) return refuse(`unknown source token ${params.sourceToken}`, "unsupported_pair");
      if (!src.contract) return refuse("selling the native coin through Fusion is not supported; sell its wrapped token", "unsupported_pair");
      const tokenIn = getAddress(src.contract);
      const nativeOut = /^0x0+$/.test(params.destToken) || same(params.destToken, ONEINCH_NATIVE);
      if (!nativeOut && !isAddr(params.destToken)) return refuse("destination token must be an EVM address", "unsupported_pair");
      if (nativeOut && !ccAssetByToken(params.destChain, ZERO)) return refuse(`the native coin on ${chain.name} is not a catalog asset here`, "unsupported_pair");
      const tokenOut = nativeOut ? ZERO : getAddress(params.destToken);
      if (same(tokenIn, tokenOut) || (nativeOut && same(tokenIn, chain.wrappedNative))) return refuse("same token in and out", "unsupported_pair");
      let amountIn: bigint;
      try {
        amountIn = BigInt(params.amountIn);
      } catch {
        return refuse("amount is not an integer");
      }
      if (amountIn <= 0n) return refuse("amount must be positive");
      if (!isAddr(params.destAddress)) return refuse("recipient must be an EVM address", "recipient_mismatch");
      if (!readKey(config.apiKey)) return refuse("no API key configured (1inch needs one; keep it on a server)", "policy_refused");
      // Always held to a slippage: the request's, else the default (the quoter's end amount is never taken as is).
      const bps = params.slippageBps ?? config.defaultSlippageBps ?? FUSION_DEFAULT_SLIPPAGE_BPS;
      if (!validSlippage(bps)) return refuse(`invalid slippage (this module accepts under ${ONEINCH_MAX_SLIPPAGE_BPS / 100}%)`, "price_check_failed");
      const dry = params.dry !== false;
      // The maker signs: the engine's account on an execution quote; on a dry quote the refund address or the recipient.
      const makerRaw = isAddr(params.sender) ? params.sender : isAddr(params.refundAddress) ? params.refundAddress : params.destAddress;
      const maker = getAddress(makerRaw), receiver = getAddress(params.destAddress);

      const q = new URLSearchParams({
        fromTokenAddress: tokenIn, toTokenAddress: nativeOut ? ONEINCH_NATIVE : tokenOut, amount: amountIn.toString(), walletAddress: maker,
        enableEstimate: "true", surplus: "true",
      });
      // The quoter takes a slippage of 1 to 50 %: where the auction ends under its start. It lands that much under the
      // start, plus a few basis points on Ethereum (live 2026-12-03: 152 bps for 1.5 %), so it is asked for 10 bps less
      // than the user allows; under 1.1 % it chooses its own (the minimum is held to the user's slippage below either way).
      if (params.slippageBps !== undefined && Number.isInteger(bps) && bps >= 110 && bps <= 5000) q.set("slippage", String((bps - 10) / 100));
      const r = await api(`/fusion/quoter/v2.0/${chainId}/quote/receive?${q}`, {method: "GET"}, signal);
      if (!r.ok) return refuse(`quote: ${r.why}`, r.info);
      const body = r.body as QuoterResponse | null;
      if (!body || typeof body !== "object" || !body.presets || !body.fee) return refuse("malformed quote", "upstream_unavailable");
      if (typeof body.quoteId !== "string" || !body.quoteId) return refuse("the quote has no id (it cannot be placed)", "upstream_unavailable");
      if (!isAddr(body.settlementAddress) || !FUSION_SETTLEMENTS[chainId]!.some((s) => same(s, body.settlementAddress))) return refuse(`the quote names settlement ${short(body.settlementAddress)}, not a pinned one`, "vault_mismatch");
      if ((body.integratorFee ?? 0) !== 0) return refuse("the quote carries an integrator fee — this module asks for none", "policy_refused");
      if (!Array.isArray(body.whitelist) || !body.whitelist.length || !body.whitelist.every(isAddr) || body.whitelist.length > 64) return refuse("malformed resolver whitelist", "upstream_unavailable");
      const presetName = config.preset && config.preset !== "recommended" ? config.preset : body.recommended_preset;
      const preset = body.presets[presetName];
      if (!preset || uintOf(preset.auctionEndAmount) === null || uintOf(preset.auctionStartAmount) === null) return refuse(`the quote has no ${presetName} preset`, "upstream_unavailable");
      const takingAmount = BigInt(preset.auctionEndAmount);
      // What the user can expect: the auction's start (1inch's amount net of its token fee), never above the market
      // estimate; the end is the minimum, so the gap between them is the slippage the order spends.
      const market = uintOf(body.toTokenAmount);
      const start = BigInt(preset.auctionStartAmount);
      const top = market !== null && market < start ? market : start;
      const destAmount = top > takingAmount ? top : takingAmount;
      if (takingAmount <= 0n) return refuse("the auction pays nothing", "no_route");
      if (params.minAmountOut !== undefined && takingAmount < BigInt(params.minAmountOut)) return refuse("the auction ends under the caller's floor", "price_check_failed");
      if (takingAmount < slippageFloor(destAmount, bps)) {
        return refuse(`the auction ends ${((destAmount - takingAmount) * 10_000n) / destAmount} bps under the quote, beyond the ${bps} bps slippage`, "price_check_failed");
      }

      let built: {order: LopOrder; extension: Hex};
      let checked;
      const now = BigInt(Math.floor(Date.now() / 1000));
      try {
        built = buildFusionOrder({
          maker, receiver, makerAsset: tokenIn, takerAsset: nativeOut ? chain.wrappedNative : tokenOut, unwrapWeth: nativeOut,
          makingAmount: amountIn, quote: body, preset, now, saltBase: randomBits(96), nonce: randomBits(40),
        });
        checked = checkFusionOrder(built.order, built.extension, {
          chainId, router: chain.router, settlements: FUSION_SETTLEMENTS[chainId]!, wrappedNative: chain.wrappedNative, maker, tokenIn, tokenOut, amountIn, receiver,
          minAmountOut: params.minAmountOut !== undefined ? BigInt(params.minAmountOut) : takingAmount, now: Number(now.toString()), maxLifetime: MAX_LIFETIME_S, maxResolverFee,
        });
      } catch (e) {
        return refuse(e instanceof Error ? e.message.replace(/^1inch fusion: /, "") : String(e), refusalOf(e) ?? "policy_refused");
      }
      const intentId = `${ONEINCH_FUSION_PROVIDER}:${chainId}:${checked.orderHash}`;
      if (!dry) {
        for (const [k, v] of contexts) if (Date.now() - v.at > MAX_LIFETIME_S * 1000) contexts.delete(k);
        contexts.set(intentId, {chainId, router: chain.router, order: built.order, extension: built.extension, orderHash: checked.orderHash, quoteId: body.quoteId, placed: false, at: Date.now()});
        while (contexts.size > MAX_CONTEXTS) contexts.delete(contexts.keys().next().value!);
      }
      const auctionEnd = Number(preset.startAuctionIn) + Number(preset.auctionDuration);
      return {
        provider: ONEINCH_FUSION_PROVIDER,
        intentId,
        depositAddress: "",
        depositMemo: null,
        sourceAmount: amountIn.toString(),
        destAmount: destAmount.toString(),
        minDestAmount: takingAmount.toString(),
        // The resolver pays the fees on top of what the receiver gets; the protocol shares only the surplus above the
        // estimate. Nothing is taken from the minimum, so no fee is itemized against the input.
        feeUsd: 0,
        fees: [],
        gasless: true,
        etaSeconds: Number.isSafeInteger(auctionEnd) && auctionEnd > 0 ? auctionEnd : 180,
        reliability: 0.9,
        // A unix time in seconds (40 bits): exact as a Number.
        validUntilMs: Math.min(Date.now() + 60_000, Number(checked.expiration.toString()) * 1000),
        providerData: {
          quoteId: body.quoteId, preset: presetName, settlement: checked.extension.settlement, orderHash: checked.orderHash, maker,
          resolverFeeBps: String(body.fee.bps), surplusFeePercent: String(body.surplusFee ?? 0), expiration: checked.expiration.toString(),
        },
      };
    },

    async buildDeposit(quote: Quote): Promise<UnsignedTx> {
      const ctx = contextOf(quote.intentId);
      if (ctx.placed) throw refusal("policy_refused", "1inch fusion: this order was placed already");
      if (quote.sourceAmount !== ctx.order.makingAmount.toString() || quote.minDestAmount !== ctx.order.takingAmount.toString()) throw refusal("policy_refused", "1inch fusion: the quote does not match its order");
      return {
        chain: `eip155:${ctx.chainId}`, to: ctx.router, value: "0", chainId: ctx.chainId,
        // The router (the Limit Order Protocol) pulls the input when a resolver fills the order.
        approvalAddress: ctx.router,
        typedData: JSON.stringify(fusionTypedData(ctx.chainId, ctx.router, ctx.order)),
        orderExtension: ctx.extension,
      };
    },

    async registerSignedOrder(intentId: string, signature: string): Promise<void> {
      const ctx = contextOf(intentId);
      if (ctx.placed) return;
      if (typeof signature !== "string" || !/^0x(?:[0-9a-fA-F]{2}){64,65}$/.test(signature)) throw refusal("policy_refused", "1inch fusion: the signature is malformed");
      const td = fusionTypedData(ctx.chainId, ctx.router, ctx.order);
      // Only the maker's own signature over this exact order leaves the device.
      const signer = await recoverTypedDataAddress({domain: td.domain, types: td.types, primaryType: "Order", message: td.message, signature} as never).catch(() => null);
      if (!signer || !same(signer, ctx.order.maker)) throw refusal("policy_refused", `1inch fusion: the order is not signed by its maker ${ctx.order.maker}`);
      const expiration = (ctx.order.makerTraits >> 80n) & ((1n << 40n) - 1n);
      if (expiration - BigInt(Math.floor(Date.now() / 1000)) < 30n) throw refusal("policy_refused", "1inch fusion: the order would expire before a resolver can fill it — refresh the quote");
      const r = await api(`/fusion/relayer/v2.0/${ctx.chainId}/order/submit`, {method: "POST", body: {order: fusionOrderStruct(ctx.order), signature, quoteId: ctx.quoteId, extension: ctx.extension}});
      if (!r.ok) throw refusal(typeof r.info === "string" ? r.info : r.info?.reason ?? "upstream_unavailable", `1inch fusion: the relayer refused the order (${r.why})`);
      ctx.placed = true;
    },

    async trackIntent(ref: IntentRef): Promise<IntentStatus> {
      const m = /^oneinch_fusion:(\d{1,10}):(0x[0-9a-fA-F]{64})$/.exec(ref.intentId);
      if (!m) return {state: "pending"};
      const r = await api(`/fusion/orders/v2.0/${m[1]}/order/status/${m[2]}`, {method: "GET"});
      if (!r.ok || !r.body || typeof r.body !== "object") return {state: "pending"};
      return fusionIntentStatus(r.body as {status?: unknown; fills?: unknown});
    },
  };
}

const fusionNotes = refusalNotes();
/** A slippage this module holds an auction to: a whole number of basis points, above 0 and under 20 %, as Classic. */
function validSlippage(bps: number): boolean {
  return Number.isInteger(bps) && bps > 0 && bps < ONEINCH_MAX_SLIPPAGE_BPS;
}

/**
 * The app's own check of a Fusion quote a backend returned (`remoteProvider` `verifyQuote`), before it is shown: the
 * exact input, and a minimum within the app's own slippage under the amount shown, so a quote that would fail at build
 * time never wins the route list. The reason it fails, or null.
 */
export function oneInchFusionVerifyQuote(params: QuoteParams, quote: Quote): string | null {
  if (quote.sourceAmount !== params.amountIn) return fusionNotes.note("the quote prices another amount", "price_check_failed");
  const bps = params.slippageBps ?? FUSION_DEFAULT_SLIPPAGE_BPS;
  if (!validSlippage(bps)) return fusionNotes.note("invalid slippage", "price_check_failed");
  let min: bigint, out: bigint;
  try {
    min = BigInt(quote.minDestAmount);
    out = BigInt(quote.destAmount);
  } catch {
    return fusionNotes.note("invalid quote amounts", "price_check_failed");
  }
  if (min <= 0n || min > out) return fusionNotes.note("invalid quote amounts", "price_check_failed");
  if (params.minAmountOut !== undefined && min < BigInt(params.minAmountOut)) return fusionNotes.note("the quote's minimum is under the floor", "price_check_failed");
  if (min < slippageFloor(out, bps)) return fusionNotes.note("the quote's minimum allows more slippage than requested", "price_check_failed");
  return null;
}
const chainIdOfCaip = (caip2: string): number => (/^eip155:[0-9]+$/.test(caip2) ? Number(caip2.slice(7)) : NaN);
const routerOf = (chain: string): readonly string[] => {
  const id = chainIdOfCaip(chain);
  return FUSION_SETTLEMENTS[id]?.length && oneInchChain(id) ? [oneInchChain(id)!.router] : [];
};

/**
 * The app's own check of a Fusion order a backend built (`remoteProvider` `verifyBuild`): the typed data and the
 * extension it carries are decoded and held by {@link checkFusionOrder} to this app's request — the domain, the maker
 * (the signing account), the input, the receiver, the minimum, the settlement and every extension field. The reason it
 * fails, or null.
 */
export function oneInchFusionVerifyBuild(quote: Quote, tx: UnsignedTx, params?: QuoteParams): string | null {
  if (!params) return fusionNotes.note("the build cannot be matched to this app's request", "policy_refused");
  try {
    const chainId = chainIdOfCaip(params.sourceChain);
    const chain = oneInchChain(chainId);
    const settlements = FUSION_SETTLEMENTS[chainId];
    const src = sourceAssetOf(params);
    if (!chain || !settlements?.length || !src?.contract || params.sourceChain !== params.destChain) return fusionNotes.note("unsupported request", "unsupported_pair");
    if (typeof tx.typedData !== "string" || typeof tx.orderExtension !== "string") return fusionNotes.note("the build is not a Fusion order", "policy_refused");
    if (!tx.approvalAddress || !same(tx.approvalAddress, chain.router)) return fusionNotes.note("the order asks to approve another spender", "vault_mismatch");
    const td = JSON.parse(tx.typedData) as {domain?: {name?: unknown; version?: unknown; chainId?: unknown; verifyingContract?: unknown}; primaryType?: unknown; message?: Record<string, unknown>};
    if (td.primaryType !== "Order" || td.domain?.name !== "1inch Aggregation Router" || td.domain.version !== "6" || Number(td.domain.chainId) !== chainId || !isAddr(td.domain.verifyingContract) || !same(td.domain.verifyingContract, chain.router)) {
      return fusionNotes.note("the order is not signed in this chain's Limit Order Protocol domain", "policy_refused");
    }
    const m = td.message ?? {};
    const num = (v: unknown) => {
      const n = uintOf(v);
      if (n === null) throw refusal("policy_refused", "1inch fusion: the order has a malformed amount");
      return n;
    };
    const addrOf = (v: unknown) => {
      if (!isAddr(v)) throw refusal("policy_refused", "1inch fusion: the order has a malformed address");
      return v;
    };
    const order: LopOrder = {salt: num(m.salt), maker: addrOf(m.maker), receiver: addrOf(m.receiver), makerAsset: addrOf(m.makerAsset), takerAsset: addrOf(m.takerAsset), makingAmount: num(m.makingAmount), takingAmount: num(m.takingAmount), makerTraits: num(m.makerTraits)};
    // The whole envelope, not only the domain's values: no extra domain field, no other Order type, no extra key.
    if (JSON.stringify(td) !== JSON.stringify(fusionTypedData(chainId, chain.router, order))) return fusionNotes.note("the typed data is not exactly this order's", "policy_refused");
    // The signer is the app's own account, never the backend's word.
    const sender = params.sender;
    if (!isAddr(sender)) return fusionNotes.note("the signing account is not known", "policy_refused");
    const nativeOut = /^0x0+$/.test(params.destToken) || same(params.destToken, ONEINCH_NATIVE);
    // As the provider: a chain whose native coin the catalog does not list (Arc) has no native-coin output here. Its
    // wrapped coin is not a stand-in: WUSDC on Arc counts 18 decimals, the catalog's USDC 6.
    if (nativeOut && !ccAssetByToken(params.destChain, ZERO)) return fusionNotes.note(`the native coin on ${chain.name} is not a catalog asset here`, "unsupported_pair");
    const min = BigInt(quote.minDestAmount), out = BigInt(quote.destAmount);
    if (params.minAmountOut !== undefined && min < BigInt(params.minAmountOut)) return fusionNotes.note("the order's minimum is under the floor", "price_check_failed");
    // The backend's minimum is held to the app's slippage under the amount it shows, as for Classic.
    const bps = params.slippageBps ?? FUSION_DEFAULT_SLIPPAGE_BPS;
    if (!validSlippage(bps)) return fusionNotes.note("invalid slippage", "price_check_failed");
    if (min <= 0n || min > out || min < slippageFloor(out, bps)) {
      return fusionNotes.note("the order's minimum allows more slippage than requested", "price_check_failed");
    }
    if (order.takingAmount !== min) return fusionNotes.note("the order's minimum is not the quote's", "price_check_failed");
    const checked = checkFusionOrder(order, tx.orderExtension, {
      chainId, router: chain.router, settlements, wrappedNative: chain.wrappedNative, maker: sender, tokenIn: getAddress(src.contract), tokenOut: nativeOut ? ZERO : getAddress(params.destToken),
      amountIn: BigInt(params.amountIn), receiver: getAddress(params.destAddress), minAmountOut: min, now: Math.floor(Date.now() / 1000), maxLifetime: MAX_LIFETIME_S,
    });
    // A surplus fee may only share what a fill pays above the amount shown: an estimate under it would hand the fee
    // recipient (the backend's choice) everything above the minimum. This module's builder sets the estimate to 1inch's
    // market amount, at or above the amount shown on every live quote (2026-12-04, the five chains pinned then, surplus fee 0).
    // The quote shows when the order expires; the order may not outlive it (a backend's own resolver would hold the option).
    if (quote.providerData?.expiration !== checked.expiration.toString()) return fusionNotes.note("the order's expiry is not the quote's", "policy_refused");
    const surplus = checked.extension.surplus;
    if (surplus.protocolFeePercent > 0n && surplus.estimatedTakingAmount < out) {
      return fusionNotes.note("the order's surplus fee starts under the amount shown", "price_check_failed");
    }
    return null;
  } catch (e) {
    const text = e instanceof Error ? e.message.replace(/^1inch fusion: /, "") : String(e);
    const info = refusalOf(e);
    return info ? fusionNotes.note(text, info) : text;
  }
}

/**
 * The app's side of Fusion behind a backend: `remoteProvider({name: "oneinch_fusion", baseUrl, ...oneInchFusionPins})`.
 * The backend (with the key) quotes, builds and submits; the app signs only an order its own {@link oneInchFusionVerifyBuild}
 * accepted. Fusion orders call nothing: no call targets, the router as the only spender.
 */
export const oneInchFusionPins: RemotePins = Object.freeze({
  callTargets: (_chain: string): readonly string[] => [],
  spenders: routerOf,
  exactAllowanceOnly: oneInchExactAllowanceOnly,
  verifyQuote: oneInchFusionVerifyQuote,
  verifyBuild: oneInchFusionVerifyBuild,
  reasonOf: (refusalText: string) => fusionNotes.reasonOf(refusalText),
});
