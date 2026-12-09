// What the module reads from the chain (src/chain.ts), on its own: the code checks and how a node's answers are told
// apart — a revert is the chain's answer, anything else is the node's and the next endpoint is asked.
import {afterEach, describe, expect, it, vi} from "vitest";
import {refusalOf} from "@anywalletkit/protocol-swap2-core/errors";
import {NordsternRevert, nordsternOnChain, revertString} from "../src/chain.js";
import {NordsternRefusal} from "../src/router.js";
import {EXECUTOR, ME, ROUTER, RPC, revertData, routerCode, stub} from "./helpers.js";

afterEach(() => vi.unstubAllGlobals());
const refusedWith = (code: string, reason: string) => (e: unknown) => e instanceof NordsternRefusal && e.code === code && refusalOf(e)?.reason === reason;
const answers = (...bodies: (object | number)[]) => {
  const urls: string[] = [];
  let i = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    urls.push(url);
    const b = bodies[Math.min(i++, bodies.length - 1)]!;
    return typeof b === "number" ? new Response("no", {status: b, headers: {"retry-after": "3"}}) : new Response(JSON.stringify({jsonrpc: "2.0", id: 1, ...b}));
  }));
  return urls;
};
const two = {8453: ["https://one.test/8453", "https://two.test/8453"]};

describe("nordsternOnChain", () => {
  it("assertRouterCode: the pinned build's code passes; another chain's build, no code and an unpinned chain do not", async () => {
    vi.stubGlobal("fetch", stub());
    const chain = nordsternOnChain(RPC);
    await expect(chain.assertRouterCode(8453)).resolves.toBeUndefined();
    await expect(chain.assertRouterCode(1)).resolves.toBeUndefined();
    await expect(chain.assertRouterCode(324)).rejects.toSatisfy(refusedWith("chain-unpinned", "unsupported_pair"));
    vi.stubGlobal("fetch", stub({routerCodeAt: routerCode("A2")}));
    await expect(chain.assertRouterCode(8453)).rejects.toSatisfy(refusedWith("router-code", "vault_mismatch"));
    // The same code is right where A2 is the pinned build.
    await expect(chain.assertRouterCode(143)).resolves.toBeUndefined();
  });

  it("assertExecutorCode: a contract passes; no code, and an EIP-7702 delegation, do not", async () => {
    const chain = nordsternOnChain(RPC);
    vi.stubGlobal("fetch", stub());
    await expect(chain.assertExecutorCode(8453, EXECUTOR)).resolves.toBeUndefined();
    for (const executorCodeAt of ["0x", `0xef0100${"11".repeat(20)}`, `0xEF0100${"11".repeat(20)}`, "junk"]) {
      vi.stubGlobal("fetch", stub({executorCodeAt}));
      await expect(chain.assertExecutorCode(8453, EXECUTOR), executorCodeAt).rejects.toSatisfy(refusedWith("executor-code", "policy_refused"));
    }
  });

  it("a revert is the chain's answer: thrown as it is, and no other endpoint is asked", async () => {
    const chain = nordsternOnChain(two);
    for (const error of [{code: 3, message: "execution reverted: Insufficient output", data: revertData("Insufficient output")}, {code: -32015, message: "VM execution error."}, {code: -32000, message: "execution reverted"}]) {
      const urls = answers({error});
      await expect(chain.callSwap(8453, ME, ROUTER, "0x3f0bde25", 0n, false)).rejects.toBeInstanceOf(NordsternRevert);
      expect(urls).toHaveLength(1);
    }
  });

  it("a node's own error or an HTTP error moves to the next endpoint; with none left, no RPC answered — never the endpoint's URL", async () => {
    const chain = nordsternOnChain(two);
    const ok = {result: `0x${"0".repeat(63)}7`};
    for (const first of [{error: {code: -32601, message: "the method eth_call does not exist"}}, {error: {code: -32000, message: "err: insufficient funds for gas * price + value"}}, {error: {code: -32005, message: "rate limit exceeded: your request reverted to the free tier"}}, 500]) {
      const urls = answers(first, ok);
      expect(await chain.callSwap(8453, ME, ROUTER, "0x3f0bde25", 0n, false)).toBe(7n);
      expect(urls).toEqual(two[8453]);
    }
    answers(429);
    const refusal = await chain.callSwap(8453, ME, ROUTER, "0x3f0bde25", 0n, false).catch((e: unknown) => e);
    expect(refusal).toSatisfy(refusedWith("rpc-unavailable", "rate_limited"));
    expect((refusal as Error).message).toBe("nordstern: no RPC answered on chain 8453 (HTTP 429) [rpc-unavailable]");
    expect((refusal as Error).message).not.toMatch(/test|https/);
    await expect(nordsternOnChain(undefined).rpc(8453, "eth_blockNumber", [])).rejects.toThrow(/no RPC answered on chain 8453 \(none configured\)/);
  });

  it("callSwap funds the sender for the run only when asked, and reads the router's one return value", async () => {
    const calls: {url: string; method: string; body?: Record<string, unknown>; headers: Record<string, string>}[] = [];
    vi.stubGlobal("fetch", stub({calls, paid: 123n}));
    const chain = nordsternOnChain(RPC);
    expect(await chain.callSwap(8453, ME, ROUTER, "0x3f0bde25", 5n, true)).toBe(123n);
    expect(await chain.callSwap(8453, ME, ROUTER, "0x3f0bde25", 5n, false)).toBe(123n);
    const [funded, plain] = calls.map((c) => (c.body as {params: unknown[]}).params);
    expect(funded).toHaveLength(3);
    expect(BigInt((funded![2] as Record<string, {balance: string}>)[ME]!.balance)).toBe(5n + 10n ** 18n);
    expect(plain).toHaveLength(2);
    vi.stubGlobal("fetch", stub({ethCall: "odd-shape"}));
    await expect(chain.callSwap(8453, ME, ROUTER, "0x3f0bde25", 0n, false)).rejects.toSatisfy(refusedWith("simulation-output", "simulation_failed"));
  });

  it("revertString reads Error(string) from the data, else from the node's message", () => {
    expect(revertString(new NordsternRevert("execution reverted", revertData("Insufficient output")))).toBe("Insufficient output");
    expect(revertString(new NordsternRevert("execution reverted: Native receiver must bee executor"))).toBe("Native receiver must bee executor");
    expect(revertString(new NordsternRevert("execution reverted", "0x466231c3"))).toBeNull();
    expect(revertString(new Error("boom"))).toBeNull();
  });
});
