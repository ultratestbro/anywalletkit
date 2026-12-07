import {afterEach, describe, expect, it, vi} from "vitest";
import {keccak256, recoverTypedDataAddress, stringToHex} from "viem";
import {privateKeyToAccount} from "viem/accounts";
import {PERMIT2_ADDRESS} from "@anywalletkit/protocol-swap2-core";
import type {Swap2ExecutionPlan} from "@anywalletkit/protocol-swap2-core/swap2/base";
import type {Quote, QuoteParams} from "@anywalletkit/protocol-swap2-core/types";
import {describeProtocolModule} from "@anywalletkit/conformance";
import {encodeUniswapXOrder, uniswapXTypedData, type UniswapXOrder} from "../src/orders.js";
import {UNISWAPX_COSIGNERS, UNISWAPX_REACTORS, uniswapXIntentId, uniswapXOrderHash, uniswapXProvider, uniswapXVerifyBuild} from "../src/provider.js";
import {UniswapXSwap2Protocol} from "../src/protocol.js";

const signer = privateKeyToAccount(keccak256(stringToHex("protocol-swap2-uniswapx test account")));
const other = privateKeyToAccount(keccak256(stringToHex("protocol-swap2-uniswapx another account")));
const ME = signer.address;
const KEY = "test-key";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WETH = "0x4200000000000000000000000000000000000006";
const ZERO = "0x0000000000000000000000000000000000000000";
const REACTOR = UNISWAPX_REACTORS[8453]!.Dutch_V3!;
const AMOUNT = 1_000_000n;
const MIN = 396_000_000_000_000n;
const curve = {relativeBlocks: 0n, relativeAmounts: []};

function v3Order(over: (o: Extract<UniswapXOrder, {type: "Dutch_V3"}>) => void = () => {}): UniswapXOrder {
  const now = BigInt(Math.floor(Date.now() / 1000));
  const o: Extract<UniswapXOrder, {type: "Dutch_V3"}> = {
    type: "Dutch_V3",
    info: {reactor: REACTOR, swapper: ME, nonce: 1993349034211658145963125924183154837597347434512716582915n, deadline: now + 120n, additionalValidationContract: ZERO, additionalValidationData: "0x"},
    cosigner: UNISWAPX_COSIGNERS[8453]!, startingBaseFee: 0n,
    input: {token: USDC, startAmount: AMOUNT, curve, maxAmount: AMOUNT, adjustmentPerGweiBaseFee: 0n},
    outputs: [{token: WETH, startAmount: 400_000_000_000_000n, curve: {relativeBlocks: 2n | (6n << 16n), relativeAmounts: [1_000_000_000_000n, 4_000_000_000_000n]}, recipient: ME, minAmount: MIN, adjustmentPerGweiBaseFee: 0n}],
    cosignerData: {decayStartBlock: 0n, exclusiveFiller: ZERO, exclusivityOverrideBps: 0n, inputAmount: 0n, outputAmounts: [0n]},
    cosignature: "0x",
  };
  over(o);
  return o;
}

interface World {routing: string; order: UniswapXOrder; orderId?: string; submitted: {signature: string; routing: string; quote: {encodedOrder: string}}[]; quoteBodies: Record<string, unknown>[]; status: Record<string, unknown> | null; headers: Record<string, string>[]}
const world = (order: UniswapXOrder = v3Order(), routing = "DUTCH_V3"): World => ({routing, order, submitted: [], quoteBodies: [], status: null, headers: []});
function stub(w: World): typeof fetch {
  return (async (url: string, init: {method: string; body?: string; headers: Record<string, string>}) => {
    w.headers.push(init.headers);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {status});
    if (url.endsWith("/quote")) {
      w.quoteBodies.push(JSON.parse(init.body!));
      return json({requestId: "r", routing: w.routing, quote: {encodedOrder: encodeUniswapXOrder(w.order), orderId: w.orderId ?? uniswapXOrderHash(w.order, 8453), quoteId: "q-1", expectedAmountOut: "400000000000000"}});
    }
    if (url.endsWith("/order")) {
      w.submitted.push(JSON.parse(init.body!));
      return json({requestId: "r", orderId: uniswapXOrderHash(w.order, 8453), orderStatus: "open"}, 201);
    }
    if (url.includes("/orders?orderId=")) return json({requestId: "r", orders: w.status ? [{orderId: uniswapXOrderHash(w.order, 8453), ...w.status}] : []});
    return json({detail: "not found"}, 404);
  }) as unknown as typeof fetch;
}
afterEach(() => vi.unstubAllGlobals());

const params = (over: Partial<QuoteParams> = {}): QuoteParams => ({
  sourceChain: "eip155:8453", destChain: "eip155:8453", sourceToken: "USDC", destToken: WETH, amountIn: AMOUNT.toString(),
  destAddress: ME, sender: ME, slippageBps: 100, dry: false, ...over,
} as QuoteParams);

describe("uniswapXProvider", () => {
  it("quotes a checked order: the floor is the order's minAmount, the request carries the key header and UniswapX routing only", async () => {
    const w = world();
    vi.stubGlobal("fetch", stub(w));
    const q = (await uniswapXProvider({apiKey: KEY}).getQuote(params()))!;
    expect(q.minDestAmount).toBe(MIN.toString());
    expect(q.destAmount).toBe("400000000000000");
    expect(q.gasless).toBe(true);
    expect(w.headers[0]!["x-api-key"]).toBe(KEY);
    expect(w.quoteBodies[0]).toMatchObject({type: "EXACT_INPUT", tokenIn: USDC, tokenOut: WETH, swapper: ME, slippageTolerance: 1, protocols: ["UNISWAPX_LATEST"]});
  });

  const refusals: [string, World, RegExp][] = [
    ["a classic route", world(v3Order(), "CLASSIC"), /routed the swap as CLASSIC/],
    ["an order for another swapper", world(v3Order((o) => { o.info.swapper = other.address; })), /swapper is not the signing account/],
    ["an order that pays someone else", world(v3Order((o) => { o.outputs[0]!.recipient = other.address; })), /pays another recipient/],
    ["an order with a fee output", world(v3Order((o) => { o.outputs.push({...o.outputs[0]!, recipient: other.address, startAmount: 1n, minAmount: 1n}); })), /2 outputs/],
    ["an order whose maxAmount lets the reactor pull more", world(v3Order((o) => { o.input.maxAmount = AMOUNT * 2n; })), /input is not exactly/],
    ["a V3 order named for Ethereum's reactor", world(v3Order((o) => { o.info.reactor = UNISWAPX_REACTORS[1]!.Dutch_V3!; })), /not the pinned Dutch_V3 reactor/],
    ["an order with another cosigner", world(v3Order((o) => { o.cosigner = other.address; })), /names cosigner .* not the one pinned/],
    ["a Priority route (not shipped)", world(v3Order(), "PRIORITY"), /routed the swap as PRIORITY/],
    ["a floor beyond the slippage", world(v3Order((o) => { o.outputs[0]!.minAmount = 380_000_000_000_000n; })), /beyond the 100 bps slippage/],
    ["an orderId that is not the order's hash", {...world(), orderId: `0x${"11".repeat(32)}`}, /orderId is not the hash/],
  ];
  for (const [name, w, why] of refusals) {
    it(`refuses ${name}`, async () => {
      vi.stubGlobal("fetch", stub(w));
      const notes: string[] = [];
      expect(await uniswapXProvider({apiKey: KEY}).getQuote(params({onRefusal: (t: string) => notes.push(t)}))).toBeNull();
      expect(notes.join(" ")).toMatch(why);
    });
  }

  it("registers only a signature by the swapper over this exact order", async () => {
    const w = world();
    vi.stubGlobal("fetch", stub(w));
    const p = uniswapXProvider({apiKey: KEY});
    const q = (await p.getQuote(params()))!;
    const tx = await p.buildDeposit(q);
    expect(tx).toMatchObject({to: REACTOR, approvalAddress: PERMIT2_ADDRESS, value: "0"});
    const td = JSON.parse(tx.typedData!);
    const {EIP712Domain: _d, ...types} = td.types;
    const sign = (a: typeof signer) => a.signTypedData({domain: td.domain, types, primaryType: td.primaryType, message: td.message} as never);
    await expect(p.registerSignedOrder!(q.intentId, await sign(other))).rejects.toThrow(/not signed by its swapper/);
    expect(w.submitted).toHaveLength(0);
    await p.registerSignedOrder!(q.intentId, await sign(signer));
    expect(w.submitted).toHaveLength(1);
    expect(w.submitted[0]).toMatchObject({routing: "DUTCH_V3", quote: {encodedOrder: encodeUniswapXOrder(w.order)}});
  });

  it("refuses a key under React Native", () => {
    vi.stubGlobal("HermesInternal", {});
    expect(() => uniswapXProvider({apiKey: KEY})).toThrow(/belongs on a server/);
  });
});

describe("uniswapXVerifyBuild (the app's check of a backend's build)", () => {
  /** The quote a backend gives for `order`: its id, its floor, and where its auction starts as the expected amount. */
  const quoteFor = (order: UniswapXOrder, over: Partial<Quote> = {}) =>
    ({intentId: uniswapXIntentId(order, 8453), destAmount: "400000000000000", minDestAmount: MIN.toString(), providerData: {swapper: ME}, ...over}) as unknown as Quote;
  const build = (order: UniswapXOrder, over: Record<string, unknown> = {}) => ({chain: "eip155:8453", to: REACTOR, value: "0", chainId: 8453, approvalAddress: PERMIT2_ADDRESS, typedData: JSON.stringify(uniswapXTypedData(order, 8453)), ...over});
  it("accepts the order this module would build for the request, under the id a backend sends (with its intent token)", () => {
    const o = v3Order();
    expect(uniswapXVerifyBuild(quoteFor(o), build(o), params())).toBeNull();
    expect(uniswapXVerifyBuild(quoteFor(o, {intentId: `${uniswapXIntentId(o, 8453)}~${"ab".repeat(16)}`}), build(o), params())).toBeNull();
  });
  it("refuses a request that does not name the signing account (the backend's word is not taken)", () => {
    const o = v3Order();
    expect(uniswapXVerifyBuild(quoteFor(o), build(o), params({sender: undefined} as never))).toMatch(/signing account is not known/);
  });
  it("refuses another spender, another reactor, another recipient, a lower floor", () => {
    const o = v3Order();
    expect(uniswapXVerifyBuild(quoteFor(o), build(o, {approvalAddress: REACTOR}), params())).toMatch(/another spender than Permit2/);
    expect(uniswapXVerifyBuild(quoteFor(o), build(o, {to: UNISWAPX_REACTORS[1]!.Dutch_V3}), params())).toMatch(/another reactor/);
    const paysOther = v3Order((x) => { x.outputs[0]!.recipient = other.address; });
    expect(uniswapXVerifyBuild(quoteFor(paysOther), build(paysOther), params())).toMatch(/pays another recipient/);
    const lower = v3Order((x) => { x.outputs[0]!.minAmount = MIN - 1n; });
    expect(uniswapXVerifyBuild(quoteFor(lower), build(lower), params())).toMatch(/under the minimum/);
  });
  it("refuses an order that is not the quoted one: same input, recipient and floor, its own nonce and a lower auction start", () => {
    const quoted = v3Order();
    const swapped = v3Order((x) => { x.info.nonce += 1n; x.outputs[0]!.startAmount = MIN; x.outputs[0]!.curve = curve; });
    expect(uniswapXVerifyBuild(quoteFor(quoted), build(swapped), params())).toMatch(/not the one the quote was given for/);
    // Its own id, with the higher amount still shown as expected.
    expect(uniswapXVerifyBuild(quoteFor(swapped), build(swapped), params())).toMatch(/expected amount is not where the order's auction starts/);
    expect(uniswapXVerifyBuild(quoteFor(swapped, {destAmount: MIN.toString()}), build(swapped), params())).toBeNull();
  });
  it("refuses a quote id that is not the order's: another chain, deadline or nonce, or not an order id at all", () => {
    const o = v3Order();
    const [name, chain, hash, deadline, nonce] = uniswapXIntentId(o, 8453).split(":");
    const withId = (...parts: (string | undefined)[]) => uniswapXVerifyBuild(quoteFor(o, {intentId: parts.join(":")}), build(o), params());
    expect(withId(name, chain, hash, deadline, nonce)).toBeNull();
    expect(withId(name, "1", hash, deadline, nonce)).toMatch(/not the one the quote was given for/);
    expect(withId(name, chain, hash, String(Number(deadline) + 1), nonce)).toMatch(/another deadline or nonce/);
    expect(withId(name, chain, hash, deadline, "7")).toMatch(/another deadline or nonce/);
    expect(withId(name, chain, hash)).toMatch(/not a UniswapX order id/);
    expect(withId(name, chain, hash, deadline, (1n << 256n).toString())).toMatch(/not a UniswapX order id/);
  });
});

describe("UniswapX through the swap2 engine", () => {
  it("USDC → WETH on Base: an exact approval to Permit2, one witness signature, submitted and tracked", async () => {
    const w = world();
    vi.stubGlobal("fetch", stub(w));
    const sent: {to: string; data?: string}[] = [];
    const signed: {primaryType: string; signature: string}[] = [];
    const plans: Swap2ExecutionPlan[] = [];
    const account = {
      getAddress: async () => ME,
      getChainId: async () => 8453,
      getBalance: async () => 10n ** 30n,
      getAllowance: async () => 0n,
      sendTransaction: async (tx: {to: string; data?: string}) => { sent.push(tx); return {hash: `0x${String(sent.length).padStart(64, "0")}`}; },
      waitForTransaction: async () => {},
      signTypedData: async (td: {domain: Record<string, unknown>; types: Record<string, unknown>; primaryType: string; message: Record<string, unknown>}) => {
        const signature = await signer.signTypedData(td as never);
        expect(await recoverTypedDataAddress({...td, signature} as never)).toBe(ME);
        signed.push({primaryType: td.primaryType, signature});
        return signature;
      },
    };
    const p = new UniswapXSwap2Protocol(account as never, {fromChain: "eip155:8453", apiKey: KEY, reviewExecution: async (plan) => { plans.push(plan); }});
    const result = await p.swap2({fromToken: "USDC", toToken: WETH, toChain: 8453, recipient: ME, fromTokenAmount: AMOUNT, minAmountOut: MIN, slippage: 0.01});
    expect(plans[0]!.approvals).toEqual([expect.objectContaining({spender: PERMIT2_ADDRESS, amount: AMOUNT})]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to.toLowerCase()).toBe(USDC.toLowerCase());
    expect(signed).toEqual([expect.objectContaining({primaryType: "PermitWitnessTransferFrom"})]);
    expect(w.submitted).toHaveLength(1);
    expect(result.toTokenAmountMin).toBe(MIN);
    w.status = {orderStatus: "filled", txHash: `0x${"cd".repeat(32)}`};
    expect((await p.getSwap2Status(result.id)).status).toBe("completed");
  });
});

describeProtocolModule("protocol-swap2-uniswapx", {
  type: "swap2",
  Protocol: UniswapXSwap2Protocol,
  config: {fromChain: "eip155:8453", skipAccountChainCheck: true, apiKey: KEY},
  samples: {getSupportedChains: []}, mustResolve: ["getSupportedChains"],
});
