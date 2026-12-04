// A UniswapX-style order signed as a Permit2 PermitWitnessTransferFrom: the engine binds the money side (Permit2
// domain, token, exact amount, the reactor as spender, a near deadline, OrderInfo naming this account and the permit's
// nonce and deadline), approves Permit2 and nothing else, signs the rebuilt payload and registers the order.
import {describe, expect, it} from "vitest";
import {refusalOf, type Swap2RefusalReason} from "../src/errors.js";
import {SingleProviderSwap2} from "../src/swap2/single.js";
import type {Swap2ExecutionPlan} from "../src/swap2/base.js";
import type {CrossChainProvider} from "../src/types.js";
import {PERMIT2_ADDRESS, isPermit2WitnessOrder, readPermit2WitnessOrder} from "../src/permit2.js";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"; // Base
const WETH = "0x4200000000000000000000000000000000000006";
const REACTOR = "0x000000008a8330B5d1F43A62Bf4C673A49f27ba0"; // Base V3DutchOrderReactor
const ME = "0x4444444444444444444444444444444444444444";
const AMOUNT = 1_000_000n;
const SIG = `0x${"cd".repeat(65)}`;
const now = () => Math.floor(Date.now() / 1000);

type Typed = {domain: Record<string, unknown>; types: Record<string, {name: string; type: string}[]>; primaryType: string; message: Record<string, unknown> & {permitted: Record<string, unknown>; witness: Record<string, unknown> & {info: Record<string, unknown>}}};
/** A V3 Dutch order as UniswapX signs it (V3DutchOrderLib's PERMIT2_ORDER_TYPE). */
function typed(over: (t: Typed) => void = () => {}): string {
  const deadline = String(now() + 300), nonce = "1993349034211658145963125924183154837597347434512716582915";
  const curve = {relativeBlocks: "0", relativeAmounts: []};
  const t: Typed = {
    domain: {name: "Permit2", chainId: 8453, verifyingContract: PERMIT2_ADDRESS},
    types: {
      PermitWitnessTransferFrom: [{name: "permitted", type: "TokenPermissions"}, {name: "spender", type: "address"}, {name: "nonce", type: "uint256"}, {name: "deadline", type: "uint256"}, {name: "witness", type: "V3DutchOrder"}],
      TokenPermissions: [{name: "token", type: "address"}, {name: "amount", type: "uint256"}],
      V3DutchOrder: [{name: "info", type: "OrderInfo"}, {name: "cosigner", type: "address"}, {name: "startingBaseFee", type: "uint256"}, {name: "baseInput", type: "V3DutchInput"}, {name: "baseOutputs", type: "V3DutchOutput[]"}],
      OrderInfo: [{name: "reactor", type: "address"}, {name: "swapper", type: "address"}, {name: "nonce", type: "uint256"}, {name: "deadline", type: "uint256"}, {name: "additionalValidationContract", type: "address"}, {name: "additionalValidationData", type: "bytes"}],
      V3DutchInput: [{name: "token", type: "address"}, {name: "startAmount", type: "uint256"}, {name: "curve", type: "NonlinearDutchDecay"}, {name: "maxAmount", type: "uint256"}, {name: "adjustmentPerGweiBaseFee", type: "uint256"}],
      V3DutchOutput: [{name: "token", type: "address"}, {name: "startAmount", type: "uint256"}, {name: "curve", type: "NonlinearDutchDecay"}, {name: "recipient", type: "address"}, {name: "minAmount", type: "uint256"}, {name: "adjustmentPerGweiBaseFee", type: "uint256"}],
      NonlinearDutchDecay: [{name: "relativeBlocks", type: "uint256"}, {name: "relativeAmounts", type: "int256[]"}],
    },
    primaryType: "PermitWitnessTransferFrom",
    message: {
      permitted: {token: USDC, amount: AMOUNT.toString()}, spender: REACTOR, nonce, deadline,
      witness: {
        info: {reactor: REACTOR, swapper: ME, nonce, deadline, additionalValidationContract: "0x0000000000000000000000000000000000000000", additionalValidationData: "0x"},
        cosigner: "0x4449cd34d1eb1fedcf02a1be3834ffde8e6a6180", startingBaseFee: "0",
        baseInput: {token: USDC, startAmount: AMOUNT.toString(), curve, maxAmount: AMOUNT.toString(), adjustmentPerGweiBaseFee: "0"},
        baseOutputs: [{token: WETH, startAmount: "400000000000000", curve, recipient: ME, minAmount: "396000000000000", adjustmentPerGweiBaseFee: "0"}],
      },
    },
  };
  over(t);
  return JSON.stringify(t);
}
const expected = {chainId: 8453, token: USDC, amount: AMOUNT, spender: REACTOR, self: ME};

describe("readPermit2WitnessOrder", () => {
  it("accepts a UniswapX order that pulls exactly the input for this account, and rebuilds the payload", () => {
    expect(isPermit2WitnessOrder(typed())).toBe(true);
    const o = readPermit2WitnessOrder(typed(), expected);
    expect(o.domain).toEqual({name: "Permit2", chainId: 8453, verifyingContract: PERMIT2_ADDRESS});
    expect(o.witnessType).toBe("V3DutchOrder");
    expect(o.message.permitted).toEqual({token: USDC.toLowerCase(), amount: "1000000"});
    expect(o.message.spender).toBe(REACTOR.toLowerCase());
    expect(Object.keys(o.types)).not.toContain("EIP712Domain");
  });

  const refusals: [string, (t: Typed) => void, RegExp, Swap2RefusalReason][] = [
    ["another token", (t) => { t.message.permitted.token = WETH; }, /permitted token is not the source token/, "price_check_failed"],
    ["a larger amount (a gas adjustment up to a higher maxAmount)", (t) => { t.message.permitted.amount = (AMOUNT + 1n).toString(); }, /permitted amount is not the swap's/, "price_check_failed"],
    ["another spender", (t) => { t.message.spender = "0x9999999999999999999999999999999999999999"; }, /spender is not the reactor/, "vault_mismatch"],
    ["an OrderInfo naming another reactor", (t) => { t.message.witness.info.reactor = "0x9999999999999999999999999999999999999999"; }, /another reactor than the spender/, "vault_mismatch"],
    ["another swapper", (t) => { t.message.witness.info.swapper = "0x5555555555555555555555555555555555555555"; }, /swapper is not this account/, "policy_refused"],
    ["an order nonce that is not the permit's", (t) => { t.message.witness.info.nonce = "1"; }, /nonce or deadline is not the permit's/, "policy_refused"],
    ["another chain", (t) => { t.domain.chainId = 1; }, /domain chainId is not the source chain/, "vault_mismatch"],
    ["another verifying contract", (t) => { t.domain.verifyingContract = REACTOR; }, /verifying contract is not Permit2/, "vault_mismatch"],
    ["a passed deadline", (t) => { t.message.deadline = String(now() - 1); t.message.witness.info.deadline = t.message.deadline; }, /deadline has passed/, "quote_expired"],
    ["a far deadline", (t) => { t.message.deadline = String(now() + 3 * 3600); t.message.witness.info.deadline = t.message.deadline; }, /more than 3600 s away/, "policy_refused"],
    ["a plain PermitTransferFrom", (t) => { t.primaryType = "PermitTransferFrom"; }, /is not PermitWitnessTransferFrom/, "policy_refused"],
    ["a reordered permit type", (t) => { t.types.PermitWitnessTransferFrom = [...t.types.PermitWitnessTransferFrom!].reverse(); }, /not Permit2's PermitWitnessTransferFrom/, "policy_refused"],
    ["a witness without OrderInfo first", (t) => { t.types.V3DutchOrder = [...t.types.V3DutchOrder!].reverse(); }, /does not start with a UniswapX OrderInfo/, "policy_refused"],
    ["a changed OrderInfo type", (t) => { t.types.OrderInfo = t.types.OrderInfo!.slice(0, 4); }, /does not start with a UniswapX OrderInfo/, "policy_refused"],
    ["an unused extra type", (t) => { t.types.Extra = [{name: "x", type: "uint256"}]; }, /type Extra is not used/, "policy_refused"],
    ["an extra message field", (t) => { (t.message as Record<string, unknown>).extra = "1"; }, /message is not/, "policy_refused"],
  ];
  for (const [name, tamper, why, reason] of refusals) {
    it(`refuses ${name} (${reason})`, () => {
      const err = (() => { try { readPermit2WitnessOrder(typed(tamper), expected); } catch (e) { return e; } return null; })();
      expect((err as Error).message).toMatch(why);
      expect(refusalOf(err)?.reason).toBe(reason);
    });
  }
});

interface Log {sent: {to?: string; data?: string}[]; signed: {primaryType: string; domain: unknown; message: Record<string, unknown>}[]; registered: string[]}
function provider(typedData: string, over: {approvalAddress?: string; to?: string} = {}): CrossChainProvider & {log: string[]} {
  const log: string[] = [];
  return {
    log,
    name: "uniswapx-test", enabled: () => true, supportsRoute: () => true, supportsSameChain: true,
    getQuote: async (params) => ({
      provider: "uniswapx-test", intentId: "intent-1", depositAddress: "", depositMemo: null, gasless: true,
      sourceAmount: params.amountIn, destAmount: "400000000000000", minDestAmount: "396000000000000",
      feeUsd: 0, etaSeconds: 30, reliability: 1, validUntilMs: Date.now() + 30_000,
    }),
    buildDeposit: async () => ({chain: "eip155:8453", to: over.to ?? REACTOR, value: "0", chainId: 8453, typedData, approvalAddress: over.approvalAddress ?? PERMIT2_ADDRESS}),
    registerSignedOrder: async (id: string, signature: string) => { log.push(`${id}:${signature.slice(0, 6)}`); },
    trackIntent: async () => ({state: "pending"}),
  };
}
function account(log: Log, over: Record<string, unknown> = {}) {
  return {
    getAddress: async () => ME,
    getChainId: async () => 8453,
    getBalance: async () => 10n ** 18n,
    getAllowance: async () => 0n,
    quoteSendTransaction: async () => ({fee: 1n}),
    sendTransaction: async (t: {to?: string; data?: string}) => { log.sent.push(t); return {hash: `0x${log.sent.length}`}; },
    waitForTransaction: async () => {},
    signTypedData: async (args: {primaryType: string; domain: unknown; message: Record<string, unknown>}) => { log.signed.push(args); return SIG; },
    ...over,
  };
}
function protocol(p: CrossChainProvider, acc: unknown, review?: (plan: Swap2ExecutionPlan) => unknown) {
  class P extends SingleProviderSwap2 {
    protected readonly provider = p;
    protected chainSupported(): boolean { return true; }
  }
  return new P(acc as never, {fromChain: "eip155:8453", ...(review ? {reviewExecution: review as never} : {})});
}
const options = {fromToken: "USDC", toToken: WETH, toChain: 8453, recipient: ME, fromTokenAmount: AMOUNT, minAmountOut: 396_000_000_000_000n};
const APPROVE_PERMIT2 = `0x095ea7b3${PERMIT2_ADDRESS.slice(2).toLowerCase().padStart(64, "0")}${AMOUNT.toString(16).padStart(64, "0")}`;
const fresh = (): Log => ({sent: [], signed: [], registered: []});

describe("Permit2 witness order execution", () => {
  it("approves Permit2 for exactly the input, shows and signs the rebuilt payload, and registers the order", async () => {
    const log = fresh();
    const p = provider(typed((t) => { t.message.permitted.token = USDC.toUpperCase().replace("0X", "0x"); }));
    let plan: Swap2ExecutionPlan | undefined;
    await protocol(p, account(log), (x) => { plan = x; }).swap2(options);
    expect(plan!.approvals).toEqual([expect.objectContaining({spender: PERMIT2_ADDRESS, amount: AMOUNT})]);
    expect(plan!.source.kind).toBe("typed-order");
    expect(log.sent).toEqual([expect.objectContaining({to: expect.stringMatching(new RegExp(USDC, "i")), data: APPROVE_PERMIT2})]);
    expect(log.signed).toHaveLength(1);
    expect(log.signed[0]!.primaryType).toBe("PermitWitnessTransferFrom");
    expect(log.signed[0]!.domain).toEqual({name: "Permit2", chainId: 8453, verifyingContract: PERMIT2_ADDRESS});
    // The rebuilt payload, not the provider's strings: the token comes back lowercase.
    expect((log.signed[0]!.message.permitted as {token: string}).token).toBe(USDC.toLowerCase());
    expect(p.log).toEqual([`intent-1:${SIG.slice(0, 6)}`]);
  });

  it("refuses before any approval: an allowance to another address, a spender other than the contract named, another amount, another swapper", async () => {
    const cases: [CrossChainProvider, RegExp][] = [
      [provider(typed(), {approvalAddress: REACTOR}), /allowance it needs is not Permit2's/],
      [provider(typed(), {to: "0x9999999999999999999999999999999999999999"}), /spender is not the reactor/],
      [provider(typed((t) => { t.message.permitted.amount = "999999"; })), /permitted amount is not the swap's/],
      [provider(typed((t) => { t.message.witness.info.swapper = "0x5555555555555555555555555555555555555555"; })), /swapper is not this account/],
    ];
    for (const [p, why] of cases) {
      const log = fresh();
      await expect(protocol(p, account(log)).swap2(options)).rejects.toThrow(why);
      expect(log.sent).toEqual([]);
      expect(log.signed).toEqual([]);
    }
  });

  it("an account without signTypedData cannot run it: nothing goes out, not even the approval", async () => {
    const log = fresh();
    await expect(protocol(provider(typed()), account(log, {signTypedData: undefined})).swap2(options)).rejects.toThrow(/needs an account with signTypedData/);
    expect(log.sent).toEqual([]);
  });

  it("still refuses any other permit as a typed order", async () => {
    const log = fresh();
    const single = JSON.stringify({...JSON.parse(typed()), primaryType: "PermitSingle"});
    await expect(protocol(provider(single), account(log)).swap2(options)).rejects.toThrow(/PermitSingle is a token approval, not an order/);
    expect(log.sent).toEqual([]);
  });
});
