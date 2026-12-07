// UniswapX behind a backend: the app runs `remoteProvider({name: "uniswapx", ...uniswapXPins})`, the backend runs
// `createSwap2Handler` over `uniswapXProvider({apiKey})`. What the app is told, and can still do, when a registration
// is lost or refused, and that it signs only the order it was quoted.
import {afterEach, describe, expect, it, vi} from "vitest";
import {keccak256, stringToHex} from "viem";
import {privateKeyToAccount} from "viem/accounts";
import {PERMIT2_ADDRESS, Swap2MaybeSentError, permit2InvalidateNonceData} from "@anywalletkit/protocol-swap2-core";
import {refusalOf} from "@anywalletkit/protocol-swap2-core/errors";
import {remoteProvider} from "@anywalletkit/protocol-swap2-core/remote";
import {createSwap2Handler} from "@anywalletkit/protocol-swap2-core/server";
import {SingleProviderSwap2} from "@anywalletkit/protocol-swap2-core/swap2/single";
import type {CrossChainProvider} from "@anywalletkit/protocol-swap2-core/types";
import {encodeUniswapXOrder, uniswapXTypedData, type UniswapXOrder} from "../src/orders.js";
import {UNISWAPX_COSIGNERS, UNISWAPX_REACTORS, uniswapXOrderHash, uniswapXPins, uniswapXProvider} from "../src/provider.js";

const signer = privateKeyToAccount(keccak256(stringToHex("protocol-swap2-uniswapx backend account")));
const ME = signer.address;
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WETH = "0x4200000000000000000000000000000000000006";
const ZERO = "0x0000000000000000000000000000000000000000";
const REACTOR = UNISWAPX_REACTORS[8453]!.Dutch_V3!;
const AMOUNT = 1_000_000n;
const MIN = 396_000_000_000_000n;

let nonce = 7000n;
function order(over: (o: Extract<UniswapXOrder, {type: "Dutch_V3"}>) => void = () => {}): Extract<UniswapXOrder, {type: "Dutch_V3"}> {
  const curve = {relativeBlocks: 0n, relativeAmounts: []};
  const o: Extract<UniswapXOrder, {type: "Dutch_V3"}> = {
    type: "Dutch_V3",
    info: {reactor: REACTOR, swapper: ME, nonce: nonce++, deadline: BigInt(Math.floor(Date.now() / 1000) + 120), additionalValidationContract: ZERO, additionalValidationData: "0x"},
    cosigner: UNISWAPX_COSIGNERS[8453]!, startingBaseFee: 0n,
    input: {token: USDC, startAmount: AMOUNT, curve, maxAmount: AMOUNT, adjustmentPerGweiBaseFee: 0n},
    outputs: [{token: WETH, startAmount: 400_000_000_000_000n, curve, recipient: ME, minAmount: MIN, adjustmentPerGweiBaseFee: 0n}],
    cosignerData: {decayStartBlock: 0n, exclusiveFiller: ZERO, exclusivityOverrideBps: 0n, inputAmount: 0n, outputAmounts: [0n]},
    cosignature: "0x",
  };
  over(o);
  return o;
}

/** The Trading API as the backend sees it: a fresh order per /quote, /order answers as told, /orders knows nothing. */
function tradingApi(o: {order?: {status: number; detail: string}; quote?: (o: Extract<UniswapXOrder, {type: "Dutch_V3"}>) => void} = {}) {
  const calls: string[] = [];
  const quoted: UniswapXOrder[] = [];
  const fetchImpl = (async (url: string, init?: {method?: string}) => {
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {status});
    calls.push(`${init?.method ?? "GET"} ${url.replace(/^https:\/\/[^/]+\/v1/, "").replace(/=0x.*/, "=")}`);
    if (url.endsWith("/quote")) {
      const x = order(o.quote);
      quoted.push(x);
      return json({routing: "DUTCH_V3", quote: {encodedOrder: encodeUniswapXOrder(x), orderId: uniswapXOrderHash(x, 8453)}});
    }
    if (url.endsWith("/order")) return o.order ? json({detail: o.order.detail}, o.order.status) : json({orderStatus: "open"}, 201);
    if (url.includes("/orders?orderId=")) return json({orders: []});
    return json({}, 404);
  }) as unknown as typeof fetch;
  return {calls, quoted, fetchImpl};
}

type Wire = (action: string, respond: () => Promise<Response>) => Promise<Response>;
/** The app's engine over a stub of `backend`; `wire` stands between them (it may lose a request or its answer). */
function app(backend: CrossChainProvider, allowance: bigint, wire: Wire = (_action, respond) => respond()) {
  const handle = createSwap2Handler({providers: [backend], sealSecret: "s".repeat(32), guard: () => {}});
  const fetchImpl = (async (url: string, init: {body: string}) => {
    const action = url.split("/").pop()!;
    return wire(action, async () => {
      const res = await handle(action, JSON.parse(init.body), "user-1");
      return new Response(JSON.stringify(res.body), {status: res.status, headers: {"content-type": "application/json"}});
    });
  }) as unknown as typeof fetch;
  const stub = remoteProvider({name: "uniswapx", baseUrl: "https://api.example.test/swap2", fetchImpl, supportsSameChain: true, ...uniswapXPins});
  class App extends SingleProviderSwap2 {
    protected readonly provider = stub;
    protected override chainSupported(): boolean { return true; }
  }
  const sent: {to: string; data?: string}[] = [];
  const account = {
    getAddress: async () => ME, getChainId: async () => 8453, getBalance: async () => 10n ** 30n, getAllowance: async () => allowance,
    quoteSendTransaction: async () => ({fee: 1n}),
    sendTransaction: async (tx: {to: string; data?: string}) => { sent.push(tx); return {hash: `0x${String(sent.length).padStart(64, "0")}`}; },
    waitForTransaction: async () => {},
    signTypedData: async (td: never) => signer.signTypedData(td),
  };
  const p = new App(account as never, {fromChain: "eip155:8453"});
  const swap = () => p.swap2({fromToken: "USDC", toToken: WETH, toChain: 8453, recipient: ME, fromTokenAmount: AMOUNT, minAmountOut: MIN, slippage: 0.01});
  return {p, account, sent, swap};
}
const approve = (amount: bigint) => `0x095ea7b3${PERMIT2_ADDRESS.slice(2).toLowerCase().padStart(64, "0")}${amount.toString(16).padStart(64, "0")}`;
const lost = () => { throw new TypeError("Network request failed"); }; // React Native's lost request
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("UniswapX behind a backend", () => {
  it("places an order: one approval, one signature, registered through the backend", async () => {
    const api = tradingApi();
    vi.stubGlobal("fetch", api.fetchImpl);
    const {sent, swap} = app(uniswapXProvider({apiKey: "k"}), 0n);
    const {id} = await swap();
    expect(id).toMatch(/uniswapx/);
    expect(sent.map((t) => t.data)).toEqual([approve(AMOUNT)]);
    expect(api.calls.filter((c) => c.startsWith("POST"))).toEqual(["POST /quote", "POST /order"]);
  });

  for (const [name, when] of [["the request never reaches the backend", "before"], ["the backend's answer is lost", "after"]] as const) {
    it(`a lost registration (${name}): maybe placed, expired after its deadline, and it can be cancelled`, async () => {
      const api = tradingApi();
      vi.stubGlobal("fetch", api.fetchImpl);
      const {p, account, sent, swap} = app(uniswapXProvider({apiKey: "k"}), 0n, async (action, respond) => {
        if (action !== "register") return respond();
        if (when === "after") await respond();
        return lost();
      });
      const err = await swap().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Swap2MaybeSentError);
      const id = (err as Swap2MaybeSentError).id!;
      // The allowance stays: the order may be live.
      expect(sent.map((t) => t.data)).toEqual([approve(AMOUNT)]);
      expect(api.calls.includes("POST /order")).toBe(when === "after");
      expect((await p.getSwap2Status(id)).status).toBe("pending");
      // Cancelled by the account while it may still fill: Permit2's nonce of exactly this order.
      expect(await p.cancelSwap2(id, account as never, {onchain: true})).toMatchObject({mode: "onchain"});
      expect(sent[1]).toMatchObject({to: PERMIT2_ADDRESS, data: permit2InvalidateNonceData(api.quoted[0]!.info.nonce)});
      vi.useFakeTimers({now: Date.now() + 400_000, toFake: ["Date"]});
      expect((await p.getSwap2Status(id)).status).toBe("expired");
    });
  }

  it("a restarted backend (no memory of the order) still reports and cancels a placed order", async () => {
    const api = tradingApi();
    vi.stubGlobal("fetch", api.fetchImpl);
    const first = app(uniswapXProvider({apiKey: "k"}), 0n);
    const {id} = await first.swap();
    const restarted = app(uniswapXProvider({apiKey: "k"}), 0n);
    expect((await restarted.p.getSwap2Status(id)).status).toBe("pending");
    expect(await restarted.p.cancelSwap2(id, restarted.account as never, {onchain: true})).toMatchObject({mode: "onchain"});
    expect(restarted.sent).toEqual([expect.objectContaining({to: PERMIT2_ADDRESS, data: permit2InvalidateNonceData(api.quoted[0]!.info.nonce)})]);
    vi.useFakeTimers({now: Date.now() + 400_000, toFake: ["Date"]});
    expect((await restarted.p.getSwap2Status(id)).status).toBe("expired");
  });

  it("a backend whose provider is switched off still builds the cancellation", async () => {
    const api = tradingApi();
    vi.stubGlobal("fetch", api.fetchImpl);
    const first = app(uniswapXProvider({apiKey: "k"}), 0n);
    const {id} = await first.swap();
    const off = app(uniswapXProvider({apiKey: "k", enabled: false}), 0n);
    expect(await off.p.cancelSwap2(id, off.account as never, {onchain: true})).toMatchObject({mode: "onchain"});
    expect(off.sent).toEqual([expect.objectContaining({to: PERMIT2_ADDRESS, data: permit2InvalidateNonceData(api.quoted[0]!.info.nonce)})]);
    await expect(off.swap()).rejects.toThrow();
  });

  // The API's own words must not turn its refusal into a lost answer: the backend answers 422, the stub reads an answer.
  for (const detail of ["invalid signature", "order validation timed out"]) {
    it(`a refused registration ("${detail}") is a refusal: the allowance it raised is put back`, async () => {
      vi.stubGlobal("fetch", tradingApi({order: {status: 400, detail}}).fetchImpl);
      const statuses: number[] = [];
      const {sent, swap} = app(uniswapXProvider({apiKey: "k"}), 0n, async (action, respond) => {
        const res = await respond();
        if (action === "register") statuses.push(res.status);
        return res;
      });
      const err = await swap().catch((e: unknown) => e);
      expect(statuses).toEqual([422]);
      expect(err).not.toBeInstanceOf(Swap2MaybeSentError);
      expect(err).toMatchObject({answered: true});
      expect(refusalOf(err)?.reason).toBe("policy_refused");
      expect(sent.map((t) => t.data)).toEqual([approve(AMOUNT), approve(0n)]);
    });
  }

  it("a backend that builds another order than the one it quoted is refused before any approval", async () => {
    vi.stubGlobal("fetch", tradingApi().fetchImpl);
    const honest = uniswapXProvider({apiKey: "k"});
    // Same input, recipient and floor; its own nonce, and an auction that starts at the floor instead of above it.
    const swapping: CrossChainProvider = {
      ...honest,
      async buildDeposit(quote) {
        const tx = await honest.buildDeposit(quote);
        return {...tx, typedData: JSON.stringify(uniswapXTypedData(order((o) => { o.outputs[0]!.startAmount = MIN; }), 8453))};
      },
    };
    const {sent, swap} = app(swapping, 0n);
    const err = await swap().catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/fails this app's own check — the order is not the one the quote was given for/);
    expect(refusalOf(err)?.reason).toBe("policy_refused");
    expect(sent).toEqual([]);
  });

  it("a backend that shows a higher expected amount than its order's auction start is refused before any approval", async () => {
    // The order's auction starts at 398; the backend shows 400 as expected (still within the slippage over the floor).
    vi.stubGlobal("fetch", tradingApi({quote: (o) => { o.outputs[0]!.startAmount = 398_000_000_000_000n; }}).fetchImpl);
    const honest = uniswapXProvider({apiKey: "k"});
    const flattering: CrossChainProvider = {
      ...honest,
      async getQuote(params, signal) {
        const q = await honest.getQuote(params, signal);
        return q && {...q, destAmount: "400000000000000"};
      },
    };
    const {sent, swap} = app(flattering, 0n);
    const err = await swap().catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/expected amount is not where the order's auction starts/);
    expect(refusalOf(err)?.reason).toBe("price_check_failed");
    expect(sent).toEqual([]);
  });
});
