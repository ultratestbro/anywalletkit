// checkNordsternTransaction: one refused vector per check, each by its code and its engine reason, before any approval.
// The header is packed by hand here (tests/helpers.ts); tests/recordings.test.ts runs the same checks on real answers.
import {describe, expect, it} from "vitest";
import {refusalOf} from "@anywalletkit/protocol-swap2-core/errors";
import type {Quote} from "@anywalletkit/protocol-swap2-core/types";
import {NORDSTERN_CHAINS, NORDSTERN_NATIVE} from "../src/pins.js";
import {NORDSTERN_HEADER_BYTES, NORDSTERN_MAX_CALLDATA_BYTES, NordsternRefusal, checkNordsternTransaction, decodeNordsternHeader, nordsternExactAllowanceOnly, nordsternMinimum, nordsternPins, nordsternSlippageParam, nordsternVerifyQuote, type ExpectedNordsternSwap} from "../src/router.js";
import {ATTACKER, EXECUTOR, ME, ROUTER, USDC, WETH, ZERO, packHeader, params, type HeaderArgs} from "./helpers.js";

const IN = 1_000_000_000n, OUT = 400_000_000_000_000_000n, MIN = nordsternMinimum(OUT, 50);
const expected: ExpectedNordsternSwap = {chainId: 8453, tokenIn: USDC, tokenOut: WETH, amountIn: IN, recipient: ME, slippageMinimum: MIN, minToAmount: MIN};
const good: HeaderArgs = {amountIn: IN, minAmountOut: MIN, recipient: ME, tokenIn: USDC, tokenOut: WETH};
const tx = (a: Partial<HeaderArgs> = {}, over: {to?: string; value?: bigint; data?: string} = {}) => ({to: ROUTER, value: 0n, data: packHeader({...good, ...a}), ...over});
const nativeIn = {...expected, tokenIn: ZERO};
const nativeTx = (a: Partial<HeaderArgs> = {}, over: {to?: string; value?: bigint; data?: string} = {}) => tx({tokenIn: NORDSTERN_NATIVE, ...a}, {value: IN, ...over});
const refused = (t: ReturnType<typeof tx>, exp: ExpectedNordsternSwap = expected) => {
  try {
    checkNordsternTransaction(t, exp);
  } catch (e) {
    return {code: e instanceof NordsternRefusal ? e.code : "not a NordsternRefusal", reason: refusalOf(e)?.reason, message: (e as Error).message};
  }
  return null;
};

describe("decodeNordsternHeader", () => {
  it("reads every field at the router's offsets", () => {
    const h = decodeNordsternHeader(packHeader({...good, id: 0xbeef, skipped: 0x26, firstTokenReceiver: ATTACKER, program: "aabb"}));
    expect(h).toEqual({id: 0xbeef, executor: EXECUTOR, amountIn: IN, minAmountOut: MIN, skipped: 0x26, firstTokenReceiver: ATTACKER, recipient: ME, tokenIn: USDC, tokenOut: WETH, programBytes: 2});
  });
  it("takes a header with no program after it, and nothing shorter", () => {
    const bare = packHeader({...good, program: ""});
    expect((bare.length - 2) / 2).toBe(NORDSTERN_HEADER_BYTES);
    expect(decodeNordsternHeader(bare).programBytes).toBe(0);
    expect(() => decodeNordsternHeader(bare.slice(0, -2))).toThrow(/shorter than the router's 139-byte header \[calldata-length\]/);
  });
});

describe("checkNordsternTransaction", () => {
  it("accepts the swap the API encodes: token in (value 0) and native in (value = the input)", () => {
    expect(checkNordsternTransaction(tx(), expected)).toMatchObject({amountIn: IN, minAmountOut: MIN, recipient: ME, executor: EXECUTOR});
    expect(refused(nativeTx(), nativeIn)).toBeNull();
    // Native out: the sentinel in the header for the zero address of the request.
    expect(refused(tx({tokenOut: NORDSTERN_NATIVE}), {...expected, tokenOut: ZERO})).toBeNull();
  });

  it("router: refuses another target, and the same address pinned on another chain", () => {
    expect(refused(tx({}, {to: ATTACKER}))).toMatchObject({code: "router-mismatch", reason: "vault_mismatch"});
    // Robinhood's router is Optimism's executor: an address is a router only on its own chain.
    expect(refused(tx({}, {to: NORDSTERN_CHAINS[4663]!.router}))).toMatchObject({code: "router-mismatch"});
    expect(refused(tx({}, {to: "not an address"}))?.message).toMatch(/something that is not an address/);
  });

  it("selector: refuses any other selector — the router's fallback would keep a native input", () => {
    const body = tx().data.slice(10);
    expect(refused(tx({}, {data: `0xdeadbeef${body}`}))).toMatchObject({code: "selector", reason: "policy_refused"});
    expect(refused(nativeTx({}, {data: `0x00000000${nativeTx().data.slice(10)}`}), nativeIn)).toMatchObject({code: "selector"});
  });

  it("length: refuses calldata shorter than the header, longer than any route, and anything that is not hex", () => {
    expect(refused(tx({}, {data: tx().data.slice(0, 2 + 138 * 2)}))).toMatchObject({code: "calldata-length", reason: "policy_refused"});
    expect(refused(tx({}, {data: "0x3f0bde25"}))).toMatchObject({code: "calldata-length"});
    expect(refused(tx({program: "ab".repeat(NORDSTERN_MAX_CALLDATA_BYTES)}))).toMatchObject({code: "calldata-length"});
    expect(refused(tx({program: "ab".repeat(NORDSTERN_MAX_CALLDATA_BYTES - NORDSTERN_HEADER_BYTES)}))).toBeNull();
    for (const data of ["", "0x3f0bde2", `${tx().data}0`, `0x${"zz".repeat(200)}`, tx().data.slice(2)]) expect(refused(tx({}, {data})), data.slice(0, 12)).toMatchObject({code: "calldata-malformed", reason: "policy_refused"});
    expect(refused(tx({}, {data: undefined as never}))).toMatchObject({code: "calldata-malformed"});
  });

  it("amountIn: refuses another amount than the request's", () => {
    expect(refused(tx({amountIn: IN + 1n}))).toMatchObject({code: "amount-in", reason: "price_check_failed"});
    expect(refused(tx({amountIn: IN - 1n}))).toMatchObject({code: "amount-in"});
  });

  it("tokens: refuses another input or output token", () => {
    expect(refused(tx({tokenIn: WETH}))).toMatchObject({code: "token-in", reason: "policy_refused"});
    expect(refused(tx({tokenIn: NORDSTERN_NATIVE}))).toMatchObject({code: "token-in"});
    expect(refused(tx({tokenOut: USDC}))).toMatchObject({code: "token-out", reason: "policy_refused"});
    expect(refused(tx({tokenOut: NORDSTERN_NATIVE}))).toMatchObject({code: "token-out"});
  });

  it("recipient: refuses another recipient, none, the router and the executor", () => {
    expect(refused(tx({recipient: ATTACKER}))).toMatchObject({code: "recipient", reason: "recipient_mismatch"});
    expect(refused(tx({recipient: ZERO}))).toMatchObject({code: "recipient"});
    expect(refused(tx({recipient: ZERO}), {...expected, recipient: ZERO})).toMatchObject({code: "recipient-zero", reason: "recipient_mismatch"});
    expect(refused(tx(), {...expected, recipient: "nobody"})).toMatchObject({code: "recipient-zero"});
    expect(refused(tx({recipient: ROUTER}), {...expected, recipient: ROUTER})).toMatchObject({code: "recipient-is-router", reason: "recipient_mismatch"});
    expect(refused(tx({recipient: EXECUTOR}), {...expected, recipient: EXECUTOR})).toMatchObject({code: "recipient-is-executor", reason: "recipient_mismatch"});
    // Whatever executor the calldata names: paying it is refused.
    expect(refused(tx({executor: ME}))).toMatchObject({code: "recipient-is-executor"});
  });

  it("executor: refuses the router itself, a token of the swap and no address — never pinned, never one of the parties", () => {
    for (const executor of [ROUTER, USDC, WETH, ZERO]) expect(refused(tx({executor})), executor).toMatchObject({code: "executor-alias", reason: "policy_refused"});
    expect(refused(nativeTx({executor: NORDSTERN_NATIVE}), nativeIn)).toMatchObject({code: "executor-alias"});
    // Any other contract passes this check: the module does not pin the executor (its code is read on-chain, see provider.test.ts).
    expect(refused(tx({executor: ATTACKER}))).toBeNull();
    // The first receiver may be the executor or a pool; for a token input it is not held to anything.
    expect(refused(tx({firstTokenReceiver: ATTACKER}))).toBeNull();
  });

  it("minimum: refuses zero, more slippage than requested, under the caller's floor, and another minimum than the answer states", () => {
    expect(refused(tx({minAmountOut: 0n}), {...expected, slippageMinimum: 0n, minToAmount: 0n})).toMatchObject({code: "minimum-zero", reason: "price_check_failed"});
    expect(refused(tx({minAmountOut: MIN - 1n}), {...expected, minToAmount: MIN - 1n})).toMatchObject({code: "minimum-slippage", reason: "price_check_failed"});
    expect(refused(tx(), {...expected, floor: MIN + 1n})).toMatchObject({code: "minimum-floor", reason: "price_check_failed"});
    expect(refused(tx(), {...expected, floor: MIN})).toBeNull();
    expect(refused(tx({minAmountOut: MIN + 1n}))).toMatchObject({code: "minimum-mismatch", reason: "price_check_failed"});
    expect(refused(tx(), {...expected, minToAmount: MIN + 5n})).toMatchObject({code: "minimum-mismatch"});
  });

  it("value: native input must send exactly the input, a token input nothing", () => {
    expect(refused(nativeTx({}, {value: IN - 1n}), nativeIn)).toMatchObject({code: "native-value", reason: "price_check_failed"});
    expect(refused(nativeTx({}, {value: IN + 1n}), nativeIn)).toMatchObject({code: "native-value"});
    expect(refused(nativeTx({}, {value: 0n}), nativeIn)).toMatchObject({code: "native-value"});
    expect(refused(tx({}, {value: 1n}))).toMatchObject({code: "token-value", reason: "price_check_failed"});
  });

  it("native input: the first receiver must be the executor (the router reverts otherwise)", () => {
    expect(refused(nativeTx({firstTokenReceiver: ATTACKER}), nativeIn)).toMatchObject({code: "native-receiver", reason: "policy_refused"});
  });

  it("the request: an unpinned chain, the same token both ways, a non-address token, a bad amount, the native coin where the catalog has none (Celo)", () => {
    expect(refused(tx(), {...expected, chainId: 324})).toMatchObject({code: "chain-unpinned", reason: "unsupported_pair"});
    expect(refused(tx(), {...expected, chainId: "constructor" as never})).toMatchObject({code: "chain-unpinned"});
    expect(refused(tx({tokenOut: USDC}), {...expected, tokenOut: USDC})).toMatchObject({code: "same-token", reason: "unsupported_pair"});
    expect(refused(nativeTx({tokenOut: NORDSTERN_NATIVE}), {...nativeIn, tokenOut: NORDSTERN_NATIVE})).toMatchObject({code: "same-token"});
    expect(refused(tx(), {...expected, tokenOut: "WETH"})).toMatchObject({code: "request-invalid"});
    expect(refused(tx({amountIn: 0n}), {...expected, amountIn: 0n})).toMatchObject({code: "request-invalid"});
    expect(refused(tx(), {...expected, amountIn: 1n << 128n})).toMatchObject({code: "amount-too-large", reason: "amount_too_large"});
    const celo = {...nativeIn, chainId: 42220};
    expect(refused(nativeTx({}, {to: NORDSTERN_CHAINS[42220]!.router}), celo)).toMatchObject({code: "native-unsupported", reason: "unsupported_pair"});
  });
});

describe("nordsternMinimum and nordsternSlippageParam", () => {
  it("is ceil(toAmount × (10000 − bps) / 10000), as the live API answered (2026-12-09, Base ETH → USDC)", () => {
    expect(nordsternMinimum(14_696_355n, 50)).toBe(14_622_874n);
    expect(nordsternMinimum(14_696_498n, 37)).toBe(14_642_121n);
    expect(nordsternMinimum(14_698_139n, 1)).toBe(14_696_670n);
    expect(nordsternMinimum(14_698_218n, 1234)).toBe(12_884_458n);
    expect(nordsternMinimum(14_697_690n, 0)).toBe(14_697_690n);
    expect(nordsternMinimum(1n, 50)).toBe(1n);
  });
  it("never sits under the engine's own slippage floor", () => {
    for (const out of [1n, 7n, 1666n, 10n ** 6n, 10n ** 24n]) for (const bps of [0, 1, 50, 100, 4999]) expect(nordsternMinimum(out, bps)).toBeGreaterThanOrEqual((out * BigInt(10_000 - bps - 1)) / 10_000n);
  });
  it("names the slippage to the API as a percentage, without floats", () => {
    expect([0, 1, 37, 50, 100, 1234, 5000].map(nordsternSlippageParam)).toEqual(["0.00", "0.01", "0.37", "0.50", "1.00", "12.34", "50.00"]);
  });
});

describe("nordsternVerifyQuote", () => {
  const dryQuote = (over: Partial<Quote> = {}): Quote => ({provider: "nordstern", intentId: "nordstern:8453:00000000000000aa", depositAddress: "", depositMemo: null, sourceAmount: IN.toString(), destAmount: OUT.toString(), minDestAmount: MIN.toString(), feeUsd: 0, etaSeconds: 15, reliability: 0.95, validUntilMs: Date.now() + 30_000, ...over});
  const execQuote = (a: Partial<HeaderArgs> = {}, over: Partial<Quote> = {}) => dryQuote({txRequest: {to: ROUTER, data: packHeader({...good, ...a}), value: "0", chainId: 8453, approvalAddress: ROUTER}, ...over});
  const why = (text: string | null) => ({text, reason: text ? nordsternPins.reasonOf?.(text)?.reason : undefined});

  it("passes a dry quote without a transaction, and an execution quote whose calldata matches the request", () => {
    expect(nordsternVerifyQuote(params(), dryQuote())).toBeNull();
    expect(nordsternVerifyQuote(params({dry: false}), execQuote())).toBeNull();
    // The simulated output shown instead of the quoted one (lower): the minimum is still within the slippage of it.
    expect(nordsternVerifyQuote(params({dry: false}), execQuote({}, {destAmount: (OUT - 1_000n).toString()}))).toBeNull();
  });

  it("refuses an execution request answered without a transaction", () => {
    expect(why(nordsternVerifyQuote(params({dry: false}), dryQuote()))).toMatchObject({text: expect.stringMatching(/no router transaction \[quote-not-executable\]/), reason: "policy_refused"});
    expect(nordsternVerifyQuote(params({dry: false}), execQuote({}, {txRequest: {to: ROUTER, value: "0"}}))).toMatch(/quote-not-executable/);
    expect(nordsternVerifyQuote(params({dry: false}), execQuote({}, {txRequest: {...execQuote().txRequest!, value: "0x0"}}))).toMatch(/quote-not-executable/);
  });

  it("refuses a minimum above the output, under the floor, or with more slippage than asked — the default when the request names none", () => {
    expect(nordsternVerifyQuote(params(), dryQuote({minDestAmount: (OUT + 1n).toString()}))).toMatch(/quote-amounts/);
    expect(nordsternVerifyQuote(params(), dryQuote({minDestAmount: "0"}))).toMatch(/quote-amounts/);
    expect(why(nordsternVerifyQuote(params({minAmountOut: (MIN + 1n).toString()}), dryQuote()))).toMatchObject({text: expect.stringMatching(/minimum-floor/), reason: "price_check_failed"});
    expect(nordsternVerifyQuote(params({minAmountOut: "0"}), dryQuote())).toMatch(/floor-invalid/);
    expect(why(nordsternVerifyQuote(params({slippageBps: 10}), dryQuote()))).toMatchObject({text: expect.stringMatching(/minimum-slippage/), reason: "price_check_failed"});
    // No slippage in the request: held to the provider's default 50 bps, so a backend's minimum of one unit never passes.
    expect(nordsternVerifyQuote(params({slippageBps: undefined}), dryQuote({minDestAmount: "1"}))).toMatch(/minimum-slippage/);
    expect(nordsternVerifyQuote(params({slippageBps: 5001}), dryQuote())).toMatch(/slippage-invalid/);
  });

  it("refuses another amount, a cross-chain request, an unpinned chain and an unknown token", () => {
    expect(nordsternVerifyQuote(params(), dryQuote({sourceAmount: "1"}))).toMatch(/quote-amounts/);
    expect(nordsternVerifyQuote(params({destChain: "eip155:1"}), dryQuote())).toMatch(/same-chain/);
    expect(nordsternVerifyQuote(params({sourceChain: "eip155:324", destChain: "eip155:324"}), dryQuote())).toMatch(/chain-unpinned/);
    expect(nordsternVerifyQuote(params({sourceToken: "NOPE"}), dryQuote())).toMatch(/unknown source token/);
    expect(nordsternVerifyQuote(params({destToken: "WETH"}), dryQuote())).toMatch(/not an EVM address/);
  });

  it("refuses a transaction paying someone else, with a reason the remote stub can carry", () => {
    expect(why(nordsternVerifyQuote(params({dry: false}), execQuote({recipient: ATTACKER})))).toMatchObject({text: expect.stringMatching(/pays .* \[recipient\]/), reason: "recipient_mismatch"});
    expect(why(nordsternVerifyQuote(params({dry: false}), execQuote({minAmountOut: MIN - 1n})))).toMatchObject({text: expect.stringMatching(/minimum-slippage|minimum-mismatch/), reason: "price_check_failed"});
    expect(why(nordsternVerifyQuote(params({dry: false}), execQuote({}, {txRequest: {...execQuote().txRequest!, to: ATTACKER}})))).toMatchObject({reason: "vault_mismatch"});
  });

  it("approval spender: refuses any spender but the pinned router, never an address of the response", () => {
    const text = nordsternVerifyQuote(params({dry: false}), execQuote({}, {txRequest: {...execQuote().txRequest!, approvalAddress: ATTACKER}}));
    expect(why(text)).toMatchObject({text: expect.stringMatching(/approval-spender/), reason: "vault_mismatch"});
    expect(nordsternVerifyQuote(params({dry: false}), execQuote({}, {txRequest: {...execQuote().txRequest!, approvalAddress: EXECUTOR}}))).toMatch(/approval-spender/);
  });

  it("pins the chain's own router as the only call target and spender", () => {
    expect(nordsternPins.callTargets("eip155:8453")).toEqual([ROUTER]);
    expect(nordsternPins.spenders("eip155:1")).toEqual([NORDSTERN_CHAINS[1]!.router]);
    expect(nordsternPins.spenders("eip155:324")).toEqual([]);
    expect(nordsternPins.callTargets("solana:mainnet")).toEqual([]);
    expect(nordsternPins.ownGasEstimate).toBe(true);
  });

  it("exactAllowanceOnly: false on every pinned chain (an ownerless router that pulls from the sender alone), true for a chain it does not know", () => {
    for (const id of Object.keys(NORDSTERN_CHAINS)) expect(nordsternExactAllowanceOnly(`eip155:${id}`), id).toBe(false);
    for (const chain of ["eip155:324", "eip155:0", "eip155:constructor", "solana:mainnet", ""]) expect(nordsternExactAllowanceOnly(chain), chain).toBe(true);
    expect(nordsternPins.exactAllowanceOnly).toBe(nordsternExactAllowanceOnly);
  });
});
