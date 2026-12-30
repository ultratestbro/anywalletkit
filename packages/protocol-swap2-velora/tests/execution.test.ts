// The execution path against a stubbed RPC: the pinned code hash, the simulation before the approval, the preflight.
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {toFunctionSelector} from "viem";
import type {Swap2RefusalInfo} from "@anywalletkit/protocol-swap2-core/errors";
import {refusalOf} from "@anywalletkit/protocol-swap2-core/errors";
import type {Quote, QuoteParams, UnsignedTx} from "@anywalletkit/protocol-swap2-core/types";
import {veloraProvider} from "../src/provider.js";
import {VELORA_AUGUSTUS_V6_2, VELORA_NATIVE} from "../src/router.js";
import {OTHER, RPC, W, ZERO, ethSwap, usdcSwap, withSwapData, world, type Fixture, type World} from "./helpers.js";

const tok = (t: string) => (t.toLowerCase() === VELORA_NATIVE.toLowerCase() ? ZERO : t);
const paramsOf = (f: Fixture, over: Partial<QuoteParams> = {}): QuoteParams => ({
  sourceChain: "eip155:8453", sourceToken: f === ethSwap ? "ETH" : "USDC", destChain: "eip155:8453", destToken: tok(f.destToken), amountIn: f.amount, destAddress: W, sender: W, slippageBps: 50, dry: false, ...over,
});
async function run(f: Fixture, w: World = {}, over: Partial<QuoteParams> = {}) {
  w.calls ??= [];
  vi.stubGlobal("fetch", world(f, w));
  const refusals: {why: string; reason?: string}[] = [];
  const provider = veloraProvider({rpcUrls: RPC});
  const q = await provider.getQuote(paramsOf(f, {...over, onRefusal: (why: string, info?: Swap2RefusalInfo) => refusals.push({why, ...(info ? {reason: info.reason} : {})})}));
  return {provider, q, refusals, w, methods: w.calls.map((c) => c.method)};
}
/** Augustus under its minimum: a custom error, named by its data only (`InsufficientReturnAmount()`). */
const MIN = {revert: "execution reverted", revertData: toFunctionSelector("function InsufficientReturnAmount()")};
afterEach(() => { vi.unstubAllGlobals(); });

describe("Augustus's code (checkCode)", () => {
  it("the real code on Base passes the pinned hash", async () => {
    const {q, methods} = await run(usdcSwap);
    expect(q).not.toBeNull();
    expect(methods).toContain("eth_getCode");
  });
  it("another build is refused before anything is simulated", async () => {
    const {q, refusals, methods} = await run(usdcSwap, {code: "0x6001"});
    expect(q).toBeNull();
    expect(refusals).toEqual([{why: expect.stringMatching(/not the pinned build/), reason: "vault_mismatch"}]);
    expect(methods).toEqual(["eth_getCode"]);
  });
  it("no code and no RPC are refused", async () => {
    expect((await run(usdcSwap, {code: "0x"})).refusals[0]!.why).toMatch(/not the pinned build/);
    expect((await run(usdcSwap, {down: true})).refusals[0]).toMatchObject({why: expect.stringMatching(/no RPC answered/), reason: "upstream_unavailable"});
  });
});

describe("a token sale (tokenSwapCheck)", () => {
  type Sim = {blockStateCalls: {calls: {from: string; to: string; data: string}[]}[]};
  const simulated = (w: World) => (w.calls!.find((c) => c.method === "eth_simulateV1")!.params[0] as Sim).blockStateCalls[0]!.calls;

  it("simulates the exact approval and the swap in one block when the allowance is missing", async () => {
    const {q, w} = await run(usdcSwap);
    expect(q!.providerData?.simulated).toBe("approve+swap");
    const calls = simulated(w);
    expect(calls.map((c) => c.to.toLowerCase())).toEqual([usdcSwap.srcToken.toLowerCase(), VELORA_AUGUSTUS_V6_2.toLowerCase()]);
    expect(calls[0]!.data.toLowerCase()).toBe(`0x095ea7b3${VELORA_AUGUSTUS_V6_2.slice(2).toLowerCase().padStart(64, "0")}${BigInt(usdcSwap.amount).toString(16).padStart(64, "0")}`);
    expect(calls[1]).toMatchObject({from: W, data: usdcSwap.tx.data});
    expect(q!.txRequest?.approvalAddress).toBe(VELORA_AUGUSTUS_V6_2);
  });
  it("resets a smaller allowance first", async () => {
    const {q, w} = await run(usdcSwap, {allowance: 1n});
    expect(q).not.toBeNull();
    expect(simulated(w)).toHaveLength(3);
    expect(BigInt(`0x${simulated(w)[0]!.data.slice(-64)}`)).toBe(0n);
  });
  it("a swap under the minimum in the simulated block is refused as a price failure", async () => {
    const {q, refusals} = await run(usdcSwap, {...MIN});
    expect(q).toBeNull();
    expect(refusals).toEqual([{why: expect.stringMatching(/does not execute/), reason: "price_check_failed"}]);
  });
  it("any other revert is refused as a simulation failure", async () => {
    expect((await run(usdcSwap, {revert: "execution reverted: pool locked"})).refusals[0]).toMatchObject({why: expect.stringMatching(/pool locked/), reason: "simulation_failed"});
  });
  it("with the allowance in place the swap runs in a plain eth_call, without eth_simulateV1", async () => {
    const allowance = BigInt(usdcSwap.amount);
    const ok = await run(usdcSwap, {allowance});
    expect(ok.q!.providerData?.simulated).toBe("swap");
    expect(ok.methods).not.toContain("eth_simulateV1");
    expect((await run(usdcSwap, {allowance, ...MIN})).refusals[0]!.reason).toBe("price_check_failed");
  });
  it("without eth_simulateV1, a failed approval or a short balance the quote says nothing was simulated", async () => {
    for (const w of [{noSimulate: true}, {approveStatus: "0x0"}, {balance: 1n}] satisfies World[]) {
      expect((await run(usdcSwap, w)).q!.providerData?.simulated).toBe("none");
    }
  });
});

describe("a native sale (eth_call)", () => {
  it("is simulated with its value from a funded sender, and needs no approval", async () => {
    const {q, w, methods} = await run(ethSwap);
    expect(q!.txRequest).toMatchObject({value: ethSwap.amount});
    expect(q!.txRequest?.approvalAddress).toBeUndefined();
    expect(methods).toEqual(["eth_getCode", "eth_call"]);
    const [call, , state] = w.calls![1]!.params as [{value: string}, string, Record<string, {balance: string}>];
    expect(BigInt(call.value)).toBe(BigInt(ethSwap.amount));
    expect(BigInt(state[W]!.balance)).toBeGreaterThan(BigInt(ethSwap.amount));
  });
  it("a revert is refused", async () => {
    expect((await run(ethSwap, {...MIN})).refusals[0]!.reason).toBe("price_check_failed");
    expect((await run(ethSwap, {revert: "execution reverted: pool locked"})).refusals[0]!.reason).toBe("simulation_failed");
  });
});

describe("another recipient", () => {
  it("asks the API for the recipient and quotes calldata that pays them", async () => {
    const inner = world(usdcSwap, {data: withSwapData(usdcSwap, {beneficiary: OTHER})});
    const bodies: {receiver?: string; userAddress?: string}[] = [];
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => { if (String(url).includes("/transactions/")) bodies.push(JSON.parse(String(init.body))); return inner(url, init); });
    const q = await veloraProvider({rpcUrls: RPC}).getQuote(paramsOf(usdcSwap, {destAddress: OTHER}));
    expect(q!.providerData?.simulated).toBe("approve+swap");
    expect(bodies[0]!.receiver!.toLowerCase()).toBe(OTHER);
    expect(bodies[0]!.userAddress!.toLowerCase()).toBe(W);
  });
});

describe("preflightDeposit", () => {
  let w: World, q: Quote, tx: UnsignedTx, provider: ReturnType<typeof veloraProvider>;
  beforeEach(async () => {
    const r = await run(usdcSwap);
    [w, q, provider] = [r.w, r.q!, r.provider];
    tx = await provider.buildDeposit!(q);
    w.calls!.length = 0;
  });
  const failure = async (quote: Quote, t: UnsignedTx): Promise<{message: string; reason?: string}> => {
    const e = await provider.preflightDeposit!(quote, t).then(() => { throw new Error("expected a refusal"); }, (x: unknown) => x);
    const reason = refusalOf(e)?.reason;
    return {message: (e as Error).message, ...(reason ? {reason} : {})};
  };

  it("runs the quoted transaction once more from the account", async () => {
    await provider.preflightDeposit!(q, tx);
    expect(w.calls).toEqual([{method: "eth_call", params: [{from: q.providerData!.sender, to: q.txRequest!.to, data: usdcSwap.tx.data, value: "0x0"}, "latest"]}]);
  });
  it("refuses any other transaction without asking the RPC", async () => {
    for (const other of [{to: OTHER}, {data: `${tx.data}00`}, {value: "1"}]) {
      expect(await failure(q, {...tx, ...other})).toMatchObject({message: expect.stringMatching(/not the quoted swap/), reason: "policy_refused"});
    }
    expect(w.calls).toHaveLength(0);
  });
  it("refuses a dry quote", async () => {
    const {simulated: _, ...providerData} = q.providerData!;
    expect(await failure({...q, providerData} as Quote, tx)).toMatchObject({message: expect.stringMatching(/not an execution quote/), reason: "policy_refused"});
  });
  it("names a price that moved, another revert and an RPC that is down", async () => {
    Object.assign(w, MIN);
    expect(await failure(q, tx)).toMatchObject({message: expect.stringMatching(/price moved past your minimum/), reason: "price_check_failed"});
    Object.assign(w, {revert: "execution reverted: pool locked", revertData: undefined});
    expect(await failure(q, tx)).toMatchObject({message: expect.stringMatching(/would revert now.*pool locked/), reason: "simulation_failed"});
    w.down = true;
    expect(await failure(q, tx)).toMatchObject({message: expect.stringMatching(/cannot be simulated/), reason: "upstream_unavailable"});
  });
});
