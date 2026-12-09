// Nordstern as one provider of the router (protocol-swap2-router): the router needs no table entry for it — an app adds
// the provider to its own list. Its routes are compared with another venue's, the picked route executes through the same
// checks, and the router's copy of the provider keeps the hooks the engine reads.
import {afterEach, describe, expect, it, vi} from "vitest";
import {CrossChainRouter, RouterSwap2Protocol} from "@anywalletkit/protocol-swap2-router";
import {ownGasLimit} from "@anywalletkit/protocol-swap2-core/validate";
import type {CrossChainProvider, Quote, QuoteParams} from "@anywalletkit/protocol-swap2-core/types";
import type {ChainTx} from "@anywalletkit/core";
import {nordsternProvider} from "../src/provider.js";
import {decodeNordsternHeader, nordsternExactAllowanceOnly} from "../src/router.js";
import {ATTACKER, ME, OUT, ROUTER, RPC, USDC, WETH, packHeader, stub} from "./helpers.js";

afterEach(() => vi.unstubAllGlobals());

const ESTIMATE = 200_000n;
type Call = {to?: string; data?: string; value?: bigint; gasLimit?: bigint};
function account(sent: Call[]) {
  return {
    chain: "eip155:8453",
    getAddress: async () => ME,
    getChainId: async () => 8453,
    getBalance: async () => 10n ** 19n,
    getAllowance: async () => 0n,
    quoteSendTransaction: async (t: Call) => ({fee: (t.gasLimit ?? ESTIMATE) * 10n, gas: t.gasLimit ?? ESTIMATE}),
    sendTransaction: async (t: Call) => {
      sent.push(t);
      return {hash: `0x${String(sent.length).padStart(64, "0")}`};
    },
    waitForTransaction: async () => {},
  };
}
/** Another venue quoting the same pair: a plain dry quote, never executed here. */
function rival(destAmount: bigint): CrossChainProvider {
  return {
    name: "rival",
    enabled: () => true,
    supportsSameChain: true,
    supportsRoute: () => true,
    getQuote: async (p: QuoteParams): Promise<Quote> => ({provider: "rival", intentId: "rival:1", depositAddress: "", depositMemo: null, sourceAmount: p.amountIn, destAmount: destAmount.toString(), minDestAmount: ((destAmount * 995n) / 1000n).toString(), feeUsd: 0, etaSeconds: 15, reliability: 0.95, validUntilMs: Date.now() + 30_000}),
    buildDeposit: async () => { throw new Error("the rival is never executed in this test"); },
    trackIntent: async () => ({state: "pending"}),
  };
}
const sale = {fromToken: "USDC", toToken: WETH, toChain: 8453, fromTokenAmount: 1_000_000_000n, slippage: 0.005};

describe("Nordstern inside the router", () => {
  it("is listed next to another venue, and the better output is tagged best — the comparison the module itself cannot make", async () => {
    vi.stubGlobal("fetch", stub());
    const sent: Call[] = [];
    const worse = new RouterSwap2Protocol(account(sent) as never, {fromChain: "eip155:8453", providers: [nordsternProvider({enabled: true, rpcUrls: RPC}), rival(OUT + OUT / 100n)]});
    const routes = await worse.quoteSwap2Routes(sale);
    expect(routes.map((r) => r.provider).sort()).toEqual(["nordstern", "rival"]);
    // The rival pays 1 % more for the same input: Nordstern's quote is not the best, and the list says so.
    expect(routes.find((r) => r.provider === "rival")!.tags).toContain("best");
    expect(routes.find((r) => r.provider === "nordstern")!.tags).not.toContain("best");
    const better = new RouterSwap2Protocol(account(sent) as never, {fromChain: "eip155:8453", providers: [nordsternProvider({enabled: true, rpcUrls: RPC}), rival(OUT - OUT / 100n)]});
    expect((await better.quoteSwap2Routes(sale)).find((r) => r.provider === "nordstern")!.tags).toContain("best");
    expect(sent).toHaveLength(0);
  });

  it("is not in the list unless the app enabled it", async () => {
    vi.stubGlobal("fetch", stub());
    const p = new RouterSwap2Protocol(account([]) as never, {fromChain: "eip155:8453", providers: [nordsternProvider({rpcUrls: RPC}), rival(OUT)]});
    expect((await p.quoteSwap2Routes(sale)).map((r) => r.provider)).toEqual(["rival"]);
  });

  it("executes the picked route through the same checks: the exact approval, then the swap with the account's own gas limit", async () => {
    vi.stubGlobal("fetch", stub());
    const sent: Call[] = [];
    const p = new RouterSwap2Protocol(account(sent) as never, {fromChain: "eip155:8453", providers: [nordsternProvider({enabled: true, rpcUrls: RPC}), rival(OUT - 1n)]});
    const route = (await p.quoteSwap2Routes(sale)).find((r) => r.provider === "nordstern")!;
    await p.using(route.provider).swap2({...sale, minAmountOut: route.quote.toTokenAmountMin});
    expect(sent).toHaveLength(2);
    expect(sent[0]!.to!.toLowerCase()).toBe(USDC.toLowerCase());
    expect(sent[1]!.to).toBe(ROUTER);
    expect(decodeNordsternHeader(sent[1]!.data!)).toMatchObject({recipient: ME, amountIn: 1_000_000_000n});
    expect(sent[1]!.gasLimit).toBe(ownGasLimit(ESTIMATE));
    // A tampered answer is refused inside the router as well, and nothing goes out.
    vi.stubGlobal("fetch", stub({tamperHeader: (h) => ({...h, recipient: ATTACKER})}));
    const none: Call[] = [];
    const hostile = new RouterSwap2Protocol(account(none) as never, {fromChain: "eip155:8453", providers: [nordsternProvider({enabled: true, rpcUrls: RPC})]});
    await expect(hostile.using("nordstern").swap2({...sale, minAmountOut: 1n})).rejects.toThrow(/\[recipient\]/);
    expect(none).toHaveLength(0);
  });

  it("the router's copy of the provider keeps what the engine reads: its own gas estimate, the allowance rule, the pre-signing check, the activity hook", () => {
    const copy = new CrossChainRouter([nordsternProvider({enabled: true, rpcUrls: RPC})]).getProvider("nordstern")!;
    expect(copy.ownGasEstimate).toBe(true);
    expect(copy.supportsSameChain).toBe(true);
    expect(copy.exactAllowanceOnly!("eip155:8453")).toBe(nordsternExactAllowanceOnly("eip155:8453"));
    expect(copy.exactAllowanceOnly!("eip155:324")).toBe(true);
    expect(typeof copy.preflightDeposit).toBe("function");
    expect(copy.supportsChain!("eip155:8453")).toBe(true);
    expect(copy.remote).toBeUndefined();
    const data = packHeader({amountIn: 1_000_000n, minAmountOut: 1n, recipient: ME, tokenIn: USDC, tokenOut: WETH});
    const tx: ChainTx = {chain: "eip155:8453", hash: "0xabc", time: 1, status: "confirmed", address: ME, from: ME, to: ROUTER, nativeValue: 0n, transfers: [{token: USDC.toLowerCase(), from: ME, to: ROUTER, amount: 1_000_000n, standard: "erc20"}, {token: WETH.toLowerCase(), from: ROUTER, to: ME, amount: 4n * 10n ** 14n, standard: "erc20"}], call: {to: ROUTER, selector: data.slice(0, 10), data}};
    expect(copy.describeActivity!(tx, {own: new Set([ME.toLowerCase()])})).toMatchObject({kind: "swap", title: "Swapped USDC → WETH", subtitle: "Nordstern · Base"});
  });
});
