// A stand-in 1inch API and RPC for the tests: `GET /swap/v6.1/{chain}/swap` prices the request and encodes the generic
// swap() the way the router expects it (an executor, the request's tokens / amount / receiver, the minimum at the
// requested slippage, flags 0). `tamper` rewrites what the "API" answers, for the hostile cases.
import {vi} from "vitest";
import {encodeAbiParameters, encodeFunctionData, encodePacked, getAddress, getCreate2Address, keccak256, toFunctionSelector, type Hex} from "viem";
import {ONEINCH_CHAINS, ONEINCH_DEX_BITS, ONEINCH_NATIVE, ONEINCH_RETURN_NOT_ENOUGH, ONEINCH_ROUTER_ABI, ONEINCH_ROUTER_V6, type OneInchPoolFactory} from "../src/router.js";

export const ZERO = "0x0000000000000000000000000000000000000000";
export const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const WETH = "0x4200000000000000000000000000000000000006";
export const ME = "0x4444444444444444444444444444444444444444";
export const ATTACKER = "0x000000000000000000000000000000000000bEEF";
export const EXECUTOR = "0x990636ecb3ff04d33d92e970d3d588bf5cdbc3e4";
export const KEY = "test-key";
export const CBBTC = "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf";

/** A pool as a factory deploys it: its CREATE2 address and what it answers to token0() / token1() / fee(). */
export interface TestPool {
  address: string;
  token0: string;
  token1: string;
  fee?: number;
}
const sorted = (a: string, b: string): [string, string] => (BigInt(a) < BigInt(b) ? [getAddress(a), getAddress(b)] : [getAddress(b), getAddress(a)]);
/** A genuine UniswapV3 pool of `factory` (Base's by default). */
export function v3Pool(a: string, b: string, fee: number, factory: OneInchPoolFactory = ONEINCH_CHAINS[8453]!.uniswapV3!): TestPool {
  const [token0, token1] = sorted(a, b);
  const salt = keccak256(encodeAbiParameters([{type: "address"}, {type: "address"}, {type: "uint24"}], [token0 as Hex, token1 as Hex, fee]));
  return {address: getCreate2Address({from: factory.factory as Hex, salt, bytecodeHash: factory.initCodeHash as Hex}), token0, token1, fee};
}
/** A genuine UniswapV2-style pair of `factory` (Base's Uniswap V2 by default). */
export function v2Pool(a: string, b: string, factory: OneInchPoolFactory = ONEINCH_CHAINS[8453]!.uniswapV2[0]!): TestPool {
  const [token0, token1] = sorted(a, b);
  return {address: getCreate2Address({from: factory.factory as Hex, salt: keccak256(encodePacked(["address", "address"], [token0 as Hex, token1 as Hex])), bytecodeHash: factory.initCodeHash as Hex}), token0, token1};
}
/** The packed dex word of a pool hop: the direction from `tokenIn`, the protocol, and extra bits. */
export function dex(pool: TestPool, tokenIn: string, o: {unwrap?: boolean; extra?: bigint} = {}): bigint {
  const protocol = pool.fee === undefined ? 0n : 1n;
  const zeroForOne = pool.token0.toLowerCase() === tokenIn.toLowerCase();
  return BigInt(pool.address) | (protocol << 253n) | (zeroForOne ? ONEINCH_DEX_BITS.zeroForOne : 0n) | (o.unwrap ? ONEINCH_DEX_BITS.unwrapWeth : 0n) | (o.extra ?? 0n);
}
/** Calldata of an unoswap entry point: its selector and its uint256 words. */
export function unoswapCall(name: string, words: readonly bigint[]): Hex {
  const selector = toFunctionSelector(`${name}(${words.map(() => "uint256").join(",")})`);
  return `${selector}${words.map((w) => w.toString(16).padStart(64, "0")).join("")}` as Hex;
}
export const RPC = {8453: ["https://rpc.test"]};

export interface SwapArgs {
  executor?: string;
  srcToken: string;
  dstToken: string;
  srcReceiver?: string;
  dstReceiver: string;
  amount: bigint;
  minReturnAmount: bigint;
  flags?: bigint;
  data?: Hex;
}

/** The router calldata for `a`, filled the way the API fills it. */
export function swapData(a: SwapArgs): Hex {
  return encodeFunctionData({abi: ONEINCH_ROUTER_ABI, functionName: "swap", args: [
    (a.executor ?? EXECUTOR) as Hex,
    {
      srcToken: a.srcToken as Hex,
      dstToken: a.dstToken as Hex,
      srcReceiver: (a.srcReceiver ?? EXECUTOR) as Hex,
      dstReceiver: a.dstReceiver as Hex,
      amount: a.amount,
      minReturnAmount: a.minReturnAmount,
      flags: a.flags ?? 0n,
    },
    a.data ?? "0xdeadbeef",
  ]});
}

/** The minimum a swap encodes at `bps` slippage (1inch's own rounding is not known to the unit; this is the plain floor). */
export const minimumAt = (out: bigint, bps: number): bigint => (out * BigInt(10_000 - bps)) / 10_000n;

export interface Stub {
  /** Contracts that answer token0() / token1() / fee() like pools (genuine or not). */
  pools?: readonly TestPool[];
  /** What /quote states as 1inch's fee (default 0.30 % of the amount in the input token); `null` leaves the fee out. */
  fee?: {amount?: string; token?: string; percent?: string} | null;
  /** HTTP status on /quote only. */
  quoteError?: number;
  /** The route's dstAmount. */
  out?: bigint;
  /** HTTP status and body text on /swap. */
  error?: {status: number; description?: string};
  /** Rewrite the swap arguments (a compromised or buggy API). */
  tamper?: (a: SwapArgs) => SwapArgs;
  /** Replace the calldata outright. */
  data?: (a: SwapArgs) => Hex;
  tamperBody?: (b: Record<string, unknown>) => Record<string, unknown>;
  redirected?: boolean;
  /** The tag the API appends after the ABI encoding (hex without 0x; "" for none). Default the live one. */
  tag?: string;
  ethCall?: "ok" | "revert-min" | "revert-other" | "down";
  /** The wallet's input-token balance and allowance to the router (default 10^30 each). */
  balance?: bigint;
  allowance?: bigint;
  /** eth_simulateV1 (approval + swap in one block): the swap's outcome, an approval that fails, or no such method. */
  simulate?: "ok" | "revert-min" | "revert-other" | "approve-fails" | "unsupported";
  calls?: {url: string; method: string; body?: Record<string, unknown>; headers: Record<string, string>; redirect?: string}[];
}

const minRevertData = (): Hex => `${ONEINCH_RETURN_NOT_ENOUGH}${encodeAbiParameters([{type: "uint256"}, {type: "uint256"}], [1n, 2n]).slice(2)}` as Hex;

export function stub(o: Stub = {}): typeof fetch {
  const fn = async (url: string, init: {method?: string; body?: string; headers?: Record<string, string>; redirect?: string} = {}) => {
    const body = init.body ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    o.calls?.push({url, method: init.method ?? "GET", ...(body ? {body} : {}), headers: init.headers ?? {}, ...(init.redirect ? {redirect: init.redirect} : {})});
    if (url.includes("/quote?")) {
      if (o.quoteError) return new Response(JSON.stringify({error: "Bad Request", description: "error", statusCode: o.quoteError}), {status: o.quoteError});
      if (o.error) return new Response(JSON.stringify({error: "Bad Request", description: o.error.description ?? "error", statusCode: o.error.status}), {status: o.error.status});
      const q = new URL(url).searchParams;
      const amount = BigInt(q.get("amount")!);
      const fee = o.fee === null ? {} : {feeAmount: o.fee?.amount ?? ((amount * 30n) / 10_000n).toString(), feeToken: o.fee?.token ?? q.get("src")!.toLowerCase(), feePercent: o.fee?.percent ?? "0.30"};
      return new Response(JSON.stringify({dstAmount: (o.out ?? 400_000_000_000_000_000n).toString(), ...fee}));
    }
    if (url.includes("/swap/v6.1/")) {
      if (o.error) return new Response(JSON.stringify({error: "Bad Request", description: o.error.description ?? "error", statusCode: o.error.status}), {status: o.error.status});
      const q = new URL(url).searchParams;
      const out = o.out ?? 400_000_000_000_000_000n;
      const bps = Math.round(Number(q.get("slippage")) * 100);
      const src = q.get("src")!, dst = q.get("dst")!;
      let args: SwapArgs = {srcToken: src, dstToken: dst, dstReceiver: q.get("receiver")!, amount: BigInt(q.get("amount")!), minReturnAmount: minimumAt(out, bps)};
      if (o.tamper) args = o.tamper(args);
      const native = src.toLowerCase() === ONEINCH_NATIVE.toLowerCase();
      let b: Record<string, unknown> = {
        dstAmount: out.toString(),
        // The live API appends a tag after the ABI encoding: 8 bytes since December 2026 (3f45db47798ae8bc, 2026-12-14),
        // 4 before (c6d1a0e9, 2026-12-02).
        tx: {from: q.get("from"), to: ONEINCH_ROUTER_V6, data: o.data ? o.data(args) : `${swapData(args)}${o.tag ?? "3f45db47798ae8bc"}`, value: native ? q.get("amount") : "0", gas: 210_000, gasPrice: "1000000000"},
        stateOverrides: null,
      };
      if (o.tamperBody) b = o.tamperBody(b);
      const res = new Response(JSON.stringify(b));
      if (o.redirected) Object.defineProperty(res, "redirected", {value: true});
      return res;
    }
    // JSON-RPC
    const rpc = body as {method: string};
    if (o.ethCall === "down") throw new TypeError("fetch failed");
    if (rpc.method === "eth_call") {
      const to = ((body as {params: [{to: string}]}).params[0].to ?? "").toLowerCase();
      const pool = o.pools?.find((p) => p.address.toLowerCase() === to);
      if (pool) {
        const sel = (body as {params: [{data: string}]}).params[0].data.slice(0, 10);
        const value = sel === "0x0dfe1681" ? BigInt(pool.token0) : sel === "0xd21220a7" ? BigInt(pool.token1) : sel === "0xddca3f43" && pool.fee !== undefined ? BigInt(pool.fee) : null;
        if (value === null) return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, error: {code: 3, message: "execution reverted"}}));
        return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: `0x${value.toString(16).padStart(64, "0")}`}));
      }
      if (to !== ONEINCH_ROUTER_V6.toLowerCase()) {
        const data = (body as {params: [{data: string}]}).params[0].data;
        const v = data.startsWith("0xdd62ed3e") ? (o.allowance ?? 10n ** 30n) : (o.balance ?? 10n ** 30n);
        return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: `0x${v.toString(16).padStart(64, "0")}`}));
      }
      if (o.ethCall === "revert-min") return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, error: {code: 3, message: "execution reverted", data: minRevertData()}}));
      if (o.ethCall === "revert-other") return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, error: {message: "execution reverted: pool locked"}}));
      return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: "0x"}));
    }
    if (rpc.method === "eth_simulateV1") {
      if (o.simulate === "unsupported") return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, error: {code: -32601, message: "the method eth_simulateV1 does not exist/is not available"}}));
      const calls = (body as {params: [{blockStateCalls: [{calls: unknown[]}]}]}).params[0].blockStateCalls[0].calls;
      const swap = o.simulate === "revert-min" ? {status: "0x0", returnData: minRevertData(), error: {code: 3, message: "execution reverted"}}
        : o.simulate === "revert-other" ? {status: "0x0", returnData: "0x", error: {code: 3, message: "execution reverted: TRANSFER_FROM_FAILED"}}
          : {status: "0x1", returnData: "0x"};
      const out = calls.map((_, i) => (i === calls.length - 1 ? swap : o.simulate === "approve-fails" ? {status: "0x0", returnData: "0x"} : {status: "0x1", returnData: `0x${"1".padStart(64, "0")}`}));
      return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: [{calls: out}]}));
    }
    if (rpc.method === "eth_getBalance") return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: `0x${(10n ** 30n).toString(16)}`}));
    if (rpc.method === "eth_getTransactionReceipt") return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: {status: "0x1"}}));
    return new Response("{}", {status: 404});
  };
  return vi.fn(fn) as unknown as typeof fetch;
}

export const params = (over: Record<string, unknown> = {}) => ({
  sourceChain: "eip155:8453", sourceToken: "USDC", destChain: "eip155:8453", destToken: WETH,
  amountIn: "1000000000", destAddress: ME, refundAddress: ME, slippageBps: 50, ...over,
});
