import {describe, expect, it} from "vitest";
import {keccak256, type Hex} from "viem";
import {refusalOf} from "@anywalletkit/protocol-swap2-core/errors";
import {fusionOrderHash, type LopOrder} from "@anywalletkit/protocol-swap2-1inch/fusion";
import {fusionWhitelist} from "@anywalletkit/protocol-swap2-1inch/fusion-provider";
import {buildFusionPlusOrder, checkFusionPlusOrder, decodeFusionPlusExtension, encodeFusionPlusExtension, packTimelocks, unpackTimelocks, type ExpectedFusionPlusOrder} from "../src/order.js";
import {FUSION_PLUS_CHAINS} from "../src/provider.js";
// Built with @1inch/cross-chain-sdk 2.2.4 from synthetic quoter answers. Generator: vectors/sdk-orders.cjs.
import vectors from "./vectors/sdk-orders.json" with {type: "json"};

const ROUTER = "0x111111125421cA6dc452d289314280a0f8842A65";
const ZERO = "0x0000000000000000000000000000000000000000";
type Preset = Omit<(typeof vectors)["plain"]["quote"]["presets"]["fast"], "exclusiveResolver"> & {exclusiveResolver: string | null};
type Vector = Omit<(typeof vectors)["plain"], "quote" | "receiver"> & {receiver: string | null; quote: Omit<(typeof vectors)["plain"]["quote"], "presets"> & {presets: {fast: Preset}}};

function rebuild(v: Vector) {
  const q = v.quote, p = q.presets.fast;
  const now = BigInt(v.now), startTime = now + BigInt(p.startAuctionIn);
  const fee = (q as {feeInfo?: {resolverFee: {receiver: string; bps: number; whitelistDiscountPercent: number}}}).feeInfo?.resolverFee;
  const nativeOut = /^0xe{40}$/i.test(v.request.dstTokenAddress);
  return buildFusionPlusOrder({
    maker: v.request.walletAddress, receiver: v.receiver ?? v.request.walletAddress, makerAsset: v.order.makerAsset, makingAmount: BigInt(v.order.makingAmount),
    takingAmount: BigInt(p.auctionEndAmount), trueErc20: FUSION_PLUS_CHAINS[v.request.srcChain]!.trueErc20, now, startAuctionIn: BigInt(p.startAuctionIn),
    saltBase: BigInt(v.order.salt) >> 160n, nonce: BigInt(v.nonce),
    extension: {
      factory: q.srcEscrowFactory,
      auction: {gasBumpEstimate: BigInt(p.gasCost.gasBumpEstimate), gasPriceEstimate: BigInt(p.gasCost.gasPriceEstimate), duration: BigInt(p.auctionDuration), initialRateBump: BigInt(p.initialRateBump),
        points: p.points.map((x) => ({coefficient: BigInt(x.coefficient), delay: BigInt(x.delay)}))},
      fees: {integratorFee: 0n, integratorShare: 0n, resolverFee: BigInt(fee?.bps ?? 0) * 10n, whitelistDiscountNumerator: 100n - BigInt(fee?.whitelistDiscountPercent ?? 0)},
      integratorFeeRecipient: ZERO, protocolFeeRecipient: fee?.receiver ?? ZERO,
      whitelist: fusionWhitelist(q.whitelist, now, startTime, p.exclusiveResolver),
      hashlock: v.hashlock as Hex, dstChainId: BigInt(v.request.dstChain), dstToken: nativeOut ? ZERO : v.request.dstTokenAddress,
      srcSafetyDeposit: BigInt(q.srcSafetyDeposit), dstSafetyDeposit: BigInt(q.dstSafetyDeposit),
      timelocks: Object.fromEntries(Object.entries(q.timeLocks).map(([k, x]) => [k, BigInt(x)])) as never,
    },
  });
}
const lop = (o: Vector["order"]): LopOrder => ({salt: BigInt(o.salt), maker: o.maker, receiver: o.receiver, makerAsset: o.makerAsset, takerAsset: o.takerAsset, makingAmount: BigInt(o.makingAmount), takingAmount: BigInt(o.takingAmount), makerTraits: BigInt(o.makerTraits)});
const expectOf = (v: Vector, over: Partial<ExpectedFusionPlusOrder> = {}): ExpectedFusionPlusOrder => ({
  srcChainId: v.request.srcChain, router: ROUTER, factory: FUSION_PLUS_CHAINS[v.request.srcChain]!.factory, trueErc20: FUSION_PLUS_CHAINS[v.request.srcChain]!.trueErc20,
  maker: v.request.walletAddress, tokenIn: v.request.srcTokenAddress, amountIn: BigInt(v.request.amount), dstChainId: v.request.dstChain,
  dstToken: /^0xe{40}$/i.test(v.request.dstTokenAddress) ? ZERO : v.request.dstTokenAddress, receiver: v.receiver ?? v.request.walletAddress,
  minAmountOut: BigInt(v.order.takingAmount), hashlock: v.hashlock, now: v.now, maxLifetime: 1800, maxLockSeconds: 86_400, ...over,
});

describe("Fusion+ orders (SDK vectors)", () => {
  for (const name of ["plain", "fees"] as const) {
    const v = vectors[name] as Vector;
    it(`${name}: builds the SDK's order, extension and hash byte for byte`, () => {
      const {order, extension} = rebuild(v);
      expect(extension).toBe(v.extension.toLowerCase());
      expect(lop(v.order)).toEqual({...order, maker: order.maker.toLowerCase(), makerAsset: order.makerAsset.toLowerCase(), takerAsset: order.takerAsset.toLowerCase(), receiver: order.receiver.toLowerCase()});
      expect(fusionOrderHash(v.request.srcChain, ROUTER, order)).toBe(v.orderHash);
    });
    it(`${name}: the hashlock is the keccak of the secret, and the extension decodes and re-encodes`, () => {
      expect(keccak256(v.secret as Hex)).toBe(v.hashlock);
      expect(encodeFusionPlusExtension(decodeFusionPlusExtension(v.extension))).toBe(v.extension.toLowerCase());
    });
    it(`${name}: passes the check against the request it was built for`, () => {
      const c = checkFusionPlusOrder(lop(v.order), v.extension, expectOf(v));
      expect(c.orderHash).toBe(v.orderHash);
    });
  }
  it("packs the timelocks as the SDK does", () => {
    const t = Object.fromEntries(Object.entries(vectors.fees.quote.timeLocks).map(([k, x]) => [k, BigInt(x)])) as never;
    expect(packTimelocks(t).toString()).toBe(vectors.escrows.timelocks);
    const at = unpackTimelocks(BigInt(vectors.escrows.srcImmutables.timelocks));
    expect(at.deployedAt.toString()).toBe(vectors.escrows.deployedAt);
    expect(at.timelocks).toEqual(t);
  });
});

describe("Fusion+ order check refuses", () => {
  const v = vectors.fees as Vector;
  const order = lop(v.order);
  const refuses = (o: LopOrder, ext: string, over: Partial<ExpectedFusionPlusOrder>, text: RegExp) => {
    let err: unknown;
    try { checkFusionPlusOrder(o, ext, expectOf(v, over)); } catch (e) { err = e; }
    expect(err, `expected a refusal matching ${text}`).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(text);
    expect(refusalOf(err)).toBeTruthy();
  };
  const ext = decodeFusionPlusExtension(v.extension);
  const withExt = (over: Partial<typeof ext>) => {
    const e = encodeFusionPlusExtension({...ext, ...over});
    return {order: {...order, salt: (order.salt >> 160n << 160n) | (BigInt(keccak256(e)) & ((1n << 160n) - 1n))}, ext: e};
  };

  it("another factory", () => refuses(order, v.extension, {factory: "0x0000000000000000000000000000000000000001"}, /factory/));
  it("another maker", () => refuses(order, v.extension, {maker: "0x0000000000000000000000000000000000000002"}, /maker/));
  it("another receiver", () => refuses(order, v.extension, {receiver: "0x0000000000000000000000000000000000000003"}, /pays 0x5555/));
  it("another input", () => refuses(order, v.extension, {amountIn: 999_999n}, /sells 1000000, not 999999/));
  it("a minimum under the request's", () => refuses(order, v.extension, {minAmountOut: BigInt(v.order.takingAmount) + 1n}, /minimum|taking/));
  it("another hashlock (a secret the device did not make)", () => refuses(order, v.extension, {hashlock: keccak256("0x22")}, /another secret/));
  it("another destination chain", () => refuses(order, v.extension, {dstChainId: 1}, /pays out on chain 8453, not 1/));
  it("another destination token", () => refuses(order, v.extension, {dstToken: "0x0000000000000000000000000000000000000004"}, /another token/));
  it("a salt that does not commit to the extension", () => refuses({...order, salt: order.salt ^ 1n}, v.extension, {}, /salt/));
  it("an extension with the destination chain changed under the same salt", () => {
    const e = encodeFusionPlusExtension({...ext, dstChainId: 1n});
    refuses(order, e, {}, /salt|destination chain/);
  });
  it("a lock longer than the cap", () => refuses(order, v.extension, {maxLockSeconds: 600}, /lock|cancel/i));
  it("a resolver fee above the cap", () => refuses(order, v.extension, {maxResolverFee: 100n}, /fee/));
  it("a non-zero deployment time in the timelocks", () => {
    const {order: o, ext: e} = withExt({timelocks: ext.timelocks});
    // Re-encode the extension by hand with deployedAt set: the decoder must refuse it.
    const tl = packTimelocks(ext.timelocks).toString(16).padStart(64, "0");
    const bad = (e.slice(0, -64) + (1n << 224n | BigInt("0x" + tl)).toString(16).padStart(64, "0")) as Hex;
    expect(e.slice(-64)).toBe(tl);
    refuses(o, bad, {}, /deploy|salt/);
  });
  it("extra bytes after the escrow data (a chained call)", () => {
    const tail = (v.extension + "00").toLowerCase();
    refuses(order, tail, {}, /extension|salt|chain/);
  });
  it("an order that is not single fill", () => refuses({...order, makerTraits: order.makerTraits & ~(1n << 255n)}, v.extension, {}, /fill|traits/i));
  it("an order that expired", () => refuses(order, v.extension, {now: v.now + 10_000}, /does not run now|expir/));
});
