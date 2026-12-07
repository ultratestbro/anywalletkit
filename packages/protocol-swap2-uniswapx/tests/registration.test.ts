// Registration when POST /order loses its answer, the status of an order the API keeps checking, same-chain only at
// every check, and the provider's remaining refusals.
import {afterEach, describe, expect, it, vi} from "vitest";
import {keccak256, stringToHex} from "viem";
import {privateKeyToAccount} from "viem/accounts";
import {PERMIT2_ADDRESS, Swap2MaybeSentError, permit2InvalidateNonceData, readPermit2WitnessOrder} from "@anywalletkit/protocol-swap2-core";
import {refusalOf} from "@anywalletkit/protocol-swap2-core/errors";
import type {Quote, QuoteParams} from "@anywalletkit/protocol-swap2-core/types";
import {encodeUniswapXOrder, uniswapXTypedData, type UniswapXOrder} from "../src/orders.js";
import {UNISWAPX_COSIGNERS, UNISWAPX_REACTORS, uniswapXIntentId, uniswapXIntentStatus, uniswapXOrderHash, uniswapXProvider, uniswapXVerifyBuild, uniswapXVerifyPermit2Order} from "../src/provider.js";
import {UniswapXSwap2Protocol} from "../src/protocol.js";

const signer = privateKeyToAccount(keccak256(stringToHex("protocol-swap2-uniswapx registration account")));
const ME = signer.address;
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WETH = "0x4200000000000000000000000000000000000006";
const ZERO = "0x0000000000000000000000000000000000000000";
const REACTOR = UNISWAPX_REACTORS[8453]!.Dutch_V3!;
const AMOUNT = 1_000_000n;
const MIN = 396_000_000_000_000n;
const MAX = (1n << 256n) - 1n;

let nonce = 1000n;
function order(): Extract<UniswapXOrder, {type: "Dutch_V3"}> {
  const curve = {relativeBlocks: 0n, relativeAmounts: []};
  return {
    type: "Dutch_V3",
    info: {reactor: REACTOR, swapper: ME, nonce: nonce++, deadline: BigInt(Math.floor(Date.now() / 1000) + 120), additionalValidationContract: ZERO, additionalValidationData: "0x"},
    cosigner: UNISWAPX_COSIGNERS[8453]!, startingBaseFee: 0n,
    input: {token: USDC, startAmount: AMOUNT, curve, maxAmount: AMOUNT, adjustmentPerGweiBaseFee: 0n},
    outputs: [{token: WETH, startAmount: 400_000_000_000_000n, curve, recipient: ME, minAmount: MIN, adjustmentPerGweiBaseFee: 0n}],
    cosignerData: {decayStartBlock: 0n, exclusiveFiller: ZERO, exclusivityOverrideBps: 0n, inputAmount: 0n, outputAmounts: [0n]},
    cosignature: "0x",
  };
}

type OrderAnswer = "ok" | "lost" | number;
/** The API: a fresh order per /quote; /order answers as told; /orders knows the order only when `known`. */
function api(o: {order?: OrderAnswer; detail?: string; known?: boolean; redirected?: boolean} = {}) {
  const posted: string[] = [];
  const fetchImpl = (async (url: string) => {
    const json = (body: unknown, status = 200) => {
      const res = new Response(JSON.stringify(body), {status});
      if (o.redirected) Object.defineProperty(res, "redirected", {value: true});
      return res;
    };
    if (url.endsWith("/quote")) {
      const x = order();
      return json({routing: "DUTCH_V3", quote: {encodedOrder: encodeUniswapXOrder(x), orderId: uniswapXOrderHash(x, 8453)}});
    }
    if (url.endsWith("/order")) {
      posted.push(url);
      const a = o.order ?? "ok";
      if (a === "lost") throw new TypeError("fetch failed");
      return a === "ok" ? json({orderStatus: "open"}, 201) : json({detail: o.detail ?? "nope"}, a);
    }
    if (url.includes("/orders?orderId=")) return json({orders: o.known ? [{orderId: url.split("=")[1], orderStatus: "open"}] : []});
    return json({}, 404);
  }) as unknown as typeof fetch;
  return {posted, fetchImpl};
}
const params = (over: Partial<QuoteParams> = {}): QuoteParams => ({
  sourceChain: "eip155:8453", destChain: "eip155:8453", sourceToken: "USDC", destToken: WETH, amountIn: AMOUNT.toString(), destAddress: ME, sender: ME, slippageBps: 100, dry: false, ...over,
} as QuoteParams);
const approve = (amount: bigint) => `0x095ea7b3${PERMIT2_ADDRESS.slice(2).toLowerCase().padStart(64, "0")}${amount.toString(16).padStart(64, "0")}`;
function engine(allowance: bigint) {
  const sent: {to: string; data?: string}[] = [];
  const account = {
    getAddress: async () => ME, getChainId: async () => 8453, getBalance: async () => 10n ** 30n, getAllowance: async () => allowance,
    quoteSendTransaction: async () => ({fee: 1n}),
    sendTransaction: async (tx: {to: string; data?: string}) => { sent.push(tx); return {hash: `0x${String(sent.length).padStart(64, "0")}`}; },
    waitForTransaction: async () => {},
    signTypedData: async (td: never) => signer.signTypedData(td),
  };
  const p = new UniswapXSwap2Protocol(account as never, {fromChain: "eip155:8453", apiKey: "k"});
  const swap = () => p.swap2({fromToken: "USDC", toToken: WETH, toChain: 8453, recipient: ME, fromTokenAmount: AMOUNT, minAmountOut: MIN, slippage: 0.01});
  return {p, sent, account, swap};
}
async function signed(p: ReturnType<typeof uniswapXProvider>): Promise<{q: Quote; signature: string; td: ReturnType<typeof uniswapXTypedData>}> {
  const q = (await p.getQuote(params()))!;
  const tx = await p.buildDeposit(q);
  const td = JSON.parse(tx.typedData!);
  const {EIP712Domain: _d, ...types} = td.types;
  return {q, td, signature: await signer.signTypedData({domain: td.domain, types, primaryType: td.primaryType, message: td.message} as never)};
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("POST /order without an answer", () => {
  for (const [name, answer] of [["no answer", "lost"], ["a 502", 502]] as const) {
    it(`${name}, standing allowance: maybe placed (Swap2MaybeSentError), nothing sent or revoked`, async () => {
      const w = api({order: answer});
      vi.stubGlobal("fetch", w.fetchImpl);
      const {sent, swap} = engine(MAX);
      const err = await swap().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Swap2MaybeSentError);
      expect((err as Swap2MaybeSentError).id).toMatch(/uniswapx/);
      expect(sent).toEqual([]);
      expect(w.posted).toHaveLength(1);
    });

    it(`${name}, fresh allowance: the approval stays (no approve(Permit2, 0) while the order may be live)`, async () => {
      vi.stubGlobal("fetch", api({order: answer}).fetchImpl);
      const {sent, swap} = engine(0n);
      await expect(swap()).rejects.toBeInstanceOf(Swap2MaybeSentError);
      expect(sent.map((t) => t.data)).toEqual([approve(AMOUNT)]);
    });
  }

  it("asks GET /orders once: an order the API knows is placed", async () => {
    vi.stubGlobal("fetch", api({order: "lost", known: true}).fetchImpl);
    const {sent, swap} = engine(MAX);
    await swap();
    expect(sent).toEqual([]);
  });

  // The API's own words must not turn its refusal into a lost answer ("timed out" is how a lost answer reads).
  for (const [status, detail] of [[400, "nope"], [400, "order validation timed out"], [408, "Request Timeout"]] as const) {
    it(`a ${status} ("${detail}") is a refusal: the allowance it raised is put back`, async () => {
      vi.stubGlobal("fetch", api({order: status, detail}).fetchImpl);
      const {sent, swap} = engine(0n);
      const err = await swap().catch((e: unknown) => e);
      expect(err).not.toBeInstanceOf(Swap2MaybeSentError);
      expect((err as Error).message).toMatch(/refused the order/);
      expect(refusalOf(err)?.reason).toBe("policy_refused");
      expect(sent.map((t) => t.data)).toEqual([approve(AMOUNT), approve(0n)]);
    });
  }

  it("a refused order is not kept: the refusal is marked as an answer, and the order no longer counts toward the allowance", async () => {
    vi.stubGlobal("fetch", api({order: 400, detail: "order validation timed out"}).fetchImpl);
    const p = uniswapXProvider({apiKey: "k"});
    const first = await signed(p);
    const err = await p.registerSignedOrder!(first.q.intentId, first.signature).catch((e: unknown) => e);
    expect(err).toMatchObject({answered: true});
    expect((err as {maybeSent?: boolean}).maybeSent).toBeUndefined();
    await expect(p.buildDeposit(first.q)).resolves.toMatchObject({to: REACTOR});
    const next = (await p.getQuote(params()))!;
    expect((await p.buildDeposit(next)).approvalAmount).toBeUndefined();
  });

  it("a maybe-placed order is kept: it counts toward the next allowance, expires after its deadline and can be cancelled", async () => {
    vi.stubGlobal("fetch", api({order: "lost"}).fetchImpl);
    const p = uniswapXProvider({apiKey: "k"});
    const first = await signed(p);
    const err = await p.registerSignedOrder!(first.q.intentId, first.signature).catch((e: unknown) => e);
    expect((err as {maybeSent?: boolean}).maybeSent).toBe(true);
    expect((err as Error).cause).toBeInstanceOf(TypeError);
    await expect(p.buildDeposit(first.q)).rejects.toThrow(/signed and sent already/);
    const next = (await p.getQuote(params()))!;
    expect((await p.buildDeposit(next)).approvalAmount).toBe((2n * AMOUNT).toString());
    expect(await p.buildCancel!({intentId: first.q.intentId}, {owner: ME, onchain: true})).toMatchObject({to: PERMIT2_ADDRESS, data: permit2InvalidateNonceData(BigInt(first.td.message.nonce as string))});
    expect((await p.trackIntent({intentId: first.q.intentId})).state).toBe("pending");
    vi.useFakeTimers({now: Date.now() + 300_000, toFake: ["Date"]});
    expect((await p.trackIntent({intentId: first.q.intentId})).state).toBe("expired");
  });
});

describe("status", () => {
  it("insufficient-funds is not final: pending (the order service keeps checking it)", () => {
    expect(uniswapXIntentStatus({orderStatus: "insufficient-funds"})).toEqual({state: "pending"});
    expect(uniswapXIntentStatus({orderStatus: "error"})).toEqual({state: "failed"});
  });
});

describe("same-chain only, at every check", () => {
  it("getQuote refuses another destination chain before asking the API", async () => {
    const w = api();
    vi.stubGlobal("fetch", w.fetchImpl);
    const why: string[] = [];
    expect(await uniswapXProvider({apiKey: "k"}).getQuote({...params({destChain: "eip155:1"}), onRefusal: (x: string) => why.push(x)} as never)).toBeNull();
    expect(why.join()).toMatch(/same-chain swaps only/);
  });

  it("the engine's hook refuses a swap that delivers on another chain", () => {
    const o = order();
    const checked = readPermit2WitnessOrder(JSON.stringify(uniswapXTypedData(o, 8453)), {chainId: 8453, token: USDC, amount: AMOUNT, spender: REACTOR, self: ME});
    const e = {self: ME, recipient: ME, sourceToken: USDC, amount: AMOUNT, destToken: WETH, destChain: "eip155:1", minDestAmount: MIN, chainId: 8453, now: Math.floor(Date.now() / 1000), quote: {intentId: uniswapXIntentId(o, 8453), destAmount: "400000000000000"} as Quote};
    const err = (() => { try { uniswapXVerifyPermit2Order(checked, e); } catch (x) { return x; } return null; })();
    expect((err as Error).message).toMatch(/same-chain orders only/);
    expect(refusalOf(err)?.reason).toBe("unsupported_pair");
    expect(uniswapXVerifyPermit2Order(checked, {...e, destChain: "eip155:8453"}).type).toBe("V3DutchOrder");
  });

  it("verifyBuild refuses another destination chain", async () => {
    vi.stubGlobal("fetch", api().fetchImpl);
    const p = uniswapXProvider({apiKey: "k"});
    const q = (await p.getQuote(params()))!;
    const tx = await p.buildDeposit(q);
    expect(uniswapXVerifyBuild(q, tx, params())).toBeNull();
    expect(uniswapXVerifyBuild(q, tx, params({destChain: "eip155:1"}))).toMatch(/unsupported request/);
  });
});

describe("the provider's other refusals", () => {
  it("verifyBuild: a floor that is not the quote's minimum", async () => {
    vi.stubGlobal("fetch", api().fetchImpl);
    const p = uniswapXProvider({apiKey: "k"});
    const q = (await p.getQuote(params()))!;
    const tx = await p.buildDeposit(q);
    expect(uniswapXVerifyBuild({...q, minDestAmount: (MIN - 1n).toString()}, tx, params())).toMatch(/floor is not the quote's minimum/);
  });

  it("registration: a signature that is not 65 bytes, and an order about to expire; nothing posted", async () => {
    const w = api();
    vi.stubGlobal("fetch", w.fetchImpl);
    const p = uniswapXProvider({apiKey: "k"});
    const {q, td, signature} = await signed(p);
    await expect(p.registerSignedOrder!(q.intentId, `${signature}00`)).rejects.toThrow(/not 65 bytes/);
    await expect(p.registerSignedOrder!(q.intentId, signature.slice(0, -2))).rejects.toThrow(/not 65 bytes/);
    vi.useFakeTimers({now: (Number(td.message.deadline) - 14) * 1000, toFake: ["Date"]});
    const err = await p.registerSignedOrder!(q.intentId, signature).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/expire before a filler/);
    expect(refusalOf(err)?.reason).toBe("quote_expired");
    expect(w.posted).toEqual([]);
  });

  it("a second build of a placed order", async () => {
    vi.stubGlobal("fetch", api().fetchImpl);
    const p = uniswapXProvider({apiKey: "k"});
    const {q, signature} = await signed(p);
    await p.registerSignedOrder!(q.intentId, signature);
    await expect(p.buildDeposit(q)).rejects.toThrow(/signed and sent already/);
  });

  it("an answer that came through a redirect", async () => {
    vi.stubGlobal("fetch", api({redirected: true}).fetchImpl);
    const why: string[] = [];
    expect(await uniswapXProvider({apiKey: "k"}).getQuote({...params(), onRefusal: (x: string) => why.push(x)} as never)).toBeNull();
    expect(why.join()).toMatch(/through a redirect/);
  });
});
