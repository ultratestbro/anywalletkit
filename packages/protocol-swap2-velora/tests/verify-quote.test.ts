// veloraVerifyQuote is the app's only check of a backend's quote (remoteProvider({...veloraPins})): every way a backend
// could bend the quote is refused with a reason.
import {describe, expect, it} from "vitest";
import type {Quote, QuoteParams} from "@anywalletkit/protocol-swap2-core/types";
import {VELORA_ANON_PARTNER, VELORA_AUGUSTUS_V6_2, checkVeloraTransaction, veloraNetOut, veloraPins, veloraRemotePins, veloraVerifyQuote} from "../src/router.js";
import {OTHER, W, reencode, usdcSwap as f, withFee, withSwapData} from "./helpers.js";

const params: QuoteParams = {sourceChain: "eip155:8453", sourceToken: "USDC", destChain: "eip155:8453", destToken: f.destToken, amountIn: f.amount, destAddress: W, sender: W, slippageBps: 50, dry: false};
const gross = BigInt(f.destAmount);
const out = veloraNetOut(gross, 1);
const {paidAtLeast: min} = checkVeloraTransaction({to: f.tx.to, data: f.tx.data, value: 0n}, {chainId: 8453, tokenIn: f.srcToken, tokenOut: f.destToken, amountIn: BigInt(f.amount), sender: W, receiver: W, minAmountOut: 1n, quotedAmountOut: gross});
const quote = (over: Partial<Quote> = {}, tx: Partial<NonNullable<Quote["txRequest"]>> = {}): Quote => ({
  provider: "velora", intentId: "velora:8453:00", depositAddress: "", depositMemo: null, sourceAmount: f.amount, destAmount: out.toString(),
  minDestAmount: min.toString(), feeUsd: 0, etaSeconds: 15, reliability: 0.95, validUntilMs: Date.now() + 30_000, providerData: {quotedAmount: gross.toString()},
  txRequest: {to: f.tx.to, data: f.tx.data, value: "0", chainId: 8453, approvalAddress: VELORA_AUGUSTUS_V6_2, ...tx}, ...over,
} as Quote);
const ANON = BigInt(VELORA_ANON_PARTNER) << 96n;

describe("veloraVerifyQuote (the app's check behind remoteProvider)", () => {
  const refused = (p: QuoteParams, q: Quote, text: RegExp, reason: string) => {
    const why = veloraVerifyQuote(p, q);
    expect(why).toMatch(text);
    expect((veloraPins.reasonOf!(why!) as {reason?: string} | undefined)?.reason).toBe(reason);
  };

  it("accepts the live answer, through the pins too", () => {
    expect(veloraVerifyQuote(params, quote())).toBeNull();
    expect(veloraPins.verifyQuote!(params, quote())).toBeNull();
  });
  it("another spender", () => refused(params, quote({}, {approvalAddress: OTHER}), /another spender/, "vault_mismatch"));
  it("another contract", () => refused(params, quote({}, {to: OTHER}), /not Augustus/, "vault_mismatch"));
  it("the sender paid when the app names another recipient", () => refused({...params, destAddress: OTHER}, quote(), /pays/, "recipient_mismatch"));
  it("another beneficiary in the calldata", () => refused(params, quote({}, {data: withSwapData(f, {beneficiary: OTHER})}), /pays/, "recipient_mismatch"));
  it("a fee to another partner", () => refused(params, quote({}, {data: withFee(f, (BigInt(OTHER) << 96n) | 1n)}), /partner fee/, "policy_refused"));
  it("a higher fee, unless the app allows it and is shown it", () => {
    const data = withFee(f, ANON | 5n);
    refused(params, quote({}, {data}), /5 bp fee/, "policy_refused");
    const pins = veloraRemotePins({maxFeeBps: 5});
    expect(pins.verifyQuote!(params, quote({}, {data}))).toMatch(/minimum/);
    const {toAmount} = checkVeloraTransaction({to: f.tx.to, data: f.tx.data, value: 0n}, {chainId: 8453, tokenIn: f.srcToken, tokenOut: f.destToken, amountIn: BigInt(f.amount), sender: W, receiver: W, minAmountOut: 1n, quotedAmountOut: gross});
    expect(pins.verifyQuote!(params, quote({destAmount: veloraNetOut(gross, 5).toString(), minDestAmount: veloraNetOut(toAmount, 5).toString()}, {data}))).toBeNull();
  });
  it("a permit", () => refused(params, quote({}, {data: reencode(f, (a) => [a[0], a[1], a[2], "0x1234", a[4]])}), /permit/, "policy_refused"));
  it("an output shown above what the transaction pays", () => refused(params, quote({destAmount: (out + 1n).toString()}), /shows more/, "price_check_failed"));
  it("a calldata quote under Velora's own", () => refused(params, quote({}, {data: withSwapData(f, {quotedAmount: gross - 1n})}), /under the quote shown/, "price_check_failed"));
  it("a lower quote stated by the backend to match lower calldata", () =>
    refused(params, quote({providerData: {quotedAmount: (gross - 10_000n).toString()}}, {data: withSwapData(f, {quotedAmount: gross - 10_000n})}), /shows more/, "price_check_failed"));
  it("no statement of Velora's own quote", () => refused(params, quote({providerData: {}}), /does not state/, "policy_refused"));
  it("a minimum under the app's own slippage", () => refused({...params, slippageBps: 10}, quote(), /slippage/, "price_check_failed"));
  it("a minimum under the app's floor", () => refused({...params, minAmountOut: (min + 1n).toString()}, quote(), /under the floor/, "price_check_failed"));
  it("a quoted minimum the calldata does not keep", () => refused(params, quote({minDestAmount: (min + 1n).toString()}), /minimum/, "price_check_failed"));
  it("another input amount", () => refused(params, quote({sourceAmount: (BigInt(f.amount) + 1n).toString()}), /another amount/, "price_check_failed"));
  it("native coin sent with a token sale", () => refused(params, quote({}, {value: "1"}), /native coin/, "policy_refused"));
  it("an execution quote with no transaction", () => refused(params, quote({txRequest: undefined} as never), /no Augustus transaction/, "policy_refused"));
  it("an execution quote for an unknown signer", () => refused({...params, sender: undefined} as never, quote(), /signing account/, "policy_refused"));

  it("zero, negative, fractional and 20 % slippage, as the provider does", () => {
    for (const slippageBps of [0, -1, 0.5, 2_000]) refused({...params, slippageBps}, quote(), /invalid slippage/, "price_check_failed");
  });
  it("holds a quote without a slippage to the backend's default", () => {
    const {slippageBps: _, ...bare} = params;
    expect(veloraVerifyQuote(bare, quote())).toBeNull();
    expect(veloraRemotePins({defaultSlippageBps: 10}).verifyQuote!(bare, quote())).toMatch(/slippage/);
    expect(veloraRemotePins({defaultSlippageBps: 0}).verifyQuote!(bare, quote())).toMatch(/invalid slippage/);
  });
});
