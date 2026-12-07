// What happens to an order after the quote: the engine's witness hook, the Permit2 allowance shared with the account's
// open orders, the status when the API cannot report on an order, and the on-chain cancellation.
import {afterEach, describe, expect, it, vi} from "vitest";
import {keccak256, stringToHex} from "viem";
import {privateKeyToAccount} from "viem/accounts";
import {PERMIT2_ADDRESS, permit2InvalidateNonceData, readPermit2WitnessOrder} from "@anywalletkit/protocol-swap2-core";
import {refusalOf} from "@anywalletkit/protocol-swap2-core/errors";
import type {Quote, QuoteParams} from "@anywalletkit/protocol-swap2-core/types";
import {encodeUniswapXOrder, uniswapXTypedData, type UniswapXOrder} from "../src/orders.js";
import {UNISWAPX_COSIGNERS, UNISWAPX_REACTORS, uniswapXCancelTargets, uniswapXIntentId, uniswapXKnownSpenders, uniswapXOrderHash, uniswapXPermit2OrderSpenders, uniswapXPins, uniswapXProvider, uniswapXVerifyPermit2Order} from "../src/provider.js";
import {UniswapXSwap2Protocol} from "../src/protocol.js";

const signer = privateKeyToAccount(keccak256(stringToHex("protocol-swap2-uniswapx test account")));
const ME = signer.address;
const OTHER = "0x5555555555555555555555555555555555555555";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WETH = "0x4200000000000000000000000000000000000006";
const ZERO = "0x0000000000000000000000000000000000000000";
const REACTOR = UNISWAPX_REACTORS[8453]!.Dutch_V3!;
const AMOUNT = 1_000_000n;
const MIN = 396_000_000_000_000n;

let nonce = 100n;
function order(over: (o: Extract<UniswapXOrder, {type: "Dutch_V3"}>) => void = () => {}): Extract<UniswapXOrder, {type: "Dutch_V3"}> {
  const now = BigInt(Math.floor(Date.now() / 1000));
  const curve = {relativeBlocks: 0n, relativeAmounts: []};
  const o: Extract<UniswapXOrder, {type: "Dutch_V3"}> = {
    type: "Dutch_V3",
    info: {reactor: REACTOR, swapper: ME, nonce: nonce++, deadline: now + 120n, additionalValidationContract: ZERO, additionalValidationData: "0x"},
    cosigner: UNISWAPX_COSIGNERS[8453]!, startingBaseFee: 0n,
    input: {token: USDC, startAmount: AMOUNT, curve, maxAmount: AMOUNT, adjustmentPerGweiBaseFee: 0n},
    outputs: [{token: WETH, startAmount: 400_000_000_000_000n, curve, recipient: ME, minAmount: MIN, adjustmentPerGweiBaseFee: 0n}],
    cosignerData: {decayStartBlock: 0n, exclusiveFiller: ZERO, exclusivityOverrideBps: 0n, inputAmount: 0n, outputAmounts: [0n]},
    cosignature: "0x",
  };
  over(o);
  return o;
}
/** The API: answers each /quote with the next order, accepts /order, and reports `status` (null: does not know it). */
function api(orders: UniswapXOrder[], status: () => Record<string, unknown> | null | "down" = () => null) {
  let i = 0;
  return (async (url: string) => {
    const json = (body: unknown, code = 200) => new Response(JSON.stringify(body), {status: code});
    if (url.endsWith("/quote")) {
      const o = orders[i++]!;
      return json({routing: "DUTCH_V3", quote: {encodedOrder: encodeUniswapXOrder(o), orderId: uniswapXOrderHash(o, 8453)}});
    }
    if (url.endsWith("/order")) return json({orderStatus: "open"}, 201);
    if (url.includes("/orders?orderId=")) {
      const s = status();
      if (s === "down") return json({detail: "unavailable"}, 503);
      return json({orders: s ? [{orderId: url.split("=")[1], ...s}] : []});
    }
    return json({}, 404);
  }) as unknown as typeof fetch;
}
const params = (over: Partial<QuoteParams> = {}): QuoteParams => ({
  sourceChain: "eip155:8453", destChain: "eip155:8453", sourceToken: "USDC", destToken: WETH, amountIn: AMOUNT.toString(), destAddress: ME, sender: ME, slippageBps: 100, dry: false, ...over,
} as QuoteParams);
async function place(p: ReturnType<typeof uniswapXProvider>): Promise<{q: Quote; approvalAmount: string | undefined}> {
  const q = (await p.getQuote(params()))!;
  const tx = await p.buildDeposit(q);
  const td = JSON.parse(tx.typedData!);
  const {EIP712Domain: _d, ...types} = td.types;
  await p.registerSignedOrder!(q.intentId, await signer.signTypedData({domain: td.domain, types, primaryType: td.primaryType, message: td.message} as never));
  return {q, approvalAmount: tx.approvalAmount};
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("uniswapXVerifyPermit2Order (the engine's hook)", () => {
  const checked = (o: UniswapXOrder) => readPermit2WitnessOrder(JSON.stringify(uniswapXTypedData(o, 8453)), {chainId: 8453, token: USDC, amount: AMOUNT, spender: REACTOR, self: ME});
  /** What the engine hands the hook for the quote of `o`: its id, and where its auction starts as the expected amount. */
  const expectFor = (o: UniswapXOrder, quote: Partial<Quote> = {}) => ({
    self: ME, recipient: ME, sourceToken: USDC, amount: AMOUNT, destToken: WETH, destChain: "eip155:8453", minDestAmount: MIN, chainId: 8453, now: Math.floor(Date.now() / 1000),
    quote: {intentId: uniswapXIntentId(o, 8453), destAmount: "400000000000000", ...quote} as Quote,
  });

  it("returns the order's witness rebuilt from this module's own types", () => {
    const o = order();
    const w = uniswapXVerifyPermit2Order(checked(o), expectFor(o));
    expect(w.type).toBe("V3DutchOrder");
    const lower = (v: unknown) => JSON.stringify(v).toLowerCase();
    expect(lower(w.witness)).toBe(lower(uniswapXTypedData(o, 8453).message.witness));
  });

  it("refuses an order that pays someone else, under the minimum, or with another cosigner", () => {
    const paysOther = order((o) => { o.outputs[0]!.recipient = OTHER; });
    expect(() => uniswapXVerifyPermit2Order(checked(paysOther), expectFor(paysOther))).toThrow(/pays another recipient/);
    const o = order();
    expect(() => uniswapXVerifyPermit2Order(checked(o), {...expectFor(o), minDestAmount: MIN + 1n})).toThrow(/under the minimum/);
    const cosigned = order((x) => { x.cosigner = OTHER; });
    expect(() => uniswapXVerifyPermit2Order(checked(cosigned), expectFor(cosigned))).toThrow(/names cosigner/);
  });

  it("refuses an order that is not the quoted one: same input, recipient and floor, its own nonce and a lower auction start", () => {
    const quoted = order();
    const swapped = order((o) => { o.outputs[0]!.startAmount = MIN; });
    const refused = (fn: () => unknown) => { try { fn(); } catch (e) { return e; } return null; };
    const another = refused(() => uniswapXVerifyPermit2Order(checked(swapped), expectFor(quoted)));
    expect((another as Error).message).toMatch(/not the one the quote was given for/);
    expect(refusalOf(another)?.reason).toBe("policy_refused");
    // Its own id, with the higher amount still shown as expected.
    const shown = refused(() => uniswapXVerifyPermit2Order(checked(swapped), expectFor(swapped)));
    expect((shown as Error).message).toMatch(/expected amount is not where the order's auction starts/);
    expect(refusalOf(shown)?.reason).toBe("price_check_failed");
    expect(uniswapXVerifyPermit2Order(checked(swapped), expectFor(swapped, {destAmount: MIN.toString()})).type).toBe("V3DutchOrder");
    // A quote without an order id, and an id with another nonce than its order's.
    expect(() => uniswapXVerifyPermit2Order(checked(quoted), {...expectFor(quoted), quote: {destAmount: "400000000000000"} as Quote})).toThrow(/not a UniswapX order id/);
    expect(() => uniswapXVerifyPermit2Order(checked(quoted), expectFor(quoted, {intentId: uniswapXIntentId(quoted, 8453).replace(/:\d+$/, ":7")}))).toThrow(/another deadline or nonce/);
  });

  it("names only the pinned reactors as spenders, Permit2 as the only cancel target, and labels them for signing policies", () => {
    expect(uniswapXPermit2OrderSpenders("eip155:8453")).toEqual([REACTOR]);
    expect(uniswapXPermit2OrderSpenders("eip155:137")).toEqual([]);
    expect(uniswapXCancelTargets("eip155:42161")).toEqual([PERMIT2_ADDRESS]);
    expect(uniswapXKnownSpenders(1)).toEqual({[UNISWAPX_REACTORS[1]!.Dutch_V2!]: "UniswapX reactor", [UNISWAPX_REACTORS[1]!.Dutch_V3!]: "UniswapX reactor"});
    expect(uniswapXPins).toMatchObject({verifyPermit2Order: uniswapXVerifyPermit2Order, permit2OrderSpenders: uniswapXPermit2OrderSpenders, cancelTargets: uniswapXCancelTargets});
  });
});

describe("the Permit2 allowance is shared with the account's open orders", () => {
  it("the first order asks for its input; the next one for its input plus what the open one may still pull", async () => {
    vi.stubGlobal("fetch", api([order(), order(), order((o) => { o.input.token = WETH; o.outputs[0]!.token = USDC; })]));
    const p = uniswapXProvider({apiKey: "k"});
    const first = await place(p);
    expect(first.approvalAmount).toBeUndefined();
    const q = (await p.getQuote(params()))!;
    expect((await p.buildDeposit(q)).approvalAmount).toBe((2n * AMOUNT).toString());
  });

  it("an expired open order no longer counts", async () => {
    vi.stubGlobal("fetch", api([order(), order()]));
    const p = uniswapXProvider({apiKey: "k"});
    await place(p);
    vi.useFakeTimers({now: Date.now() + 200_000, toFake: ["Date"]});
    vi.stubGlobal("fetch", api([order()]));
    const q = (await p.getQuote(params()))!;
    expect((await p.buildDeposit(q)).approvalAmount).toBeUndefined();
  });
});

describe("status", () => {
  it("an order the API cannot report on stays pending until its deadline, then is expired", async () => {
    let status: () => Record<string, unknown> | null | "down" = () => null;
    vi.stubGlobal("fetch", api([order()], () => status()));
    const p = uniswapXProvider({apiKey: "k"});
    const {q} = await place(p);
    expect((await p.trackIntent({intentId: q.intentId})).state).toBe("pending");
    status = () => "down";
    expect((await p.trackIntent({intentId: q.intentId})).state).toBe("pending");
    vi.useFakeTimers({now: Date.now() + 300_000, toFake: ["Date"]});
    expect((await p.trackIntent({intentId: q.intentId})).state).toBe("expired");
    status = () => ({orderStatus: "filled", txHash: `0x${"ab".repeat(32)}`});
    expect(await p.trackIntent({intentId: q.intentId})).toEqual({state: "completed", destTxHash: `0x${"ab".repeat(32)}`});
  });

  it("needs no memory of the order: one whose registration never reached this provider is expired after its deadline too", async () => {
    const o = order();
    vi.stubGlobal("fetch", api([]));
    const p = uniswapXProvider({apiKey: "k"});
    const id = uniswapXIntentId(o, 8453);
    expect(id).toBe(`uniswapx:8453:${uniswapXOrderHash(o, 8453)}:${o.info.deadline}:${o.info.nonce}`);
    expect((await p.trackIntent({intentId: id})).state).toBe("pending");
    vi.useFakeTimers({now: Date.now() + 239_000, toFake: ["Date"]}); // deadline + the 120 s margin, less a second
    expect((await p.trackIntent({intentId: id})).state).toBe("pending");
    vi.setSystemTime(Date.now() + 3_000);
    expect((await p.trackIntent({intentId: id})).state).toBe("expired");
  });
});

describe("cancel", () => {
  it("builds Permit2 invalidateUnorderedNonces for the order's nonce, for its swapper only, until the deadline", async () => {
    const o = order();
    vi.stubGlobal("fetch", api([o]));
    const p = uniswapXProvider({apiKey: "k"});
    const {q} = await place(p);
    expect(await p.buildCancel!({intentId: q.intentId}, {owner: ME, onchain: true})).toEqual({chain: "eip155:8453", to: PERMIT2_ADDRESS, value: "0", chainId: 8453, data: permit2InvalidateNonceData(o.info.nonce)});
    await expect(p.buildCancel!({intentId: q.intentId}, {owner: OTHER, onchain: true})).rejects.toThrow(/belongs to another account/);
    const unknown = await p.buildCancel!({intentId: `uniswapx:8453:0x${"00".repeat(32)}`}, {owner: ME, onchain: true}).catch((e: unknown) => e);
    expect(refusalOf(unknown)?.reason).toBe("policy_refused");
    vi.useFakeTimers({now: Date.now() + 200_000, toFake: ["Date"]});
    expect(await p.buildCancel!({intentId: q.intentId}, {owner: ME, onchain: true})).toBeNull();
  });

  it("needs no memory of the order: built from the id for an order this provider never saw, or quoted and never registered", async () => {
    const o = order();
    vi.stubGlobal("fetch", api([o]));
    const p = uniswapXProvider({apiKey: "k"});
    const id = uniswapXIntentId(o, 8453);
    const cancel = {chain: "eip155:8453", to: PERMIT2_ADDRESS, value: "0", chainId: 8453, data: permit2InvalidateNonceData(o.info.nonce)};
    expect(await p.buildCancel!({intentId: id}, {owner: ME, onchain: true})).toEqual(cancel);
    // Quoted and built here, its registration lost on the way: the app was told "maybe placed" and may cancel.
    const q = (await p.getQuote(params()))!;
    await p.buildDeposit(q);
    expect(q.intentId).toBe(id);
    expect(await p.buildCancel!({intentId: id}, {owner: ME, onchain: true})).toEqual(cancel);
    await expect(p.buildCancel!({intentId: id}, {owner: OTHER, onchain: true})).rejects.toThrow(/belongs to another account/);
    // Without a key (the provider switched off) the cancellation is still built; a chain without a pinned reactor is not.
    expect(await uniswapXProvider({}).buildCancel!({intentId: id}, {owner: ME, onchain: true})).toEqual(cancel);
    await expect(p.buildCancel!({intentId: id.replace(":8453:", ":137:")}, {owner: ME, onchain: true})).rejects.toThrow(/pinned reactor/);
    vi.useFakeTimers({now: Date.now() + 200_000, toFake: ["Date"]});
    expect(await p.buildCancel!({intentId: id}, {owner: ME, onchain: true})).toBeNull();
  });

  it("through the engine: one transaction to Permit2, after the swap placed the order", async () => {
    const o = order();
    vi.stubGlobal("fetch", api([o]));
    const sent: {to: string; data?: string}[] = [];
    const account = {
      getAddress: async () => ME, getChainId: async () => 8453, getBalance: async () => 10n ** 30n, getAllowance: async () => (1n << 256n) - 1n,
      sendTransaction: async (tx: {to: string; data?: string}) => { sent.push(tx); return {hash: `0x${String(sent.length).padStart(64, "0")}`}; },
      waitForTransaction: async () => {},
      signTypedData: async (td: never) => signer.signTypedData(td),
    };
    const p = new UniswapXSwap2Protocol(account as never, {fromChain: "eip155:8453", apiKey: "k"});
    const {id} = await p.swap2({fromToken: "USDC", toToken: WETH, toChain: 8453, recipient: ME, fromTokenAmount: AMOUNT, minAmountOut: MIN, slippage: 0.01});
    expect(sent).toEqual([]); // a max allowance to Permit2 is left as it is: no approval transaction
    expect(await p.cancelSwap2(id, account as never, {onchain: true})).toMatchObject({mode: "onchain"});
    expect(sent).toEqual([expect.objectContaining({to: PERMIT2_ADDRESS, data: permit2InvalidateNonceData(o.info.nonce)})]);
  });
});
