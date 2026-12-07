// A typed order's extension reaches the reviewed plan: what the order's salt commits to (1inch Fusion, Omniston HTLC
// orders) is not signed itself, but the app's review gate needs it to check the whole order.
import {describe, expect, it} from "vitest";
import {remoteProvider} from "../src/remote.js";
import {SingleProviderSwap2} from "../src/swap2/single.js";
import type {Swap2ExecutionPlan} from "../src/swap2/base.js";
import type {CrossChainProvider, Quote, QuoteParams, UnsignedTx} from "../src/types.js";

const SELF = "0x4444444444444444444444444444444444444444";
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const LOP = "0xb5810aCfD45D85Eaa938bF90a5857295513DA7E9";
const EXTENSION = `0x${"00".repeat(28)}000000a4${"ab".repeat(164)}`;
const ORDER = JSON.stringify({
  domain: {name: "1inch Limit Order Protocol", version: "4", chainId: 1, verifyingContract: LOP},
  types: {EIP712Domain: [], Order: [
    {name: "salt", type: "uint256"}, {name: "maker", type: "address"}, {name: "receiver", type: "address"}, {name: "makerAsset", type: "address"},
    {name: "takerAsset", type: "address"}, {name: "makingAmount", type: "uint256"}, {name: "takingAmount", type: "uint256"}, {name: "makerTraits", type: "uint256"},
  ]},
  primaryType: "Order",
  message: {salt: "1", maker: SELF, receiver: "0x2b654e50c83801ac79ce3011ff94245e2937b1b7", makerAsset: USDC, takerAsset: USDT, makingAmount: "1000000", takingAmount: "990000", makerTraits: "0"},
});
const quote = (params: QuoteParams): Quote => ({
  provider: "orders", intentId: "intent-1", depositAddress: "", depositMemo: null, sourceAmount: params.amountIn, destAmount: "990000", minDestAmount: "980000",
  feeUsd: 0, etaSeconds: 1, reliability: 1, validUntilMs: Date.now() + 60_000,
} as Quote);
const build = (orderExtension?: unknown): UnsignedTx => ({chain: "eip155:1", to: LOP, value: "0", chainId: 1, approvalAddress: LOP, typedData: ORDER, ...(orderExtension !== undefined ? {orderExtension} : {})} as UnsignedTx);
// USDC on Ethereum into USDT on Arbitrum, as an order (the venue settles the other side).
const options = {fromToken: "USDC", toToken: "0xFd086bC7CD5C481DCC9C85EBE478A1C0b69FCbb9", toChain: 42161, recipient: "0x3333333333333333333333333333333333333333", fromTokenAmount: 1_000_000n, minAmountOut: 980_000n};

function run(provider: CrossChainProvider) {
  const plans: Swap2ExecutionPlan[] = [];
  const signed: unknown[] = [], sent: unknown[] = [];
  const account = {
    getAddress: async () => SELF, getChainId: async () => 1, getAllowance: async () => 0n, waitForTransaction: async () => {},
    sendTransaction: async (tx: unknown) => { sent.push(tx); return {hash: `0x${sent.length}`}; },
    signTypedData: async (td: unknown) => { signed.push(td); return `0x${"11".repeat(65)}`; },
  };
  class P extends SingleProviderSwap2 { protected readonly provider = provider; protected chainSupported(): boolean { return true; } }
  const p = new P(account as never, {fromChain: "eip155:1", reviewExecution: (plan: Swap2ExecutionPlan) => { plans.push(plan); }} as never);
  return {plans, signed, sent, swap: () => p.swap2(options)};
}
const local = (tx: UnsignedTx, registered: string[] = []): CrossChainProvider => ({
  name: "orders", enabled: () => true, supportsRoute: () => true, trackIntent: async () => ({state: "pending"}),
  getQuote: async (params) => quote(params), buildDeposit: async () => tx,
  registerSignedOrder: async (_id, signature) => { registered.push(signature); },
});
/** A stub whose backend answers `tx` to `build`: the field crosses the wire as the build's other fields do. */
function remote(tx: UnsignedTx) {
  const fetchImpl = (async (url: string, init: {body: string}) => {
    const action = String(url).split("/").at(-1);
    const reply = (v: unknown) => new Response(JSON.stringify(v), {status: 200, headers: {"content-type": "application/json"}});
    if (action === "quote") return reply(quote((JSON.parse(init.body) as {params: QuoteParams}).params));
    return reply(action === "build" ? tx : {});
  }) as unknown as typeof fetch;
  return remoteProvider({name: "orders", baseUrl: "https://backend.example/swap2", fetchImpl, callTargets: () => [], spenders: () => [LOP], verifyBuild: () => null});
}

describe("a typed order's extension on the execution plan", () => {
  for (const [name, make] of [["a provider", local], ["a remote stub", remote]] as const) {
    it(`${name}: the review sees the typed data and the extension, byte for byte`, async () => {
      const r = run(make(build(EXTENSION)));
      await r.swap();
      expect(r.plans).toHaveLength(1);
      expect(r.plans[0]!.source).toEqual({kind: "typed-order", typedData: ORDER, orderExtension: EXTENSION});
      // Signing is unchanged: the account signs the order only.
      expect(r.signed).toHaveLength(1);
      expect(JSON.stringify(r.signed[0])).not.toContain(EXTENSION.slice(2, 40));
    });

    it(`${name}: a build without an extension leaves the field out`, async () => {
      const r = run(make(build()));
      await r.swap();
      expect(r.plans[0]!.source).toEqual({kind: "typed-order", typedData: ORDER});
      expect("orderExtension" in r.plans[0]!.source).toBe(false);
    });
  }

  it("an empty extension is carried as it is", async () => {
    const r = run(local(build("0x")));
    await r.swap();
    expect(r.plans[0]!.source).toEqual({kind: "typed-order", typedData: ORDER, orderExtension: "0x"});
  });

  it("refuses an extension that is not hex bytes, before the review and before anything is sent", async () => {
    for (const bad of ["abcd", "0xabc", "0xzz", {bytes: "0x00"}, 7]) {
      const r = run(local(build(bad)));
      await expect(r.swap()).rejects.toThrow(/order extension that is not hex bytes/);
      expect([r.plans, r.sent, r.signed]).toEqual([[], [], []]);
    }
  });
});
