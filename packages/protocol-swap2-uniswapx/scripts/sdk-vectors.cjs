// Regenerates tests/vectors/sdk-orders.json with the official SDK: npm i @uniswap/uniswapx-sdk ethers@5 in a scratch
// directory, then node sdk-vectors.cjs > sdk-orders.json there.
const x = require("@uniswap/uniswapx-sdk");
const {BigNumber} = require("ethers");
const B = (v) => BigNumber.from(v);
const ME = "0x4444444444444444444444444444444444444444", COS = "0x5555555555555555555555555555555555555555";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", WETH = "0x4200000000000000000000000000000000000006";
const info = (reactor) => ({reactor, swapper: ME, nonce: B("1993349034211658145963125924183154837597347434512716582915"), deadline: 1798000000, additionalValidationContract: "0x0000000000000000000000000000000000000000", additionalValidationData: "0x"});
const out = {};
// V2 (Ethereum)
const v2 = new x.CosignedV2DutchOrder({...info("0x00000011F84B9aa48e5f8aA8B9897600006289Be"), cosigner: COS,
  input: {token: USDC, startAmount: B(1000000), endAmount: B(1000000)},
  outputs: [{token: WETH, startAmount: B("400000000000000"), endAmount: B("396000000000000"), recipient: ME}],
  cosignerData: {decayStartTime: 1797999000, decayEndTime: 1797999060, exclusiveFiller: "0x0000000000000000000000000000000000000000", exclusivityOverrideBps: B(0), inputOverride: B(0), outputOverrides: [B("401000000000000")]},
  cosignature: "0x" + "ab".repeat(65)}, 1);
out.Dutch_V2 = {chainId: 1, encoded: v2.serialize(), hash: v2.hash()};
// V3 (Base)
const curve = (b, a) => ({relativeBlocks: b, relativeAmounts: a.map(BigInt)});
const v3 = new x.CosignedV3DutchOrder({...info("0x000000008a8330B5d1F43A62Bf4C673A49f27ba0"), cosigner: COS, startingBaseFee: B(0),
  input: {token: USDC, startAmount: B(1000000), curve: curve([], []), maxAmount: B(1000000), adjustmentPerGweiBaseFee: B(0)},
  outputs: [{token: WETH, startAmount: B("400000000000000"), curve: curve([2, 6], [1000000000000, 4000000000000]), recipient: ME, minAmount: B("396000000000000"), adjustmentPerGweiBaseFee: B(0)}],
  cosignerData: {decayStartBlock: 123456, exclusiveFiller: "0x0000000000000000000000000000000000000000", exclusivityOverrideBps: B(0), inputOverride: B(0), outputOverrides: [B(0)]},
  cosignature: "0x" + "cd".repeat(65)}, 8453);
out.Dutch_V3 = {chainId: 8453, encoded: v3.serialize(), hash: v3.hash()};
// Priority (Base)
const pr = new x.CosignedPriorityOrder({...info("0x000000001Ec5656dcdB24D90DFa42742738De729"), cosigner: COS, auctionStartBlock: B(30000000), baselinePriorityFeeWei: B(0),
  input: {token: USDC, amount: B(1000000), mpsPerPriorityFeeWei: B(0)},
  outputs: [{token: WETH, amount: B("396000000000000"), mpsPerPriorityFeeWei: B(1), recipient: ME}],
  cosignerData: {auctionTargetBlock: B(30000002)}, cosignature: "0x" + "ef".repeat(65)}, 8453);
out.Priority = {chainId: 8453, encoded: pr.serialize(), hash: pr.hash()};
// signing digests via ethers _TypedDataEncoder over each permitData
const {_TypedDataEncoder} = require("ethers").utils;
for (const [k, o] of [["Dutch_V2", v2], ["Dutch_V3", v3], ["Priority", pr]]) { const p = o.permitData(); out[k].digest = _TypedDataEncoder.hash(p.domain, p.types, p.values); }
console.log(JSON.stringify(out, null, 1));
