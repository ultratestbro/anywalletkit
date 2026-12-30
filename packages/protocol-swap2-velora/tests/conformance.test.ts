import {decodeFunctionData, type Hex} from "viem";
import {describeProtocolBehaviour, describeProtocolModule} from "@anywalletkit/conformance";
import {VeloraSwap2Protocol} from "../src/protocol.js";
import {VELORA_AUGUSTUS_V6_2, checkVeloraTransaction} from "../src/router.js";
import {ABI, OTHER, RPC, W, ZERO, ethSwap, usdcSwap, withSwapData, world, type Fixture} from "./helpers.js";

const config = {fromChain: "eip155:8453", rpcUrls: RPC};

describeProtocolModule("protocol-swap2-velora", {
  type: "swap2",
  Protocol: VeloraSwap2Protocol,
  config: {...config, skipAccountChainCheck: true},
  samples: {getSupportedChains: []}, mustResolve: ["getSupportedChains"],
});

/** Who Augustus pays, read from the calldata: the beneficiary, or the sender when it is zero. */
const receiver = (source: {kind: string; data?: string}): string[] => {
  const {args} = decodeFunctionData({abi: ABI, data: source.data as Hex});
  const {beneficiary} = (args as unknown[])[1] as {beneficiary: string};
  return [beneficiary === ZERO ? W : beneficiary];
};
/** The least the account is paid by the recorded calldata. */
const minOf = (f: Fixture, tokenIn: string) => checkVeloraTransaction({to: f.tx.to, data: f.tx.data, value: BigInt(f.tx.value)}, {chainId: 8453, tokenIn, tokenOut: f.destToken, amountIn: BigInt(f.amount), sender: W, receiver: W, minAmountOut: 1n, quotedAmountOut: BigInt(f.destAmount)}).paidAtLeast;
const usdc = {fromToken: "USDC", toToken: usdcSwap.destToken, toChain: 8453, fromTokenAmount: BigInt(usdcSwap.amount), slippage: 0.005, minAmountOut: minOf(usdcSwap, usdcSwap.srcToken)};
const token = {account: {address: W, chain: "eip155:8453"}, spender: VELORA_AUGUSTUS_V6_2, sourceToken: usdcSwap.srcToken, decode: receiver};

describeProtocolBehaviour("protocol-swap2-velora", {
  type: "swap2",
  Protocol: VeloraSwap2Protocol,
  config,
  fixtures: [
    {name: "USDC → WETH (exact approve to Augustus, then the swap)", options: {...usdc, recipient: W}, fetch: world(usdcSwap), own: [W], ...token},
    {name: "ETH → USDC (native value, no approval)", options: {fromToken: "ETH", toToken: ethSwap.destToken, toChain: 8453, recipient: W, fromTokenAmount: BigInt(ethSwap.amount), slippage: 0.005, minAmountOut: minOf(ethSwap, ZERO)}, fetch: world(ethSwap), account: token.account, own: [W], callTargets: [VELORA_AUGUSTUS_V6_2], decode: receiver},
    {name: "USDC → WETH to the user's other address (beneficiary)", options: {...usdc, recipient: OTHER}, fetch: world(usdcSwap, {data: withSwapData(usdcSwap, {beneficiary: OTHER})}), own: [W, OTHER], ...token},
  ],
});
