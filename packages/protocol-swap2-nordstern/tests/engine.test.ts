// The standalone protocol class through the swap2 engine, to the broadcast and the status: a mocked account, the
// stand-in API and RPC. What is sent is the exact approval and the checked swap; a refusal before signing sends nothing.
import {afterEach, describe, expect, it, vi} from "vitest";
import {ownGasLimit} from "@anywalletkit/protocol-swap2-core/validate";
import {NORDSTERN_TRADE_TOPIC} from "../src/pins.js";
import {NordsternSwap2Protocol} from "../src/protocol.js";
import {decodeNordsternHeader} from "../src/router.js";
import {ATTACKER, ME, ROUTER, RPC, USDC, WETH, ZERO, routerCode, stub, type Stub} from "./helpers.js";

afterEach(() => vi.unstubAllGlobals());

const ESTIMATE = 200_000n;
type Call = {to?: string; data?: string; value?: bigint; gasLimit?: bigint};
function account(sent: Call[], allowance = 0n) {
  return {
    chain: "eip155:8453",
    getAddress: async () => ME,
    getChainId: async () => 8453,
    getBalance: async () => 10n ** 19n,
    getAllowance: async () => allowance,
    quoteSendTransaction: async (t: Call) => ({fee: (t.gasLimit ?? ESTIMATE) * 10n, gas: t.gasLimit ?? ESTIMATE}),
    sendTransaction: async (t: Call) => {
      sent.push(t);
      return {hash: `0x${String(sent.length).padStart(64, "0")}`};
    },
    waitForTransaction: async () => {},
  };
}
const protocol = (sent: Call[], config: Record<string, unknown> = {}) => new NordsternSwap2Protocol(account(sent) as never, {fromChain: "eip155:8453", enabled: true, rpcUrls: RPC, ...config});
// swap2() needs the caller's own floor (the engine refuses to execute without one).
const sale = {fromToken: "USDC", toToken: WETH, toChain: 8453, fromTokenAmount: 1_000_000_000n, minAmountOut: 390_000_000_000_000_000n, slippage: 0.005};
const traded = {status: "0x1", logs: [{address: ROUTER, topics: [NORDSTERN_TRADE_TOPIC]}]};

describe("NordsternSwap2Protocol through the engine", () => {
  it("a token sale: an exact approval to the pinned router, then the swap to it with the account's own gas limit; completed by the router's event", async () => {
    const o: Stub = {receipt: traded};
    vi.stubGlobal("fetch", stub(o));
    const sent: Call[] = [];
    const p = protocol(sent);
    const {id} = (await p.swap2(sale)) as {id: string};
    expect(sent).toHaveLength(2);
    expect(sent[0]!.to!.toLowerCase()).toBe(USDC.toLowerCase());
    expect(sent[0]!.data).toBe(`0x095ea7b3${ROUTER.slice(2).toLowerCase().padStart(64, "0")}${(1_000_000_000n).toString(16).padStart(64, "0")}`);
    expect(sent[1]).toMatchObject({to: ROUTER, value: 0n});
    // The account pays itself: no recipient was named, so the engine names the signer.
    expect(decodeNordsternHeader(sent[1]!.data!)).toMatchObject({recipient: ME, tokenIn: USDC, tokenOut: WETH, amountIn: 1_000_000_000n});
    expect(sent[1]!.gasLimit).toBe(ownGasLimit(ESTIMATE));
    expect(await p.getSwap2Status(id)).toMatchObject({status: "completed"});
    vi.stubGlobal("fetch", stub({receipt: {status: "0x0", logs: []}}));
    expect(await p.getSwap2Status(id)).toMatchObject({status: "failed"});
  });

  it("a native sale: one transaction carrying the input as value, no approval; the API's gas figure is a floor", async () => {
    // The stand-in API states 152 829; an account whose own estimate is lower still sends above the API's figure.
    vi.stubGlobal("fetch", stub({out: 3_000_000_000n}));
    const sent: Call[] = [];
    const low = {...account(sent), quoteSendTransaction: async (t: Call) => ({fee: 1n, gas: t.gasLimit ?? 90_000n})};
    await new NordsternSwap2Protocol(low as never, {fromChain: "eip155:8453", enabled: true, rpcUrls: RPC}).swap2({fromToken: "ETH", toToken: USDC, toChain: 8453, fromTokenAmount: 10n ** 18n, minAmountOut: 2_900_000_000n, slippage: 0.005});
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({to: ROUTER, value: 10n ** 18n});
    expect(sent[0]!.gasLimit).toBe(ownGasLimit(90_000n, 152_829n));
  });

  it("quotes without sending, and names the provider's refusal when it has no quote", async () => {
    vi.stubGlobal("fetch", stub());
    const sent: Call[] = [];
    const q = await protocol(sent).quoteSwap2(sale);
    expect(q).toMatchObject({fromTokenAmount: 1_000_000_000n, toTokenAmount: 400_000_000_000_000_000n});
    expect(sent).toHaveLength(0);
    vi.stubGlobal("fetch", stub({error: {status: 422, body: {error: "no swap route found for the requested pair and amount"}}}));
    await expect(protocol(sent).quoteSwap2(sale)).rejects.toMatchObject({reason: "no_route", message: expect.stringMatching(/nordstern: no route: no swap route found .* \[api-no-route\]/)});
  });

  it("sends nothing when the answer pays someone else, when the router's code is not the pinned build, or when the swap reverts in simulation", async () => {
    const cases: [string, Stub, RegExp][] = [
      ["recipient", {tamperHeader: (h) => ({...h, recipient: ATTACKER})}, /\[recipient\]/],
      ["router code", {routerCodeAt: routerCode("C")}, /\[router-code\]/],
      ["fee", {tamperBody: (b) => ({...b, convenienceFee: 0.25})}, /\[fee-field\]/],
      ["simulation", {allowance: 0n, simulate: "revert-other"}, /\[simulation-reverted\]/],
    ];
    for (const [what, o, text] of cases) {
      vi.stubGlobal("fetch", stub(o));
      const sent: Call[] = [];
      await expect(protocol(sent).swap2(sale), what).rejects.toThrow(text);
      expect(sent, what).toHaveLength(0);
    }
  });

  it("an approval is not followed by a swap that reverts before signing: the unspent approval is revoked", async () => {
    // The early check cannot run (the node has no eth_simulateV1), the approval goes out, then the pre-signing simulation reverts.
    vi.stubGlobal("fetch", stub({allowance: 0n, simulate: "unsupported", ethCall: "revert-min"}));
    const sent: Call[] = [];
    await expect(protocol(sent).swap2(sale)).rejects.toThrow(/simulation-minimum|minimum/);
    expect(sent.filter((s) => s.to === ROUTER)).toHaveLength(0);
    const approvals = sent.filter((s) => s.data?.startsWith("0x095ea7b3"));
    expect(approvals.length).toBeGreaterThanOrEqual(2);
    // The last one sets the router's allowance back to zero.
    expect(approvals[approvals.length - 1]!.data!.slice(-64)).toBe("0".repeat(64));
  });

  it("executes only with the caller's own floor, and holds the calldata to it", async () => {
    vi.stubGlobal("fetch", stub());
    const sent: Call[] = [];
    const {minAmountOut: _floor, ...noFloor} = sale;
    await expect(protocol(sent).swap2(noFloor)).rejects.toThrow(/requires caller-supplied minAmountOut/);
    // A floor above what the answer guarantees: refused by the provider's own check, nothing sent.
    await expect(protocol(sent).swap2({...sale, minAmountOut: 399_000_000_000_000_000n})).rejects.toThrow(/minimum-floor|floor/);
    expect(sent).toHaveLength(0);
  });

  it("is off until enabled: no quote, no chains", async () => {
    vi.stubGlobal("fetch", stub());
    const sent: Call[] = [];
    const off = protocol(sent, {enabled: false});
    await expect(off.quoteSwap2(sale)).rejects.toThrow();
    expect(await off.getSupportedChains()).toEqual([]);
    expect(sent).toHaveLength(0);
    expect(ZERO).toHaveLength(42);
  });
});
