/**
 * 1inch Fusion+ orders, built and checked on the device. A Fusion+ order is a Limit Order Protocol v4 order on the source
 * chain (the Aggregation Router V6 is the protocol, as for Fusion) whose extension points at 1inch's escrow factory. When
 * a whitelisted resolver fills it, the factory's post-interaction moves the maker's input into a fresh source escrow
 * locked by the order's hashlock; the resolver then funds a destination escrow for the maker, and the maker's secret
 * opens both. Encodings follow 1inch's cross-chain SDK byte for byte (`@1inch/cross-chain-sdk` 2.2.4: `EscrowExtension`,
 * `EvmCrossChainOrder`, `TimeLocks`, `HashLock`; the vectors in tests/vectors are built by it) and the contracts that read
 * them (cross-chain-swap `BaseEscrowFactory`, `EscrowDst`, `TimelocksLib`).
 *
 * What the maker is owed (the contracts): the factory records the fill's `takingAmount` as the destination escrow's
 * amount, and the destination escrow pays the maker that amount less the fees it names. The fill's `takingAmount` is the
 * order's grossed up by the auction and the fees, so the maker gets at least the order's `takingAmount` of the
 * destination token — on the chain, to the receiver, with the hashlock the extension commits to. The order's own
 * `takerAsset` is a pinned stand-in token (`TrueERC20`): the destination asset lives in the extension.
 */
import {decodeAbiParameters, encodeAbiParameters, getAddress, keccak256, type Hex} from "viem";
import {withReason, type Swap2RefusalReason} from "@anywalletkit/protocol-swap2-core/errors";
import {encodeFusionAuction, fusionMakerTraits, fusionOrderHash, fusionSalt, MAKER_TRAITS, type FusionAuction, type FusionFeeData, type FusionWhitelistEntry, type LopOrder} from "@anywalletkit/protocol-swap2-1inch/fusion";

const ZERO = "0x0000000000000000000000000000000000000000";
const UINT32 = (1n << 32n) - 1n;
const UINT128 = (1n << 128n) - 1n;
const UINT160 = (1n << 160n) - 1n;
/** The SDK's delay between the auction's end and the order's expiry (seconds). */
export const FUSION_PLUS_EXPIRATION_DELAY = 12n;
/** The latest an order may expire after its auction ends (seconds): the SDK, and this module's builder, set 12. */
export const FUSION_PLUS_MAX_EXPIRY_AFTER_AUCTION_S = 60n;
/** The cross-chain data that ends the factory's post-interaction (`SRC_IMMUTABLES_LENGTH`). */
const CROSS_CHAIN_DATA_BYTES = 160;

/**
 * The stages of an escrow, in seconds after its deployment (`TimelocksLib.Stage`). On the source chain the resolver may
 * withdraw after `srcWithdrawal` (anyone with the access token after `srcPublicWithdrawal`) and the input goes back to
 * the maker on a cancellation after `srcCancellation` (anyone after `srcPublicCancellation`). On the destination chain
 * the maker is paid on a withdrawal after `dstWithdrawal` and before `dstCancellation`, when the resolver may take the
 * funds back.
 */
export interface FusionPlusTimelocks {
  srcWithdrawal: bigint;
  srcPublicWithdrawal: bigint;
  srcCancellation: bigint;
  srcPublicCancellation: bigint;
  dstWithdrawal: bigint;
  dstPublicWithdrawal: bigint;
  dstCancellation: bigint;
}
const STAGES = ["srcWithdrawal", "srcPublicWithdrawal", "srcCancellation", "srcPublicCancellation", "dstWithdrawal", "dstPublicWithdrawal", "dstCancellation"] as const;

/** The packed word: stage `i` in bits `32i…32i+31`, the deployment time in the top 32 bits (0 in an order). */
export function packTimelocks(t: FusionPlusTimelocks, deployedAt = 0n): bigint {
  let v = 0n;
  STAGES.forEach((s, i) => {
    if (t[s] < 0n || t[s] > UINT32) throw fail(`the ${s} stage does not fit 32 bits`, "policy_refused");
    v |= t[s] << BigInt(32 * i);
  });
  if (deployedAt < 0n || deployedAt > UINT32) throw fail("the deployment time does not fit 32 bits", "policy_refused");
  return v | (deployedAt << 224n);
}
export function unpackTimelocks(v: bigint): {timelocks: FusionPlusTimelocks; deployedAt: bigint} {
  const t = {} as FusionPlusTimelocks;
  STAGES.forEach((s, i) => { t[s] = (v >> BigInt(32 * i)) & UINT32; });
  return {timelocks: t, deployedAt: v >> 224n};
}
/** The packed word without its deployment time. */
export const stagesOf = (v: bigint): bigint => v & ((1n << 224n) - 1n);

export interface FusionPlusExtensionData {
  /** The source chain's escrow factory: the amount getters' and the post-interaction's contract. */
  factory: string;
  auction: FusionAuction;
  fees: FusionFeeData;
  integratorFeeRecipient: string;
  protocolFeeRecipient: string;
  resolvingStartTime: bigint;
  whitelist: readonly FusionWhitelistEntry[];
  /** keccak256 of the maker's 32-byte secret (single fill). */
  hashlock: Hex;
  dstChainId: bigint;
  /** The destination token, the zero address for the native coin. */
  dstToken: string;
  srcSafetyDeposit: bigint;
  dstSafetyDeposit: bigint;
  timelocks: FusionPlusTimelocks;
}

export class FusionPlusOrderError extends Error {
  constructor(message: string) {
    super(`1inch fusion+: ${message}`);
    this.name = "FusionPlusOrderError";
  }
}
const fail = (message: string, reason: Swap2RefusalReason): FusionPlusOrderError => withReason(new FusionPlusOrderError(message), reason);

// --- encoding -----------------------------------------------------------------------------------------------------

function uint(v: bigint, bytes: number, what: string): string {
  if (v < 0n || v >= 1n << BigInt(8 * bytes)) throw fail(`${what} does not fit ${bytes} bytes`, "policy_refused");
  return v.toString(16).padStart(2 * bytes, "0");
}
function addr(a: string, what: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw fail(`${what} is not an address`, "policy_refused");
  return a.slice(2).toLowerCase();
}
const half = (h: string): string => {
  if (!/^[0-9a-f]{20}$/.test(h)) throw fail("a whitelist entry is not 10 bytes", "policy_refused");
  return h;
};
const feeData = (f: FusionFeeData): string =>
  uint(f.integratorFee, 2, "integrator fee") + uint(f.integratorShare, 1, "integrator share") + uint(f.resolverFee, 2, "resolver fee") + uint(f.whitelistDiscountNumerator, 1, "whitelist discount");

const CROSS_CHAIN_TYPES = [{type: "bytes32"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}] as const;
function crossChainData(d: FusionPlusExtensionData): string {
  if (!/^0x[0-9a-fA-F]{64}$/.test(d.hashlock)) throw fail("the hashlock is not 32 bytes", "policy_refused");
  if (d.srcSafetyDeposit < 0n || d.srcSafetyDeposit > UINT128 || d.dstSafetyDeposit < 0n || d.dstSafetyDeposit > UINT128) throw fail("a safety deposit does not fit 128 bits", "policy_refused");
  return encodeAbiParameters(CROSS_CHAIN_TYPES, [d.hashlock, d.dstChainId, BigInt(`0x${addr(d.dstToken, "destination token")}`), (d.srcSafetyDeposit << 128n) | d.dstSafetyDeposit, packTimelocks(d.timelocks)]).slice(2);
}

/**
 * The LOP v4 extension (`EscrowExtension.build`): the two amount getters (equal) and the post-interaction, all three
 * addressed to the factory. The post-interaction is the fee recipients, the fees, the timed whitelist and the 160 bytes
 * of cross-chain data; no flags byte, no custom receiver, no surplus, no custom data (the destination is EVM).
 */
export function encodeFusionPlusExtension(d: FusionPlusExtensionData): Hex {
  const factory = addr(d.factory, "factory");
  const getters = factory + encodeFusionAuction(d.auction) + feeData(d.fees) + uint(BigInt(d.whitelist.length), 1, "whitelist size") + d.whitelist.map((w) => half(w.addressHalf)).join("");
  const post = factory + addr(d.integratorFeeRecipient, "integrator fee recipient") + addr(d.protocolFeeRecipient, "protocol fee recipient") + feeData(d.fees)
    + uint(d.resolvingStartTime, 4, "resolving start") + uint(BigInt(d.whitelist.length), 1, "whitelist size")
    + d.whitelist.map((w) => half(w.addressHalf) + uint(w.delay, 2, "whitelist delay")).join("") + crossChainData(d);
  const fields = ["", "", getters, getters, "", "", "", post];
  let sum = 0n, offsets = 0n;
  fields.forEach((f, i) => {
    sum += BigInt(f.length / 2);
    offsets |= sum << BigInt(32 * i);
  });
  return `0x${offsets.toString(16).padStart(64, "0")}${fields.join("")}` as Hex;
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
// One-byte counts and 32-bit offsets: exact as a Number.
const small = (v: bigint): number => Number(v.toString());

/**
 * Read a Fusion+ extension strictly: every field the protocol knows is empty except the two amount getters (equal) and
 * the post-interaction, all three addressed to one contract; the post-interaction holds exactly the fee recipients, the
 * getters' fees and whitelist, and the cross-chain data (anything between them is a chained call the factory would make);
 * no custom data; and the bytes are exactly what {@link encodeFusionPlusExtension} gives for what was read.
 */
export function decodeFusionPlusExtension(extension: string): FusionPlusExtensionData {
  if (typeof extension !== "string" || !/^0x(?:[0-9a-fA-F]{2}){32,}$/.test(extension)) throw fail("the extension is not hex bytes", "policy_refused");
  if (extension.length > 2 + 2 * 4096) throw fail("the extension is larger than any Fusion+ order's", "policy_refused");
  const hex = extension.slice(2).toLowerCase();
  const offsets = BigInt(`0x${hex.slice(0, 64)}`);
  const body = hex.slice(64);
  const fields: string[] = [];
  let prev = 0;
  for (let i = 0; i < 8; i++) {
    const end = small((offsets >> BigInt(32 * i)) & UINT32);
    if (end < prev || 2 * end > body.length) throw fail("the extension's offsets are out of order", "policy_refused");
    fields.push(body.slice(2 * prev, 2 * end));
    prev = end;
  }
  const [makerAssetSuffix, takerAssetSuffix, makingAmountData, takingAmountData, predicate, makerPermit, preInteraction, postInteraction] = fields as [string, string, string, string, string, string, string, string];
  // Custom data would be the first part of a non-EVM receiver's address.
  if (2 * prev !== body.length) throw fail("the extension carries custom data", "policy_refused");
  if (makerAssetSuffix || takerAssetSuffix) throw fail("the extension sets asset suffixes", "policy_refused");
  if (predicate) throw fail("the extension carries a predicate", "policy_refused");
  if (makerPermit) throw fail("the extension carries a maker permit", "policy_refused");
  if (preInteraction) throw fail("the extension carries a pre-interaction", "policy_refused");
  if (!makingAmountData || makingAmountData !== takingAmountData) throw fail("the extension's amount getters differ", "policy_refused");

  const g = new Reader(makingAmountData, "the amount getter data");
  const factory = g.address();
  const auction: FusionAuction = {gasBumpEstimate: g.uint(3), gasPriceEstimate: g.uint(4), startTime: g.uint(4), duration: g.uint(3), initialRateBump: g.uint(3), points: []};
  const pointCount = small(g.uint(1));
  const points: {coefficient: bigint; delay: bigint}[] = [];
  for (let i = 0; i < pointCount; i++) points.push({coefficient: g.uint(3), delay: g.uint(2)});
  auction.points = points;
  const getterFees: FusionFeeData = {integratorFee: g.uint(2), integratorShare: g.uint(1), resolverFee: g.uint(2), whitelistDiscountNumerator: g.uint(1)};
  const size = small(g.uint(1));
  const halves: string[] = [];
  for (let i = 0; i < size; i++) halves.push(g.take(10));
  if (g.rest() !== 0) throw fail("the amount getter data has trailing bytes", "policy_refused");

  const p = new Reader(postInteraction, "the post-interaction");
  if (p.address().toLowerCase() !== factory.toLowerCase()) throw fail("the post-interaction calls another contract than the amount getters", "policy_refused");
  const integratorFeeRecipient = p.address(), protocolFeeRecipient = p.address();
  const fees: FusionFeeData = {integratorFee: p.uint(2), integratorShare: p.uint(1), resolverFee: p.uint(2), whitelistDiscountNumerator: p.uint(1)};
  if (fees.integratorFee !== getterFees.integratorFee || fees.integratorShare !== getterFees.integratorShare || fees.resolverFee !== getterFees.resolverFee || fees.whitelistDiscountNumerator !== getterFees.whitelistDiscountNumerator) {
    throw fail("the fees in the post-interaction differ from the amount getters'", "policy_refused");
  }
  const resolvingStartTime = p.uint(4);
  if (small(p.uint(1)) !== size) throw fail("the whitelists of the getters and the post-interaction differ", "policy_refused");
  const whitelist: FusionWhitelistEntry[] = halves.map((h) => {
    const w = p.take(10);
    if (w !== h) throw fail("the whitelists of the getters and the post-interaction differ", "policy_refused");
    return {addressHalf: w, delay: p.uint(2)};
  });
  // The factory reads the last 160 bytes as the cross-chain data and calls whatever address starts the bytes between
  // the whitelist and them: there must be none.
  if (p.rest() !== CROSS_CHAIN_DATA_BYTES) throw fail(p.rest() > CROSS_CHAIN_DATA_BYTES ? "the post-interaction chains another call" : "the post-interaction has no cross-chain data", "policy_refused");
  const [hashlock, dstChainId, dstTokenWord, deposits, packed] = decodeAbiParameters(CROSS_CHAIN_TYPES, `0x${p.take(CROSS_CHAIN_DATA_BYTES)}`);
  if (dstTokenWord > UINT160) throw fail("the destination token is not an EVM address", "unsupported_pair");
  const {timelocks, deployedAt} = unpackTimelocks(packed);
  if (deployedAt !== 0n) throw fail("the order's timelocks carry a deployment time", "policy_refused");

  const d: FusionPlusExtensionData = {
    factory, auction, fees, integratorFeeRecipient, protocolFeeRecipient, resolvingStartTime, whitelist, hashlock: hashlock.toLowerCase() as Hex, dstChainId,
    dstToken: getAddress(`0x${dstTokenWord.toString(16).padStart(40, "0")}`), srcSafetyDeposit: deposits >> 128n, dstSafetyDeposit: deposits & UINT128, timelocks,
  };
  if (encodeFusionPlusExtension(d).toLowerCase() !== extension.toLowerCase()) throw fail("the extension is not a canonical encoding", "policy_refused");
  return d;
}

// --- building -----------------------------------------------------------------------------------------------------

export interface BuildFusionPlusOrderInput {
  maker: string;
  /** Who is paid on the destination chain. */
  receiver: string;
  makerAsset: string;
  makingAmount: bigint;
  /** The order's minimum on the destination chain: the auction's end amount. */
  takingAmount: bigint;
  /** The source chain's `TrueERC20`, the order's stand-in taker asset. */
  trueErc20: string;
  extension: Omit<FusionPlusExtensionData, "resolvingStartTime" | "auction"> & {auction: Omit<FusionAuction, "startTime">};
  /** The auction starts `startAuctionIn` seconds after `now`. */
  now: bigint;
  startAuctionIn: bigint;
  /** The salt's random high bits (the SDK draws 96 and clears the top 32: the track code's place). */
  saltBase: bigint;
  /** The 40-bit nonce of a single-fill order. */
  nonce: bigint;
}

/**
 * The order and extension 1inch's SDK builds from a quote (`Quote.createEvmOrder` for a single-fill preset): the auction
 * from now, the resolvers whitelisted from now, the order expiring 12 s after the auction, no partial or multiple fills,
 * the receiver left out (zero) when it is the maker.
 */
export function buildFusionPlusOrder(i: BuildFusionPlusOrderInput): {order: LopOrder; extension: Hex} {
  const startTime = i.now + i.startAuctionIn;
  const ext: FusionPlusExtensionData = {...i.extension, auction: {...i.extension.auction, startTime}, resolvingStartTime: i.now};
  const extension = encodeFusionPlusExtension(ext);
  const makerTraits = fusionMakerTraits({expiration: startTime + ext.auction.duration + FUSION_PLUS_EXPIRATION_DELAY, allowPartialFills: false, allowMultipleFills: false, unwrapWeth: false, nonce: i.nonce});
  const order: LopOrder = {
    salt: fusionSalt(extension, i.saltBase), maker: i.maker, receiver: same(i.receiver, i.maker) ? ZERO : i.receiver, makerAsset: i.makerAsset, takerAsset: i.trueErc20,
    makingAmount: i.makingAmount, takingAmount: i.takingAmount, makerTraits,
  };
  return {order, extension};
}

// --- checking -----------------------------------------------------------------------------------------------------

export interface ExpectedFusionPlusOrder {
  srcChainId: number;
  /** The source chain's Limit Order Protocol (the router): the verifying contract and the spender. */
  router: string;
  /** The source chain's escrow factory. */
  factory: string;
  /** The source chain's `TrueERC20`. */
  trueErc20: string;
  /** The signing account. */
  maker: string;
  /** ERC-20 sold (a native-coin sale is not a plain order). */
  tokenIn: string;
  amountIn: bigint;
  dstChainId: number;
  /** The destination token, the zero address for the native coin. */
  dstToken: string;
  /** Who is paid on the destination chain. */
  receiver: string;
  /** The least `takingAmount` (the user's minimum on the destination chain). */
  minAmountOut: bigint;
  /** The hashlock of the secret this order must be opened with, when the checker knows it. */
  hashlock?: string;
  /** Unix seconds now. */
  now: number;
  /** The longest an order may stay fillable from now (seconds). */
  maxLifetime: number;
  /** The highest resolver fee accepted, in 1e5 (default 1000 = 1 %). */
  maxResolverFee?: bigint;
  /** The longest the input may sit in the source escrow before anyone may cancel it back to the maker (seconds). */
  maxLockSeconds: number;
}

export interface CheckedFusionPlusOrder {
  orderHash: Hex;
  extension: FusionPlusExtensionData;
  receiver: string;
  minAmountOut: bigint;
  expiration: bigint;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const bit = (n: bigint) => 1n << n;
const field = (v: bigint, f: {from: bigint; bits: bigint}) => (v >> f.from) & ((1n << f.bits) - 1n);

/**
 * Refuses (throws a classified {@link FusionPlusOrderError}) unless `order` with `extension` is the Fusion+ order the
 * user asked for: sells exactly the input from this account into the pinned escrow factory, fills once with one secret,
 * pays at least the minimum of the requested token on the requested chain to the requested receiver, charges no
 * integrator fee and a bounded resolver fee, makes no other call, is fillable for a bounded time, and returns the input
 * to the maker within a bounded time if the swap does not complete.
 */
export function checkFusionPlusOrder(order: LopOrder, extension: string, e: ExpectedFusionPlusOrder): CheckedFusionPlusOrder {
  const d = decodeFusionPlusExtension(extension);
  if (!same(d.factory, e.factory)) throw fail(`the extension's escrow factory ${d.factory} is not pinned on chain ${e.srcChainId}`, "vault_mismatch");
  if ((order.salt & UINT160) !== (BigInt(keccak256(extension as Hex)) & UINT160)) throw fail("the order's salt does not commit to its extension", "policy_refused");
  if (!same(order.maker, e.maker)) throw fail("the maker is not this account", "policy_refused");
  if (same(e.tokenIn, ZERO)) throw fail("a native-coin sale is not supported", "unsupported_pair");
  if (!same(order.makerAsset, e.tokenIn)) throw fail("the order sells another token than requested", "policy_refused");
  if (order.makingAmount !== e.amountIn) throw fail(`the order sells ${order.makingAmount}, not ${e.amountIn}`, "price_check_failed");
  if (!same(order.takerAsset, e.trueErc20)) throw fail("the order's taker asset is not the chain's pinned TrueERC20", "policy_refused");
  if (order.takingAmount <= 0n || order.takingAmount < e.minAmountOut) throw fail(`the order's minimum ${order.takingAmount} is under ${e.minAmountOut}`, "price_check_failed");

  if (d.dstChainId !== BigInt(e.dstChainId)) throw fail(`the order pays out on chain ${d.dstChainId}, not ${e.dstChainId}`, "policy_refused");
  if (!same(d.dstToken, e.dstToken)) throw fail("the order pays another token than requested", "policy_refused");
  const paid = same(order.receiver, ZERO) ? order.maker : order.receiver;
  if (!same(paid, e.receiver)) throw fail(`the order pays ${paid}, not ${e.receiver}`, "recipient_mismatch");
  if (e.hashlock !== undefined && !same(d.hashlock, e.hashlock)) throw fail("the order is locked with another secret", "policy_refused");

  const t = order.makerTraits;
  const known = bit(MAKER_TRAITS.noPartialFills) | bit(MAKER_TRAITS.postInteraction) | bit(MAKER_TRAITS.hasExtension)
    | (((1n << 40n) - 1n) << MAKER_TRAITS.expiration.from) | (((1n << 40n) - 1n) << MAKER_TRAITS.nonceOrEpoch.from);
  if (t & bit(MAKER_TRAITS.allowMultipleFills)) throw fail("the order fills in parts (one secret per part): not supported", "unsupported_pair");
  if (t & ~known) throw fail("the order's traits set bits this module does not accept (a sender restriction, Permit2, unwrapping, a pre-interaction, an epoch, a series)", "policy_refused");
  if (!(t & bit(MAKER_TRAITS.noPartialFills))) throw fail("the order allows partial fills: not supported", "unsupported_pair");
  if (!(t & bit(MAKER_TRAITS.postInteraction)) || !(t & bit(MAKER_TRAITS.hasExtension))) throw fail("the order does not run its escrow factory", "policy_refused");
  const expiration = field(t, MAKER_TRAITS.expiration);
  const auctionEnd = d.auction.startTime + d.auction.duration;
  if (expiration === 0n || expiration < auctionEnd || expiration > BigInt(e.now + e.maxLifetime)) throw fail("the order's expiry is not bounded", "policy_refused");
  if (expiration > auctionEnd + FUSION_PLUS_MAX_EXPIRY_AFTER_AUCTION_S) throw fail(`the order stays fillable ${expiration - auctionEnd} s after its auction ends`, "policy_refused");
  if (d.auction.startTime > BigInt(e.now + e.maxLifetime) || auctionEnd < BigInt(e.now)) throw fail("the auction does not run now", "policy_refused");

  if (d.fees.integratorFee !== 0n || d.fees.integratorShare !== 0n || !same(d.integratorFeeRecipient, ZERO)) throw fail("the order pays an integrator fee — this module charges none", "policy_refused");
  if (d.fees.resolverFee > (e.maxResolverFee ?? 1000n)) throw fail(`the resolver fee ${d.fees.resolverFee}/1e5 is above the cap`, "policy_refused");
  if (d.fees.resolverFee !== 0n && same(d.protocolFeeRecipient, ZERO)) throw fail("the order's resolver fee has no recipient", "policy_refused");
  if (d.fees.whitelistDiscountNumerator > 100n) throw fail("the fee parameters are out of range", "policy_refused");
  if (!d.whitelist.length) throw fail("the order whitelists no resolver", "policy_refused");

  const s = d.timelocks;
  if (!(s.srcWithdrawal < s.srcPublicWithdrawal && s.srcPublicWithdrawal < s.srcCancellation && s.srcCancellation < s.srcPublicCancellation)) throw fail("the source escrow's stages are out of order", "policy_refused");
  if (!(s.dstWithdrawal < s.dstPublicWithdrawal && s.dstPublicWithdrawal < s.dstCancellation)) throw fail("the destination escrow's stages are out of order", "policy_refused");
  if (s.srcPublicCancellation > BigInt(e.maxLockSeconds)) throw fail(`the input could stay locked ${s.srcPublicCancellation} s before anyone may return it, above the ${e.maxLockSeconds} s cap`, "policy_refused");

  return {orderHash: fusionOrderHash(e.srcChainId, e.router, order), extension: d, receiver: getAddress(paid), minAmountOut: order.takingAmount, expiration};
}
