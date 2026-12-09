// A stand-in Nordstern API and RPC for the tests. The "API" answers GET /aggregator/{chainId} the way the live one
// does (2026-12-09: the echoes, `minToAmount = ceil(toAmount × (100 − slippage) / 100)`, the packed header with the
// executor as first receiver); the "RPC" answers with the real router code of the chain's build (fixtures/router-code).
// `tamper*` rewrite what the "API" answers, for the hostile cases. The recorded real answers are replayed by `replay`.
import {readdirSync, readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {vi} from "vitest";
import {encodeErrorResult, type Hex} from "viem";
import {NORDSTERN_CHAINS, NORDSTERN_NATIVE, NORDSTERN_SWAP_SELECTOR, type NordsternRouterBuild} from "../src/pins.js";
import {nordsternMinimum} from "../src/router.js";

export const ZERO = "0x0000000000000000000000000000000000000000";
export const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const WETH = "0x4200000000000000000000000000000000000006";
export const CBBTC = "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf";
export const ME = "0x4444444444444444444444444444444444444444";
export const ATTACKER = "0x000000000000000000000000000000000000bEEF";
/** The executor Base's answers named on 2026-12-09 (not a pin; any contract will do for the stand-in). */
export const EXECUTOR = "0x939E398d2c31b0757d009222de99c6e461d3de15";
export const ROUTER = NORDSTERN_CHAINS[8453]!.router;
/** One endpoint per chain; the stand-in reads the chain id from the path. */
export const RPC: Record<number, string[]> = Object.fromEntries(Object.keys(NORDSTERN_CHAINS).map((id) => [Number(id), [`https://rpc.test/${id}`]]));
export const OUT = 400_000_000_000_000_000n;

const fixtures = fileURLToPath(new URL("../fixtures/", import.meta.url));
const json = <T>(rel: string): T => JSON.parse(readFileSync(`${fixtures}${rel}`, "utf8")) as T;
/** The real runtime code of a router build (recorded with eth_getCode). */
export const routerCode = (build: NordsternRouterBuild): string => json<{code: string}>(`router-code/${build}.json`).code;

export interface Recording {
  name: string;
  note: string;
  build: NordsternRouterBuild;
  request: {chainId: number; src: string; dst: string; amount: string; recipient: string; slippageBps: number; query: string};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  answer: {status: number; body: Record<string, any>};
  chain: {head: number; routerCodeHash: string; executor: string; executorCodeHash: string; executorSize: number};
  simulated: {method: string; sender: string; out: string; gasUsed?: number};
}
/** Every recorded quote (fixtures/quotes), by file name. */
export const RECORDINGS: Recording[] = readdirSync(`${fixtures}quotes`).filter((f) => f.endsWith(".json")).sort().map((f) => ({name: f.slice(0, -5), ...json<Omit<Recording, "name">>(`quotes/${f}`)}));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const apiFixture = (name: string): {note: string; request: Record<string, string>; answer: {status: number; body?: Record<string, any>; text?: string}} => json(`api/${name}.json`);

export interface HeaderArgs {
  selector?: string;
  id?: number;
  executor?: string;
  amountIn: bigint;
  minAmountOut: bigint;
  skipped?: number;
  firstTokenReceiver?: string;
  recipient: string;
  tokenIn: string;
  tokenOut: string;
  /** The route program after the header, hex without 0x. */
  program?: string;
}
const raw = (a: string) => a.slice(2).toLowerCase();
const u = (n: bigint | number, bytes: number) => BigInt(n).toString(16).padStart(bytes * 2, "0");
/** `IceCreamSwap()` calldata with the packed header the router reads. */
export function packHeader(a: HeaderArgs): string {
  const executor = a.executor ?? EXECUTOR;
  return `${a.selector ?? NORDSTERN_SWAP_SELECTOR}${u(a.id ?? 0x5a85, 2)}${raw(executor)}${u(a.amountIn, 16)}${u(a.minAmountOut, 16)}${u(a.skipped ?? 7, 1)}${raw(a.firstTokenReceiver ?? executor)}${raw(a.recipient)}${raw(a.tokenIn)}${raw(a.tokenOut)}${a.program ?? "551a0e3d267bea87048f08cc94cc6035ad99221b460402f900dbfcb7db0305710301ff"}`;
}

type RouterCall = "ok" | "revert-min" | "revert-other" | "no-funds" | "odd-shape" | "down";
export interface Stub {
  /** The answer's `toAmount`. */
  out?: bigint;
  /** What the simulated swap pays (the router's return value); default: 100 units under `out`. */
  paid?: bigint;
  /** An API error instead of a quote: the status and the JSON body (`null`: no JSON body at all). */
  error?: {status: number; body?: unknown; retryAfter?: string};
  /** Rewrite the header the "API" packs (a compromised or buggy API). */
  tamperHeader?: (h: Required<Pick<HeaderArgs, "executor" | "firstTokenReceiver">> & HeaderArgs) => HeaderArgs;
  /** Rewrite the calldata as a whole. */
  tamperData?: (data: string) => string;
  /** Rewrite the answer's JSON. */
  tamperBody?: (b: Record<string, unknown>) => Record<string, unknown>;
  /** What eth_getCode answers at the router (default: the real code of the chain's build) and at any other address. */
  routerCodeAt?: string;
  executorCodeAt?: string;
  /** The router call by eth_call. */
  ethCall?: RouterCall;
  /** The wallet's input-token balance and allowance to the router (default 10^30 each), and its native balance. */
  balance?: bigint;
  allowance?: bigint;
  nativeBalance?: bigint;
  /** eth_simulateV1 (approval + swap in one block): the swap's outcome, an approval that fails, or no such method. */
  simulate?: "ok" | "revert-min" | "revert-other" | "approve-fails" | "unsupported" | "odd-shape" | "head-moved-once" | "head-moves";
  /** The head block's timestamp (eth_getBlockByNumber "latest"); default 1,796,820,000. `null`: the node names none. */
  headTime?: number | null;
  /** eth_getTransactionReceipt. */
  receipt?: unknown;
  calls?: {url: string; method: string; body?: Record<string, unknown>; headers: Record<string, string>}[];
}

const rpcResult = (result: unknown) => new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result}));
const rpcError = (error: unknown) => new Response(JSON.stringify({jsonrpc: "2.0", id: 1, error}));
const word = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}`;
export const revertData = (message: string): Hex => encodeErrorResult({abi: [{type: "error", name: "Error", inputs: [{type: "string", name: "message"}]}], errorName: "Error", args: [message]});

/** The JSON-RPC half, shared by `stub` and `replay`. `paid`: what the router's swap call returns. */
function rpc(o: Stub, url: string, body: {method: string; params: unknown[]}, paid: bigint): Response {
  const chainId = Number(new URL(url).pathname.slice(1));
  const chain = NORDSTERN_CHAINS[chainId]!;
  if (o.ethCall === "down") throw new TypeError("fetch failed");
  if (body.method === "eth_getCode") {
    const at = String(body.params[0]).toLowerCase();
    if (at === chain.router.toLowerCase()) return rpcResult(o.routerCodeAt ?? routerCode(chain.build));
    return rpcResult(o.executorCodeAt ?? "0x6080604052600080fd");
  }
  if (body.method === "eth_call") {
    const call = body.params[0] as {to?: string; data?: string};
    if ((call.to ?? "").toLowerCase() !== chain.router.toLowerCase()) {
      return rpcResult(word((call.data ?? "").startsWith("0xdd62ed3e") ? (o.allowance ?? 10n ** 30n) : (o.balance ?? 10n ** 30n)));
    }
    if (o.ethCall === "revert-min") return rpcError({code: 3, message: "execution reverted: Insufficient output", data: revertData("Insufficient output")});
    if (o.ethCall === "revert-other") return rpcError({code: 3, message: "execution reverted: pool locked", data: revertData("pool locked")});
    if (o.ethCall === "no-funds") return rpcError({code: -32000, message: "err: insufficient funds for gas * price + value: address 0x44 have 0 want 1 (supplied gas 50000000)"});
    if (o.ethCall === "odd-shape") return rpcResult("0x");
    return rpcResult(word(paid));
  }
  if (body.method === "eth_getBlockByNumber") return rpcResult(o.headTime === null ? {number: "0x10"} : {number: "0x10", timestamp: `0x${(o.headTime ?? 1_796_820_000).toString(16)}`});
  if (body.method === "eth_simulateV1") {
    if (o.simulate === "unsupported") return rpcError({code: -32601, message: "the method eth_simulateV1 does not exist/is not available"});
    // The head moved on between the two calls: the node refuses a block dated at or before its parent.
    if (o.simulate === "head-moves" || (o.simulate === "head-moved-once" && !o.calls?.slice(0, -1).some((c) => (c.body as {method?: string} | undefined)?.method === "eth_simulateV1"))) return rpcError({code: -38021, message: "block timestamps must be in order: 1796820001 <= 1796820001"});
    const calls = (body.params[0] as {blockStateCalls: [{calls: unknown[]}]}).blockStateCalls[0].calls;
    const revert = (msg: string) => ({status: "0x0", returnData: revertData(msg), error: {code: 3, message: "execution reverted"}});
    const swap = o.simulate === "revert-min" ? revert("Insufficient output") : o.simulate === "revert-other" ? revert("TRANSFER_FROM_FAILED") : {status: "0x1", returnData: o.simulate === "odd-shape" ? "0x" : word(paid)};
    return rpcResult([{calls: calls.map((_, i) => (i === calls.length - 1 ? swap : o.simulate === "approve-fails" ? {status: "0x0", returnData: "0x"} : {status: "0x1", returnData: word(1n)}))}]);
  }
  if (body.method === "eth_getBalance") return rpcResult(`0x${(o.nativeBalance ?? 10n ** 30n).toString(16)}`);
  if (body.method === "eth_getTransactionReceipt") return rpcResult(o.receipt === undefined ? null : o.receipt);
  return new Response("{}", {status: 404});
}

type Init = {method?: string; body?: string; headers?: Record<string, string>};
const note = (o: Stub, url: string, init: Init) => {
  const body = init.body ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
  o.calls?.push({url, method: init.method ?? "GET", ...(body ? {body} : {}), headers: init.headers ?? {}});
  return body;
};

export function stub(o: Stub = {}): typeof fetch {
  return vi.fn(async (url: string, init: Init = {}) => {
    const body = note(o, url, init);
    const out = o.out ?? OUT;
    if (!url.includes("/aggregator/")) return rpc(o, url, body as {method: string; params: unknown[]}, o.paid ?? out - 100n);
    if (o.error) return new Response(o.error.body === null ? "<html>404</html>" : JSON.stringify(o.error.body ?? {error: "error"}), {status: o.error.status, ...(o.error.retryAfter ? {headers: {"retry-after": o.error.retryAfter}} : {})});
    const at = new URL(url), q = at.searchParams;
    const chainId = Number(at.pathname.split("/").pop());
    const src = q.get("src")!, dst = q.get("dst")!, amount = BigInt(q.get("amount")!);
    const min = nordsternMinimum(out, Math.round(Number(q.get("slippage")) * 100));
    const native = src.toLowerCase() === NORDSTERN_NATIVE.toLowerCase();
    let header: HeaderArgs = {executor: EXECUTOR, firstTokenReceiver: EXECUTOR, amountIn: amount, minAmountOut: min, recipient: q.get("recipient")!, tokenIn: src, tokenOut: dst};
    if (o.tamperHeader) header = o.tamperHeader(header as never);
    const data = o.tamperData ? o.tamperData(packHeader(header)) : packHeader(header);
    let answer: Record<string, unknown> = {
      dst, fromAmount: amount.toString(), gasEstimate: "152829", minToAmount: min.toString(), simulationBlock: 68153738, src,
      swaps: [{amountIn: amount.toString(), amountOut: out.toString(), gasUnits: 152829, hops: 1, route: [{amountIn: amount.toString(), amountOut: out.toString(), direction: "0_1", pool: "0x551a0e3D267bEa87048F08Cc94cc6035Ad99221b", tokenIn: WETH, tokenOut: dst, type: "uniswap_v3"}]}],
      toAmount: out.toString(), tx: {data, to: NORDSTERN_CHAINS[chainId]?.router ?? ROUTER, value: native ? amount.toString() : "0"},
    };
    if (o.tamperBody) answer = o.tamperBody(answer);
    return new Response(JSON.stringify(answer));
  }) as unknown as typeof fetch;
}

/**
 * A recorded real answer, replayed: the API answers the recording whatever is asked (the test compares the query), the
 * RPC answers the chain's real router code and, for the swap, what the recorded simulation paid.
 */
export function replay(r: Recording, o: Stub = {}, queries: string[] = []): typeof fetch {
  return vi.fn(async (url: string, init: Init = {}) => {
    const body = note(o, url, init);
    if (!url.includes("/aggregator/")) return rpc(o, url, body as {method: string; params: unknown[]}, o.paid ?? BigInt(r.simulated.out));
    queries.push(new URL(url).search.slice(1));
    const answer = o.tamperBody ? o.tamperBody(structuredClone(r.answer.body)) : r.answer.body;
    return new Response(JSON.stringify(answer), {status: r.answer.status});
  }) as unknown as typeof fetch;
}

export const params = (over: Record<string, unknown> = {}) => ({
  sourceChain: "eip155:8453", sourceToken: "USDC", destChain: "eip155:8453", destToken: WETH,
  amountIn: "1000000000", destAddress: ME, refundAddress: ME, slippageBps: 50, ...over,
});
