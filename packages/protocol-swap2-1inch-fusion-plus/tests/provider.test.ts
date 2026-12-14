import {afterEach, describe, expect, it, vi} from "vitest";
import {encodeAbiParameters, type Hex} from "viem";
import {privateKeyToAccount} from "viem/accounts";
import type {QuoteParams} from "@anywalletkit/protocol-swap2-core/types";
import {DST_ESCROW_CREATED_TOPIC, escrowAddress, SRC_ESCROW_CREATED_TOPIC, type FusionPlusRpc} from "../src/escrow.js";
import {FUSION_PLUS_CHAINS, oneInchFusionPlusProvider, type FusionPlusOrderStore, type OneInchFusionPlusProviderConfig} from "../src/provider.js";
import vectors from "./vectors/sdk-orders.json" with {type: "json"};

// The public test key of `abandon … about` (account 0): never funded.
const account = privateKeyToAccount("0x1ab42cc412b618bdea3a599e3c9bae199ebf030895b039e9db1e30dafb12b727");
const ME = account.address;
const USDC_ARB = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
const TAKER = "0x9999999999999999999999999999999999999999";
const SRC_TX = `0x${"a1".repeat(32)}`, DST_TX = `0x${"b2".repeat(32)}`;
const BASE = FUSION_PLUS_CHAINS[8453]!, ARB = FUSION_PLUS_CHAINS[42161]!;

const params = (over: Partial<QuoteParams> = {}): QuoteParams => ({
  sourceChain: "eip155:8453", sourceToken: "USDC", destChain: "eip155:42161", destToken: USDC_ARB, amountIn: "1000000",
  destAddress: ME, sender: ME, dry: false, slippageBps: 100, ...over,
});

interface Api {
  quote: Record<string, unknown>;
  submitStatus: number | "drop";
  submitted: unknown[];
  secrets: {orderHash: string; secret: string}[];
  status: string;
  fills: boolean;
  headers: Record<string, string>[];
}
function api(over: Partial<Api> = {}): Api {
  return {quote: structuredClone(vectors.plain.quote) as Record<string, unknown>, submitStatus: 201, submitted: [], secrets: [], status: "pending", fills: false, headers: [], ...over};
}
function stub(a: Api): typeof fetch {
  return (async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    a.headers.push(Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)));
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {status, headers: {"content-type": "application/json"}});
    const p = url.pathname;
    if (p.endsWith("/quoter/v1.2/quote/receive")) return json(200, a.quote);
    if (p.endsWith("/relayer/v1.2/submit")) {
      if (a.submitStatus === "drop") throw new TypeError("fetch failed");
      a.submitted.push(JSON.parse(String(init!.body)));
      return json(a.submitStatus, a.submitStatus < 300 ? {} : {description: "bad order"});
    }
    if (p.endsWith("/relayer/v1.2/submit/secret")) { a.secrets.push(JSON.parse(String(init!.body))); return json(201, {}); }
    const status = /\/order\/status\/(0x[0-9a-f]{64})$/.exec(p);
    if (status) return a.submitted.length ? json(200, {orderHash: status[1], status: a.status, fills: a.fills ? [{escrowEvents: []}] : []}) : json(404, {});
    if (/ready-to-accept-secret-fills/.test(p)) return json(200, {fills: a.fills ? [{idx: 0, srcEscrowDeployTxHash: SRC_TX, dstEscrowDeployTxHash: DST_TX}] : []});
    return json(404, {});
  }) as unknown as typeof fetch;
}

/** A store that outlives a provider: the app's secure storage across a restart. */
function durableStore(): FusionPlusOrderStore & {map: Map<string, string>} {
  const map = new Map<string, string>();
  return {map, save: (k, v) => void map.set(k, v), load: (k) => map.get(k), clear: (k) => void map.delete(k)};
}

/** The chain as a resolver that filled the order honestly (or not) would leave it, read from the order the device kept. */
function chainFor(store: ReturnType<typeof durableStore>, opts: {dstShort?: bigint} = {}): FusionPlusRpc {
  return async (chainId, method, p) => {
    const r = JSON.parse([...store.map.values()][0]!) as Record<string, string>;
    const now = BigInt(Math.floor(Date.now() / 1000));
    const word = (a: string) => BigInt(a);
    const src = {orderHash: r.orderHash as Hex, hashlock: r.hashlock as Hex, maker: word(r.maker!), taker: word(TAKER), token: word(r.makerAsset!), amount: BigInt(r.makingAmount!),
      safetyDeposit: BigInt(r.srcSafetyDeposit!), timelocks: BigInt(r.timelocks!) | ((now - 200n) << 224n), parameters: "0x" as Hex};
    const fees = encodeAbiParameters([{type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}], [0n, 0n, 0n, 0n]);
    const c = {maker: word(r.receiver!), amount: BigInt(r.minAmountOut!), token: word(r.dstToken!), safetyDeposit: BigInt(r.dstSafetyDeposit!), chainId: 42161n, parameters: fees};
    const dstAt = now - 100n;
    const srcEscrow = escrowAddress(BASE.factory, BASE.srcImplementation, src).toLowerCase();
    const dstEscrow = escrowAddress(ARB.factory, ARB.dstImplementation, {...src, maker: c.maker, token: c.token, amount: c.amount, safetyDeposit: c.safetyDeposit, timelocks: BigInt(r.timelocks!) | (dstAt << 224n), parameters: fees}).toLowerCase();
    const isSrc = chainId === 8453;
    const srcData = encodeAbiParameters([
      {type: "tuple", components: [{type: "bytes32"}, {type: "bytes32"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "bytes"}]},
      {type: "tuple", components: [{type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "bytes"}]},
    ], [[src.orderHash, src.hashlock, src.maker, src.taker, src.token, src.amount, src.safetyDeposit, src.timelocks, src.parameters], [c.maker, c.amount, c.token, c.safetyDeposit, c.chainId, c.parameters]]);
    const dstData = encodeAbiParameters([{type: "address"}, {type: "bytes32"}, {type: "uint256"}], [dstEscrow as Hex, src.hashlock, word(TAKER)]);
    const q = p as [string | {data: string}];
    switch (method) {
      case "eth_blockNumber": return "0x100";
      case "eth_getTransactionReceipt": return {status: "0x1", blockNumber: "0x10", logs: isSrc ? [{address: BASE.factory, topics: [SRC_ESCROW_CREATED_TOPIC], data: srcData}] : [{address: ARB.factory, topics: [DST_ESCROW_CREATED_TOPIC], data: dstData}]};
      case "eth_getBlockByNumber": return {timestamp: `0x${dstAt.toString(16)}`};
      case "eth_getCode": return "0x3d";
      case "eth_getBalance": return `0x${(isSrc ? src.safetyDeposit : c.safetyDeposit).toString(16)}`;
      case "eth_call": {
        const holder = `0x${(q[0] as {data: string}).data.slice(-40)}`;
        const bal = holder === srcEscrow ? src.amount : holder === dstEscrow ? c.amount - (opts.dstShort ?? 0n) : 0n;
        return `0x${bal.toString(16).padStart(64, "0")}`;
      }
      default: throw new Error(method);
    }
  };
}

const cfg = (store: FusionPlusOrderStore, rpc: FusionPlusRpc, over: OneInchFusionPlusProviderConfig = {}): OneInchFusionPlusProviderConfig =>
  ({baseUrl: "https://api.example.com/1inch", store, rpc, ...over});

async function place(a: Api, store: ReturnType<typeof durableStore>, rpc: FusionPlusRpc) {
  vi.stubGlobal("fetch", stub(a));
  const provider = oneInchFusionPlusProvider(cfg(store, rpc));
  const quote = await provider.getQuote(params());
  expect(quote, "quote").not.toBeNull();
  const tx = await provider.buildDeposit!(quote!);
  const td = JSON.parse(tx.typedData!);
  const signature = await account.signTypedData(td);
  return {provider, quote: quote!, tx, signature};
}

afterEach(() => vi.unstubAllGlobals());

describe("Fusion+ provider: the secret stays on the device", () => {
  it("quotes with the pinned factory, approves only the router and asks for one signature", async () => {
    const a = api();
    const store = durableStore();
    const {quote, tx} = await place(a, store, chainFor(store));
    expect(quote.gasless).toBe(true);
    expect(quote.minDestAmount).toBe("995000");
    expect(quote.providerData?.refundAfterSeconds).toBe("648");
    expect(tx.approvalAddress?.toLowerCase()).toBe("0x111111125421ca6dc452d289314280a0f8842a65");
    // Through the proxy: the device sends no key.
    expect(a.headers.every((h) => !("authorization" in h))).toBe(true);
    // Nothing is stored before the signature.
    expect(store.map.size).toBe(0);
  });

  it("stores the secret before the order leaves, and the relayer never gets it with the order", async () => {
    const a = api();
    const store = durableStore();
    const {provider, quote, signature} = await place(a, store, chainFor(store));
    await provider.registerSignedOrder!(quote.intentId, signature);
    expect(store.map.size).toBe(1);
    const record = JSON.parse([...store.map.values()][0]!);
    expect(record.secret).toMatch(/^0x[0-9a-f]{64}$/);
    expect(JSON.stringify(a.submitted)).not.toContain(record.secret.slice(2));
  });

  it("refuses a signature that is not the maker's", async () => {
    const a = api();
    const store = durableStore();
    const {provider, quote, tx} = await place(a, store, chainFor(store));
    const other = privateKeyToAccount(`0x${"42".repeat(32)}`);
    const sig = await other.signTypedData(JSON.parse(tx.typedData!));
    await expect(provider.registerSignedOrder!(quote.intentId, sig)).rejects.toThrow(/not signed by its maker/);
    expect(a.submitted).toHaveLength(0);
    expect(store.map.size).toBe(0);
  });

  it("clears the secret when the relayer refuses the order", async () => {
    const a = api({submitStatus: 400});
    const store = durableStore();
    const {provider, quote, signature} = await place(a, store, chainFor(store));
    await expect(provider.registerSignedOrder!(quote.intentId, signature)).rejects.toThrow(/refused the order/);
    expect(store.map.size).toBe(0);
  });

  it("keeps the secret and reports maybe-sent when the relayer does not answer", async () => {
    const a = api({submitStatus: "drop"});
    const store = durableStore();
    const {provider, quote, signature} = await place(a, store, chainFor(store));
    await expect(provider.registerSignedOrder!(quote.intentId, signature)).rejects.toMatchObject({maybeSent: true});
    expect(store.map.size).toBe(1);
  });

  it("hands the secret out after an app restart, once its own RPCs proved both escrows", async () => {
    const a = api();
    const store = durableStore();
    const rpc = chainFor(store);
    const {provider, quote, signature} = await place(a, store, rpc);
    await provider.registerSignedOrder!(quote.intentId, signature);
    // No fill yet: nothing is handed out.
    expect(await provider.trackIntent({intentId: quote.intentId} as never)).toEqual({state: "pending"});
    expect(a.secrets).toHaveLength(0);
    // The app is closed and opened again: a new provider over the same store.
    const again = oneInchFusionPlusProvider(cfg(store, rpc));
    a.fills = true;
    expect(await again.trackIntent({intentId: quote.intentId} as never)).toMatchObject({state: "pending", depositReceived: true});
    const record = JSON.parse([...store.map.values()][0]!);
    expect(a.secrets).toEqual([{orderHash: record.orderHash, secret: record.secret}]);
    expect(record.disclosed).toBe(true);
    // Once done, the secret is dropped.
    a.status = "executed";
    expect(await again.trackIntent({intentId: quote.intentId} as never)).toMatchObject({state: "completed"});
    expect(store.map.size).toBe(0);
  });

  it("does not hand the secret out to an underfunded destination escrow, and says why", async () => {
    const a = api();
    const store = durableStore();
    const why: string[] = [];
    vi.stubGlobal("fetch", stub(a));
    const provider = oneInchFusionPlusProvider(cfg(store, chainFor(store, {dstShort: 1n}), {onDisclosureRefused: (_h, reason) => why.push(reason)}));
    const quote = (await provider.getQuote(params()))!;
    const tx = await provider.buildDeposit!(quote);
    await provider.registerSignedOrder!(quote.intentId, await account.signTypedData(JSON.parse(tx.typedData!)));
    a.fills = true;
    await provider.trackIntent({intentId: quote.intentId} as never);
    expect(a.secrets).toHaveLength(0);
    expect(why).toEqual(["dst-escrow-balance"]);
    expect(store.map.size).toBe(1);
  });

  it("reports a refund and an order no resolver took", async () => {
    const a = api();
    const store = durableStore();
    const {provider, quote, signature} = await place(a, store, chainFor(store));
    await provider.registerSignedOrder!(quote.intentId, signature);
    a.status = "expired";
    expect(await provider.trackIntent({intentId: quote.intentId} as never)).toEqual({state: "expired"});
    a.status = "refunded"; a.fills = true;
    expect(await provider.trackIntent({intentId: quote.intentId} as never)).toEqual({state: "refunded"});
  });
});

describe("Fusion+ provider refuses", () => {
  const quoteWith = async (over: (q: Record<string, unknown>) => void, p: Partial<QuoteParams> = {}, config: OneInchFusionPlusProviderConfig = {}) => {
    const a = api();
    over(a.quote);
    vi.stubGlobal("fetch", stub(a));
    const store = durableStore();
    const reasons: string[] = [];
    const q = await oneInchFusionPlusProvider(cfg(store, chainFor(store), config)).getQuote(params({...p, onRefusal: (r) => reasons.push(r)}));
    return {q, reason: reasons.join(" | ")};
  };
  it("another source escrow factory", async () => expect((await quoteWith((q) => { q.srcEscrowFactory = "0x0000000000000000000000000000000000000001"; })).reason).toMatch(/source escrow factory/));
  it("another destination escrow factory", async () => expect((await quoteWith((q) => { q.dstEscrowFactory = "0x0000000000000000000000000000000000000001"; })).reason).toMatch(/destination escrow factory/));
  it("a preset that fills in parts", async () => expect((await quoteWith((q) => { for (const p of Object.values(q.presets as Record<string, {allowPartialFills: boolean}>)) p.allowPartialFills = true; })).reason).toMatch(/fills in parts/));
  it("an integrator fee", async () => expect((await quoteWith((q) => { q.feeInfo = {integratorFee: {receiver: TAKER, bps: 10, share: 0}}; })).reason).toMatch(/integrator fee/));
  it("a lock longer than the cap", async () => expect((await quoteWith(() => {}, {}, {maxLockSeconds: 600})).reason).toMatch(/lock|cancel/i));
  it("a minimum beyond the slippage", async () => expect((await quoteWith(() => {}, {slippageBps: 10})).reason).toMatch(/slippage/));
  it("a native-coin sale", async () => expect((await quoteWith(() => {}, {sourceToken: "ETH"})).reason).toMatch(/native/));
  it("a chain outside the first five", async () => expect((await quoteWith(() => {}, {destChain: "eip155:10"})).reason).toMatch(/not enabled/));
  it("an execution quote with no RPC", async () => {
    vi.stubGlobal("fetch", stub(api()));
    const reasons: string[] = [];
    await oneInchFusionPlusProvider({baseUrl: "https://api.example.com/1inch", store: durableStore()}).getQuote(params({onRefusal: (r) => reasons.push(r)}));
    expect(reasons.join()).toMatch(/no RPC/);
  });
  it("an execution quote under React Native with no store, and a key in the app", async () => {
    vi.stubGlobal("HermesInternal", {});
    vi.stubGlobal("fetch", stub(api()));
    expect(() => oneInchFusionPlusProvider({apiKey: "k"})).toThrow(/belongs on a server/);
    const reasons: string[] = [];
    const store = durableStore();
    await oneInchFusionPlusProvider({baseUrl: "https://api.example.com/1inch", rpc: chainFor(store)}).getQuote(params({onRefusal: (r) => reasons.push(r)}));
    expect(reasons.join()).toMatch(/no order store/);
  });
});
