import {describe, expect, it} from "vitest";
import {decodeFunctionData, encodeFunctionData, type Abi, type Hex} from "viem";
import {refusalOf} from "@anywalletkit/protocol-swap2-core/errors";
import {slippageFloor} from "@anywalletkit/protocol-swap2-core/validate";
import {VELORA_ABI, VELORA_ANON_PARTNER, VELORA_AUGUSTUS_V6_2, VELORA_CHAINS, VELORA_NATIVE, checkVeloraTransaction, veloraNetOut, type ExpectedVeloraSwap} from "../src/router.js";
// Live answers of GET /prices (version 6.2, swapExactAmountIn only) and POST /transactions for sender 0x4444…4444 at
// 0.5 % slippage, 2026-12-14: the transaction and the amounts only. Recorder: scripts/record-fixtures.mjs.
import swaps from "./fixtures/swaps.json" with {type: "json"};
// The same pairs paid to 0x5555…5555, market makers excluded, 2026-12-30.
import receiverSwaps from "./fixtures/swaps-receiver.json" with {type: "json"};

const ZERO = "0x0000000000000000000000000000000000000000";
const W = "0x4444444444444444444444444444444444444444";
// Untyped on purpose: the ABI's inferred argument types slow the type checker.
const ABI = VELORA_ABI as Abi;
type Fixture = (typeof swaps)[number];
const tok = (t: string) => (t.toLowerCase() === VELORA_NATIVE.toLowerCase() ? ZERO : t);
const floorOf = (f: Fixture) => slippageFloor(veloraNetOut(BigInt(f.destAmount), 1), 50);
const expectOf = (f: Fixture, over: Partial<ExpectedVeloraSwap> = {}): ExpectedVeloraSwap => ({
  chainId: f.chainId, tokenIn: tok(f.srcToken), tokenOut: tok(f.destToken), amountIn: BigInt(f.amount), sender: W, receiver: W,
  minAmountOut: floorOf(f), quotedAmountOut: BigInt(f.destAmount), ...over,
});
const txOf = (f: Fixture, over: Partial<{to: string; data: string; value: bigint}> = {}) => ({to: f.tx.to, data: f.tx.data, value: BigInt(f.tx.value), ...over});

function refuses(fn: () => unknown, text: RegExp) {
  let err: unknown;
  try { fn(); } catch (e) { err = e; }
  expect(err, `expected a refusal matching ${text}`).toBeInstanceOf(Error);
  expect((err as Error).message).toMatch(text);
  expect(refusalOf(err)).toBeTruthy();
}

/** The fixture's calldata with its arguments changed, the tail kept. */
function reencode(f: Fixture, edit: (a: unknown[]) => unknown[]): string {
  const {args} = decodeFunctionData({abi: ABI, data: f.tx.data as Hex});
  const canon = encodeFunctionData({abi: ABI, functionName: "swapExactAmountIn", args});
  return encodeFunctionData({abi: ABI, functionName: "swapExactAmountIn", args: edit([...(args as unknown[])])}) + f.tx.data.slice(canon.length);
}
const withSwapData = (f: Fixture, over: Record<string, unknown>) => reencode(f, (a) => [a[0], {...(a[1] as object), ...over}, a[2], a[3], a[4]]);
const withFee = (f: Fixture, partnerAndFee: bigint) => reencode(f, (a) => [a[0], a[1], partnerAndFee, a[3], a[4]]);
const ANON = BigInt(VELORA_ANON_PARTNER) << 96n;
const CAP = 1n << 92n;

describe("Velora Augustus v6.2 calldata (live answers)", () => {
  it("covers the five chains", () => expect(new Set(swaps.map((f) => f.chainId))).toEqual(new Set([1, 56, 137, 8453, 42161])));
  for (const f of swaps) {
    it(`${f.chainId} ${f.srcToken.slice(0, 8)} → ${f.destToken.slice(0, 8)}: accepted, Velora's 1 bp fee held to the minimum`, () => {
      const d = checkVeloraTransaction(txOf(f), expectOf(f));
      expect(f.tx.to.toLowerCase()).toBe(VELORA_AUGUSTUS_V6_2.toLowerCase());
      expect(d.feeModel).toBe("anon-fee");
      expect(d.feeBps).toBe(1);
      expect(d.quotedAmount).toBe(BigInt(f.destAmount));
      expect(d.receiver.toLowerCase()).toBe(W);
      expect(d.paidAtLeast >= floorOf(f)).toBe(true);
      if (f.chainId === 8453) expect(d.attribution).toMatch(/^bc_/);
    });
  }
});

describe("Velora calldata (live answers to another recipient)", () => {
  it("covers the five chains", () => expect(new Set(receiverSwaps.map((f) => f.chainId))).toEqual(new Set([1, 56, 137, 8453, 42161])));
  for (const f of receiverSwaps) {
    it(`${f.chainId} ${f.srcToken.slice(0, 8)} → ${f.destToken.slice(0, 8)}: pays the recipient asked for, and nobody else is accepted`, () => {
      expect(checkVeloraTransaction(txOf(f), expectOf(f, {receiver: f.receiver})).receiver.toLowerCase()).toBe(f.receiver);
      refuses(() => checkVeloraTransaction(txOf(f), expectOf(f)), /pays/);
    });
  }
});

describe("VELORA_CHAINS", () => {
  it("is frozen, entries included", () => {
    expect(() => { (VELORA_CHAINS as Record<number, unknown>)[8453] = {}; }).toThrow(TypeError);
    for (const c of Object.values(VELORA_CHAINS)) expect(() => { (c as {codeHash: string}).codeHash = "0x"; }).toThrow(TypeError);
  });
});

describe("Velora calldata refuses", () => {
  const f = swaps.find((x) => x.chainId === 8453 && x.srcToken.startsWith("0x833589"))!;
  const nat = swaps.find((x) => x.srcToken.toLowerCase() === VELORA_NATIVE.toLowerCase())!;

  it("another contract", () => refuses(() => checkVeloraTransaction(txOf(f, {to: "0xDEF1C0ded9bec7F1a1670819833240f027b25EfF"}), expectOf(f)), /not Augustus/));
  it("another receiver", () => refuses(() => checkVeloraTransaction(txOf(f), expectOf(f, {receiver: "0x5555555555555555555555555555555555555555"})), /pays/));
  it("a beneficiary that is not the recipient", () => refuses(() => checkVeloraTransaction(txOf(f, {data: withSwapData(f, {beneficiary: "0x5555555555555555555555555555555555555555"})}), expectOf(f)), /pays 0x5555/));
  it("another amount", () => refuses(() => checkVeloraTransaction(txOf(f, {data: withSwapData(f, {fromAmount: BigInt(f.amount) + 1n})}), expectOf(f)), /sells/));
  it("another output token", () => refuses(() => checkVeloraTransaction(txOf(f), expectOf(f, {tokenOut: "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb"})), /buys/));
  it("a minimum under the floor", () => refuses(() => checkVeloraTransaction(txOf(f), expectOf(f, {minAmountOut: BigInt(f.destAmount)})), /minimum/));
  it("a quote under the one shown (the surplus would take part of it)", () => refuses(() => checkVeloraTransaction(txOf(f), expectOf(f, {quotedAmountOut: BigInt(f.destAmount) + 1n})), /quote/));
  it("native coin sent with a token sale", () => refuses(() => checkVeloraTransaction(txOf(f, {value: 1n}), expectOf(f)), /native coin/));
  it("a native sale with another value", () => refuses(() => checkVeloraTransaction(txOf(nat, {value: BigInt(nat.amount) - 1n}), expectOf(nat)), /native coin/));
  it("a permit", () => refuses(() => checkVeloraTransaction(txOf(f, {data: reencode(f, (a) => [a[0], a[1], a[2], "0x1234", a[4]])}), expectOf(f)), /permit/));
  it("a fee above the cap", () => refuses(() => checkVeloraTransaction(txOf(f, {data: withFee(f, ANON | CAP | 50n)}), expectOf(f)), /50 bp fee/));
  it("a fee to another partner", () => refuses(() => checkVeloraTransaction(txOf(f, {data: withFee(f, (0x5555n << 96n) | 1n)}), expectOf(f)), /partner fee/));
  it("the take-surplus flag", () => refuses(() => checkVeloraTransaction(txOf(f, {data: withFee(f, ANON | (1n << 95n) | 1n)}), expectOf(f)), /surplus/));
  it("the referral flag", () => refuses(() => checkVeloraTransaction(txOf(f, {data: withFee(f, ANON | (1n << 94n) | 1n)}), expectOf(f)), /referral/));
  it("no partner and an uncapped surplus", () => refuses(() => checkVeloraTransaction(txOf(f, {data: withFee(f, 0n)}), expectOf(f)), /without its cap/));
  it("unknown bits in the fee field", () => refuses(() => checkVeloraTransaction(txOf(f, {data: withFee(f, ANON | (1n << 60n) | 1n)}), expectOf(f)), /unknown bits/));
  it("unknown bytes after the arguments", () => refuses(() => checkVeloraTransaction(txOf(f, {data: f.tx.data + "00"}), expectOf(f)), /unknown bytes/));
  it("a refused entry point by name", () => refuses(() => checkVeloraTransaction(txOf(f, {data: "0x876a02f6" + "00".repeat(64)}), expectOf(f)), /swapExactAmountInOnUniswapV3/));
  it("the RFQ entry point by name", () => refuses(() => checkVeloraTransaction(txOf(f, {data: "0xda35bb0d" + "00".repeat(64)}), expectOf(f)), /swapOnAugustusRFQTryBatchFill/));

  it("accepts no partner with the capped surplus (a partner named with no fee): paid at least the minimum less 1 wei", () => {
    const d = checkVeloraTransaction(txOf(f, {data: withFee(f, CAP)}), expectOf(f, {minAmountOut: slippageFloor(BigInt(f.destAmount), 50)}));
    expect(d.feeModel).toBe("capped-surplus");
    expect(d.feeBps).toBe(0);
    expect(d.paidAtLeast).toBe(d.toAmount - 1n);
  });
});
