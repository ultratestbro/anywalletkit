// okxVerifyQuote is the app's only check of a backend's quote (remoteProvider({...okxPins})): every way a backend could
// bend the quote is refused with a reason.
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import type {Quote, QuoteParams} from "@anywalletkit/protocol-swap2-core/types";
import {OKX_CHAINS, okxPins, okxRemotePins, okxVerifyQuote} from "../src/router.js";
import {BASE, OTHER, W, at, encode, parts, usdcSwap as f} from "./helpers.js";

const params: QuoteParams = {sourceChain: "eip155:8453", sourceToken: "USDC", destChain: "eip155:8453", destToken: f.toToken, amountIn: f.amount, destAddress: W, sender: W, slippageBps: 50, dry: false};
const out = BigInt(f.toTokenAmount);
const min = (parts(f).args[1] as {minReturnAmount: bigint}).minReturnAmount;
const quote = (over: Partial<Quote> = {}, tx: Partial<NonNullable<Quote["txRequest"]>> = {}): Quote => ({
  provider: "okx", intentId: "okx:8453:00", depositAddress: "", depositMemo: null, sourceAmount: f.amount, destAmount: out.toString(),
  minDestAmount: min.toString(), feeUsd: 0, etaSeconds: 15, reliability: 0.95, validUntilMs: Date.now() + 30_000,
  txRequest: {to: f.tx.to, data: f.tx.data, value: "0", chainId: 8453, approvalAddress: BASE.tokenApprove, ...tx}, ...over,
} as Quote);
const UINT160 = (1n << 160n) - 1n;
/** The recorded calldata with its trim's two words changed. */
const withTrim = (edit: (first: bigint, last: bigint) => [bigint, bigint]): string => {
  const {tail} = parts(f);
  const words = edit(BigInt(`0x${tail.slice(0, 64)}`), BigInt(`0x${tail.slice(64)}`));
  return f.tx.data.slice(0, -128) + words.map((v) => v.toString(16).padStart(64, "0")).join("");
};

describe("okxVerifyQuote (the app's check behind remoteProvider)", () => {
  beforeEach(() => at(f));
  afterEach(() => { vi.useRealTimers(); });

  const refused = (p: QuoteParams, q: Quote, text: RegExp, reason: string) => {
    const why = okxVerifyQuote(p, q);
    expect(why).toMatch(text);
    expect((okxPins.reasonOf!(why!) as {reason?: string} | undefined)?.reason).toBe(reason);
  };

  it("accepts the live answer, through the pins too", () => {
    expect(okxVerifyQuote(params, quote())).toBeNull();
    expect(okxPins.verifyQuote!(params, quote())).toBeNull();
  });
  it("another spender", () => refused(params, quote({}, {approvalAddress: OTHER}), /another spender/, "vault_mismatch"));
  it("another router", () => refused(params, quote({}, {to: OKX_CHAINS[1]!.router}), /not the OKX router/, "vault_mismatch"));
  it("the sender paid when the app names another recipient", () => refused({...params, destAddress: OTHER}, quote(), /pays/, "recipient_mismatch"));
  it("another recipient named in the calldata", () => {
    const {args: [id, base, paths], tail} = parts(f);
    refused(params, quote({}, {data: encode("dagSwapTo", [id, OTHER, base, paths], tail)}), /pays/, "recipient_mismatch");
  });
  it("a trim to another address", () => refused(params, quote({}, {data: withTrim((a, b) => [a, (b & ~UINT160) | BigInt(OTHER)])}), /not OKX's fee address/, "policy_refused"));
  it("a trim above 10 %", () => refused(params, quote({}, {data: withTrim((a, b) => [a, b + (1n << 160n)])}), /above 100‰/, "policy_refused"));
  it("a trim that starts under the quote", () => refused(params, quote({}, {data: withTrim((a, b) => [a - 1n, b])}), /trim keeps part/, "price_check_failed"));
  it("a destAmount above the trim's expectAmountOut", () => refused(params, quote({destAmount: (out + 1n).toString()}), /trim keeps part/, "price_check_failed"));
  it("a minimum under the app's own slippage", () => refused({...params, slippageBps: 10}, quote(), /slippage/, "price_check_failed"));
  it("a minimum under the app's floor", () => refused({...params, minAmountOut: (min + 1n).toString()}, quote(), /under the floor/, "price_check_failed"));
  it("a quoted minimum the calldata does not keep", () => refused(params, quote({minDestAmount: (min + 1n).toString()}), /minimum/, "price_check_failed"));
  it("another input amount", () => refused(params, quote({sourceAmount: (BigInt(f.amount) + 1n).toString()}), /another amount/, "price_check_failed"));
  it("native coin sent with a token sale", () => refused(params, quote({}, {value: "1"}), /native coin/, "policy_refused"));
  it("an execution quote with no transaction", () => refused(params, quote({txRequest: undefined} as never), /no router transaction/, "policy_refused"));
  it("an execution quote for an unknown signer", () => refused({...params, sender: undefined} as never, quote(), /signing account/, "policy_refused"));

  it("zero, negative, fractional and 20 % slippage, as the provider does", () => {
    for (const slippageBps of [0, -1, 0.5, 2_000]) refused({...params, slippageBps}, quote(), /invalid slippage/, "price_check_failed");
  });
  it("holds a quote without a slippage to the backend's default", () => {
    const {slippageBps: _, ...bare} = params;
    expect(okxVerifyQuote(bare, quote())).toBeNull();
    expect(okxRemotePins({defaultSlippageBps: 10}).verifyQuote!(bare, quote())).toMatch(/slippage/);
    expect(okxRemotePins({defaultSlippageBps: 0}).verifyQuote!(bare, quote())).toMatch(/invalid slippage/);
  });
});
