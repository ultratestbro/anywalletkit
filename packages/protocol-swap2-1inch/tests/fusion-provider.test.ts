// The Fusion provider on real quoter answers (fixtures/fusion, recorded by scripts/record-fixtures.mjs): the request it
// asks, the order it builds and checks, the signed order it submits, the status it follows; and through the swap2
// engine with an account that signs typed data with a real key. Then on a quoter that honours the slippage it is asked
// for (the recorded answer with its auction's end moved): the slippage the provider asks, and when it asks again.
import {readdirSync, readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it, vi} from "vitest";
import {keccak256, recoverTypedDataAddress, stringToHex, type Hex} from "viem";
import {privateKeyToAccount} from "viem/accounts";
import {describeProtocolModule} from "@anywalletkit/conformance";
import type {Swap2ExecutionPlan} from "@anywalletkit/protocol-swap2-core/swap2/base";
import {slippageFloor} from "@anywalletkit/protocol-swap2-core/validate";
import {checkFusionOrder, decodeFusionExtension, type ExpectedFusionOrder, type LopOrder} from "../src/fusion.js";
import {
  FUSION_QUOTER_TRIES, FUSION_SETTLEMENTS, fusionIntentStatus, fusionQuoterSlippage, fusionTighterSlippageBps, fusionWhitelist, oneInchFusionPins,
  oneInchFusionProvider, oneInchFusionRemotePins,
} from "../src/fusion-provider.js";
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
  /** The quoter's answer to its n-th request (from 0), when it is not `quote` every time: a body, or a whole response. */
  answer?: (query: Record<string, string>, n: number) => Record<string, unknown> | Response;
  asked: {path: string; query: Record<string, string>}[];
  /** The abort signal each request ran under. */
  signals: (AbortSignal | undefined)[];
  submitted: Record<string, unknown>[];
  status: Record<string, unknown>;
  submitStatus?: number;
}
function world(r: Recording = base, tamper: (q: Record<string, unknown>) => Record<string, unknown> = (q) => q): World {
  return {quote: tamper(structuredClone(r.quote)), asked: [], signals: [], submitted: [], status: {status: "pending", fills: []}};
}
function stub(w: World): typeof fetch {
  let quoted = 0;
  return vi.fn(async (url: string, init: {method?: string; body?: string; signal?: AbortSignal} = {}) => {
    const u = new URL(url);
    const query = Object.fromEntries(u.searchParams);
    w.asked.push({path: u.pathname, query});
    w.signals.push(init.signal);
    if (u.pathname.includes("/quoter/")) {
      const a = w.answer ? w.answer(query, quoted++) : w.quote;
      return a instanceof Response ? a : new Response(JSON.stringify(a));
    }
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
async function quote(r: Recording, over: Record<string, unknown> = {}, w: World = world(r), config: Record<string, unknown> = {apiKey: KEY}, signal?: AbortSignal) {
  vi.stubGlobal("fetch", stub(w));
  const why: string[] = [];
  const info: unknown[] = [];
  const p = oneInchFusionProvider(config);
  const q = await p.getQuote({...paramsOf(r, over), onRefusal: (x: string, i: unknown) => { why.push(x); info.push(i); }} as never, signal);
  return {p, q, w, why: why.join("; "), info};
}

/** What the provider shows for a quoter answer: the recommended auction's start, never above the market estimate, and its end. */
function amountsOf(q: Recording["quote"]): {dest: bigint; end: bigint} {
  const preset = q.presets[q.recommended_preset]!;
  const start = BigInt(preset.auctionStartAmount), end = BigInt(preset.auctionEndAmount), market = BigInt(q.toTokenAmount as string);
  const top = market < start ? market : start;
  return {dest: top > end ? top : end, end};
}
/** How far `min` is under `dest`, in hundredths of a basis point (rounded down). */
const centiBpsUnder = (dest: bigint, min: bigint): number => Number(((dest - min) * 1_000_000n) / dest);
/**
 * The caller's slippage for which the module asks exactly the recorded request: the recorded `slippage` (1.4 % is a
 * caller who allows 140 bps), and none when the request carries none. `request.slippageBps` in the files is the
 * slippage the recorder had in mind while the module still asked the quoter for 10 bps less than that.
 */
const callerBpsOf = (r: Recording): number | undefined => (r.request.quoteQuery.slippage === undefined ? undefined : Math.round(Number(r.request.quoteQuery.slippage) * 100));
/** The recorded answer with its recommended auction ending at `end` (and another quote id, when given). */
function endingAt(r: Recording, end: bigint, quoteId?: string): Recording["quote"] {
  const q = structuredClone(r.quote);
  q.presets[q.recommended_preset]!.auctionEndAmount = end.toString();
  return quoteId === undefined ? q : {...q, quoteId};
}
/**
 * A quoter that honours the slippage it is asked for: the recorded answer, its auction ending `slippage + overshoot`
 * under the amount shown. `overshoot(n)` is in hundredths of a basis point, for its n-th request (from 0). Asked for
 * no slippage it answers the recording as it is. Each answer has its own quote id (`answer-n`).
 */
const honouring = (r: Recording, overshoot: (n: number) => number) => (query: Record<string, string>, n: number): Record<string, unknown> => {
  if (query.slippage === undefined) return r.quote;
  const centi = Math.round(Number(query.slippage) * 10_000) + overshoot(n);
  return endingAt(r, (amountsOf(r.quote).dest * BigInt(1_000_000 - centi)) / 1_000_000n, `answer-${n}`);
};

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

  // The module asks the quoter for the caller's own slippage, so a recording answers the caller whose slippage is the
  // one it was asked with (callerBpsOf). An answer that ends past the engine's floor for that slippage is not taken as
  // it is: the provider asks again, tighter by the overshoot rounded up to a basis point (tighterOf, worked out here
  // on its own: the slippage asked, less how far past it the end is, rounded up).
  const tighterOf = (r: Recording): string | undefined => {
    const bps = callerBpsOf(r);
    const {dest, end} = amountsOf(r.quote);
    if (bps === undefined || end >= slippageFloor(dest, bps)) return undefined;
    return String((bps - (Math.ceil(Number(((dest - end) * 10n ** 9n) / dest) / 100_000) - bps)) / 100);
  };

  // What today's recordings are (re-recording changes this test, not the ones below): fourteen were asked with
  // `slippage=1.4`, so they answer a caller who allows 140 bps; Base's was asked without one and is held to the
  // default. Two of the fourteen end past the floor for the 1.4 % they were asked, by the order's gas: Avalanche
  // 141.22 bps under the quote, Ethereum 142.73.
  it("the recordings were asked with 1.4 %, Base's with no slippage; Ethereum's and Avalanche's end past the floor for it", () => {
    expect(RECORDINGS.filter((r) => callerBpsOf(r) === undefined).map((r) => r.name)).toEqual(["base-usdc-eth"]);
    expect(RECORDINGS.filter((r) => callerBpsOf(r) !== undefined).map((r) => callerBpsOf(r))).toEqual(Array(14).fill(140));
    const past = RECORDINGS.filter((r) => tighterOf(r) !== undefined);
    expect(Object.fromEntries(past.map((r) => [r.name, [centiBpsUnder(amountsOf(r.quote).dest, amountsOf(r.quote).end), tighterOf(r)]]))).toEqual({
      "avalanche-usdc-avax": [14122, "1.38"],
      "ethereum-usdc-eth": [14273, "1.37"],
    });
  });

  for (const r of RECORDINGS) {
    const tighter = tighterOf(r);
    it(`${r.name}: asks the recorded request${tighter ? `, then ${tighter} % because the answer ends past the floor,` : ","} builds an order that passes its own check, signed in the chain's router domain`, async () => {
      const bps = callerBpsOf(r);
      const {dest, end} = amountsOf(r.quote);
      const w = world(r);
      // No recording answers the tighter request. It is answered here with the recorded auction ending higher by what
      // the request tightened: the gas the quoter priced into the end stays as recorded.
      if (tighter) w.answer = (query, n) => (n === 0 ? r.quote : endingAt(r, end + (dest * BigInt(bps! - Math.round(Number(query.slippage) * 100))) / 10_000n));
      const {p, q} = await quote(r, {slippageBps: bps}, w);
      expect(w.asked[0]!.query).toEqual({...r.request.quoteQuery, walletAddress: ME});
      expect(w.asked.map((a) => a.query.slippage)).toEqual(tighter ? [r.request.quoteQuery.slippage, tighter] : [r.request.quoteQuery.slippage]);
      const preset = r.quote.presets[r.quote.recommended_preset]!;
      expect(q).toMatchObject({provider: "oneinch_fusion", gasless: true, sourceAmount: r.request.amountIn, destAmount: dest.toString(), fees: []});
      const min = BigInt(q!.minDestAmount);
      if (tighter) {
        // Inside the floor, and less than a basis point tighter than the 140 bps the caller allows.
        expect(min).toBeGreaterThanOrEqual(slippageFloor(dest, bps!));
        expect(centiBpsUnder(dest, min)).toBeGreaterThan((bps! - 1) * 100);
        expect(centiBpsUnder(dest, min)).toBeLessThanOrEqual(bps! * 100);
      } else {
        expect(q!.minDestAmount).toBe(preset.auctionEndAmount);
      }
      const tx = await p.buildDeposit(q!);
      const td = JSON.parse(tx.typedData!) as {domain: {verifyingContract: string; chainId: number}; message: Record<string, string>};
      const router = ONEINCH_CHAINS[r.request.chainId]!.router;
      expect(td.domain).toMatchObject({chainId: r.request.chainId, verifyingContract: router});
      expect(tx.approvalAddress).toBe(router);
      expect(td.message).toMatchObject({maker: ME, makingAmount: r.request.amountIn, takingAmount: q!.minDestAmount});
      const ext = decodeFusionExtension(tx.orderExtension!);
      expect(ext.settlement.toLowerCase()).toBe(r.quote.settlementAddress.toLowerCase());
      expect(BigInt(td.message.salt!) & ((1n << 160n) - 1n)).toBe(BigInt(keccak256(tx.orderExtension as Hex)) & ((1n << 160n) - 1n));
      expect(oneInchFusionPins.verifyQuote!(paramsOf(r, {slippageBps: bps}) as never, q!)).toBeNull();
      expect(oneInchFusionPins.verifyBuild!(q!, tx, paramsOf(r, {slippageBps: bps}) as never)).toBeNull();
    });
  }
});

describe("Fusion on real quoter answers the provider does not take (fixtures/fusion-refused)", () => {
  const refusedDir = fileURLToPath(new URL("../fixtures/fusion-refused/", import.meta.url));
  const REFUSED: Recording[] = readdirSync(refusedDir).filter((f) => f.endsWith(".json")).sort().map((f) => ({name: f.slice(0, -5), ...(JSON.parse(readFileSync(`${refusedDir}${f}`, "utf8")) as Omit<Recording, "name">)}));

  it("keeps the Avalanche answer for 100 USDC, which names the pinned settlement", () => {
    expect(REFUSED.map((r) => r.name)).toEqual(["avalanche-usdc-avax-100"]);
    for (const r of REFUSED) expect(FUSION_SETTLEMENTS[r.request.chainId]!.map((s) => s.toLowerCase())).toContain(r.quote.settlementAddress.toLowerCase());
  });

  for (const r of REFUSED) {
    it(`${r.name}: the quoter ends the auction further under its start than the slippage it was asked for (it prices the order's gas): the answer is not taken, the quoter is asked again tighter by that much, and one that keeps answering so is refused`, async () => {
      const bps = callerBpsOf(r)!;
      const {dest, end} = amountsOf(r.quote);
      const under = ((dest - end) * 10_000n) / dest;
      expect(bps).toBe(140);
      expect(centiBpsUnder(dest, end)).toBe(16086);
      // The recorded answer, whatever is asked: three requests, each 21 bps tighter than the one before (the end stays
      // 160.86 bps under the quote: 20.86 past the first request, 41.86 past the second), then the refusal. Never a
      // quote at the recorded end.
      const {q, w, why} = await quote(r, {slippageBps: bps});
      expect(w.asked[0]!.query).toEqual({...r.request.quoteQuery, walletAddress: ME});
      expect(w.asked.map((a) => a.query.slippage)).toEqual(["1.4", "1.19", "0.98"]);
      expect(q).toBeNull();
      expect(why).toContain(`the auction ends ${under} bps under the quote, beyond the ${bps} bps slippage (the quoter was asked for 1.4 %, then 1.19 %, then 0.98 %)`);
      // A quoter that prices the same gas into the tighter request (the recorded end, higher by the 21 bps): an order
      // at the caller's slippage, from the second request.
      const follows = world(r);
      follows.answer = (query, n) => (n === 0 ? r.quote : endingAt(r, end + (dest * BigInt(bps - Math.round(Number(query.slippage) * 100))) / 10_000n));
      const second = await quote(r, {slippageBps: bps}, follows);
      expect(follows.asked.map((a) => a.query.slippage)).toEqual(["1.4", "1.19"]);
      expect(BigInt(second.q!.minDestAmount)).toBeGreaterThanOrEqual(slippageFloor(dest, bps));
      expect(centiBpsUnder(dest, BigInt(second.q!.minDestAmount))).toBe(13986);
      // The recorded answer is an order as it is once the request allows that much: the refusal is the slippage and nothing else.
      const wide = await quote(r, {slippageBps: Number(under) + 10});
      expect(wide.w.asked).toHaveLength(1);
      expect(wide.q).toMatchObject({provider: "oneinch_fusion", minDestAmount: r.quote.presets[r.quote.recommended_preset]!.auctionEndAmount, sourceAmount: r.request.amountIn});
      expect(oneInchFusionPins.verifyQuote!(paramsOf(r, {slippageBps: bps}) as never, wide.q!)).toMatch(/more slippage than requested/);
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

  it("asks the quoter for the user's own slippage, above 1.1 % and under it, and for none when the request names none", async () => {
    // It asked for 10 bps less from 1.1 % ("1.4" for 150 bps) and sent nothing under that.
    expect((await quote(base, {slippageBps: 150})).w.asked[0]!.query.slippage).toBe("1.5");
    expect((await quote(base, {slippageBps: 100})).w.asked[0]!.query.slippage).toBe("1");
    expect("slippage" in (await quote(base, {slippageBps: undefined})).w.asked[0]!.query).toBe(false);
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

describe("Fusion: the slippage asked of the quoter", () => {
  const {dest} = amountsOf(base.quote);
  /** A quote of Base's recording from a quoter that honours the slippage asked, plus `overshoot(n)` hundredths of a basis point. */
  const run = async (slippageBps: number | undefined, overshoot: (n: number) => number, over: Record<string, unknown> = {}, config?: Record<string, unknown>, signal?: AbortSignal) => {
    const w = world(base);
    w.answer = honouring(base, overshoot);
    const r = await quote(base, {slippageBps, ...over}, w, config, signal);
    return {...r, sent: w.asked.map((a) => a.query.slippage)};
  };
  const ASKED: readonly [number, string][] = [[5, "0.05"], [10, "0.1"], [30, "0.3"], [50, "0.5"], [110, "1.1"], [150, "1.5"], [500, "5"]];

  it("writes basis points as the percent the API takes, to a hundredth of a percent", () => {
    expect(ASKED.map(([bps]) => fusionQuoterSlippage(bps))).toEqual(ASKED.map(([, text]) => text));
    for (let bps = 1; bps < 2000; bps++) {
      const text = fusionQuoterSlippage(bps);
      expect(text).toMatch(/^(?:0|[1-9][0-9]?)(?:\.[0-9]{1,2})?$/);
      expect(Math.round(Number(text) * 100)).toBe(bps);
    }
  });

  for (const [bps, text] of ASKED) {
    it(`${bps} bps: the request carries the caller's own slippage (${text} %), and an answer that ends that far under the quote is returned as it is, from one request`, async () => {
      const {q, sent} = await run(bps, () => 0);
      expect(sent).toEqual([text]);
      expect(q).toMatchObject({destAmount: dest.toString(), providerData: {quoteId: "answer-0"}});
      // The minimum is the caller's slippage under the amount shown: not 10 bps tighter, not the quoter's own spread.
      expect(centiBpsUnder(dest, BigInt(q!.minDestAmount))).toBe(bps * 100);
      expect(oneInchFusionPins.verifyQuote!(paramsOf(base, {slippageBps: bps}) as never, q!)).toBeNull();
    });
  }

  it("an answer inside the floor is returned as it is, from one request: up to a basis point past the slippage asked is rounding", async () => {
    for (const centi of [-1, 5, 90, 100]) {
      const {q, sent} = await run(50, () => centi);
      expect(sent).toEqual(["0.5"]);
      expect(centiBpsUnder(dest, BigInt(q!.minDestAmount))).toBe(5000 + centi);
    }
  });

  it("an answer 2.5 bps past the slippage asked is not returned: one tighter request, by the overshoot rounded up to a basis point and no more", async () => {
    const {p, q, sent, w} = await run(50, () => 250);
    expect(sent).toEqual(["0.5", "0.47"]);
    expect(w.asked).toHaveLength(2);
    const min = BigInt(q!.minDestAmount);
    // The second answer as it is: 47 + 2.5 bps under the amount shown. Inside the floor for 50 bps…
    expect(q!.providerData).toMatchObject({quoteId: "answer-1"});
    expect(centiBpsUnder(dest, min)).toBe(4950);
    expect(min).toBeGreaterThanOrEqual(slippageFloor(dest, 50));
    // …and no tighter than the overshoot requires: under one basis point inside the caller's 50 bps. The first answer
    // (52.5 bps under) is past the floor and never returned.
    expect(5000 - centiBpsUnder(dest, min)).toBeLessThan(100);
    expect((dest * 994_750n) / 1_000_000n).toBeLessThan(slippageFloor(dest, 50));
    // The order kept for signing is the second answer's.
    const tx = await p.buildDeposit(q!);
    expect((JSON.parse(tx.typedData!) as {message: {takingAmount: string}}).message.takingAmount).toBe(q!.minDestAmount);
    expect(oneInchFusionPins.verifyQuote!(paramsOf(base, {slippageBps: 50}) as never, q!)).toBeNull();
    expect(oneInchFusionPins.verifyBuild!(q!, tx, paramsOf(base, {slippageBps: 50}) as never)).toBeNull();
  });

  it("the tighter request is the caller's slippage less the overshoot, rounded up to a whole basis point", async () => {
    // An overshoot of up to 1 bp is inside the floor (above). 1.01 and 1.99 → 2 bps tighter, 2.01 and 2.5 → 3, 11.84 → 12.
    for (const [centi, second] of [[101, "0.48"], [199, "0.48"], [201, "0.47"], [250, "0.47"], [1184, "0.38"]] as const) {
      const {q, sent} = await run(50, () => centi);
      expect(sent).toEqual(["0.5", second]);
      expect(BigInt(q!.minDestAmount)).toBeGreaterThanOrEqual(slippageFloor(dest, 50));
      expect(centiBpsUnder(dest, BigInt(q!.minDestAmount))).toBe(Math.round(Number(second) * 10_000) + centi);
    }
    // 5 bps on a small order (Ethereum, 1,000 USDC to WETH: 2.54 bps of gas): asked for 0.05 %, then 0.02 %.
    const small = await run(5, () => 254);
    expect(small.sent).toEqual(["0.05", "0.02"]);
    expect(centiBpsUnder(dest, BigInt(small.q!.minDestAmount))).toBe(454);
  });

  it("a second retry is the caller's slippage less the overshoot last seen, not the sum of both", async () => {
    // 2.5 bps over, then 4.4 over what it was asked: 0.5 %, 0.47 %, then 0.45 % (50 − 5), whose answer is returned.
    const seen = [250, 440, 440];
    const {q, sent} = await run(50, (n) => seen[n]!);
    expect(sent).toEqual(["0.5", "0.47", "0.45"]);
    expect(q!.providerData).toMatchObject({quoteId: "answer-2"});
    expect(centiBpsUnder(dest, BigInt(q!.minDestAmount))).toBe(4940);
  });

  it("an answer that keeps overshooting is refused after three requests, each tighter than the last, with the figures", async () => {
    // Each answer overshoots what it was asked by 3 bps more than the one before: 2.5, 5.5, 8.5.
    const {q, sent, why, info, w} = await run(50, (n) => 250 + 300 * n);
    expect(q).toBeNull();
    expect(sent).toEqual(["0.5", "0.47", "0.44"]);
    expect(w.asked).toHaveLength(3);
    expect(FUSION_QUOTER_TRIES).toBe(3);
    expect(why).toBe("1inch fusion: the auction ends 52 bps under the quote, beyond the 50 bps slippage (the quoter was asked for 0.5 %, then 0.47 %, then 0.44 %)");
    expect(info).toEqual([{reason: "price_check_failed"}]);
    // A quoter that ignores the slippage (Base's recording whatever is asked, 50.67 bps under) is refused the same way.
    const deaf = await quote(base, {slippageBps: 40});
    expect(deaf.q).toBeNull();
    expect(deaf.w.asked.map((a) => a.query.slippage)).toEqual(["0.4", "0.29", "0.18"]);
    expect(deaf.why).toMatch(/the auction ends 50 bps under the quote, beyond the 40 bps slippage \(the quoter was asked for 0\.4 %, then 0\.29 %, then 0\.18 %\)/);
  });

  it("nothing under one basis point is asked: a 2 bps request answered 2.5 bps further is refused after its one request", async () => {
    const {q, sent, why} = await run(2, () => 250);
    expect(q).toBeNull();
    expect(sent).toEqual(["0.02"]);
    expect(why).toBe("1inch fusion: the auction ends 4 bps under the quote, beyond the 2 bps slippage (the quoter was asked for 0.02 %)");
  });

  it("unchanged: a request that names no slippage sends none and is asked once, held to the default", async () => {
    const own = await run(undefined, () => 0);
    expect(own.w.asked).toHaveLength(1);
    expect("slippage" in own.w.asked[0]!.query).toBe(false);
    // The quoter's own spread on the recording (50.67 bps) is inside the default 100 bps: returned as it is.
    expect(own.q!.minDestAmount).toBe(amountsOf(base.quote).end.toString());
    // Past the bound (a provider default of 30 bps): refused, and nothing is asked again — there is no slippage to tighten.
    const tight = await run(undefined, () => 0, {}, {apiKey: KEY, defaultSlippageBps: 30});
    expect(tight.q).toBeNull();
    expect(tight.w.asked).toHaveLength(1);
    expect("slippage" in tight.w.asked[0]!.query).toBe(false);
    expect(tight.why).toBe("1inch fusion: the auction ends 50 bps under the quote, beyond the 30 bps slippage");
  });

  it("the provider's default is a bound, not what the quoter is asked: a named slippage is sent as it is", async () => {
    expect((await run(70, () => 0, {}, {apiKey: KEY, defaultSlippageBps: 30})).sent).toEqual(["0.7"]);
    expect((await run(70, () => 0, {}, {apiKey: KEY, defaultSlippageBps: 300})).sent).toEqual(["0.7"]);
  });

  it("a tighter request that fails ends the quote with its reason; nothing is asked a third time", async () => {
    const failing = async (response: () => Response) => {
      const w = world(base);
      const honour = honouring(base, () => 250);
      w.answer = (query, n) => (n === 0 ? honour(query, n) : response());
      return quote(base, {slippageBps: 50}, w);
    };
    const limited = await failing(() => new Response("{}", {status: 429, headers: {"x-ratelimit-retry-after": "2"}}));
    expect(limited.q).toBeNull();
    expect(limited.w.asked.map((a) => a.query.slippage)).toEqual(["0.5", "0.47"]);
    expect(limited.why).toBe("1inch fusion: quote: rate limited (HTTP 429), when asked again for 0.47 % after an auction that ended 52 bps under the quote, beyond the 50 bps slippage");
    expect(limited.info).toEqual([expect.objectContaining({reason: "rate_limited", retryAfterMs: 2000})]);
    // A refusal of the tighter value itself (no classification of its own) is the slippage that could not be met.
    const refused = await failing(() => new Response(JSON.stringify({description: "slippage out of range"}), {status: 400}));
    expect(refused.w.asked).toHaveLength(2);
    expect(refused.why).toMatch(/^1inch fusion: quote: HTTP 400: slippage out of range, when asked again for 0\.47 % after an auction that ended 52 bps under the quote/);
    expect(refused.info).toEqual([{reason: "price_check_failed"}]);
    // The caller's own abort between two requests stays unclassified, as on a first request.
    const caller = new AbortController();
    const aborted = world(base);
    const honour = honouring(base, () => 250);
    aborted.answer = (query, n) => {
      if (n > 0) throw new DOMException("aborted", "AbortError");
      caller.abort();
      return honour(query, n);
    };
    const gone = await quote(base, {slippageBps: 50}, aborted, undefined, caller.signal);
    expect(gone.w.asked).toHaveLength(2);
    expect(gone.why).toMatch(/^1inch fusion: quote: API unreachable \(AbortError\), when asked again for 0\.47 %/);
    expect(gone.info).toEqual([undefined]);
    // The first request fails as it always did.
    const first = world(base);
    first.answer = () => new Response("{}", {status: 429});
    const at = await quote(base, {slippageBps: 50}, first);
    expect(at.w.asked).toHaveLength(1);
    expect(at.why).toBe("1inch fusion: quote: rate limited (HTTP 429)");
  });

  it("what an answer must hold on its own is checked on every answer: a tighter answer naming another settlement is refused", async () => {
    const w = world(base);
    const honour = honouring(base, () => 250);
    w.answer = (query, n) => (n === 0 ? honour(query, n) : {...honour(query, n), settlementAddress: "0x4444444444444444444444444444444444444444"});
    const {q, why, info} = await quote(base, {slippageBps: 50}, w);
    expect(q).toBeNull();
    expect(w.asked).toHaveLength(2);
    expect(why).toMatch(/not a pinned one/);
    expect(info).toEqual([{reason: "vault_mismatch"}]);
  });

  it("the caller's floor is held on the answer that is returned, after the slippage", async () => {
    const second = (dest * 995_050n) / 1_000_000n;
    // The first answer (52.5 bps under) is under this floor and past the slippage; the tighter one meets both.
    const met = await run(50, () => 250, {minAmountOut: second.toString()});
    expect(met.sent).toEqual(["0.5", "0.47"]);
    expect(met.q?.minDestAmount).toBe(second.toString());
    const above = await run(50, () => 250, {minAmountOut: (second + 1n).toString()});
    expect(above.sent).toEqual(["0.5", "0.47"]);
    expect(above.why).toBe("1inch fusion: the auction ends under the caller's floor");
    // Inside the slippage and under the floor: refused from the one request, as before.
    const inside = await run(50, () => 0, {minAmountOut: dest.toString()});
    expect(inside.sent).toEqual(["0.5"]);
    expect(inside.why).toBe("1inch fusion: the auction ends under the caller's floor");
  });

  it("unchanged: a dry quote and an execution quote ask the same requests and show the same amounts — with a retry too", async () => {
    for (const centi of [0, 250]) {
      const dry = await run(50, () => centi, {dry: true});
      const wet = await run(50, () => centi, {dry: false});
      expect(dry.sent).toEqual(wet.sent);
      expect(dry.w.asked.map((a) => a.query)).toEqual(wet.w.asked.map((a) => a.query));
      expect({destAmount: dry.q!.destAmount, minDestAmount: dry.q!.minDestAmount}).toEqual({destAmount: wet.q!.destAmount, minDestAmount: wet.q!.minDestAmount});
      await expect(dry.p.buildDeposit(dry.q!)).rejects.toThrow(/not one this provider built/);
      expect((await wet.p.buildDeposit(wet.q!)).typedData).toBeDefined();
    }
  });

  it("the requests of one quote share one deadline: the caller's signal, or one timeout for all of them", async () => {
    const own = await run(50, () => 250);
    expect(own.w.signals).toHaveLength(2);
    expect(own.w.signals[0]).toBeInstanceOf(AbortSignal);
    expect(own.w.signals[1]).toBe(own.w.signals[0]);
    const caller = new AbortController();
    const given = await run(50, () => 250, {}, undefined, caller.signal);
    expect(given.w.signals).toEqual([caller.signal, caller.signal]);
  });

  it("fusionTighterSlippageBps: the next slippage, or null inside the floor and under one basis point", () => {
    const d = 10n ** 18n;
    const end = (centi: number) => (d * BigInt(1_000_000 - centi)) / 1_000_000n;
    const next = (centi: number, slippageBps: number, askedBps: number) => fusionTighterSlippageBps({destAmount: d, auctionEnd: end(centi), slippageBps, askedBps});
    expect(next(5000, 50, 50)).toBeNull();
    expect(next(5100, 50, 50)).toBeNull();
    expect(next(5101, 50, 50)).toBe(48);
    expect(next(5250, 50, 50)).toBe(47);
    // After a request for 47 bps that ended 51.4 under: 4.4 over what it was asked, so 50 − 5.
    expect(next(5140, 50, 47)).toBe(45);
    // Always tighter than the request before, by two basis points or more.
    for (let centi = 5101; centi < 6000; centi += 7) expect(next(centi, 50, 50)!).toBeLessThanOrEqual(48);
    // Under one basis point there is nothing to ask.
    expect(next(450, 2, 2)).toBeNull();
    expect(next(10_050, 50, 50)).toBeNull();
    expect(next(5250, 50, 51)).toBeNull();
    expect(fusionTighterSlippageBps({destAmount: 0n, auctionEnd: 0n, slippageBps: 50, askedBps: 50})).toBeNull();
  });

  it("remote: an app that names no slippage holds a backend with its own default through oneInchFusionRemotePins({defaultSlippageBps})", async () => {
    // The backend's provider holds a request without a slippage to its own default, 300 bps here: an auction that ends
    // 250 bps under the quote is a quote it returns.
    const end = (dest * 9_750n) / 10_000n;
    const w = world(base);
    w.quote = endingAt(base, end);
    const {p, q} = await quote(base, {slippageBps: undefined}, w, {apiKey: KEY, defaultSlippageBps: 300});
    expect(q!.minDestAmount).toBe(end.toString());
    const tx = await p.buildDeposit(q!);
    const unnamed = paramsOf(base, {slippageBps: undefined}) as never;
    // The plain pins hold it to the provider's own default, 100 bps: the backend's quote and order are refused.
    expect(oneInchFusionPins.verifyQuote!(unnamed, q!)).toMatch(/more slippage than requested/);
    expect(oneInchFusionPins.verifyBuild!(q!, tx, unnamed)).toMatch(/more slippage than requested/);
    expect(oneInchFusionRemotePins().verifyQuote!(unnamed, q!)).toMatch(/more slippage than requested/);
    // Told the backend's default, the app holds it to the same bound as the backend did.
    const pins = oneInchFusionRemotePins({defaultSlippageBps: 300});
    expect(pins.verifyQuote!(unnamed, q!)).toBeNull();
    expect(await pins.verifyBuild!(q!, tx, unnamed)).toBeNull();
    expect(oneInchFusionRemotePins({defaultSlippageBps: 200}).verifyQuote!(unnamed, q!)).toMatch(/more slippage than requested/);
    // A slippage the request names is the bound either way.
    const named = paramsOf(base, {slippageBps: 100}) as never;
    expect(pins.verifyQuote!(named, q!)).toMatch(/more slippage than requested/);
    expect(await pins.verifyBuild!(q!, tx, named)).toMatch(/more slippage than requested/);
    // Everything else is oneInchFusionPins.
    expect(pins.spenders("eip155:8453")).toEqual(oneInchFusionPins.spenders("eip155:8453"));
    expect(pins.callTargets("eip155:8453")).toEqual([]);
    expect(pins.exactAllowanceOnly!("eip155:8453")).toBe(true);
    expect(pins.reasonOf?.("the quote's minimum allows more slippage than requested")).toMatchObject({reason: "price_check_failed"});
    expect(() => oneInchFusionRemotePins({defaultSlippageBps: 2_000})).toThrow(/defaultSlippageBps/);
    expect(() => oneInchFusionRemotePins({defaultSlippageBps: 0.5})).toThrow(/defaultSlippageBps/);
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
