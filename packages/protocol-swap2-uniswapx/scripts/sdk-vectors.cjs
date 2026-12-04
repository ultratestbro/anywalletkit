// Regenerates the test vectors with the official SDK: npm i @uniswap/uniswapx-sdk ethers@5 in a scratch directory, then
// there: node sdk-vectors.cjs > sdk-orders.json, and node sdk-vectors.cjs quotes > sdk-quotes.json.
//
// sdk-orders.json: one Dutch V2 and one Dutch V3 order, serialized, hashed and signed (Permit2 digest) by the SDK.
// sdk-quotes.json: Trading API /quote answers synthesized from SDK orders shaped like the live ones (2026-12-04: the
// chain's reactor, Uniswap Labs' cosigner, one output to the swapper, the input exact at every bound, the floor 50 bps
// under the auction's start, a 300 s deadline). No recorded API answer is kept (Trading API Terms §2.4(g)).
const x = require("@uniswap/uniswapx-sdk");
const {BigNumber} = require("ethers");
const {_TypedDataEncoder} = require("ethers").utils;
const B = (v) => BigNumber.from(v);
const ME = "0x4444444444444444444444444444444444444444", COS = "0x5555555555555555555555555555555555555555";
const ZERO = "0x0000000000000000000000000000000000000000";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", WETH = "0x4200000000000000000000000000000000000006";
const NONCE = "1993349034211658145963125924183154837597347434512716582915";
const info = (reactor, deadline = 1798000000) => ({reactor, swapper: ME, nonce: B(NONCE), deadline, additionalValidationContract: ZERO, additionalValidationData: "0x"});
const curve = (b, a) => ({relativeBlocks: b, relativeAmounts: a.map(BigInt)});
const digest = (o) => { const p = o.permitData(); return _TypedDataEncoder.hash(p.domain, p.types, p.values); };

if (process.argv[2] !== "quotes") {
  const out = {};
  // V2 (Ethereum)
  const v2 = new x.CosignedV2DutchOrder({...info("0x00000011F84B9aa48e5f8aA8B9897600006289Be"), cosigner: COS,
    input: {token: USDC, startAmount: B(1000000), endAmount: B(1000000)},
    outputs: [{token: WETH, startAmount: B("400000000000000"), endAmount: B("396000000000000"), recipient: ME}],
    cosignerData: {decayStartTime: 1797999000, decayEndTime: 1797999060, exclusiveFiller: ZERO, exclusivityOverrideBps: B(0), inputOverride: B(0), outputOverrides: [B("401000000000000")]},
    cosignature: "0x" + "ab".repeat(65)}, 1);
  out.Dutch_V2 = {chainId: 1, encoded: v2.serialize(), hash: v2.hash(), digest: digest(v2)};
  // V3 (Base)
  const v3 = new x.CosignedV3DutchOrder({...info("0x000000008a8330B5d1F43A62Bf4C673A49f27ba0"), cosigner: COS, startingBaseFee: B(0),
    input: {token: USDC, startAmount: B(1000000), curve: curve([], []), maxAmount: B(1000000), adjustmentPerGweiBaseFee: B(0)},
    outputs: [{token: WETH, startAmount: B("400000000000000"), curve: curve([2, 6], [1000000000000, 4000000000000]), recipient: ME, minAmount: B("396000000000000"), adjustmentPerGweiBaseFee: B(0)}],
    cosignerData: {decayStartBlock: 123456, exclusiveFiller: ZERO, exclusivityOverrideBps: B(0), inputOverride: B(0), outputOverrides: [B(0)]},
    cosignature: "0x" + "cd".repeat(65)}, 8453);
  out.Dutch_V3 = {chainId: 8453, encoded: v3.serialize(), hash: v3.hash(), digest: digest(v3)};
  console.log(JSON.stringify(out, null, 1));
} else {
  const NOW = 1798000000; // the answers' clock (unix s); the tests run at it
  const COSIGNER = "0x4449Cd34d1eb1FEDCF02A1Be3834FfDe8E6A6180";
  const R = x.REACTOR_ADDRESS_MAPPING;
  const floor = (start) => (BigInt(start) * 9950n) / 10000n;
  // [name, chainId, routing, source token (symbol for the request, address in the order), output token, amount in, output start]
  const PAIRS = [
    ["ethereum-usdc-eth", 1, "DUTCH_V2", "USDC", "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", ZERO, "2000000000", "640000000000000000"],
    ["ethereum-usdc-usdt", 1, "DUTCH_V2", "USDC", "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", "0xdAC17F958D2ee523a2206206994597C13D831ec7", "2000000000", "1999100000"],
    ["base-usdc-weth", 8453, "DUTCH_V3", "USDC", USDC, WETH, "1000000000", "320000000000000000"],
    ["base-usdc-eth", 8453, "DUTCH_V3", "USDC", USDC, ZERO, "1000000000", "320000000000000000"],
    ["arbitrum-usdc-eth", 42161, "DUTCH_V3", "USDC", "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", ZERO, "1000000000", "320000000000000000"],
    ["bsc-usdt-usdc", 56, "DUTCH_V3", "USDT", "0x55d398326f99059fF775485246999027B3197955", "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", "1000000000000000000000", "999600000000000000000"],
    ["robinhood-usdg-eth", 4663, "DUTCH_V3", "USDG", "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", ZERO, "1000000000", "320000000000000000"],
  ];
  const quotes = PAIRS.map(([name, chainId, routing, symbol, tokenIn, tokenOut, amount, start], i) => {
    const deadline = NOW + 300;
    const order = routing === "DUTCH_V2"
      ? new x.CosignedV2DutchOrder({...info(R[chainId].Dutch_V2, deadline), nonce: B(NONCE).add(i), cosigner: COSIGNER,
        input: {token: tokenIn, startAmount: B(amount), endAmount: B(amount)},
        outputs: [{token: tokenOut, startAmount: B(start), endAmount: B(floor(start).toString()), recipient: ME}],
        cosignerData: {decayStartTime: NOW + 12, decayEndTime: NOW + 72, exclusiveFiller: ZERO, exclusivityOverrideBps: B(0), inputOverride: B(0), outputOverrides: [B(0)]},
        cosignature: "0x" + "ab".repeat(65)}, chainId)
      : new x.CosignedV3DutchOrder({...info(R[chainId].Dutch_V3, deadline), nonce: B(NONCE).add(i), cosigner: COSIGNER, startingBaseFee: B(0),
        input: {token: tokenIn, startAmount: B(amount), curve: curve([], []), maxAmount: B(amount), adjustmentPerGweiBaseFee: B(0)},
        outputs: [{token: tokenOut, startAmount: B(start), curve: curve([4, 10], [(BigInt(start) / 1000n).toString(), (BigInt(start) - floor(start)).toString()]), recipient: ME, minAmount: B(floor(start).toString()), adjustmentPerGweiBaseFee: B(0)}],
        cosignerData: {decayStartBlock: 1000, exclusiveFiller: ZERO, exclusivityOverrideBps: B(0), inputOverride: B(0), outputOverrides: [B(0)]},
        cosignature: "0x" + "cd".repeat(65)}, chainId);
    return {
      name, nowSeconds: NOW,
      params: {sourceChain: `eip155:${chainId}`, destChain: `eip155:${chainId}`, sourceToken: symbol, destToken: tokenOut, amountIn: amount, destAddress: ME, sender: ME, slippageBps: 50, dry: false},
      response: {routing, quote: {encodedOrder: order.serialize(), orderId: order.hash(), quoteId: `sdk-${i}`}},
      digest: digest(order),
    };
  });
  console.log(JSON.stringify(quotes, null, 1));
}
