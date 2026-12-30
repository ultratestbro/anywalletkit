// OKX's API and an RPC for the tests: the API answers with a recorded swap (tests/fixtures/swaps.json), the RPC answers by
// method. The router's code is the real one on Base (tests/fixtures/router-base.json, eth_getCode 2026-12-30), so the
// pinned code hash is held to it, not patched.
import {vi} from "vitest";
import {decodeFunctionData, encodeFunctionData, type Abi, type Hex} from "viem";
import {OKX_CHAINS, OKX_NATIVE, OKX_ROUTER_ABI} from "../src/router.js";
import swaps from "./fixtures/swaps.json" with {type: "json"};
import routerBase from "./fixtures/router-base.json" with {type: "json"};

export type Fixture = (typeof swaps)[number];
// Untyped on purpose: the ABI's inferred argument types make the type checker crawl.
export const ABI = OKX_ROUTER_ABI as Abi;
export const ZERO = "0x0000000000000000000000000000000000000000";
/** The sender every answer was recorded for. */
export const W = "0x4444444444444444444444444444444444444444";
export const OTHER = "0x5555555555555555555555555555555555555555";
export const creds = {apiKey: "test-key", secretKey: "test-secret", passphrase: "test-pass"};
export const RPC = {8453: ["https://rpc.test"]};
export const BASE = OKX_CHAINS[8453]!;
/** Base, USDC → WETH. */
export const usdcSwap = swaps.find((x) => x.chainId === 8453 && x.fromToken.startsWith("0x833589"))!;
/** Base, ETH → USDC. */
export const ethSwap = swaps.find((x) => x.chainId === 8453 && x.fromToken.toLowerCase() === OKX_NATIVE.toLowerCase())!;

/** A recorded answer's arguments and the trim appended to them. */
export function parts(f: Fixture) {
  const {functionName, args} = decodeFunctionData({abi: ABI, data: f.tx.data as Hex});
  const canonical = encodeFunctionData({abi: ABI, functionName, args} as never);
  return {functionName, args: args as readonly unknown[], tail: f.tx.data.slice(canonical.length)};
}
export const encode = (functionName: string, args: unknown[], tail = ""): string => encodeFunctionData({abi: ABI, functionName, args} as never) + tail;

export class Revert {
  constructor(readonly message: string) {}
}
export interface World {
  /** The swap's outcome in `eth_call` and at the end of `eth_simulateV1`; undefined: it succeeds. */
  revert?: string;
  balance?: bigint;
  allowance?: bigint;
  /** The approval's status in the simulated block. */
  approveStatus?: string;
  /** `eth_simulateV1` is not served. */
  noSimulate?: boolean;
  code?: string;
  /** Every RPC request fails. */
  down?: boolean;
  /** Calldata the API answers with instead of the recorded one. */
  data?: string;
  calls?: {method: string; params: unknown[]}[];
}
const word = (v: bigint) => `0x${v.toString(16).padStart(64, "0")}`;

/** `fetch` for one recorded swap. The fields of `w` are read on each request, so a test can change them between calls. */
export function world(f: Fixture, w: World = {}): typeof fetch {
  const rpc = (method: string, params: unknown[]): unknown => {
    if (method === "eth_getCode") return w.code ?? routerBase.code;
    if (method === "eth_call") {
      const call = params[0] as {to: string; data: string};
      if (call.to.toLowerCase() === BASE.router.toLowerCase()) return w.revert === undefined ? word(1n) : new Revert(w.revert);
      return word(call.data.startsWith("0xdd62ed3e") ? (w.allowance ?? 0n) : (w.balance ?? BigInt(f.amount)));
    }
    if (method === "eth_simulateV1") {
      if (w.noSimulate) return new Revert("the method eth_simulateV1 does not exist");
      const {calls} = (params[0] as {blockStateCalls: {calls: unknown[]}[]}).blockStateCalls[0]!;
      return [{calls: calls.map((_, i) => i < calls.length - 1 ? {status: w.approveStatus ?? "0x1"} : w.revert === undefined ? {status: "0x1"} : {status: "0x0", error: {message: w.revert}})}];
    }
    if (method === "eth_getTransactionReceipt") return null;
    throw new Error(`unexpected RPC method ${method}`);
  };
  return (async (url: string, init: RequestInit) => {
    if (!String(url).startsWith("https://rpc.test")) {
      return new Response(JSON.stringify({code: "0", msg: "", data: [{routerResult: {fromTokenAmount: f.amount, toTokenAmount: f.toTokenAmount}, tx: {...f.tx, data: w.data ?? f.tx.data}}]}));
    }
    const {method, params} = JSON.parse(String(init.body)) as {method: string; params: unknown[]};
    w.calls?.push({method, params});
    if (w.down) throw new TypeError("fetch failed");
    const r = rpc(method, params);
    return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, ...(r instanceof Revert ? {error: {message: r.message}} : {result: r})}));
  }) as typeof fetch;
}

/** The clock at the moment the answer was recorded (its deadline is an hour later). */
export function at(f: Fixture): void {
  vi.useFakeTimers({toFake: ["Date"]});
  vi.setSystemTime(f.recordedAt * 1000);
}
