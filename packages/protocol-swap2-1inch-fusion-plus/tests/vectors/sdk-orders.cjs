// Regenerates sdk-orders.json (next to this file) with 1inch's official cross-chain SDK: npm i @1inch/cross-chain-sdk@2.2.4 in a
// scratch directory, then there: node sdk-vectors.cjs > sdk-orders.json.
//
// Two Fusion+ orders built by the SDK from synthetic quoter answers shaped like its own types (QuoterResponse): one
// without fees paying the maker an ERC-20 on another chain, one with a resolver fee paying another receiver the native
// coin, with an exclusive resolver. Then the escrows of the second: the immutables' hash and both escrow addresses as the
// SDK computes them from the SrcEscrowCreated / DstEscrowCreated events. Date.now is fixed: the SDK reads the clock.
const x = require("@1inch/cross-chain-sdk");
const NOW = 1798000000;
Date.now = () => NOW * 1000;
const ME = "0x4444444444444444444444444444444444444444", OTHER = "0x5555555555555555555555555555555555555555";
const R1 = "0x6666666666666666666666666666666666666666", R2 = "0x7777777777777777777777777777777777777777";
const FEE = "0x8888888888888888888888888888888888888888", TAKER = "0x9999999999999999999999999999999999999999";
const FACTORY = "0x03a25b3215a0e5c15cf23ac4d2e5cf86c0ff7efa";
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", USDC_ARB = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const SECRET = "0x" + "11".repeat(32);
const timeLocks = {srcWithdrawal: 36, srcPublicWithdrawal: 372, srcCancellation: 528, srcPublicCancellation: 648, dstWithdrawal: 36, dstPublicWithdrawal: 336, dstCancellation: 456};
const preset = (over) => ({auctionDuration: 180, startAuctionIn: 24, initialRateBump: 84909, auctionStartAmount: "1002000", startAmount: "1001000", auctionEndAmount: "995000", costInDstToken: "1000",
  points: [{delay: 120, coefficient: 50000}, {delay: 60, coefficient: 20000}], allowPartialFills: false, allowMultipleFills: false, gasCost: {gasBumpEstimate: 39500, gasPriceEstimate: "1234"}, exclusiveResolver: null, secretsCount: 1, ...over});
function response(over) {
  return {quoteId: "b2a8c2b1-0000-4000-8000-000000000001", srcTokenAmount: "1000000", dstTokenAmount: "1001500", presets: {fast: preset({}), medium: preset({auctionDuration: 360}), slow: preset({auctionDuration: 600})},
    srcEscrowFactory: FACTORY, dstEscrowFactory: FACTORY, recommendedPreset: "fast", prices: {usd: {srcToken: "1", dstToken: "1"}}, volume: {usd: {srcToken: "1", dstToken: "1"}},
    whitelist: [R1, R2], timeLocks, srcSafetyDeposit: "40000000000000", dstSafetyDeposit: "35000000000000", autoK: 1, ...over};
}
function build(name, req, res, receiver, nonce) {
  const q = x.Quote.fromEVMQuote(x.QuoterRequest.forEVM(req), res);
  const order = q.createEvmOrder({hashLock: x.HashLock.forSingleFill(SECRET), receiver: receiver ? x.EvmAddress.fromString(receiver) : undefined, preset: "fast", nonce});
  const s = order.build();
  return {name, request: req, quote: res, receiver: receiver ?? null, nonce: nonce.toString(), now: NOW, secret: SECRET, hashlock: x.HashLock.hashSecret(SECRET),
    order: s, extension: order.extension.encode(), orderHash: order.getOrderHash(req.srcChain), typedData: order.getTypedData(req.srcChain)};
}
const out = {};
out.plain = build("plain", {srcChain: 8453, dstChain: 42161, srcTokenAddress: USDC_BASE, dstTokenAddress: USDC_ARB, amount: "1000000", walletAddress: ME, enableEstimate: true}, response({}), undefined, 123456789n);
out.fees = build("fees", {srcChain: 42161, dstChain: 8453, srcTokenAddress: USDC_ARB, dstTokenAddress: NATIVE, amount: "1000000", walletAddress: ME, enableEstimate: true},
  response({presets: {fast: preset({exclusiveResolver: R2, auctionEndAmount: "395000000000000", auctionStartAmount: "400000000000000", startAmount: "399000000000000", costInDstToken: "1000000000000"}), medium: preset({}), slow: preset({})},
    dstTokenAmount: "399500000000000", feeInfo: {resolverFee: {receiver: FEE, bps: 50, whitelistDiscountPercent: 50}}}), OTHER, 987654321n);

// The escrows of the second order, as the SDK derives them from the factory's events.
const f = out.fees;
const deployedAt = 1798000100n, dstDeployedAt = 1798000160n;
const tl = x.TimeLocks.new(Object.fromEntries(Object.entries(timeLocks).map(([k, v]) => [k, BigInt(v)])));
const src = x.Immutables.new({orderHash: Buffer.from(f.orderHash.slice(2), "hex"), hashLock: x.HashLock.fromString(f.hashlock), maker: x.EvmAddress.fromString(ME), taker: x.EvmAddress.fromString(TAKER),
  token: x.EvmAddress.fromString(USDC_ARB), amount: 1000000n, safetyDeposit: 40000000000000n, timeLocks: x.TimeLocks.fromBigInt(tl.build()).setDeployedAt(deployedAt)});
const fees = new x.ImmutableFees(2000000000000n, 0n, x.EvmAddress.fromString(FEE), x.EvmAddress.ZERO);
const complement = x.DstImmutablesComplement.new({maker: x.EvmAddress.fromString(OTHER), amount: 397000000000000n, token: x.EvmAddress.ZERO, taker: x.EvmAddress.ZERO, safetyDeposit: 35000000000000n, chainId: 8453n, fees});
const factory = new x.EvmEscrowFactory(x.EvmAddress.fromString(FACTORY));
const SRC_IMPL = x.EvmAddress.fromString("0x30476b0bf2f73f78a75488742920da7ff76c0ca0"), DST_IMPL = x.EvmAddress.fromString("0x5cd822f1c70469c36898aa98516a48f4aa04c73a");
out.escrows = {deployedAt: deployedAt.toString(), dstDeployedAt: dstDeployedAt.toString(), taker: TAKER, timelocks: tl.build().toString(),
  srcImmutables: src.build(), srcHash: src.hash(), dstFees: fees.encode(), complement: complement.toJSON(),
  srcEscrow: factory.getSrcEscrowAddress(src, SRC_IMPL).toString(),
  dstEscrow: factory.getDstEscrowAddress(src, complement, dstDeployedAt, x.EvmAddress.fromString(TAKER), DST_IMPL).toString(),
  topics: {src: x.SrcEscrowCreatedEvent.TOPIC, dst: x.DstEscrowCreatedEvent.TOPIC}};
console.log(JSON.stringify(out, (k, v) => (typeof v === "bigint" ? v.toString() : v), 1));
