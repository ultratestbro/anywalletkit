import {afterAll, beforeAll, vi} from "vitest";
import {decodeFunctionData, type Hex} from "viem";
import {describeProtocolBehaviour, describeProtocolModule} from "@anywalletkit/conformance";
import {OkxSwap2Protocol} from "../src/protocol.js";
import {ABI, BASE, OTHER, RPC, W, at, creds, encode, ethSwap, parts, usdcSwap, world} from "./helpers.js";

const config = {fromChain: "eip155:8453", ...creds, rpcUrls: RPC};

describeProtocolModule("protocol-swap2-okx", {
  type: "swap2",
  Protocol: OkxSwap2Protocol,
  config: {...config, skipAccountChainCheck: true},
  samples: {getSupportedChains: []}, mustResolve: ["getSupportedChains"],
});

// The recorded deadlines have passed: the clock stands where the answers were recorded (both within the same minute).
beforeAll(() => at(usdcSwap));
afterAll(() => { vi.useRealTimers(); });

/** Who the router pays, read from the calldata: the receiver of a `…To` call, else the sender. */
const receiver = (source: {kind: string; data?: string}): string[] => {
  const {functionName, args} = decodeFunctionData({abi: ABI, data: source.data as Hex});
  return [functionName.endsWith("To") ? String((args as unknown[])[1]) : W];
};
const minOf = (f: typeof usdcSwap) => (parts(f).args[1] as {minReturnAmount: bigint}).minReturnAmount;
const {args: [id, base, paths], tail} = parts(usdcSwap);
const usdc = {fromToken: "USDC", toToken: usdcSwap.toToken, toChain: 8453, fromTokenAmount: BigInt(usdcSwap.amount), slippage: 0.005, minAmountOut: minOf(usdcSwap)};
const account = {address: W, chain: "eip155:8453"};

describeProtocolBehaviour("protocol-swap2-okx", {
  type: "swap2",
  Protocol: OkxSwap2Protocol,
  config,
  fixtures: [
    {name: "USDC → WETH (exact approve to TokenApprove, then the swap)", options: {...usdc, recipient: W}, fetch: world(usdcSwap), account, own: [W], spender: BASE.tokenApprove, callTargets: [BASE.router], sourceToken: usdcSwap.fromToken, decode: receiver},
    {name: "ETH → USDC (native value, no approval)", options: {fromToken: "ETH", toToken: ethSwap.toToken, toChain: 8453, recipient: W, fromTokenAmount: BigInt(ethSwap.amount), slippage: 0.005, minAmountOut: minOf(ethSwap)}, fetch: world(ethSwap), account, own: [W], callTargets: [BASE.router], decode: receiver},
    {name: "USDC → WETH to the user's other address (dagSwapTo)", options: {...usdc, recipient: OTHER}, fetch: world(usdcSwap, {data: encode("dagSwapTo", [id, OTHER, base, paths], tail)}), account, own: [W, OTHER], spender: BASE.tokenApprove, callTargets: [BASE.router], sourceToken: usdcSwap.fromToken, decode: receiver},
  ],
});
