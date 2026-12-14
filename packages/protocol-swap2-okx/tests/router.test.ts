import {describe, expect, it} from "vitest";
import {decodeFunctionData, encodeFunctionData, type Abi, type Hex} from "viem";
import {refusalOf} from "@anywalletkit/protocol-swap2-core/errors";
import {OKX_CHAINS, OKX_NATIVE, OKX_ROUTER_ABI, OKX_TRIM_RECEIVER, checkOkxTransaction, type ExpectedOkxSwap} from "../src/router.js";
// Live answers of GET /api/v6/dex/aggregator/swap (disableRFQ=true, 0.5 % slippage, sender 0x4444…4444), 2026-12-14:
// the transaction and the amounts only. Recorder: scripts/record-fixtures.mjs.
import swaps from "./fixtures/swaps.json" with {type: "json"};

const ZERO = "0x0000000000000000000000000000000000000000";
// Untyped on purpose: the ABI's inferred argument types make the type checker crawl.
const ABI = OKX_ROUTER_ABI as Abi;
const W = "0x4444444444444444444444444444444444444444";
type Fixture = (typeof swaps)[number];
const tok = (t: string) => (t.toLowerCase() === OKX_NATIVE.toLowerCase() ? ZERO : t);
const expectOf = (f: Fixture, over: Partial<ExpectedOkxSwap> = {}): ExpectedOkxSwap => ({
  chainId: f.chainId, tokenIn: tok(f.fromToken), tokenOut: tok(f.toToken), amountIn: BigInt(f.amount), sender: W, receiver: W,
  minAmountOut: (BigInt(f.toTokenAmount) * 9950n) / 10_000n - 1n, quotedAmountOut: BigInt(f.toTokenAmount), now: f.recordedAt, ...over,
});
const txOf = (f: Fixture, over: Partial<{to: string; data: string; value: bigint}> = {}) => ({to: f.tx.to, data: f.tx.data, value: BigInt(f.tx.value), ...over});
const accepted = swaps.filter((f) => !f.tx.data.startsWith("0x0d5f0e3b"));
const v3 = swaps.filter((f) => f.tx.data.startsWith("0x0d5f0e3b"));

function refuses(fn: () => unknown, text: RegExp) {
  let err: unknown;
  try { fn(); } catch (e) { err = e; }
  expect(err, `expected a refusal matching ${text}`).toBeInstanceOf(Error);
  expect((err as Error).message).toMatch(text);
  expect(refusalOf(err)).toBeTruthy();
}

/** The fixture's calldata with its arguments changed and its tail kept (or replaced). */
function reencode(f: Fixture, edit: (fn: string, args: unknown[]) => unknown[], tail?: string): string {
  const {functionName, args} = decodeFunctionData({abi: ABI, data: f.tx.data as Hex});
  const canon = encodeFunctionData({abi: ABI, functionName, args} as never);
  const keep = f.tx.data.slice(canon.length);
  const next = encodeFunctionData({abi: ABI, functionName, args: edit(functionName, [...(args as unknown[])])} as never);
  return next + (tail ?? keep);
}
const tailOf = (f: Fixture) => {
  const {functionName, args} = decodeFunctionData({abi: ABI, data: f.tx.data as Hex});
  return f.tx.data.slice(encodeFunctionData({abi: ABI, functionName, args} as never).length);
};
const word = (v: bigint) => v.toString(16).padStart(64, "0");

describe("OKX router calldata (live answers)", () => {
  it("covers the five chains", () => expect(new Set(swaps.map((f) => f.chainId))).toEqual(new Set([1, 56, 137, 8453, 42161])));
  for (const f of accepted) {
    it(`${f.chainId} ${f.fromToken.slice(0, 8)} → ${f.toToken.slice(0, 8)}: accepted, with OKX's trim held to the quote`, () => {
      const d = checkOkxTransaction(txOf(f), expectOf(f));
      expect(d.amount).toBe(BigInt(f.amount));
      expect(d.receiver.toLowerCase()).toBe(W);
      expect(f.tx.to.toLowerCase()).toBe(OKX_CHAINS[f.chainId]!.router.toLowerCase());
      expect(d.trim?.receiver.toLowerCase()).toBe(OKX_TRIM_RECEIVER);
      expect(d.trim!.rate).toBe(100n);
      expect(d.trim!.expectAmountOut).toBe(BigInt(f.toTokenAmount));
    });
  }
  for (const f of v3) {
    it(`${f.chainId} ${f.fromToken.slice(0, 8)} → ${f.toToken.slice(0, 8)}: uniswapV3SwapTo is refused (it names pools, not the output)`, () => {
      refuses(() => checkOkxTransaction(txOf(f), expectOf(f)), /uniswapV3SwapTo/);
    });
  }
});

describe("OKX router calldata refuses", () => {
  const f = accepted.find((x) => x.chainId === 8453 && x.fromToken.startsWith("0x833589"))!;
  const nat = accepted.find((x) => x.fromToken.toLowerCase() === OKX_NATIVE.toLowerCase())!;
  const tail = tailOf(f);
  const [first, last] = [BigInt(`0x${tail.slice(0, 64)}`), BigInt(`0x${tail.slice(64)}`)];
  const UINT160 = (1n << 160n) - 1n;

  it("another router", () => refuses(() => checkOkxTransaction(txOf(f, {to: OKX_CHAINS[1]!.router}), expectOf(f)), /not the OKX router/));
  it("another receiver", () => refuses(() => checkOkxTransaction(txOf(f), expectOf(f, {receiver: "0x5555555555555555555555555555555555555555"})), /pays/));
  it("another input amount", () => refuses(() => checkOkxTransaction(txOf(f), expectOf(f, {amountIn: BigInt(f.amount) + 1n})), /sells/));
  it("another output token", () => refuses(() => checkOkxTransaction(txOf(f), expectOf(f, {tokenOut: "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb"})), /buys/));
  it("a minimum under the floor", () => refuses(() => checkOkxTransaction(txOf(f), expectOf(f, {minAmountOut: BigInt(f.toTokenAmount)})), /minimum/));
  it("a passed deadline", () => refuses(() => checkOkxTransaction(txOf(f), expectOf(f, {now: f.recordedAt + 30 * 86_400})), /deadline/));
  it("a deadline too far ahead", () => refuses(() => checkOkxTransaction(txOf(f), expectOf(f, {maxDeadlineSeconds: 60})), /too far/));
  it("native coin sent with a token sale", () => refuses(() => checkOkxTransaction(txOf(f, {value: 1n}), expectOf(f)), /native coin/));
  it("a native sale with another value", () => refuses(() => checkOkxTransaction(txOf(nat, {value: BigInt(nat.amount) - 1n}), expectOf(nat)), /native coin/));
  it("a trim to another address", () => refuses(() => checkOkxTransaction(txOf(f, {data: f.tx.data.slice(0, -40) + "5".repeat(40)}), expectOf(f)), /not OKX's fee address/));
  it("a trim above 10 %", () => {
    const bumped = (last & ~(0xffffffffffffn << 160n)) | (101n << 160n);
    refuses(() => checkOkxTransaction(txOf(f, {data: f.tx.data.slice(0, -128) + word(first) + word(bumped)}), expectOf(f)), /above 100‰/);
  });
  it("a trim that keeps part of the quote", () => {
    const lower = (first & ~UINT160) | (BigInt(f.toTokenAmount) - 1n);
    refuses(() => checkOkxTransaction(txOf(f, {data: f.tx.data.slice(0, -128) + word(lower) + word(last)}), expectOf(f)), /keeps part of the quoted output/);
  });
  it("a referrer commission after the arguments", () => {
    const commission = (0x3ca20afc2aaan << 208n) | (1_000_000n << 160n) | 0x5555n;
    refuses(() => checkOkxTransaction(txOf(f, {data: f.tx.data.slice(0, -128) + word(0n) + word(commission)}), expectOf(f)), /commission/);
  });
  it("extra bytes after the trim", () => refuses(() => checkOkxTransaction(txOf(f, {data: f.tx.data + "00".repeat(32)}), expectOf(f)), /after its arguments/));
  it("a route that pulls the input through Permit2", () => {
    const data = reencode(f, (_fn, a) => {
      const paths = (a[2] as {fromToken: bigint}[]).map((p, i) => (i === 0 ? {...p, fromToken: p.fromToken | (0x06n << 248n)} : p));
      return [a[0], a[1], paths];
    });
    refuses(() => checkOkxTransaction(txOf(f, {data}), expectOf(f)), /plain approval/);
  });
  it("another sale amount inside the calldata", () => {
    const data = reencode(f, (_fn, a) => [a[0], {...(a[1] as object), fromTokenAmount: BigInt(f.amount) * 2n}, a[2]]);
    refuses(() => checkOkxTransaction(txOf(f, {data}), expectOf(f)), /sells/);
  });
  it("a refused entry point by name", () => refuses(() => checkOkxTransaction(txOf(f, {data: "0x0d5f0e3b" + "00".repeat(128)}), expectOf(f)), /uniswapV3SwapTo/));
  it("an unknown selector", () => refuses(() => checkOkxTransaction(txOf(f, {data: "0xdeadbeef" + "00".repeat(64)}), expectOf(f)), /not an OKX router swap call/));
});
