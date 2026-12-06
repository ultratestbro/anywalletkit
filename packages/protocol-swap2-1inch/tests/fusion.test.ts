// Fusion orders: the encodings against 1inch's own SDK reference vectors (fusion-sdk fusion-order.spec.ts, 2026-11-25:
// the salt carries the extension's hash, so a matching salt is a byte-exact extension), and the pre-signing check.
import {describe, expect, it} from "vitest";
import {keccak256, type Hex} from "viem";
import {refusalOf} from "@anywalletkit/protocol-swap2-core/errors";
import {
  checkFusionOrder, decodeFusionExtension, encodeFusionExtension, fusionMakerTraits, fusionOrderHash, fusionSalt, fusionTypedData,
  type ExpectedFusionOrder, type FusionExtensionData, type LopOrder,
} from "../src/fusion.js";

const SETTLEMENT = "0x8273f37417da37c4a6c3995e82cf442f87a25d9c";
const MAKER = "0x00000000219ab540356cbb839cbe05303d7705fa";
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const ZERO = "0x0000000000000000000000000000000000000000";
const ROUTER = "0x111111125421cA6dc452d289314280a0f8842A65";

/** The SDK vector's extension: auction 1673548149 + 180 s, bump 50000 → 20000 after 12 s, one resolver from 1673548139. */
const vectorExtension = (over: Partial<FusionExtensionData> = {}): FusionExtensionData => ({
  settlement: SETTLEMENT,
  auction: {gasBumpEstimate: 0n, gasPriceEstimate: 0n, startTime: 1673548149n, duration: 180n, initialRateBump: 50000n, points: [{coefficient: 20000n, delay: 12n}]},
  fees: {integratorFee: 0n, integratorShare: 0n, resolverFee: 0n, whitelistDiscountNumerator: 100n},
  integratorFeeRecipient: ZERO, protocolFeeRecipient: ZERO,
  resolvingStartTime: 1673548139n,
  whitelist: [{addressHalf: MAKER.slice(-20), delay: 0n}],
  surplus: {estimatedTakingAmount: (1n << 256n) - 1n, protocolFeePercent: 0n},
  ...over,
});
const vectorTraits = fusionMakerTraits({expiration: 1673548149n + 180n + 12n, allowPartialFills: true, allowMultipleFills: true, unwrapWeth: false});

describe("Fusion encodings — 1inch SDK reference vectors", () => {
  it("builds the order without fees exactly as the SDK (salt and maker traits)", () => {
    const ext = encodeFusionExtension(vectorExtension());
    expect(fusionSalt(ext, 10n).toString()).toBe("14806972048616591160256394064723634084331321369214");
    expect(vectorTraits.toString()).toBe("33471150795161712739625987854073848363835856965607525350783622537007396290560");
  });

  it("builds the order with an integrator fee exactly as the SDK (1 %, 50 % share, protocol 0x…02)", () => {
    const ext = encodeFusionExtension(vectorExtension({
      fees: {integratorFee: 1000n, integratorShare: 50n, resolverFee: 0n, whitelistDiscountNumerator: 100n},
      integratorFeeRecipient: "0x0000000000000000000000000000000000000001", protocolFeeRecipient: "0x0000000000000000000000000000000000000002",
    }));
    expect(fusionSalt(ext, 10n).toString()).toBe("15235559042146644103405359194784496869858870199717");
  });

  it("decodes what it encodes, and puts a track code in the salt's top 32 bits", () => {
    const d = vectorExtension({customReceiver: "0x1111111111111111111111111111111111111111"});
    expect(decodeFusionExtension(encodeFusionExtension(d))).toEqual({...d, settlement: expect.stringMatching(/^0x8273/i), customReceiver: "0x1111111111111111111111111111111111111111"});
    const ext = encodeFusionExtension(vectorExtension());
    const salt = fusionSalt(ext, 10n, 0xabcdef01n);
    expect(salt >> 224n).toBe(0xabcdef01n);
    expect(salt & ((1n << 160n) - 1n)).toBe(BigInt(keccak256(ext)) & ((1n << 160n) - 1n));
  });

  it("signs in the Aggregation Router V6 domain", () => {
    const order: LopOrder = {salt: 1n, maker: MAKER, receiver: ZERO, makerAsset: WETH, takerAsset: USDC, makingAmount: 1n, takingAmount: 1n, makerTraits: vectorTraits};
    expect(fusionTypedData(1, ROUTER, order).domain).toEqual({name: "1inch Aggregation Router", version: "6", chainId: 1, verifyingContract: ROUTER});
    expect(fusionOrderHash(1, ROUTER, order)).toMatch(/^0x[0-9a-f]{64}$/);
  });
});

describe("decodeFusionExtension — strict", () => {
  const ext = encodeFusionExtension(vectorExtension());
  const refused = (hex: string) => {
    try { decodeFusionExtension(hex); } catch (e) { return (e as Error).message; }
    return null;
  };
  it("refuses custom data, a chained post-interaction and differing getters", () => {
    expect(refused(`${ext}00`)).toMatch(/custom data/);
    const chained = encodeFusionExtension(vectorExtension());
    // Lengthen the post-interaction by 20 bytes (an address FeeTaker would call): its offset grows too.
    const offsets = BigInt(`0x${chained.slice(2, 66)}`) + (20n << 224n);
    expect(refused(`0x${offsets.toString(16).padStart(64, "0")}${chained.slice(66)}${"ab".repeat(20)}`)).toMatch(/chains another call/);
    expect(refused(`0x${"00".repeat(32)}`)).toMatch(/amount getters differ/);
    expect(refused("0x1234")).toMatch(/not hex bytes/);
  });
});

describe("checkFusionOrder", () => {
  const now = 1_800_000_000;
  const ext = (over: Partial<FusionExtensionData> = {}) => encodeFusionExtension(vectorExtension({auction: {...vectorExtension().auction, startTime: BigInt(now), duration: 180n}, resolvingStartTime: BigInt(now), ...over}));
  const expected: ExpectedFusionOrder = {chainId: 1, router: ROUTER, settlements: [SETTLEMENT], wrappedNative: WETH, maker: MAKER, tokenIn: USDC, tokenOut: WETH, amountIn: 1_000_000n, receiver: MAKER, minAmountOut: 400n, now, maxLifetime: 3600};
  const orderOf = (extension: Hex, over: Partial<LopOrder> = {}): LopOrder => ({
    salt: fusionSalt(extension, 7n), maker: MAKER, receiver: ZERO, makerAsset: USDC, takerAsset: WETH, makingAmount: 1_000_000n, takingAmount: 400n,
    makerTraits: fusionMakerTraits({expiration: BigInt(now + 192), allowPartialFills: true, allowMultipleFills: true, unwrapWeth: false}), ...over,
  });
  const refused = (order: LopOrder, extension: string, e: ExpectedFusionOrder = expected) => {
    try { checkFusionOrder(order, extension, e); } catch (x) { return {message: (x as Error).message, reason: refusalOf(x)?.reason}; }
    return null;
  };

  it("accepts the order the user asked for, and names its receiver and minimum", () => {
    const e = ext();
    expect(checkFusionOrder(orderOf(e), e, expected)).toMatchObject({receiver: expect.stringMatching(/^0x0000000021/i), minAmountOut: 400n});
  });

  it("follows the proceeds through the settlement to the custom receiver", () => {
    const other = "0x2222222222222222222222222222222222222222";
    const e = ext({customReceiver: other, protocolFeeRecipient: "0x3333333333333333333333333333333333333333", fees: {integratorFee: 0n, integratorShare: 0n, resolverFee: 50n, whitelistDiscountNumerator: 50n}});
    expect(refused(orderOf(e, {receiver: SETTLEMENT}), e, {...expected, receiver: other})).toBeNull();
    expect(refused(orderOf(e, {receiver: SETTLEMENT}), e)).toMatchObject({reason: "recipient_mismatch"});
  });

  it("refuses an unpinned settlement, a salt that does not commit to the extension, and another maker / token / amount", () => {
    const e = ext();
    expect(refused(orderOf(e), e, {...expected, settlements: ["0x4444444444444444444444444444444444444444"]})).toMatchObject({reason: "vault_mismatch"});
    expect(refused({...orderOf(e), salt: 5n}, e)?.message).toMatch(/salt does not commit/);
    expect(refused(orderOf(e, {maker: "0x5555555555555555555555555555555555555555"}), e)?.message).toMatch(/maker/);
    expect(refused(orderOf(e, {makerAsset: WETH}), e)?.message).toMatch(/sells another token/);
    expect(refused(orderOf(e, {makingAmount: 1n}), e)).toMatchObject({reason: "price_check_failed"});
    expect(refused(orderOf(e, {takerAsset: USDC}), e)?.message).toMatch(/buys another token/);
    expect(refused(orderOf(e, {takingAmount: 399n}), e)).toMatchObject({reason: "price_check_failed"});
  });

  it("refuses Permit2, a pre-interaction, a sender restriction, an unbounded expiry and a needless unwrap", () => {
    const e = ext();
    const base = orderOf(e).makerTraits;
    for (const b of [248n, 252n, 250n]) expect(refused(orderOf(e, {makerTraits: base | (1n << b)}), e)?.message).toMatch(/bits/);
    expect(refused(orderOf(e, {makerTraits: base | 0x1234n}), e)?.message).toMatch(/bits/);
    const traits = (expiration: bigint, unwrapWeth = false) => fusionMakerTraits({expiration, allowPartialFills: true, allowMultipleFills: true, unwrapWeth});
    expect(refused(orderOf(e, {makerTraits: traits(BigInt(now + 100000))}), e)?.message).toMatch(/expiry/);
    expect(refused(orderOf(e, {makerTraits: traits(BigInt(now + 10))}), e)?.message).toMatch(/expiry/);
    expect(refused(orderOf(e, {makerTraits: traits(BigInt(now + 192), true)}), e)?.message).toMatch(/unwraps/);
    expect(refused(orderOf(e, {makerTraits: traits(BigInt(now + 192))}), e, {...expected, tokenOut: ZERO})?.message).toMatch(/does not unwrap/);
  });

  it("refuses an integrator fee, a resolver fee above the cap, fees without the settlement, and a native-coin sale", () => {
    const withIntegrator = ext({fees: {integratorFee: 1000n, integratorShare: 50n, resolverFee: 0n, whitelistDiscountNumerator: 100n}, integratorFeeRecipient: "0x0000000000000000000000000000000000000001", protocolFeeRecipient: "0x0000000000000000000000000000000000000002"});
    expect(refused(orderOf(withIntegrator, {receiver: SETTLEMENT}), withIntegrator)?.message).toMatch(/integrator fee/);
    const dear = ext({fees: {integratorFee: 0n, integratorShare: 0n, resolverFee: 5000n, whitelistDiscountNumerator: 100n}, protocolFeeRecipient: "0x0000000000000000000000000000000000000002"});
    expect(refused(orderOf(dear, {receiver: SETTLEMENT}), dear)?.message).toMatch(/above the cap/);
    expect(refused(orderOf(dear), dear)?.message).toMatch(/does not route its proceeds/);
    const e = ext();
    expect(refused(orderOf(e), e, {...expected, tokenIn: ZERO})).toMatchObject({reason: "unsupported_pair"});
  });
});

describe("decodeFusionExtension — each strict refusal", () => {
  /** The eight fields of an extension, and back. */
  const fieldsOf = (hex: string): string[] => {
    const h = hex.slice(2), offsets = BigInt(`0x${h.slice(0, 64)}`), body = h.slice(64), out: string[] = [];
    let prev = 0;
    for (let i = 0; i < 8; i++) {
      const end = Number((offsets >> BigInt(32 * i)) & 0xffffffffn);
      out.push(body.slice(2 * prev, 2 * end));
      prev = end;
    }
    return out;
  };
  const assemble = (f: readonly string[]): string => {
    let sum = 0n, offsets = 0n;
    f.forEach((x, i) => { sum += BigInt(x.length / 2); offsets |= sum << BigInt(32 * i); });
    return `0x${offsets.toString(16).padStart(64, "0")}${f.join("")}`;
  };
  const good = fieldsOf(encodeFusionExtension(vectorExtension()));
  const other = (over: Partial<FusionExtensionData>) => fieldsOf(encodeFusionExtension(vectorExtension(over)));
  const withField = (i: number, value: string, f: readonly string[] = good) => assemble(f.map((x, j) => (j === i ? value : x)));
  const refused = (hex: string) => {
    try { decodeFusionExtension(hex); } catch (e) { return {message: (e as Error).message, reason: refusalOf(e)?.reason}; }
    return null;
  };

  it("reads back what it assembles", () => {
    expect(assemble(good)).toBe(encodeFusionExtension(vectorExtension()));
    expect(refused(assemble(good))).toBeNull();
  });

  it("refuses asset suffixes, a predicate, a maker permit and a pre-interaction", () => {
    for (const [i, why] of [[0, /asset suffixes/], [1, /asset suffixes/], [4, /predicate/], [5, /maker permit/], [6, /pre-interaction/]] as const) {
      expect(refused(withField(i, "ab")), String(i)).toMatchObject({message: expect.stringMatching(why), reason: "policy_refused"});
    }
  });

  it("refuses trailing bytes after the getters' whitelist (a chained amount getter on chain)", () => {
    expect(refused(assemble(good.map((x, j) => (j === 2 || j === 3 ? `${x}${"ab".repeat(20)}` : x))))?.message).toMatch(/trailing bytes/);
  });

  it("refuses a taking getter that differs from the making getter", () => {
    expect(refused(withField(3, other({auction: {...vectorExtension().auction, duration: 181n}})[3]!))?.message).toMatch(/amount getters differ/);
  });

  it("refuses getters at another contract than the post-interaction", () => {
    expect(refused(withField(7, other({settlement: "0x9999999999999999999999999999999999999999"})[7]!))?.message).toMatch(/another contract than the amount getters/);
  });

  it("refuses post-interaction fees that differ from the getters'", () => {
    expect(refused(withField(7, other({fees: {integratorFee: 0n, integratorShare: 0n, resolverFee: 10n, whitelistDiscountNumerator: 100n}})[7]!))?.message).toMatch(/fees in the post-interaction differ/);
  });

  it("refuses whitelists that differ (another resolver, or another count)", () => {
    expect(refused(withField(7, other({whitelist: [{addressHalf: "ab".repeat(10), delay: 0n}]})[7]!))?.message).toMatch(/whitelists .* differ/);
    expect(refused(withField(7, other({whitelist: [{addressHalf: MAKER.slice(-20), delay: 0n}, {addressHalf: "ab".repeat(10), delay: 5n}]})[7]!))?.message).toMatch(/whitelists .* differ/);
  });

  it("refuses unknown post-interaction flags and a non-canonical encoding (a custom-receiver flag naming no one)", () => {
    const post = other({customReceiver: "0x1111111111111111111111111111111111111111"})[7]!;
    // settlement (20) · flags (1) · integrator (20) · protocol (20) · custom receiver (20)
    expect(refused(withField(7, `${post.slice(0, 40)}02${post.slice(42)}`))?.message).toMatch(/unknown flags/);
    expect(refused(withField(7, `${post.slice(0, 122)}${"00".repeat(20)}${post.slice(162)}`))?.message).toMatch(/not a canonical encoding/);
  });
});

describe("checkFusionOrder — lifetime, receiver and surplus", () => {
  const now = 1_800_000_000;
  const ext = (over: Partial<FusionExtensionData> = {}) => encodeFusionExtension(vectorExtension({auction: {...vectorExtension().auction, startTime: BigInt(now), duration: 180n}, resolvingStartTime: BigInt(now), ...over}));
  const expected: ExpectedFusionOrder = {chainId: 1, router: ROUTER, settlements: [SETTLEMENT], wrappedNative: WETH, maker: MAKER, tokenIn: USDC, tokenOut: WETH, amountIn: 1_000_000n, receiver: MAKER, minAmountOut: 400n, now, maxLifetime: 900};
  const traits = (expiration: number) => fusionMakerTraits({expiration: BigInt(expiration), allowPartialFills: true, allowMultipleFills: true, unwrapWeth: false});
  const orderOf = (extension: Hex, over: Partial<LopOrder> = {}): LopOrder => ({
    salt: fusionSalt(extension, 7n), maker: MAKER, receiver: ZERO, makerAsset: USDC, takerAsset: WETH, makingAmount: 1_000_000n, takingAmount: 400n, makerTraits: traits(now + 192), ...over,
  });
  const refused = (order: LopOrder, extension: string, e: ExpectedFusionOrder = expected) => {
    try { checkFusionOrder(order, extension, e); } catch (x) { return {message: (x as Error).message, reason: refusalOf(x)?.reason}; }
    return null;
  };

  it("refuses an order that stays fillable long after its auction (the builder: 12 s; at most 60 s)", () => {
    const e = ext();
    expect(refused(orderOf(e, {makerTraits: traits(now + 240)}), e)).toBeNull();
    expect(refused(orderOf(e, {makerTraits: traits(now + 241)}), e)?.message).toMatch(/fillable 61 s after its auction ends/);
    // An hour-long order inside the old one-hour bound.
    expect(refused(orderOf(e, {makerTraits: traits(now + 3540)}), e, {...expected, maxLifetime: 3600})?.message).toMatch(/after its auction ends/);
  });

  it("refuses an auction that does not run now", () => {
    const e = ext();
    expect(refused(orderOf(e), e, {...expected, now: now + 190})?.message).toMatch(/auction does not run now/);
  });

  it("takes a custom receiver as inert when the settlement is not the order's receiver", () => {
    const e = ext({customReceiver: "0x2222222222222222222222222222222222222222"});
    expect(refused(orderOf(e), e)).toBeNull();
  });

  it("refuses a surplus estimate under the minimum even with no surplus fee (the settlement would revert)", () => {
    const e = ext({surplus: {estimatedTakingAmount: 399n, protocolFeePercent: 0n}});
    expect(refused(orderOf(e), e)?.message).toMatch(/surplus estimate is under the minimum/);
  });
});
