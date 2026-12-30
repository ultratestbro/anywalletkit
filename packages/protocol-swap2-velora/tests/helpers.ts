// Velora's API and an RPC for the tests: the API answers with a recorded swap (tests/fixtures/swaps.json), the RPC answers
// by method. Augustus's code is the real one on Base (tests/fixtures/augustus-base.json, eth_getCode 2026-12-30), so the
// pinned code hash is held to it, not patched.
import {decodeFunctionData, encodeFunctionData, type Abi, type Hex} from "viem";
import {VELORA_ABI, VELORA_AUGUSTUS_V6_2, VELORA_NATIVE} from "../src/router.js";
import swaps from "./fixtures/swaps.json" with {type: "json"};
import augustusBase from "./fixtures/augustus-base.json" with {type: "json"};

export type Fixture = (typeof swaps)[number];
// Untyped on purpose: the ABI's inferred argument types slow the type checker.
export const ABI = VELORA_ABI as Abi;
export const ZERO = "0x0000000000000000000000000000000000000000";
/** The sender every answer was recorded for. */
export const W = "0x4444444444444444444444444444444444444444";
export const OTHER = "0x5555555555555555555555555555555555555555";
export const RPC = {8453: ["https://rpc.test"]};
/** Base, USDC → WETH. */
export const usdcSwap = swaps.find((x) => x.chainId === 8453 && x.srcToken.startsWith("0x833589"))!;
/** Base, ETH → USDC. */
export const ethSwap = swaps.find((x) => x.chainId === 8453 && x.srcToken.toLowerCase() === VELORA_NATIVE.toLowerCase())!;

/** The recorded calldata with its arguments changed, the bytes after them kept. */
export function reencode(f: Fixture, edit: (a: unknown[]) => unknown[]): string {
  const {args} = decodeFunctionData({abi: ABI, data: f.tx.data as Hex});
  const encode = (a: readonly unknown[]) => encodeFunctionData({abi: ABI, functionName: "swapExactAmountIn", args: a});
  return encode(edit([...(args as unknown[])])) + f.tx.data.slice(encode(args as unknown[]).length);
}
export const withSwapData = (f: Fixture, over: Record<string, unknown>) => reencode(f, (a) => [a[0], {...(a[1] as object), ...over}, a[2], a[3], a[4]]);
export const withFee = (f: Fixture, partnerAndFee: bigint) => reencode(f, (a) => [a[0], a[1], partnerAndFee, a[3], a[4]]);

export class Revert {
  constructor(readonly message: string, readonly data?: string) {}
}
export interface World {
  /** The swap's outcome in `eth_call` and at the end of `eth_simulateV1`; undefined: it succeeds. */
  revert?: string;
  /** The revert data that goes with it (Augustus reverts with custom errors). */
  revertData?: string;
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
    if (method === "eth_getCode") return w.code ?? augustusBase.code;
    if (method === "eth_call") {
      const call = params[0] as {to: string; data: string};
      if (call.to.toLowerCase() === VELORA_AUGUSTUS_V6_2.toLowerCase()) return w.revert === undefined ? word(1n) : new Revert(w.revert, w.revertData);
      return word(call.data.startsWith("0xdd62ed3e") ? (w.allowance ?? 0n) : (w.balance ?? BigInt(f.amount)));
    }
    if (method === "eth_simulateV1") {
      if (w.noSimulate) return new Revert("the method eth_simulateV1 does not exist");
      const {calls} = (params[0] as {blockStateCalls: {calls: unknown[]}[]}).blockStateCalls[0]!;
      return [{calls: calls.map((_, i) => i < calls.length - 1 ? {status: w.approveStatus ?? "0x1"} : w.revert === undefined ? {status: "0x1"} : {status: "0x0", error: {message: w.revert, data: w.revertData}})}];
    }
    if (method === "eth_getTransactionReceipt") return null;
    throw new Error(`unexpected RPC method ${method}`);
  };
  return (async (url: string, init: RequestInit) => {
    if (!String(url).startsWith("https://rpc.test")) {
      const json = (b: unknown) => new Response(JSON.stringify(b));
      if (String(url).includes("/prices")) return json({priceRoute: {version: "6.2", contractMethod: "swapExactAmountIn", contractAddress: VELORA_AUGUSTUS_V6_2, srcAmount: f.amount, destAmount: f.destAmount, gasCost: "230100", bestRoute: [{swaps: [{swapExchanges: f.exchanges.map((exchange) => ({exchange}))}]}]}});
      return json({from: W, to: f.tx.to, value: f.tx.value, data: w.data ?? f.tx.data, chainId: f.chainId});
    }
    const {method, params} = JSON.parse(String(init.body)) as {method: string; params: unknown[]};
    w.calls?.push({method, params});
    if (w.down) throw new TypeError("fetch failed");
    const r = rpc(method, params);
    return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, ...(r instanceof Revert ? {error: {message: r.message, data: r.data}} : {result: r})}));
  }) as typeof fetch;
}
