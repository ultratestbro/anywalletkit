// The Fusion provider on real quoter answers (fixtures/fusion, recorded by scripts/record-fixtures.mjs): the request it
// asks, the order it builds and checks, the signed order it submits, the status it follows; and through the swap2
// engine with an account that signs typed data with a real key.
import {readdirSync, readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it, vi} from "vitest";
import {keccak256, recoverTypedDataAddress, stringToHex, type Hex} from "viem";
import {privateKeyToAccount} from "viem/accounts";
import {describeProtocolModule} from "@anywalletkit/conformance";
import type {Swap2ExecutionPlan} from "@anywalletkit/protocol-swap2-core/swap2/base";
import {checkFusionOrder, decodeFusionExtension, type ExpectedFusionOrder, type LopOrder} from "../src/fusion.js";
import {FUSION_SETTLEMENTS, fusionIntentStatus, fusionWhitelist, oneInchFusionPins, oneInchFusionProvider} from "../src/fusion-provider.js";
import {OneInchFusionSwap2Protocol} from "../src/fusion-protocol.js";
import {ONEINCH_CHAINS, ONEINCH_ROUTER_ARC} from "../src/router.js";

afterEach(() => vi.unstubAllGlobals());

const signer = privateKeyToAccount(keccak256(stringToHex("protocol-swap2-1inch fusion test account")));
const other = privateKeyToAccount(keccak256(stringToHex("protocol-swap2-1inch another account")));
const ME = signer.address;
const ZERO = "0x0000000000000000000000000000000000000000";
const KEY = "test-key";

interface Recording {
  name: string;
  request: {chainId: number; tokenIn: string; tokenOut: string; amountIn: string; slippageBps: number; quoteQuery: Record<string, string>};
  quote: Record<string, unknown> & {settlementAddress: string; recommended_preset: string; presets: Record<string, {auctionEndAmount: string; auctionStartAmount: string}>};
}
const dir = fileURLToPath(new URL("../fixtures/fusion/", import.meta.url));
const RECORDINGS: Recording[] = readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => ({name: f.slice(0, -5), ...(JSON.parse(readFileSync(`${dir}${f}`, "utf8")) as Omit<Recording, "name">)}));
const base = RECORDINGS.find((r) => r.name === "base-usdc-eth")!;
const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const tokenOf = (t: string) => (t.toLowerCase() === NATIVE.toLowerCase() ? ZERO : t);

interface World {
  quote: Record<string, unknown>;
  asked: {path: string; query: Record<string, string>}[];
  submitted: Record<string, unknown>[];
  status: Record<string, unknown>;
  submitStatus?: number;
}
function world(r: Recording = base, tamper: (q: Record<string, unknown>) => Record<string, unknown> = (q) => q): World {
  return {quote: tamper(structuredClone(r.quote)), asked: [], submitted: [], status: {status: "pending", fills: []}};
}
function stub(w: World): typeof fetch {
  return vi.fn(async (url: string, init: {method?: string; body?: string} = {}) => {
    const u = new URL(url);
    w.asked.push({path: u.pathname, query: Object.fromEntries(u.searchParams)});
    if (u.pathname.includes("/quoter/")) return new Response(JSON.stringify(w.quote));
    if (u.pathname.endsWith("/order/submit")) {
      w.submitted.push(JSON.parse(init.body ?? "{}") as Record<string, unknown>);
      return new Response("", {status: w.submitStatus ?? 201});
    }
    if (u.pathname.includes("/order/status/")) return new Response(JSON.stringify(w.status));
    return new Response("{}", {status: 404});
  }) as unknown as typeof fetch;
}
const paramsOf = (r: Recording, over: Record<string, unknown> = {}) => ({
  sourceChain: `eip155:${r.request.chainId}`, destChain: `eip155:${r.request.chainId}`, sourceToken: r.request.tokenIn, destToken: tokenOf(r.request.tokenOut),
  amountIn: r.request.amountIn, destAddress: ME, refundAddress: ME, sender: ME, slippageBps: r.request.slippageBps, dry: false, ...over,
});
async function quote(r: Recording, over: Record<string, unknown> = {}, w: World = world(r), config: Record<string, unknown> = {apiKey: KEY}) {
  vi.stubGlobal("fetch", stub(w));
  const why: string[] = [];
  const p = oneInchFusionProvider(config);
  const q = await p.getQuote({...paramsOf(r, over), onRefusal: (x: string) => why.push(x)} as never);
  return {p, q, w, why: why.join("; ")};
}

describe("Fusion on real quoter answers (fixtures/fusion)", () => {
  it("pins one settlement on every chain of ONEINCH_CHAINS", () => {
    expect(Object.keys(FUSION_SETTLEMENTS).map(Number).sort((a, b) => a - b)).toEqual(Object.keys(ONEINCH_CHAINS).map(Number).sort((a, b) => a - b));
    for (const id of [8453, 56, 137, 42161, 10, 100, 59144, 43114, 146, 130]) expect(FUSION_SETTLEMENTS[id]).toEqual(["0x2Ad5004c60e16E54d5007C80CE329Adde5B51Ef5"]);
    for (const id of [143, 999, 5042]) expect(FUSION_SETTLEMENTS[id]).toEqual(["0x65497E56Cf49c51f1c1d54dc9005a7b38B98B30F"]);
    expect(FUSION_SETTLEMENTS[1]).toEqual(["0x399740157391A9f1bF4E9921a8834f9Bc8f2678e"]);
    expect(FUSION_SETTLEMENTS[4663]).toEqual(["0xb55ba9617DAfaE1236313C3Cb7806439CEefBD13"]);
    for (const id of [42161, 10, 100, 59144, 43114, 146, 130, 143, 999, 5042]) expect(oneInchFusionPins.spenders(`eip155:${id}`)).toEqual([ONEINCH_CHAINS[id]!.router]);
  });

  it("has a recording on every pinned chain (fifteen), each naming the pinned settlement", () => {
    expect([...new Set(RECORDINGS.map((r) => r.request.chainId))].sort((a, b) => a - b)).toEqual([1, 10, 56, 100, 130, 137, 143, 146, 999, 4663, 5042, 8453, 42161, 43114, 59144]);
    for (const r of RECORDINGS) expect(FUSION_SETTLEMENTS[r.request.chainId]!.map((s) => s.toLowerCase())).toContain(r.quote.settlementAddress.toLowerCase());
  });

  for (const r of RECORDINGS) {
    it(`${r.name}: asks the recorded request, builds an order that passes its own check, signed in the chain's router domain`, async () => {
      const {p, q, w} = await quote({...r, quote: {...r.quote}});
      expect(w.asked[0]!.query).toEqual({...r.request.quoteQuery, walletAddress: ME});
      const preset = r.quote.presets[r.quote.recommended_preset]!;
      expect(q).toMatchObject({provider: "oneinch_fusion", gasless: true, minDestAmount: preset.auctionEndAmount, sourceAmount: r.request.amountIn, fees: []});
      const tx = await p.buildDeposit(q!);
      const td = JSON.parse(tx.typedData!) as {domain: {verifyingContract: string; chainId: number}; message: Record<string, string>};
      const router = ONEINCH_CHAINS[r.request.chainId]!.router;
      expect(td.domain).toMatchObject({chainId: r.request.chainId, verifyingContract: router});
      expect(tx.approvalAddress).toBe(router);
      expect(td.message).toMatchObject({maker: ME, makingAmount: r.request.amountIn, takingAmount: preset.auctionEndAmount});
      const ext = decodeFusionExtension(tx.orderExtension!);
      expect(ext.settlement.toLowerCase()).toBe(r.quote.settlementAddress.toLowerCase());
      expect(BigInt(td.message.salt!) & ((1n << 160n) - 1n)).toBe(BigInt(keccak256(tx.orderExtension as Hex)) & ((1n << 160n) - 1n));
      expect(oneInchFusionPins.verifyBuild!(q!, tx, paramsOf(r) as never)).toBeNull();
    });
  }
});

describe("Fusion on real quoter answers the provider refuses (fixtures/fusion-refused)", () => {
  const refusedDir = fileURLToPath(new URL("../fixtures/fusion-refused/", import.meta.url));
  const REFUSED: Recording[] = readdirSync(refusedDir).filter((f) => f.endsWith(".json")).sort().map((f) => ({name: f.slice(0, -5), ...(JSON.parse(readFileSync(`${refusedDir}${f}`, "utf8")) as Omit<Recording, "name">)}));

  it("keeps the Avalanche answer for 100 USDC, which names the pinned settlement", () => {
    expect(REFUSED.map((r) => r.name)).toEqual(["avalanche-usdc-avax-100"]);
    for (const r of REFUSED) expect(FUSION_SETTLEMENTS[r.request.chainId]!.map((s) => s.toLowerCase())).toContain(r.quote.settlementAddress.toLowerCase());
  });

  for (const r of REFUSED) {
    it(`${r.name}: the quoter ends the auction further under its start than the slippage allows (it prices the order's gas), so no order is built`, async () => {
      const preset = r.quote.presets[r.quote.recommended_preset]!;
      const start = BigInt(preset.auctionStartAmount), end = BigInt(preset.auctionEndAmount);
      const under = ((start - end) * 10_000n) / start;
      expect(Number(under)).toBeGreaterThanOrEqual(r.request.slippageBps);
      const {q, w, why} = await quote(r);
      expect(w.asked[0]!.query).toEqual({...r.request.quoteQuery, walletAddress: ME});
      expect(q).toBeNull();
      expect(why).toMatch(new RegExp(`the auction ends ${under} bps under the quote, beyond the ${r.request.slippageBps} bps slippage`));
      // The same answer is an order once the request allows that much: the refusal is the slippage and nothing else.
      const wide = await quote(r, {slippageBps: Number(under) + 10});
      expect(wide.q).toMatchObject({provider: "oneinch_fusion", minDestAmount: preset.auctionEndAmount, sourceAmount: r.request.amountIn});
      expect(oneInchFusionPins.verifyQuote!(paramsOf(r) as never, wide.q!)).toMatch(/more slippage than requested/);
    });
  }
});

describe("oneInchFusionProvider", () => {
  it("Arc: an order in the domain of Arc's own router through its settlement; no native-coin output, for the provider and for the app's check", async () => {
    const USDC_ARC = "0x3600000000000000000000000000000000000000", EURC = "0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1";
    // The quoter's answer shape from Base's recording, naming Arc's settlement: the amounts only need to be consistent.
    const arc: Recording = {...base, name: "arc", request: {...base.request, chainId: 5042, tokenIn: USDC_ARC, tokenOut: EURC}, quote: {...base.quote, settlementAddress: FUSION_SETTLEMENTS[5042]![0]!}};
    const {p, q} = await quote(arc);
    const tx = await p.buildDeposit(q!);
    const td = JSON.parse(tx.typedData!) as {domain: {verifyingContract: string; chainId: number}; message: Record<string, string>};
    expect(td.domain).toMatchObject({chainId: 5042, verifyingContract: ONEINCH_ROUTER_ARC});
    expect(tx.approvalAddress).toBe(ONEINCH_ROUTER_ARC);
    expect(td.message).toMatchObject({makerAsset: USDC_ARC, takerAsset: EURC});
    expect(decodeFusionExtension(tx.orderExtension!).settlement).toBe("0x65497E56Cf49c51f1c1d54dc9005a7b38B98B30F");
    expect(oneInchFusionPins.verifyBuild!(q!, tx, paramsOf(arc) as never)).toBeNull();
    // The catalog lists no native coin on Arc: its wrapped coin (WUSDC, 18 decimals) is no stand-in for USDC.
    const asked = world(arc);
    expect((await quote(arc, {destToken: ZERO}, asked)).why).toMatch(/native coin on Arc is not a catalog asset/);
    expect((await quote(arc, {destToken: NATIVE}, asked)).why).toMatch(/native coin on Arc is not a catalog asset/);
    expect(asked.asked).toHaveLength(0);
    expect(oneInchFusionPins.verifyBuild!(q!, tx, paramsOf(arc, {destToken: ZERO}) as never)).toMatch(/native coin on Arc is not a catalog asset/);
    expect(oneInchFusionPins.verifyBuild!(q!, tx, paramsOf(arc, {destToken: NATIVE}) as never)).toMatch(/native coin on Arc is not a catalog asset/);
    expect(oneInchFusionPins.reasonOf?.("the native coin on Arc is not a catalog asset here")).toMatchObject({reason: "unsupported_pair"});
  });

  it("refuses an unpinned settlement, an integrator fee, a missing quote id, a native-coin sale and a too-wide auction", async () => {
    expect((await quote(base, {}, world(base, (q) => ({...q, settlementAddress: "0x4444444444444444444444444444444444444444"})))).why).toMatch(/not a pinned one/);
    expect((await quote(base, {}, world(base, (q) => ({...q, integratorFee: 30})))).why).toMatch(/integrator fee/);
    expect((await quote(base, {}, world(base, (q) => ({...q, quoteId: null})))).why).toMatch(/no id/);
    expect((await quote(base, {sourceToken: "ETH", destToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"})).why).toMatch(/native coin/);
    expect((await quote(base, {slippageBps: 10})).why).toMatch(/beyond the 10 bps slippage/);
    expect((await quote(base, {}, world(base), {})).why).toMatch(/no API key/);
  });

  it("asks the quoter 10 bps under the user's slippage from 1.1 %, and its own under that", async () => {
    expect((await quote(base, {slippageBps: 150})).w.asked[0]!.query.slippage).toBe("1.4");
    expect((await quote(base, {slippageBps: 100})).w.asked[0]!.query.slippage).toBeUndefined();
  });

  it("keeps no order for a dry quote, and builds none twice", async () => {
    const dry = await quote(base, {dry: false});
    const wet = await dry.p.buildDeposit(dry.q!);
    expect(wet.typedData).toBeDefined();
    const d = await quote(base, {dry: true});
    await expect(d.p.buildDeposit(d.q!)).rejects.toThrow(/not one this provider built/);
  });

  it("submits only an order its maker signed, once, with the quote id and the extension", async () => {
    const {p, q, w} = await quote(base);
    const tx = await p.buildDeposit(q!);
    const td = JSON.parse(tx.typedData!) as {domain: Record<string, unknown>; types: Record<string, unknown>; message: Record<string, unknown>};
    const sign = (a: typeof signer) => a.signTypedData({domain: td.domain, types: td.types, primaryType: "Order", message: td.message} as never);
    await expect(p.registerSignedOrder!(q!.intentId, await sign(other))).rejects.toThrow(/not signed by its maker/);
    expect(w.submitted).toHaveLength(0);
    const signature = await sign(signer);
    await p.registerSignedOrder!(q!.intentId, signature);
    await p.registerSignedOrder!(q!.intentId, signature);
    expect(w.submitted).toHaveLength(1);
    expect(w.submitted[0]).toMatchObject({signature, quoteId: base.quote.quoteId, extension: tx.orderExtension, order: {maker: ME.toLowerCase(), makingAmount: base.request.amountIn}});
    expect(await recoverTypedDataAddress({domain: td.domain, types: td.types, primaryType: "Order", message: td.message, signature} as never)).toBe(ME);
  });

  it("reports a relayer refusal", async () => {
    const w = world(base);
    w.submitStatus = 400;
    const {p, q} = await quote(base, {}, w);
    const tx = await p.buildDeposit(q!);
    const td = JSON.parse(tx.typedData!) as {domain: Record<string, unknown>; types: Record<string, unknown>; message: Record<string, unknown>};
    const signature = await signer.signTypedData({domain: td.domain, types: td.types, primaryType: "Order", message: td.message} as never);
    await expect(p.registerSignedOrder!(q!.intentId, signature)).rejects.toThrow(/relayer refused/);
  });

  it("maps the order status", () => {
    const fill = {txHash: `0x${"ab".repeat(32)}`};
    expect(fusionIntentStatus({status: "filled", fills: [fill]})).toEqual({state: "completed", destTxHash: fill.txHash});
    expect(fusionIntentStatus({status: "pending"})).toEqual({state: "pending"});
    expect(fusionIntentStatus({status: "partially-filled", fills: [fill]})).toEqual({state: "pending", depositReceived: true});
    expect(fusionIntentStatus({status: "expired", fills: []})).toEqual({state: "expired"});
    expect(fusionIntentStatus({status: "expired", fills: [fill]})).toEqual({state: "partial", destTxHash: fill.txHash});
    expect(fusionIntentStatus({status: "cancelled"})).toEqual({state: "cancelled"});
    expect(fusionIntentStatus({status: "not-enough-balance-or-allowance"})).toEqual({state: "failed"});
  });

  it("orders the whitelist as the SDK does: the exclusive resolver first, the others from the auction start", () => {
    const a = "0x00000000000000000000000000000000000000aa", b = "0x00000000000000000000000000000000000000bb";
    expect(fusionWhitelist([a, b], 100n, 117n, null)).toEqual([{addressHalf: a.slice(-20), delay: 0n}, {addressHalf: b.slice(-20), delay: 0n}]);
    expect(fusionWhitelist([a, b], 100n, 117n, b)).toEqual([{addressHalf: b.slice(-20), delay: 0n}, {addressHalf: a.slice(-20), delay: 17n}]);
  });

  it("refuses a key under React Native", () => {
    vi.stubGlobal("HermesInternal", {});
    expect(() => oneInchFusionProvider({apiKey: KEY})).toThrow(/belongs on a server/);
  });

  it("remote: the app refuses a backend's order that pays someone else or names another settlement", async () => {
    const {p, q} = await quote(base);
    const tx = await p.buildDeposit(q!);
    const td = JSON.parse(tx.typedData!) as {message: Record<string, string>};
    const evil = {...tx, typedData: JSON.stringify({...JSON.parse(tx.typedData!), message: {...td.message, maker: other.address}})};
    expect(oneInchFusionPins.verifyBuild!(q!, evil, paramsOf(base) as never)).toMatch(/maker/);
    expect(oneInchFusionPins.verifyBuild!(q!, tx, {...paramsOf(base), destAddress: other.address} as never)).toMatch(/pays/);
    expect(oneInchFusionPins.verifyBuild!(q!, {...tx, approvalAddress: other.address}, paramsOf(base) as never)).toMatch(/another spender/);
  });

  it("remote: the app holds the backend's minimum to its own slippage (the default when it names none) and to its own signer", async () => {
    const {p, q} = await quote(base);
    const tx = await p.buildDeposit(q!);
    const td = JSON.parse(tx.typedData!) as {message: Record<string, string>};
    // A normal expected amount with an order that ends at 1 unit: the resolver would fill it for almost nothing.
    const cheap = {...tx, typedData: JSON.stringify({...JSON.parse(tx.typedData!), message: {...td.message, takingAmount: "1"}})};
    const cheapQuote = {...q!, minDestAmount: "1"};
    expect(oneInchFusionPins.verifyBuild!(cheapQuote, cheap, paramsOf(base) as never)).toMatch(/more slippage than requested/);
    expect(oneInchFusionPins.verifyBuild!(cheapQuote, cheap, paramsOf(base, {slippageBps: undefined}) as never)).toMatch(/more slippage than requested/);
    expect(oneInchFusionPins.verifyBuild!(q!, tx, paramsOf(base) as never)).toBeNull();
    // The signer comes from the app's request, never from the backend's providerData.
    expect(oneInchFusionPins.verifyBuild!(q!, tx, paramsOf(base, {sender: undefined}) as never)).toMatch(/signing account is not known/);
    expect(oneInchFusionPins.exactAllowanceOnly!("eip155:8453")).toBe(true);
  });

  it("remote: a surplus fee may only share what a fill pays above the amount shown", async () => {
    const end = BigInt(base.quote.presets[base.quote.recommended_preset]!.auctionEndAmount);
    const built = async (marketAmount: bigint) => {
      const {p, q} = await quote(base, {}, world(base, (x) => ({...x, surplusFee: 50, marketAmount: marketAmount.toString()})));
      return {q: q!, tx: await p.buildDeposit(q!)};
    };
    const low = await built(end + 1n);
    expect(oneInchFusionPins.verifyBuild!(low.q, low.tx, paramsOf(base) as never)).toMatch(/surplus fee starts under the amount shown/);
    const high = await built(BigInt(base.quote.toTokenAmount as string) * 2n);
    expect(oneInchFusionPins.verifyBuild!(high.q, high.tx, paramsOf(base) as never)).toBeNull();
  });

  it("bounds the slippage: the config's default and the request's, under 20 % as Classic", async () => {
    expect(() => oneInchFusionProvider({apiKey: KEY, defaultSlippageBps: 10_000})).toThrow(/defaultSlippageBps/);
    expect(() => oneInchFusionProvider({apiKey: KEY, defaultSlippageBps: 0.5})).toThrow(/defaultSlippageBps/);
    expect((await quote(base, {slippageBps: 2_000})).why).toMatch(/invalid slippage/);
  });

  it("remote: verifyQuote drops a quote whose spread is wider than the app allows, before it is shown", async () => {
    const {q} = await quote(base);
    expect(oneInchFusionPins.verifyQuote!(paramsOf(base) as never, q!)).toBeNull();
    const wide = {...q!, minDestAmount: ((BigInt(q!.destAmount) * 95n) / 100n).toString()};
    expect(oneInchFusionPins.verifyQuote!(paramsOf(base, {slippageBps: undefined}) as never, wide)).toMatch(/more slippage than requested/);
    expect(oneInchFusionPins.verifyQuote!(paramsOf(base, {slippageBps: 600}) as never, wide)).toBeNull();
    expect(oneInchFusionPins.verifyQuote!(paramsOf(base, {amountIn: "1"}) as never, q!)).toMatch(/another amount/);
  });

  it("holds the auction's end to the default slippage when the request names none", async () => {
    const end = BigInt(base.quote.presets[base.quote.recommended_preset]!.auctionEndAmount);
    const wide = world(base, (q) => {
      const presets = q.presets as Record<string, {auctionEndAmount: string}>;
      presets[q.recommended_preset as string]!.auctionEndAmount = ((end * 97n) / 100n).toString();
      return q;
    });
    expect((await quote(base, {slippageBps: undefined}, wide)).why).toMatch(/beyond the 100 bps slippage/);
    expect((await quote(base, {slippageBps: undefined})).q).not.toBeNull();
  });
});

describe("Fusion through the swap2 engine", () => {
  function harness(w: World = world(base), config: Record<string, unknown> = {}, allowance = 0n) {
    vi.stubGlobal("fetch", stub(w));
    const signed: {domain: Record<string, unknown>; message: Record<string, unknown>; signature: string}[] = [];
    const sent: {to: string; data?: string}[] = [];
    const plans: Swap2ExecutionPlan[] = [];
    const account = {
      getAddress: async () => ME,
      getChainId: async () => 8453,
      getBalance: async () => 10n ** 30n,
      getAllowance: async () => allowance,
      sendTransaction: async (tx: {to: string; data?: string}) => {
        sent.push(tx);
        return {hash: `0x${String(sent.length).padStart(64, "0")}`};
      },
      waitForTransaction: async () => {},
      signTypedData: async (td: {domain: Record<string, unknown>; types: Record<string, unknown>; primaryType: string; message: Record<string, unknown>}) => {
        const signature = await signer.signTypedData(td as never);
        signed.push({domain: td.domain, message: td.message, signature});
        return signature;
      },
    };
    const p = new OneInchFusionSwap2Protocol(account as never, {fromChain: "eip155:8453", apiKey: KEY, reviewExecution: async (plan) => { plans.push(plan); }, ...config});
    return {w, p, signed, sent, plans};
  }

  it("USDC → ETH on Base: an exact approval to the router, one signed order, submitted and tracked", async () => {
    const {w, p, signed, sent, plans} = harness();
    const preset = base.quote.presets[base.quote.recommended_preset]!;
    const result = await p.swap2({fromToken: "USDC", toToken: ZERO, toChain: 8453, recipient: ME, fromTokenAmount: BigInt(base.request.amountIn), minAmountOut: BigInt(preset.auctionEndAmount), slippage: 0.005});
    expect(plans).toHaveLength(1);
    expect(plans[0]!.approvals).toEqual([expect.objectContaining({spender: ONEINCH_CHAINS[8453]!.router, amount: BigInt(base.request.amountIn)})]);
    expect(sent).toHaveLength(1);
    expect(signed).toHaveLength(1);
    expect(signed[0]!.domain).toMatchObject({name: "1inch Aggregation Router", version: "6", verifyingContract: ONEINCH_CHAINS[8453]!.router});
    expect(w.submitted).toHaveLength(1);
    expect(result.toTokenAmountMin).toBe(BigInt(preset.auctionEndAmount));
    w.status = {status: "filled", fills: [{txHash: `0x${"cd".repeat(32)}`}]};
    expect((await p.getSwap2Status(result.id)).status).toBe("completed");
  });

  it("the reviewed plan carries the order's extension: an app's gate can hold the whole order to the swap on its own", async () => {
    const {p, plans, w} = harness();
    const preset = base.quote.presets[base.quote.recommended_preset]!;
    const amountIn = BigInt(base.request.amountIn), min = BigInt(preset.auctionEndAmount);
    await p.swap2({fromToken: "USDC", toToken: ZERO, toChain: 8453, recipient: ME, fromTokenAmount: amountIn, minAmountOut: min, slippage: 0.005});
    const source = plans[0]!.source;
    if (source.kind !== "typed-order") throw new Error(`the plan's source is ${source.kind}`);
    // Exactly the extension the order was submitted with.
    expect(source.orderExtension).toBe((w.submitted[0] as {extension: string}).extension);
    // From the plan alone: the order read back from the typed data, checked with the plan's extension.
    const m = (JSON.parse(source.typedData) as {message: Record<string, string>}).message;
    const order: LopOrder = {salt: BigInt(m.salt!), maker: m.maker!, receiver: m.receiver!, makerAsset: m.makerAsset!, takerAsset: m.takerAsset!, makingAmount: BigInt(m.makingAmount!), takingAmount: BigInt(m.takingAmount!), makerTraits: BigInt(m.makerTraits!)};
    const chain = ONEINCH_CHAINS[8453]!;
    const expected: ExpectedFusionOrder = {
      chainId: 8453, router: chain.router, settlements: FUSION_SETTLEMENTS[8453]!, wrappedNative: chain.wrappedNative, maker: ME, tokenIn: order.makerAsset, tokenOut: ZERO,
      amountIn, receiver: ME, minAmountOut: min, now: Math.floor(Date.now() / 1000), maxLifetime: 900,
    };
    const checked = checkFusionOrder(order, source.orderExtension!, expected);
    // Who is paid comes from the extension when the order's own `receiver` is the settlement contract.
    expect(checked.receiver.toLowerCase()).toBe(ME.toLowerCase());
    expect(checked.minAmountOut).toBe(min);
    // Another payee is refused from the plan alone, and so is an extension the salt does not commit to.
    expect(() => checkFusionOrder(order, source.orderExtension!, {...expected, receiver: "0x1111111111111111111111111111111111111111"})).toThrow();
    const flipped = `${source.orderExtension!.slice(0, -1)}${source.orderExtension!.endsWith("0") ? "1" : "0"}`;
    expect(() => checkFusionOrder(order, flipped, expected)).toThrow();
  });

  it("approves exactly the input even when the app reuses allowances and one is already in place (exactAllowanceOnly)", async () => {
    const {p, sent, plans} = harness(world(base), {allowanceReuse: "sufficient", revokeUnspentApproval: false}, 10n ** 30n);
    const preset = base.quote.presets[base.quote.recommended_preset]!;
    await p.swap2({fromToken: "USDC", toToken: ZERO, toChain: 8453, recipient: ME, fromTokenAmount: BigInt(base.request.amountIn), minAmountOut: BigInt(preset.auctionEndAmount), slippage: 0.005});
    expect(plans[0]!.approvals).toEqual([expect.objectContaining({spender: ONEINCH_CHAINS[8453]!.router, amount: BigInt(base.request.amountIn)})]);
    expect(plans[0]!.reusedAllowance).toBeUndefined();
    expect(sent).toHaveLength(1);
  });
});

describeProtocolModule("protocol-swap2-1inch (fusion)", {
  type: "swap2",
  Protocol: OneInchFusionSwap2Protocol,
  config: {fromChain: "eip155:8453", skipAccountChainCheck: true, apiKey: KEY},
  samples: {getSupportedChains: []}, mustResolve: ["getSupportedChains"],
});

describe("Fusion: the build's envelope, its expiry and the registration margin", () => {
  type TD = {domain: Record<string, unknown>; types: {Order: {name: string; type: string}[]}; primaryType: string; message: Record<string, string>};
  const built = async () => {
    const {p, q, w} = await quote(base);
    const tx = await p.buildDeposit(q!);
    return {p, q: q!, w, tx, td: JSON.parse(tx.typedData!) as TD};
  };
  const withTd = (tx: Awaited<ReturnType<typeof built>>["tx"], td: unknown) => ({...tx, typedData: JSON.stringify(td)});

  it("remote: refuses another domain, an extra domain field, another Order type and an extra key", async () => {
    const {q, tx, td} = await built();
    const check = (t: unknown) => oneInchFusionPins.verifyBuild!(q, withTd(tx, t), paramsOf(base) as never);
    expect(check(td)).toBeNull();
    expect(check({...td, domain: {...td.domain, version: "5"}})).toMatch(/Limit Order Protocol domain/);
    expect(check({...td, domain: {...td.domain, verifyingContract: other.address}})).toMatch(/Limit Order Protocol domain/);
    expect(check({...td, domain: {...td.domain, salt: `0x${"11".repeat(32)}`}})).toMatch(/not exactly this order's/);
    expect(check({...td, types: {Order: [...td.types.Order, {name: "extra", type: "uint256"}]}})).toMatch(/not exactly this order's/);
    expect(check({...td, types: {...td.types, EIP712Domain: [{name: "name", type: "string"}]}})).toMatch(/not exactly this order's/);
    expect(check({...td, extra: 1})).toMatch(/not exactly this order's/);
  });

  it("remote: refuses an order whose expiry is not the quote's, or that a backend left open long after its auction", async () => {
    const {q, tx, td} = await built();
    expect(oneInchFusionPins.verifyBuild!({...q, providerData: {...q.providerData, expiration: "1"}}, tx, paramsOf(base) as never)).toMatch(/expiry is not the quote's/);
    // 59 minutes from now, the quote saying the same: the order would sit at the minimum for an hour.
    const expiration = BigInt(Math.floor(Date.now() / 1000) + 3540);
    const traits = (BigInt(td.message.makerTraits!) & ~(((1n << 40n) - 1n) << 80n)) | (expiration << 80n);
    const long = withTd(tx, {...td, message: {...td.message, makerTraits: traits.toString()}});
    expect(oneInchFusionPins.verifyBuild!({...q, providerData: {...q.providerData, expiration: expiration.toString()}}, long, paramsOf(base) as never)).toMatch(/expiry is not bounded|after its auction ends/);
  });

  it("registerSignedOrder: refuses an order that would expire within 30 s, and submits nothing", async () => {
    const {p, q, w, td} = await built();
    const signature = await signer.signTypedData({domain: td.domain, types: td.types, primaryType: "Order", message: td.message} as never);
    const expiration = Number((BigInt(td.message.makerTraits!) >> 80n) & ((1n << 40n) - 1n));
    const now = vi.spyOn(Date, "now").mockReturnValue((expiration - 29) * 1000);
    try {
      await expect(p.registerSignedOrder!(q.intentId, signature)).rejects.toThrow(/expire before a resolver can fill it/);
    } finally {
      now.mockRestore();
    }
    expect(w.submitted).toHaveLength(0);
  });
});
