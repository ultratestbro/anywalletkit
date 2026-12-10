// A Permit2 witness order (UniswapX-style) through the router: the router's provider snapshot carries
// verifyPermit2Order and permit2OrderSpenders, so a routed order is signed; one without them is still refused.
import {describe, expect, it} from "vitest";
import {PERMIT2_ADDRESS, type Permit2WitnessOrder} from "@anywalletkit/protocol-swap2-core";
import type {CrossChainProvider} from "@anywalletkit/protocol-swap2-core/types";
import {RouterSwap2Protocol} from "../src/swap2/router.js";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"; // Base
const WETH = "0x4200000000000000000000000000000000000006";
const REACTOR = "0x000000008a8330B5d1F43A62Bf4C673A49f27ba0"; // Base V3DutchOrderReactor
const ME = "0x4444444444444444444444444444444444444444";
const AMOUNT = 1_000_000n;
const ZERO = "0x0000000000000000000000000000000000000000";

/** A V3 Dutch order as UniswapX signs it. */
function typed(): string {
  const deadline = String(Math.floor(Date.now() / 1000) + 300), nonce = "1993349034211658145963125924183154837597347434512716582915";
  const curve = {relativeBlocks: "0", relativeAmounts: []};
  return JSON.stringify({
    domain: {name: "Permit2", chainId: 8453, verifyingContract: PERMIT2_ADDRESS},
    types: {
      PermitWitnessTransferFrom: [{name: "permitted", type: "TokenPermissions"}, {name: "spender", type: "address"}, {name: "nonce", type: "uint256"}, {name: "deadline", type: "uint256"}, {name: "witness", type: "V3DutchOrder"}],
      TokenPermissions: [{name: "token", type: "address"}, {name: "amount", type: "uint256"}],
      V3DutchOrder: [{name: "info", type: "OrderInfo"}, {name: "cosigner", type: "address"}, {name: "startingBaseFee", type: "uint256"}, {name: "baseInput", type: "V3DutchInput"}, {name: "baseOutputs", type: "V3DutchOutput[]"}],
      OrderInfo: [{name: "reactor", type: "address"}, {name: "swapper", type: "address"}, {name: "nonce", type: "uint256"}, {name: "deadline", type: "uint256"}, {name: "additionalValidationContract", type: "address"}, {name: "additionalValidationData", type: "bytes"}],
      V3DutchInput: [{name: "token", type: "address"}, {name: "startAmount", type: "uint256"}, {name: "curve", type: "NonlinearDutchDecay"}, {name: "maxAmount", type: "uint256"}, {name: "adjustmentPerGweiBaseFee", type: "uint256"}],
      V3DutchOutput: [{name: "token", type: "address"}, {name: "startAmount", type: "uint256"}, {name: "curve", type: "NonlinearDutchDecay"}, {name: "recipient", type: "address"}, {name: "minAmount", type: "uint256"}, {name: "adjustmentPerGweiBaseFee", type: "uint256"}],
      NonlinearDutchDecay: [{name: "relativeBlocks", type: "uint256"}, {name: "relativeAmounts", type: "int256[]"}],
    },
    primaryType: "PermitWitnessTransferFrom",
    message: {
      permitted: {token: USDC, amount: AMOUNT.toString()}, spender: REACTOR, nonce, deadline,
      witness: {
        info: {reactor: REACTOR, swapper: ME, nonce, deadline, additionalValidationContract: ZERO, additionalValidationData: "0x"},
        cosigner: "0x4449cd34d1eb1fedcf02a1be3834ffde8e6a6180", startingBaseFee: "0",
        baseInput: {token: USDC, startAmount: AMOUNT.toString(), curve, maxAmount: AMOUNT.toString(), adjustmentPerGweiBaseFee: "0"},
        baseOutputs: [{token: WETH, startAmount: "400000000000000", curve, recipient: ME, minAmount: "396000000000000", adjustmentPerGweiBaseFee: "0"}],
      },
    },
  });
}

function provider(hooks: boolean, registered: string[]): CrossChainProvider {
  return {
    name: "uniswapx", enabled: () => true, supportsRoute: () => true, supportsSameChain: true,
    getQuote: async (params) => ({
      provider: "uniswapx", intentId: "intent-1", depositAddress: "", depositMemo: null, gasless: true,
      sourceAmount: params.amountIn, destAmount: "400000000000000", minDestAmount: "396000000000000",
      feeUsd: 0, etaSeconds: 30, reliability: 1, validUntilMs: Date.now() + 30_000,
    }),
    buildDeposit: async () => ({chain: "eip155:8453", to: REACTOR, value: "0", chainId: 8453, typedData: typed(), approvalAddress: PERMIT2_ADDRESS}),
    registerSignedOrder: async (id: string) => { registered.push(id); },
    trackIntent: async () => ({state: "pending"}),
    ...(hooks ? {
      verifyPermit2Order: (order: Permit2WitnessOrder) => {
        const {PermitWitnessTransferFrom: _p, TokenPermissions: _t, ...types} = order.types;
        return {type: order.witnessType, types, witness: order.message.witness};
      },
      permit2OrderSpenders: (chain: string) => (chain === "eip155:8453" ? [REACTOR] : []),
    } : {}),
  };
}
function account(log: {sent: unknown[]; signed: unknown[]}) {
  return {
    getAddress: async () => ME,
    getChainId: async () => 8453,
    getBalance: async () => 10n ** 18n,
    getAllowance: async () => 0n,
    quoteSendTransaction: async () => ({fee: 1n}),
    sendTransaction: async (t: unknown) => { log.sent.push(t); return {hash: `0x${log.sent.length}`}; },
    waitForTransaction: async () => {},
    signTypedData: async (t: unknown) => { log.signed.push(t); return `0x${"cd".repeat(65)}`; },
  };
}
// The order decays 1 % from its start to its minimum, so the caller names 1 %: without a slippage the router asks for its
// same-chain default (50 bps) and refuses a quote whose minimum sits further under its output.
const options = {fromToken: "USDC", toToken: WETH, toChain: 8453, recipient: ME, fromTokenAmount: AMOUNT, minAmountOut: 396_000_000_000_000n, slippage: 0.01};

describe("a Permit2 witness order through the router", () => {
  it("is signed and registered: the router's snapshot carries verifyPermit2Order and permit2OrderSpenders", async () => {
    const log = {sent: [] as unknown[], signed: [] as unknown[]}, registered: string[] = [];
    await new RouterSwap2Protocol(account(log) as never, {fromChain: "eip155:8453", providers: [provider(true, registered)]}).swap2(options);
    expect(log.signed).toHaveLength(1);
    expect(registered).toEqual(["intent-1"]);
  });

  it("is still refused, before any approval, from a provider without the hooks", async () => {
    const log = {sent: [] as unknown[], signed: [] as unknown[]}, registered: string[] = [];
    await expect(new RouterSwap2Protocol(account(log) as never, {fromChain: "eip155:8453", providers: [provider(false, registered)]}).swap2(options)).rejects.toThrow(/does not check its orders/);
    expect(log.sent).toEqual([]);
    expect(log.signed).toEqual([]);
    expect(registered).toEqual([]);
  });
});
