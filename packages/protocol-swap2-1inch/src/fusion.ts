/**
 * 1inch Fusion orders, built and checked on the device: a Limit Order Protocol v4 order (the Aggregation Router V6 is
 * the protocol) whose extension points at 1inch's settlement contract, a Dutch auction a whitelisted resolver fills and
 * pays the gas for. Encodings follow 1inch's own SDKs byte for byte (fusion-sdk / limit-order-sdk, 2026-11-25; the
 * reference vectors of their tests are this module's), and the contracts that read them (limit-order-settlement
 * `SimpleSettlement`, limit-order-protocol `FeeTaker` / `AmountGetterWithFee`).
 *
 * What the user is owed (the contracts): a resolver pays `takingAmount × (1 + rateBump)` where the rate bump falls from
 * the auction's initial bump to 0 at its end (a gas adjustment only lowers it, never below 0), grossed up by the fees,
 * which the settlement's post-interaction takes back out; the protocol takes a share only of what exceeds the
 * estimated amount. So the receiver gets at least the order's `takingAmount` of `takerAsset`, provided that:
 * the receiver is the user (the order's `receiver`, or — when it is the settlement — the extension's custom receiver,
 * else the maker), the extension is the one the order commits to (`salt` carries its hash; the protocol checks it), and
 * the extension makes no other call (no predicate, permit, pre-interaction or chained post-interaction).
 */
import {getAddress, hashTypedData, keccak256, type Hex} from "viem";
import {withReason, type Swap2RefusalReason} from "@anywalletkit/protocol-swap2-core/errors";

const ZERO = "0x0000000000000000000000000000000000000000";
/** The latest an order may expire after its auction ends (seconds): the SDK, and this module's builder, set 12. */
export const FUSION_MAX_EXPIRY_AFTER_AUCTION_S = 60n;
const UINT160 = (1n << 160n) - 1n;

/** The EIP-712 domain of the Limit Order Protocol inside Aggregation Router V6 (its `eip712Domain()`). */
export const FUSION_DOMAIN_NAME = "1inch Aggregation Router";
export const FUSION_DOMAIN_VERSION = "6";
export const FUSION_ORDER_TYPES = Object.freeze({
  Order: [
    {name: "salt", type: "uint256"}, {name: "maker", type: "address"}, {name: "receiver", type: "address"},
    {name: "makerAsset", type: "address"}, {name: "takerAsset", type: "address"}, {name: "makingAmount", type: "uint256"},
    {name: "takingAmount", type: "uint256"}, {name: "makerTraits", type: "uint256"},
  ],
} as const);

/** `MakerTraits` bit positions and fields (limit-order-sdk `maker-traits.ts`, LOP `MakerTraitsLib`). */
export const MAKER_TRAITS = Object.freeze({
  noPartialFills: 255n, allowMultipleFills: 254n, preInteraction: 252n, postInteraction: 251n, needCheckEpochManager: 250n,
  hasExtension: 249n, usePermit2: 248n, unwrapWeth: 247n,
  allowedSender: {from: 0n, bits: 80n}, expiration: {from: 80n, bits: 40n}, nonceOrEpoch: {from: 120n, bits: 40n}, series: {from: 160n, bits: 40n},
});

export interface LopOrder {
  salt: bigint;
  maker: string;
  receiver: string;
  makerAsset: string;
  takerAsset: string;
  makingAmount: bigint;
  takingAmount: bigint;
  makerTraits: bigint;
}

export interface FusionAuction {
  gasBumpEstimate: bigint;
  gasPriceEstimate: bigint;
  startTime: bigint;
  duration: bigint;
  initialRateBump: bigint;
  points: readonly {coefficient: bigint; delay: bigint}[];
}

/** A whitelisted resolver: the low 10 bytes of its address and its delay after the previous one (seconds). */
export interface FusionWhitelistEntry {
  addressHalf: string;
  delay: bigint;
}

/** The fee fields as encoded: fees in 1e5, the integrator's share and the whitelist discount numerator in 1e2. */
export interface FusionFeeData {
  integratorFee: bigint;
  integratorShare: bigint;
  resolverFee: bigint;
  /** 100 minus the whitelisted resolvers' discount percent. */
  whitelistDiscountNumerator: bigint;
}

export interface FusionExtensionData {
  settlement: string;
  auction: FusionAuction;
  fees: FusionFeeData;
  integratorFeeRecipient: string;
  protocolFeeRecipient: string;
  /** Who the settlement pays, when not the maker. */
  customReceiver?: string;
  resolvingStartTime: bigint;
  whitelist: readonly FusionWhitelistEntry[];
  surplus: {estimatedTakingAmount: bigint; protocolFeePercent: bigint};
}

export class FusionOrderError extends Error {
  constructor(message: string) {
    super(`1inch fusion: ${message}`);
    this.name = "FusionOrderError";
  }
}
const fail = (message: string, reason: Swap2RefusalReason): FusionOrderError => withReason(new FusionOrderError(message), reason);

// --- encoding -----------------------------------------------------------------------------------------------------

function uint(v: bigint, bytes: number, what: string): string {
  if (v < 0n || v >= 1n << BigInt(8 * bytes)) throw fail(`${what} does not fit ${bytes} bytes`, "policy_refused");
  return v.toString(16).padStart(2 * bytes, "0");
}
function addr(a: string, what: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw fail(`${what} is not an address`, "policy_refused");
  return a.slice(2).toLowerCase();
}

export function encodeFusionAuction(a: FusionAuction): string {
  return uint(a.gasBumpEstimate, 3, "gasBumpEstimate") + uint(a.gasPriceEstimate, 4, "gasPriceEstimate") + uint(a.startTime, 4, "auction start")
    + uint(a.duration, 3, "auction duration") + uint(a.initialRateBump, 3, "initial rate bump") + uint(BigInt(a.points.length), 1, "auction points")
    + a.points.map((p) => uint(p.coefficient, 3, "point rate bump") + uint(p.delay, 2, "point delay")).join("");
}
const feeData = (f: FusionFeeData): string =>
  uint(f.integratorFee, 2, "integrator fee") + uint(f.integratorShare, 1, "integrator share") + uint(f.resolverFee, 2, "resolver fee") + uint(f.whitelistDiscountNumerator, 1, "whitelist discount");
const halfOf = (h: string): string => {
  if (!/^[0-9a-f]{20}$/.test(h)) throw fail("a whitelist entry is not 10 bytes", "policy_refused");
  return h;
};

/** The amount getters' data (making = taking): settlement, auction, fees, the whitelist's address halves. */
function amountGetterData(d: FusionExtensionData): string {
  return addr(d.settlement, "settlement") + encodeFusionAuction(d.auction) + feeData(d.fees) + uint(BigInt(d.whitelist.length), 1, "whitelist size")
    + d.whitelist.map((w) => halfOf(w.addressHalf)).join("");
}
/** The post-interaction: settlement, flags, fee recipients, custom receiver, fees, timed whitelist, surplus. */
function postInteractionData(d: FusionExtensionData): string {
  const custom = d.customReceiver !== undefined && d.customReceiver.toLowerCase() !== ZERO;
  return addr(d.settlement, "settlement") + uint(custom ? 1n : 0n, 1, "flags") + addr(d.integratorFeeRecipient, "integrator fee recipient")
    + addr(d.protocolFeeRecipient, "protocol fee recipient") + (custom ? addr(d.customReceiver!, "custom receiver") : "") + feeData(d.fees)
    + uint(d.resolvingStartTime, 4, "resolving start") + uint(BigInt(d.whitelist.length), 1, "whitelist size")
    + d.whitelist.map((w) => halfOf(w.addressHalf) + uint(w.delay, 2, "whitelist delay")).join("")
    + uint(d.surplus.estimatedTakingAmount, 32, "estimated taking amount") + uint(d.surplus.protocolFeePercent, 1, "surplus fee");
}

/** The LOP v4 extension: eight cumulative 4-byte offsets, then the fields (Fusion uses the two getters and the post-interaction). */
export function encodeFusionExtension(d: FusionExtensionData): Hex {
  const getters = amountGetterData(d), post = postInteractionData(d);
  const fields = ["", "", getters, getters, "", "", "", post];
  let sum = 0n, offsets = 0n;
  fields.forEach((f, i) => {
    sum += BigInt(f.length / 2);
    offsets |= sum << BigInt(32 * i);
  });
  return `0x${offsets.toString(16).padStart(64, "0")}${fields.join("")}` as Hex;
}

/** `salt`: 96 random (or given) high bits over the low 160 bits of the extension's hash; a track code in its top 32 bits. */
export function fusionSalt(extension: Hex, base: bigint, trackCode = 0n): bigint {
  const salt = ((base & ((1n << 96n) - 1n)) << 160n) | (BigInt(keccak256(extension)) & UINT160);
  if (trackCode === 0n) return salt;
  uint(trackCode, 4, "track code");
  return (salt & ((1n << 224n) - 1n)) | (trackCode << 224n);
}

const bit = (n: bigint) => 1n << n;
const field = (v: bigint, f: {from: bigint; bits: bigint}) => (v >> f.from) & ((1n << f.bits) - 1n);

export function fusionMakerTraits(o: {expiration: bigint; allowPartialFills: boolean; allowMultipleFills: boolean; unwrapWeth: boolean; nonce?: bigint}): bigint {
  let t = (o.expiration & ((1n << 40n) - 1n)) << MAKER_TRAITS.expiration.from;
  if (!o.allowPartialFills) t |= bit(MAKER_TRAITS.noPartialFills);
  if (o.allowMultipleFills) t |= bit(MAKER_TRAITS.allowMultipleFills);
  t |= bit(MAKER_TRAITS.postInteraction) | bit(MAKER_TRAITS.hasExtension);
  if (o.unwrapWeth) t |= bit(MAKER_TRAITS.unwrapWeth);
  if (o.nonce !== undefined) t |= (o.nonce & ((1n << 40n) - 1n)) << MAKER_TRAITS.nonceOrEpoch.from;
  return t;
}

/** The EIP-712 payload the account signs, as JSON the swap2 engine signs (uint256 as decimal strings). */
export function fusionTypedData(chainId: number, router: string, order: LopOrder): {domain: {name: string; version: string; chainId: number; verifyingContract: string}; types: typeof FUSION_ORDER_TYPES; primaryType: "Order"; message: Record<string, string>} {
  return {
    domain: {name: FUSION_DOMAIN_NAME, version: FUSION_DOMAIN_VERSION, chainId, verifyingContract: getAddress(router)},
    types: FUSION_ORDER_TYPES,
    primaryType: "Order",
    message: {
      salt: order.salt.toString(), maker: getAddress(order.maker), receiver: getAddress(order.receiver), makerAsset: getAddress(order.makerAsset),
      takerAsset: getAddress(order.takerAsset), makingAmount: order.makingAmount.toString(), takingAmount: order.takingAmount.toString(), makerTraits: order.makerTraits.toString(),
    },
  };
}

/** The order hash the protocol and the relayer know the order by. */
export function fusionOrderHash(chainId: number, router: string, order: LopOrder): Hex {
  const td = fusionTypedData(chainId, router, order);
  return hashTypedData({domain: td.domain, types: td.types, primaryType: "Order", message: td.message} as never);
}

/** The order as the relayer takes it (decimal strings, lower-case addresses, as the SDK's `build()`). */
export function fusionOrderStruct(order: LopOrder): Record<string, string> {
  return {
    salt: order.salt.toString(), maker: order.maker.toLowerCase(), receiver: order.receiver.toLowerCase(), makerAsset: order.makerAsset.toLowerCase(),
    takerAsset: order.takerAsset.toLowerCase(), makingAmount: order.makingAmount.toString(), takingAmount: order.takingAmount.toString(), makerTraits: order.makerTraits.toString(),
  };
}

// --- decoding -----------------------------------------------------------------------------------------------------

class Reader {
  private i = 0;
  constructor(private readonly hex: string, private readonly what: string) {}
  take(bytes: number): string {
    if (this.i + 2 * bytes > this.hex.length) throw fail(`${this.what} is truncated`, "policy_refused");
    const s = this.hex.slice(this.i, this.i + 2 * bytes);
    this.i += 2 * bytes;
    return s;
  }
  uint(bytes: number): bigint {
    return BigInt(`0x${this.take(bytes)}`);
  }
  address(): string {
    return getAddress(`0x${this.take(20)}`);
  }
  rest(): number {
    return (this.hex.length - this.i) / 2;
  }
}

/**
 * Read a Fusion extension strictly: every field the protocol knows is empty except the two amount getters (equal) and
 * the post-interaction, all three addressed to one settlement contract; the post-interaction ends with the surplus
 * parameters (no chained call); and the bytes are exactly what {@link encodeFusionExtension} gives for what was read.
 */
export function decodeFusionExtension(extension: string): FusionExtensionData {
  if (typeof extension !== "string" || !/^0x(?:[0-9a-fA-F]{2}){32,}$/.test(extension)) throw fail("the extension is not hex bytes", "policy_refused");
  if (extension.length > 2 + 2 * 4096) throw fail("the extension is larger than any Fusion order's", "policy_refused");
  const hex = extension.slice(2).toLowerCase();
  const offsets = BigInt(`0x${hex.slice(0, 64)}`);
  const body = hex.slice(64);
  const fields: string[] = [];
  let prev = 0;
  for (let i = 0; i < 8; i++) {
    // A 32-bit offset: exact as a Number.
    const end = Number(((offsets >> BigInt(32 * i)) & 0xffffffffn).toString());
    if (end < prev || 2 * end > body.length) throw fail("the extension's offsets are out of order", "policy_refused");
    fields.push(body.slice(2 * prev, 2 * end));
    prev = end;
  }
  const [makerAssetSuffix, takerAssetSuffix, makingAmountData, takingAmountData, predicate, makerPermit, preInteraction, postInteraction] = fields as [string, string, string, string, string, string, string, string];
  if (2 * prev !== body.length) throw fail("the extension carries custom data", "policy_refused");
  if (makerAssetSuffix || takerAssetSuffix) throw fail("the extension sets asset suffixes", "policy_refused");
  if (predicate) throw fail("the extension carries a predicate", "policy_refused");
  if (makerPermit) throw fail("the extension carries a maker permit", "policy_refused");
  if (preInteraction) throw fail("the extension carries a pre-interaction", "policy_refused");
  if (!makingAmountData || makingAmountData !== takingAmountData) throw fail("the extension's amount getters differ", "policy_refused");

  const g = new Reader(makingAmountData, "the amount getter data");
  const settlement = g.address();
  const auction: FusionAuction = {gasBumpEstimate: g.uint(3), gasPriceEstimate: g.uint(4), startTime: g.uint(4), duration: g.uint(3), initialRateBump: g.uint(3), points: []};
  const pointCount = Number(g.uint(1).toString()); // one byte
  const points: {coefficient: bigint; delay: bigint}[] = [];
  for (let i = 0; i < pointCount; i++) points.push({coefficient: g.uint(3), delay: g.uint(2)});
  auction.points = points;
  const getterFees: FusionFeeData = {integratorFee: g.uint(2), integratorShare: g.uint(1), resolverFee: g.uint(2), whitelistDiscountNumerator: g.uint(1)};
  const size = Number(g.uint(1).toString()); // one byte
  const halves: string[] = [];
  for (let i = 0; i < size; i++) halves.push(g.take(10));
  if (g.rest() !== 0) throw fail("the amount getter data has trailing bytes", "policy_refused");

  const p = new Reader(postInteraction, "the post-interaction");
  if (p.address().toLowerCase() !== settlement.toLowerCase()) throw fail("the post-interaction calls another contract than the amount getters", "policy_refused");
  const flags = p.uint(1);
  if (flags > 1n) throw fail("the post-interaction sets unknown flags", "policy_refused");
  const integratorFeeRecipient = p.address(), protocolFeeRecipient = p.address();
  const customReceiver = flags === 1n ? p.address() : undefined;
  const fees: FusionFeeData = {integratorFee: p.uint(2), integratorShare: p.uint(1), resolverFee: p.uint(2), whitelistDiscountNumerator: p.uint(1)};
  if (fees.integratorFee !== getterFees.integratorFee || fees.integratorShare !== getterFees.integratorShare || fees.resolverFee !== getterFees.resolverFee || fees.whitelistDiscountNumerator !== getterFees.whitelistDiscountNumerator) {
    throw fail("the fees in the post-interaction differ from the amount getters'", "policy_refused");
  }
  const resolvingStartTime = p.uint(4);
  if (Number(p.uint(1).toString()) !== size) throw fail("the whitelists of the getters and the post-interaction differ", "policy_refused");
  const whitelist: FusionWhitelistEntry[] = halves.map((h) => {
    const half = p.take(10);
    if (half !== h) throw fail("the whitelists of the getters and the post-interaction differ", "policy_refused");
    return {addressHalf: half, delay: p.uint(2)};
  });
  const surplus = {estimatedTakingAmount: p.uint(32), protocolFeePercent: p.uint(1)};
  // Anything after the surplus parameters is a chained post-interaction: FeeTaker calls the address it starts with.
  if (p.rest() !== 0) throw fail("the post-interaction chains another call", "policy_refused");

  const d: FusionExtensionData = {settlement, auction, fees, integratorFeeRecipient, protocolFeeRecipient, ...(customReceiver ? {customReceiver} : {}), resolvingStartTime, whitelist, surplus};
  if (encodeFusionExtension(d).toLowerCase() !== extension.toLowerCase()) throw fail("the extension is not a canonical encoding", "policy_refused");
  return d;
}

// --- checking -----------------------------------------------------------------------------------------------------

export interface ExpectedFusionOrder {
  chainId: number;
  /** The chain's Limit Order Protocol (the router): the verifying contract and the spender. */
  router: string;
  /** The settlement contracts an order may name on the chain. */
  settlements: readonly string[];
  /** The chain's wrapped native coin (the taker asset of a sale for the native coin). */
  wrappedNative: string;
  /** The signing account. */
  maker: string;
  /** ERC-20 sold (a native-coin sale is not a plain order). */
  tokenIn: string;
  /** ERC-20 bought, or the zero address for the native coin (paid as the wrapped coin, unwrapped). */
  tokenOut: string;
  amountIn: bigint;
  receiver: string;
  /** The least `takingAmount` (the user's minimum). */
  minAmountOut: bigint;
  /** Unix seconds now. */
  now: number;
  /** The longest an order may stay fillable from now (seconds); it must also expire within 60 s of its auction's end. */
  maxLifetime: number;
  /** The highest resolver fee accepted, in 1e5 (default 1000 = 1 %). */
  maxResolverFee?: bigint;
}

export interface CheckedFusionOrder {
  orderHash: Hex;
  extension: FusionExtensionData;
  /** Who the settlement pays. */
  receiver: string;
  minAmountOut: bigint;
  expiration: bigint;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Refuses (throws a classified {@link FusionOrderError}) unless `order` with `extension` is the Fusion order the user
 * asked for: sells exactly the input from this account, pays at least the minimum of the requested token to the
 * requested receiver, through a pinned settlement, with no other call, no Permit2, open to any sender (the
 * settlement's whitelist chooses the resolver), alive for a bounded time.
 */
export function checkFusionOrder(order: LopOrder, extension: string, e: ExpectedFusionOrder): CheckedFusionOrder {
  const d = decodeFusionExtension(extension);
  if (!e.settlements.some((s) => same(s, d.settlement))) throw fail(`the extension's settlement ${d.settlement} is not pinned on chain ${e.chainId}`, "vault_mismatch");
  if ((order.salt & UINT160) !== (BigInt(keccak256(extension as Hex)) & UINT160)) throw fail("the order's salt does not commit to its extension", "policy_refused");
  if (!same(order.maker, e.maker)) throw fail("the maker is not this account", "policy_refused");
  if (same(e.tokenIn, ZERO)) throw fail("a native-coin sale is not supported", "unsupported_pair");
  if (!same(order.makerAsset, e.tokenIn)) throw fail("the order sells another token than requested", "policy_refused");
  if (order.makingAmount !== e.amountIn) throw fail(`the order sells ${order.makingAmount}, not ${e.amountIn}`, "price_check_failed");
  const nativeOut = same(e.tokenOut, ZERO);
  if (!same(order.takerAsset, nativeOut ? e.wrappedNative : e.tokenOut)) throw fail("the order buys another token than requested", "policy_refused");
  if (order.takingAmount <= 0n || order.takingAmount < e.minAmountOut) throw fail(`the order's minimum ${order.takingAmount} is under ${e.minAmountOut}`, "price_check_failed");

  const t = order.makerTraits;
  const known = bit(MAKER_TRAITS.noPartialFills) | bit(MAKER_TRAITS.allowMultipleFills) | bit(MAKER_TRAITS.postInteraction) | bit(MAKER_TRAITS.hasExtension) | bit(MAKER_TRAITS.unwrapWeth)
    | (((1n << 40n) - 1n) << MAKER_TRAITS.expiration.from) | (((1n << 40n) - 1n) << MAKER_TRAITS.nonceOrEpoch.from);
  if (t & ~known) throw fail("the order's traits set bits this module does not accept (a sender restriction, Permit2, a pre-interaction, an epoch, a series)", "policy_refused");
  if (!(t & bit(MAKER_TRAITS.postInteraction)) || !(t & bit(MAKER_TRAITS.hasExtension))) throw fail("the order does not run its settlement", "policy_refused");
  if (Boolean(t & bit(MAKER_TRAITS.unwrapWeth)) !== nativeOut) throw fail(nativeOut ? "the order does not unwrap the native coin it should pay" : "the order unwraps the output, which was not asked for", "policy_refused");
  const expiration = field(t, MAKER_TRAITS.expiration);
  const auctionEnd = d.auction.startTime + d.auction.duration;
  if (expiration === 0n || expiration < auctionEnd || expiration > BigInt(e.now + e.maxLifetime)) throw fail("the order's expiry is not bounded", "policy_refused");
  // A resolver may fill the order at its minimum from the auction's end to its expiry: that window stays the builder's.
  if (expiration > auctionEnd + FUSION_MAX_EXPIRY_AFTER_AUCTION_S) throw fail(`the order stays fillable ${expiration - auctionEnd} s after its auction ends`, "policy_refused");
  if (d.auction.startTime > BigInt(e.now + e.maxLifetime) || auctionEnd < BigInt(e.now)) throw fail("the auction does not run now", "policy_refused");

  // The settlement pays the custom receiver, else the maker; with fees it must hold the proceeds (order.receiver = settlement).
  const viaSettlement = same(order.receiver, d.settlement);
  const paid = viaSettlement ? (d.customReceiver ?? order.maker) : same(order.receiver, ZERO) ? order.maker : order.receiver;
  if (!same(paid, e.receiver)) throw fail(`the order pays ${paid}, not ${e.receiver}`, "recipient_mismatch");
  // Without the settlement as the order's receiver a custom receiver is inert (the protocol pays order.receiver).
  if (!viaSettlement && (d.fees.integratorFee !== 0n || d.fees.resolverFee !== 0n || d.surplus.protocolFeePercent !== 0n)) {
    throw fail("the order names fees but does not route its proceeds through the settlement", "policy_refused");
  }
  if (d.fees.integratorFee !== 0n || d.fees.integratorShare !== 0n || !same(d.integratorFeeRecipient, ZERO)) throw fail("the order pays an integrator fee — this module charges none", "policy_refused");
  if (d.fees.resolverFee > (e.maxResolverFee ?? 1000n)) throw fail(`the resolver fee ${d.fees.resolverFee}/1e5 is above the cap`, "policy_refused");
  if (d.fees.whitelistDiscountNumerator > 100n || d.surplus.protocolFeePercent > 100n) throw fail("the fee parameters are out of range", "policy_refused");
  // The settlement reverts on any estimate under takingAmount, whatever the surplus share.
  if (d.surplus.estimatedTakingAmount < order.takingAmount) throw fail("the surplus estimate is under the minimum", "policy_refused");

  return {orderHash: fusionOrderHash(e.chainId, e.router, order), extension: d, receiver: getAddress(paid), minAmountOut: order.takingAmount, expiration};
}
