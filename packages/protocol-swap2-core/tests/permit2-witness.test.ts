// A UniswapX-style order signed as a Permit2 PermitWitnessTransferFrom, only for a provider that checks its orders
// (verifyPermit2Order) and pins its reactors (permit2OrderSpenders): the engine binds the money side (Permit2 domain,
// token, exact amount, a pinned reactor as spender, a near deadline, OrderInfo naming this account and the permit's
// nonce and deadline), shares the Permit2 allowance with the account's open orders, signs the provider's rebuilt
// witness and registers the order.
import {describe, expect, it} from "vitest";
import {refusal, refusalOf, type Swap2RefusalReason} from "../src/errors.js";
import {createSwap2Handler} from "../src/server.js";
import {SingleProviderSwap2} from "../src/swap2/single.js";
import type {Swap2ExecutionPlan} from "../src/swap2/base.js";
import type {CrossChainProvider, UnsignedTx} from "../src/types.js";
import {remoteProvider} from "../src/remote.js";
import {Swap2MaybeSentError} from "../src/errors.js";
import {PERMIT2_ADDRESS, isPermit2WitnessOrder, permit2InvalidateNonceData, readPermit2WitnessOrder, type Permit2WitnessOrder} from "../src/permit2.js";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"; // Base
const WETH = "0x4200000000000000000000000000000000000006";
const REACTOR = "0x000000008a8330B5d1F43A62Bf4C673A49f27ba0"; // Base V3DutchOrderReactor
const ME = "0x4444444444444444444444444444444444444444";
const AMOUNT = 1_000_000n;
const SIG = `0x${"cd".repeat(65)}`;
const now = () => Math.floor(Date.now() / 1000);

type Typed = {domain: Record<string, unknown>; types: Record<string, {name: string; type: string}[]>; primaryType: string; message: Record<string, unknown> & {permitted: Record<string, unknown>; witness: Record<string, unknown> & {info: Record<string, unknown>}}; witness: () => Record<string, unknown> & {info: Record<string, unknown>}};
/** A V3 Dutch order as UniswapX signs it (V3DutchOrderLib's PERMIT2_ORDER_TYPE). */
function typed(over: (t: Typed) => void = () => {}): string {
  const deadline = String(now() + 300), nonce = "1993349034211658145963125924183154837597347434512716582915";
  const curve = {relativeBlocks: "0", relativeAmounts: []};
  const t = {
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
  } as unknown as Typed;
  Object.defineProperty(t, "witness", {value: () => t.message.witness, enumerable: false});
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
    // Canonical values: mixed-case addresses lowercased, uints as decimal strings, in the declared field order.
    expect((o.message.witness.cosigner as string)).toBe("0x4449cd34d1eb1fedcf02a1be3834ffde8e6a6180");
    expect(Object.keys(o.message.witness)).toEqual(["info", "cosigner", "startingBaseFee", "baseInput", "baseOutputs"]);
    // The second order takes the first one's deadline: two typed() calls can fall on either side of a second.
    const deadline = o.message.deadline;
    expect(readPermit2WitnessOrder(typed((t) => { t.message.deadline = deadline; t.witness().info.deadline = deadline; t.witness().cosigner = "0x4449CD34d1eb1fedcf02a1be3834ffde8e6a6180"; t.witness().startingBaseFee = 0 as never; }), expected).message).toEqual(o.message);
  });

  it("refuses this account as the spender", () => {
    expect(() => readPermit2WitnessOrder(typed((t) => { t.message.spender = ME; t.witness().info.reactor = ME; }), {...expected, spender: ME})).toThrow(/spender is Permit2, the token, this account/);
  });

  it("encodes Permit2's invalidateUnorderedNonces for a nonce (word = nonce >> 8, bit = nonce & 255)", () => {
    expect(permit2InvalidateNonceData(0x1_05n)).toBe(`0x3ff9dcb1${"1".padStart(64, "0")}${(1n << 5n).toString(16).padStart(64, "0")}`);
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
    ["a domain named other than Permit2", (t) => { t.domain.name = "Permit3"; }, /domain name is not Permit2/, "vault_mismatch"],
    ["an extra domain field", (t) => { t.domain.version = "1"; }, /domain is not \{name, chainId, verifyingContract\}/, "vault_mismatch"],
    ["a wrong EIP712Domain type", (t) => { t.types.EIP712Domain = [{name: "name", type: "string"}, {name: "version", type: "string"}, {name: "chainId", type: "uint256"}, {name: "verifyingContract", type: "address"}]; }, /EIP712Domain type is not Permit2's/, "policy_refused"],
    ["an order deadline that is not the permit's", (t) => { t.witness().info.deadline = String(Number(t.message.deadline) - 1); }, /nonce or deadline is not the permit's/, "policy_refused"],
    ["a non-uint nonce", (t) => { t.message.nonce = "-1"; }, /not a decimal integer|out of range/, "policy_refused"],
    ["a hex nonce", (t) => { t.message.nonce = "0x01"; }, /not a decimal integer/, "policy_refused"],
    ["an extra permitted field", (t) => { t.message.permitted.extra = "1"; }, /permits something other than/, "policy_refused"],
    ["an extra OrderInfo field", (t) => { t.witness().info.extra = "1"; }, /OrderInfo value does not carry exactly its declared fields/, "policy_refused"],
    ["an extra field in a nested struct", (t) => { (t.witness().baseOutputs as Record<string, unknown>[])[0]!.fee = "1"; }, /V3DutchOutput value does not carry exactly/, "policy_refused"],
    ["a missing witness field", (t) => { delete t.witness().cosigner; }, /V3DutchOrder value does not carry exactly/, "policy_refused"],
    ["a witness type named OrderInfo", (t) => { t.types.PermitWitnessTransferFrom![4] = {name: "witness", type: "OrderInfo"}; }, /not an order struct/, "policy_refused"],
    ["a witness type named TokenPermissions", (t) => { t.types.PermitWitnessTransferFrom![4] = {name: "witness", type: "TokenPermissions"}; }, /not an order struct/, "policy_refused"],
    ["a malformed address in the witness", (t) => { t.witness().cosigner = "0x1234"; }, /address is malformed/, "policy_refused"],
    ["an int out of range", (t) => { ((t.witness().baseOutputs as {curve: {relativeAmounts: string[]}}[])[0]!.curve).relativeAmounts = [(1n << 255n).toString()]; }, /out of range/, "policy_refused"],
    ["a struct named after an atomic type", (t) => { t.types.uint256 = [{name: "x", type: "address"}]; }, /a struct is named uint256, an atomic type/, "policy_refused"],
    ["a struct named bytes", (t) => { t.types.bytes = [{name: "x", type: "uint8"}]; }, /a struct is named bytes, an atomic type/, "policy_refused"],
    ["a changed TokenPermissions type", (t) => { t.types.TokenPermissions = [{name: "token", type: "address"}, {name: "amount", type: "uint160"}]; }, /TokenPermissions type is not Permit2's/, "policy_refused"],
    ["more than 16 types", (t) => { for (let i = 0; i < 10; i++) t.types[`Extra${i}`] = [{name: "x", type: "uint256"}]; }, /declares too many types/, "policy_refused"],
    ["a field declared twice", (t) => { t.types.OrderInfo = [...t.types.OrderInfo!, {name: "reactor", type: "address"}]; }, /OrderInfo declares a field twice/, "policy_refused"],
    ["an extra top-level key", (t) => { (t as unknown as Record<string, unknown>).extra = 1; }, /is not \{domain, types, primaryType, message\}/, "policy_refused"],
    ["a malformed type name", (t) => { t.types["Bad-Name"] = [{name: "x", type: "uint256"}]; }, /a type is malformed/, "policy_refused"],
    ["a malformed field name", (t) => { t.types.OrderInfo![0] = {name: "re actor", type: "address"}; }, /a field of OrderInfo is malformed/, "policy_refused"],
    ["more than 50 kB", (t) => { t.witness().info.additionalValidationData = `0x${"00".repeat(30_000)}`; }, /sane size/, "policy_refused"],
  ];
  for (const [name, tamper, why, reason] of refusals) {
    it(`refuses ${name} (${reason})`, () => {
      const err = (() => { try { readPermit2WitnessOrder(typed(tamper), expected); } catch (e) { return e; } return null; })();
      expect((err as Error).message).toMatch(why);
      expect(refusalOf(err)?.reason).toBe(reason);
    });
  }
});


interface Log {sent: {to?: string; data?: string}[]; signed: {primaryType: string; domain: unknown; message: Record<string, unknown>}[]}
const PINNED = [REACTOR];
/** The provider's own check: here it returns the witness it was given, rebuilt from its own types. */
const verifyPermit2Order = (order: Permit2WitnessOrder) => {
  const {PermitWitnessTransferFrom: _p, TokenPermissions: _t, ...types} = order.types;
  return {type: order.witnessType, types, witness: order.message.witness};
};
type Over = Partial<CrossChainProvider> & {approvalAddress?: string; to?: string; approvalAmount?: string; validUntilMs?: number};
function provider(typedData: string, over: Over = {}): CrossChainProvider & {log: string[]} {
  const log: string[] = [];
  const {approvalAddress, to, approvalAmount, validUntilMs, ...hooks} = over;
  const name = hooks.name ?? "uniswapx-test";
  return {
    log,
    name, enabled: () => true, supportsRoute: () => true, supportsSameChain: true,
    getQuote: async (params) => ({
      provider: name, intentId: "intent-1", depositAddress: "", depositMemo: null, gasless: true,
      sourceAmount: params.amountIn, destAmount: "400000000000000", minDestAmount: "396000000000000",
      feeUsd: 0, etaSeconds: 30, reliability: 1, validUntilMs: validUntilMs ?? Date.now() + 30_000,
    }),
    buildDeposit: async () => ({chain: "eip155:8453", to: to ?? REACTOR, value: "0", chainId: 8453, typedData, approvalAddress: approvalAddress ?? PERMIT2_ADDRESS, ...(approvalAmount ? {approvalAmount} : {})}),
    registerSignedOrder: async (id: string, signature: string) => { log.push(`${id}:${signature.slice(0, 6)}`); },
    trackIntent: async () => ({state: "pending"}),
    verifyPermit2Order,
    permit2OrderSpenders: (chain) => (chain === "eip155:8453" ? PINNED : []),
    ...hooks,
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
const approve = (amount: bigint) => `0x095ea7b3${PERMIT2_ADDRESS.slice(2).toLowerCase().padStart(64, "0")}${amount.toString(16).padStart(64, "0")}`;
const fresh = (): Log => ({sent: [], signed: []});
const MAX = (1n << 256n) - 1n;
const OPEN = 5_000_000n; // what the account's open orders on USDC still need

describe("Permit2 witness order execution", () => {
  it("approves Permit2 for exactly the input, shows and signs the provider's rebuilt witness, registers, and sends nothing after", async () => {
    const log = fresh();
    const seen: Permit2WitnessOrder[] = [];
    const p = provider(typed((t) => { t.message.permitted.token = USDC.toUpperCase().replace("0X", "0x"); }), {verifyPermit2Order: (o, e) => {
      seen.push(o);
      expect(e).toMatchObject({self: ME, recipient: ME, sourceToken: expect.stringMatching(new RegExp(USDC, "i")), amount: AMOUNT, destToken: WETH, destChain: "eip155:8453", minDestAmount: 396_000_000_000_000n, chainId: 8453});
      return verifyPermit2Order(o);
    }});
    let plan: Swap2ExecutionPlan | undefined;
    await protocol(p, account(log), (x) => { plan = x; }).swap2(options);
    expect(seen).toHaveLength(1);
    expect(plan!.approvals).toEqual([expect.objectContaining({spender: PERMIT2_ADDRESS, amount: AMOUNT})]);
    expect(plan!.source.kind).toBe("typed-order");
    expect(log.sent).toEqual([expect.objectContaining({to: expect.stringMatching(new RegExp(USDC, "i")), data: approve(AMOUNT)})]);
    expect(log.signed).toHaveLength(1);
    expect(log.signed[0]!.primaryType).toBe("PermitWitnessTransferFrom");
    expect(log.signed[0]!.domain).toEqual({name: "Permit2", chainId: 8453, verifyingContract: PERMIT2_ADDRESS});
    expect((log.signed[0]!.message.permitted as {token: string}).token).toBe(USDC.toLowerCase());
    // Registered: the order is live, so nothing (no revoke) follows the approval.
    expect(p.log).toEqual([`intent-1:${SIG.slice(0, 6)}`]);
  });

  it("hands the hook the swap's own delivery: the chain it delivers on and its recipient, not the source chain or the account", async () => {
    const log = fresh();
    const PAYEE = "0x7777777777777777777777777777777777777777";
    const seen: unknown[] = [];
    const p = provider(typed(), {verifyPermit2Order: (o, e) => {
      seen.push({self: e.self, recipient: e.recipient, destChain: e.destChain});
      return verifyPermit2Order(o);
    }});
    await protocol(p, account(log)).swap2({...options, toChain: 1, recipient: PAYEE});
    expect(seen).toEqual([{self: ME, recipient: PAYEE, destChain: "eip155:1"}]);
  });

  it("signs what the hook rebuilt only when it is the order that was built", async () => {
    const log = fresh();
    const p = provider(typed(), {verifyPermit2Order: (o) => {
      const r = verifyPermit2Order(o);
      return {...r, witness: {...r.witness, cosigner: "0x9999999999999999999999999999999999999999"}};
    }});
    await expect(protocol(p, account(log)).swap2(options)).rejects.toThrow(/rebuilt is not the order it built/);
    expect(log.sent).toEqual([]);
  });

  it("refuses before any approval when the provider's hook refuses the order", async () => {
    const log = fresh();
    const p = provider(typed(), {verifyPermit2Order: () => { throw refusal("recipient_mismatch", "the order pays another recipient"); }});
    const err = await protocol(p, account(log)).swap2(options).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/refused by provider 'uniswapx-test' — the order pays another recipient/);
    expect(refusalOf(err)?.reason).toBe("recipient_mismatch");
    expect(log.sent).toEqual([]);
    expect(log.signed).toEqual([]);
  });

  it("refuses before any approval: no hook, no pinned spenders, a spender outside the pins, this account as spender, an allowance elsewhere, a quote outliving the order", async () => {
    const ANY = "0x9999999999999999999999999999999999999999";
    const cases: [CrossChainProvider, RegExp][] = [
      [{...provider(typed()), verifyPermit2Order: undefined} as unknown as CrossChainProvider, /does not check its orders/],
      [{...provider(typed()), permit2OrderSpenders: undefined} as unknown as CrossChainProvider, /does not check its orders/],
      // The build names its own contract as both the call target and the permit's spender: only the pins decide.
      [provider(typed((t) => { t.message.spender = ANY; t.witness().info.reactor = ANY; }), {to: ANY}), /spender 0x9999.* is not a contract provider 'uniswapx-test' pins/],
      [provider(typed((t) => { t.message.spender = ME; t.witness().info.reactor = ME; }), {to: ME, permit2OrderSpenders: () => [ME]}), /spender is Permit2, the token, this account/],
      [provider(typed(), {to: ANY}), /is not a contract provider 'uniswapx-test' pins/],
      [provider(typed(), {approvalAddress: REACTOR}), /allowance it needs is not Permit2's/],
      [provider(typed(), {validUntilMs: Date.now() + 3_600_000}), /quote is valid for longer than the order's deadline/],
      [provider(typed((t) => { t.message.permitted.amount = "999999"; })), /permitted amount is not the swap's/],
      [provider(typed((t) => { t.witness().info.swapper = "0x5555555555555555555555555555555555555555"; })), /swapper is not this account/],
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

  describe("the shared Permit2 allowance", () => {
    it("leaves an allowance that covers the input alone (a max approval from another app): no approval transaction", async () => {
      const log = fresh();
      const p = provider(typed());
      await protocol(p, account(log, {getAllowance: async () => MAX})).swap2(options);
      expect(log.sent).toEqual([]);
      expect(p.log).toHaveLength(1);
    });

    it("raises an allowance the open orders use to their need plus this input, never lowers it", async () => {
      const log = fresh();
      await protocol(provider(typed(), {approvalAmount: (OPEN + AMOUNT).toString()}), account(log, {getAllowance: async () => OPEN})).swap2(options);
      expect(log.sent.map((t) => t.data)).toEqual([approve(OPEN + AMOUNT)]);
    });

    it("refuses before the review when the allowance cannot be read (it may be another app's max allowance)", async () => {
      for (const over of [{getAllowance: async () => { throw new Error("rpc down"); }}, {getAllowance: undefined}]) {
        const log = fresh();
        let reviewed = false;
        const err = await protocol(provider(typed()), account(log, over), () => { reviewed = true; }).swap2(options).catch((e: unknown) => e);
        expect((err as Error).message).toMatch(/allowance/);
        expect(reviewed).toBe(false);
        expect(log.sent).toEqual([]);
        expect(log.signed).toEqual([]);
      }
    });

    it("refuses a target under the input", async () => {
      const log = fresh();
      await expect(protocol(provider(typed(), {approvalAmount: (AMOUNT - 1n).toString()}), account(log)).swap2(options)).rejects.toThrow(/allowance target .* is not a finite amount covering/);
      expect(log.sent).toEqual([]);
    });

    it("a registration the API rejects puts the previous allowance back, not 0", async () => {
      const log = fresh();
      const p = provider(typed(), {approvalAmount: (OPEN + AMOUNT).toString(), registerSignedOrder: async () => { throw new Error("HTTP 400: invalid order"); }});
      await expect(protocol(p, account(log, {getAllowance: async () => OPEN})).swap2(options)).rejects.toThrow(/invalid order/);
      expect(log.sent.map((t) => t.data)).toEqual([approve(OPEN + AMOUNT), approve(OPEN)]);
    });

    it("a registration whose answer was lost is reported as maybe placed, under the order's id, and nothing is revoked", async () => {
      const log = fresh();
      const p = provider(typed(), {registerSignedOrder: async () => { throw new Error("fetch failed"); }});
      const err = await protocol(p, account(log)).swap2(options).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Swap2MaybeSentError);
      expect((err as Swap2MaybeSentError).id).toMatch(/intent-1$/);
      expect(log.sent.map((t) => t.data)).toEqual([approve(AMOUNT)]);
    });
  });

  describe("behind a backend", () => {
    const wire = (pins: Record<string, unknown>) => {
      const backend = provider(typed(), {name: "uniswapx"});
      const handle = createSwap2Handler({providers: [backend], sealSecret: "s".repeat(32), guard: () => {}});
      const fetchImpl = (async (url: string, init: RequestInit) => {
        const res = await handle(String(url).split("/").pop()! as never, JSON.parse(String(init.body)), "u");
        return new Response(JSON.stringify(res.body), {status: res.status, headers: {"content-type": "application/json"}});
      }) as unknown as typeof fetch;
      return remoteProvider({name: "uniswapx", baseUrl: "https://api.example.test/swap2", fetchImpl, supportsSameChain: true, callTargets: () => [], spenders: () => [PERMIT2_ADDRESS], ...pins});
    };

    it("refuses a stub without the app's own build check (verifyBuild)", async () => {
      const log = fresh();
      await expect(protocol(wire({verifyPermit2Order, permit2OrderSpenders: () => PINNED}), account(log)).swap2(options)).rejects.toThrow(/needs the app's own validator/);
      expect(log.sent).toEqual([]);
    });

    it("refuses a stub without the app's witness hook and reactor pins", async () => {
      const log = fresh();
      await expect(protocol(wire({verifyBuild: () => null}), account(log)).swap2(options)).rejects.toThrow(/does not check its orders/);
      expect(log.sent).toEqual([]);
    });

    it("a backend whose venue lost the registration answer: maybe placed in the app too, nothing revoked; a 4xx is a refusal", async () => {
      const serve = (register: () => Promise<void>) => {
        const backend = provider(typed(), {name: "uniswapx", registerSignedOrder: register});
        const handle = createSwap2Handler({providers: [backend], sealSecret: "s".repeat(32), guard: () => {}});
        const fetchImpl = (async (url: string, init: RequestInit) => {
          const res = await handle(String(url).split("/").pop()! as never, JSON.parse(String(init.body)), "u");
          return new Response(JSON.stringify(res.body), {status: res.status, headers: {"content-type": "application/json"}});
        }) as unknown as typeof fetch;
        return remoteProvider({name: "uniswapx", baseUrl: "https://api.example.test/swap2", fetchImpl, supportsSameChain: true, callTargets: () => [], spenders: () => [PERMIT2_ADDRESS], verifyBuild: () => null, verifyPermit2Order, permit2OrderSpenders: () => PINNED});
      };
      const lost = Object.assign(new Error("uniswapx: the order may have been placed — POST /order got no answer (API unreachable (TypeError))"), {maybeSent: true});
      for (const register of [async () => { throw lost; }, async () => { throw new Error("boom"); }]) {
        const log = fresh();
        const err = await protocol(serve(register), account(log)).swap2(options).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(Swap2MaybeSentError);
        expect(log.sent.map((t) => t.data)).toEqual([approve(AMOUNT)]);
      }
      // The backend answers a refusal with 422: an answer, whatever its words ("timed out" is how a lost one reads).
      for (const text of ["uniswapx: the API refused the order (HTTP 400: invalid)", "uniswapx: the API refused the order (HTTP 400: order validation timed out)"]) {
        const log = fresh();
        const err = await protocol(serve(async () => { throw new Error(text); }), account(log)).swap2(options).catch((e: unknown) => e);
        expect(err).not.toBeInstanceOf(Swap2MaybeSentError);
        expect(err).toMatchObject({answered: true});
        expect((err as {maybeSent?: boolean}).maybeSent).toBeUndefined();
        expect(log.sent.map((t) => t.data)).toEqual([approve(AMOUNT), approve(0n)]);
      }
    });

    it("the stub marks a registration's outcome: a 5xx or `maybeSent` may be placed, any other answer is a refusal", async () => {
      const answer = async (status: number, body: unknown): Promise<{maybeSent?: boolean; answered?: boolean}> => {
        const stub = remoteProvider({name: "uniswapx", baseUrl: "https://api.example.test/swap2", fetchImpl: (async () => new Response(JSON.stringify(body), {status})) as unknown as typeof fetch});
        try { await stub.registerSignedOrder!("intent-1", "0x00"); } catch (e) { return e as {maybeSent?: boolean; answered?: boolean}; }
        throw new Error("the registration was not refused");
      };
      expect(await answer(502, {error: "the order may have been placed", maybeSent: true})).toMatchObject({maybeSent: true});
      expect(await answer(500, {error: "internal error"})).toMatchObject({maybeSent: true});
      expect((await answer(504, {error: "gateway timeout"})).answered).toBeUndefined();
      for (const [status, body] of [[422, {error: "uniswapx: the API refused the order (HTTP 400: order validation timed out)"}], [400, {error: "signature: not a hex signature"}], [403, {error: "swap id was not issued to this caller"}], [408, {error: "Request Timeout"}], [429, {error: "rate limited"}]] as const) {
        const err = await answer(status, body);
        expect(err).toMatchObject({answered: true});
        expect(err.maybeSent).toBeUndefined();
      }
    });

    it("signs a stub's order with the app's pins", async () => {
      const log = fresh();
      await protocol(wire({verifyBuild: () => null, verifyPermit2Order, permit2OrderSpenders: () => PINNED}), account(log)).swap2(options);
      expect(log.signed).toHaveLength(1);
    });
  });

  describe("cancel", () => {
    const ID = "awk1.uniswapx-test.intent-1";
    const cancelTx = (data: string): UnsignedTx => ({chain: "eip155:8453", to: PERMIT2_ADDRESS, value: "0", chainId: 8453, data});

    it("sends Permit2's invalidateUnorderedNonces for the order's nonce", async () => {
      const log = fresh();
      const data = permit2InvalidateNonceData(1993349034211658145963125924183154837597347434512716582915n);
      const p = provider(typed(), {buildCancel: async () => cancelTx(data), cancelTargets: () => [PERMIT2_ADDRESS]});
      expect(await protocol(p, account(log)).cancelSwap2(ID, account(log) as never, {onchain: true})).toMatchObject({mode: "onchain", chain: "eip155:8453"});
      expect(log.sent).toEqual([expect.objectContaining({to: PERMIT2_ADDRESS, data})]);
    });

    it("behind a backend: the stub asks the backend for the cancellation and holds it to the app's targets", async () => {
      const log = fresh();
      const data = permit2InvalidateNonceData(7n);
      const asked: unknown[] = [];
      const backend = provider(typed(), {name: "uniswapx", buildCancel: async (ref, o) => (asked.push([ref.intentId, o]), cancelTx(data))});
      const handle = createSwap2Handler({providers: [backend], sealSecret: "s".repeat(32), guard: () => {}});
      const fetchImpl = (async (url: string, init: RequestInit) => {
        const res = await handle(String(url).split("/").pop()! as never, JSON.parse(String(init.body)), "u");
        return new Response(JSON.stringify(res.body), {status: res.status, headers: {"content-type": "application/json"}});
      }) as unknown as typeof fetch;
      const stub = (targets: string[]) => remoteProvider({name: "uniswapx", baseUrl: "https://api.example.test/swap2", fetchImpl, supportsSameChain: true, cancelTargets: () => targets});
      const {intentId} = (await stub([]).getQuote({sourceChain: "eip155:8453", sourceToken: "USDC", destChain: "eip155:8453", destToken: WETH, amountIn: AMOUNT.toString(), destAddress: ME, dry: false}))!;
      const id = `awk1.uniswapx.${encodeURIComponent(intentId).replace(/\./g, "%2E")}`;
      expect(await protocol(stub([PERMIT2_ADDRESS]), account(log)).cancelSwap2(id, account(log) as never, {onchain: true})).toMatchObject({mode: "onchain"});
      expect(asked).toEqual([["intent-1", {owner: ME, onchain: true}]]);
      expect(log.sent).toEqual([expect.objectContaining({to: PERMIT2_ADDRESS, data})]);
      await expect(protocol(stub([REACTOR]), account(log)).cancelSwap2(id, account(log) as never, {onchain: true})).rejects.toThrow(/is not a contract 'uniswapx' declares/);
    });

    it("behind a backend: a provider that was switched off still builds the cancellation, and nothing else", async () => {
      const log = fresh();
      const data = permit2InvalidateNonceData(7n);
      let on = true;
      const backend = provider(typed(), {name: "uniswapx", enabled: () => on, buildCancel: async () => cancelTx(data)});
      const handle = createSwap2Handler({providers: [backend], sealSecret: "s".repeat(32), guard: () => {}});
      const fetchImpl = (async (url: string, init: RequestInit) => {
        const res = await handle(String(url).split("/").pop()! as never, JSON.parse(String(init.body)), "u");
        return new Response(JSON.stringify(res.body), {status: res.status, headers: {"content-type": "application/json"}});
      }) as unknown as typeof fetch;
      const stub = remoteProvider({name: "uniswapx", baseUrl: "https://api.example.test/swap2", fetchImpl, supportsSameChain: true, cancelTargets: () => [PERMIT2_ADDRESS]});
      const request = {sourceChain: "eip155:8453", sourceToken: "USDC", destChain: "eip155:8453", destToken: WETH, amountIn: AMOUNT.toString(), destAddress: ME, dry: false} as const;
      const {intentId} = (await stub.getQuote(request))!;
      on = false;
      const id = `awk1.uniswapx.${encodeURIComponent(intentId).replace(/\./g, "%2E")}`;
      expect(await protocol(stub, account(log)).cancelSwap2(id, account(log) as never, {onchain: true})).toMatchObject({mode: "onchain"});
      expect(log.sent).toEqual([expect.objectContaining({to: PERMIT2_ADDRESS, data})]);
      await expect(stub.getQuote(request)).rejects.toThrow(/403 .*is disabled/);
      await expect(stub.trackIntent({intentId})).rejects.toThrow(/403 .*is disabled/);
    });

    it("refuses any other Permit2 call as a cancellation: lockdown, a whole word of nonces, two bits, no bit, trailing bytes", async () => {
      const word = (n: bigint) => n.toString(16).padStart(64, "0");
      const lockdown = `0xcc53287f${word(32n)}${word(1n)}${USDC.slice(2).padStart(64, "0")}${"99".repeat(20).padStart(64, "0")}`;
      for (const data of [lockdown, `0x3ff9dcb1${word(1n)}${word((1n << 256n) - 1n)}`, `0x3ff9dcb1${word(1n)}${word(3n)}`, `0x3ff9dcb1${word(1n)}${word(0n)}`, `${permit2InvalidateNonceData(7n)}00`]) {
        const log = fresh();
        const p = provider(typed(), {buildCancel: async () => cancelTx(data), cancelTargets: () => [PERMIT2_ADDRESS]});
        await expect(protocol(p, account(log)).cancelSwap2(ID, account(log) as never, {onchain: true}), data.slice(0, 12)).rejects.toThrow(/exactly one nonce|moves tokens/);
        expect(log.sent).toEqual([]);
      }
    });

    it("still refuses a Permit2 approve as a cancellation", async () => {
      const log = fresh();
      const permit2Approve = `0x87517c45${USDC.slice(2).padStart(64, "0")}${"99".repeat(20).padStart(64, "0")}${"ff".repeat(20).padStart(64, "0")}${"ff".repeat(6).padStart(64, "0")}`;
      const p = provider(typed(), {buildCancel: async () => cancelTx(permit2Approve), cancelTargets: () => [PERMIT2_ADDRESS]});
      await expect(protocol(p, account(log)).cancelSwap2(ID, account(log) as never, {onchain: true})).rejects.toThrow(/moves tokens or grants an allowance/);
      expect(log.sent).toEqual([]);
    });
  });
});
