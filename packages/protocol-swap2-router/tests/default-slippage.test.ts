// One slippage per round (0.10.0). A request that names no slippage used to reach every provider without one, and
// each module then applied its own default (0 to 300 bps): the guaranteed minimums the router ranks were computed with
// different amounts of room. The router now fills one value into such a request (`defaultSlippageBps`: 50 same-chain,
// 100 cross-chain) before any provider is asked, on the dry quote and on the execution quote alike, and holds every
// quote to it with the same check. A caller's own slippage goes through untouched; `false` restores the old requests.
import {describe, expect, it, vi} from "vitest";
import type {CrossChainProvider, Quote, QuoteParams} from "@anywalletkit/protocol-swap2-core/types";
import type {Swap2Options} from "@anywalletkit/core";
import {remoteProvider} from "@anywalletkit/protocol-swap2-core/remote";
import {createSwap2Handler} from "@anywalletkit/protocol-swap2-core/server";
import {slippageFloor} from "@anywalletkit/protocol-swap2-core/validate";
import {CrossChainRouter, ROUTER_DEFAULT_SLIPPAGE_BPS, type RouterOptions} from "../src/router.js";
import {RouterSwap2Protocol} from "../src/swap2/router.js";

const ME = "0x3333333333333333333333333333333333333333";
const TARGET = "0x2222222222222222222222222222222222222222";
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const USDT_ETH = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const DEST = 1_000_000n;
/** Ethereum USDC → Base USDC, and Ethereum USDC → Ethereum USDT. */
const CROSS: QuoteParams = {sourceChain: "eip155:1", sourceToken: "USDC", destChain: "eip155:8453", destToken: USDC_BASE, amountIn: "1000000", destAddress: ME};
const SAME: QuoteParams = {...CROSS, destChain: "eip155:1", destToken: USDT_ETH};
const crossOptions: Swap2Options = {fromToken: "USDC", toToken: USDC_BASE, toChain: "eip155:8453", fromTokenAmount: 1_000_000n, recipient: ME};
const sameOptions: Swap2Options = {fromToken: "USDC", toToken: USDT_ETH, toChain: "eip155:1", fromTokenAmount: 1_000_000n, recipient: ME};

interface VenueOptions {
  eta?: number;
  /** The minimum this venue answers with, whatever it was asked (a venue that chooses its own). */
  minimum?: (p: QuoteParams) => bigint;
}
/**
 * A venue that sizes its minimum as the provider modules do: floor(output × (1 − slippage)) at the request's slippage,
 * else at its own default. Every request it gets is recorded.
 */
function venue(name: string, ownDefaultBps: number, seen: QuoteParams[] = [], over: VenueOptions = {}): CrossChainProvider {
  return {
    name, enabled: () => true, supportsRoute: () => true, supportsSameChain: true,
    getQuote: async (p) => {
      seen.push(p);
      const min = over.minimum ? over.minimum(p) : (DEST * BigInt(10_000 - (p.slippageBps ?? ownDefaultBps))) / 10_000n;
      return {
        provider: name, intentId: `${name}-intent`, depositAddress: "", depositMemo: null,
        txRequest: {to: TARGET, data: "0xdeadbeef", value: "0", chainId: 1, approvalAddress: TARGET},
        sourceAmount: p.amountIn, destAmount: DEST.toString(), minDestAmount: min.toString(),
        feeUsd: 0, etaSeconds: over.eta ?? 60, reliability: 1, validUntilMs: Date.now() + 60_000,
      };
    },
    buildDeposit: async (q: Quote) => ({chain: "eip155:1", ...q.txRequest!, to: TARGET, value: "0"}),
    trackIntent: async () => ({state: "pending"}),
  };
}
/** What each recorded request said about slippage: the value, or "none" when the field is absent. */
const asked = (seen: QuoteParams[]) => seen.map((p) => ("slippageBps" in p ? p.slippageBps : "none"));
const account = (sent: string[] = []) => ({
  getAddress: async () => ME, getChainId: async () => 1, getAllowance: async () => 0n,
  sendTransaction: async (tx: {data?: string}) => { sent.push(tx.data === "0xdeadbeef" ? "swap" : "approve"); return {hash: `0x${sent.length}`}; },
  waitForTransaction: async () => {},
});
const quiet = async <T>(run: () => Promise<T>): Promise<T> => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try { return await run(); } finally { warn.mockRestore(); }
};

describe("the router fills one slippage when the request names none", () => {
  it("the defaults: 50 bps on one chain, 100 bps between two", () => {
    expect(ROUTER_DEFAULT_SLIPPAGE_BPS).toEqual({sameChain: 50, crossChain: 100});
    expect(Object.isFrozen(ROUTER_DEFAULT_SLIPPAGE_BPS)).toBe(true);
    const router = new CrossChainRouter([]);
    expect(router.defaultSlippageBpsFor("eip155:1", "eip155:1")).toBe(50);
    expect(router.defaultSlippageBpsFor("eip155:1", "eip155:8453")).toBe(100);
  });

  it("every provider of a round is asked for the same value, same-chain and cross-chain", async () => {
    const seen: QuoteParams[] = [];
    // Their own defaults span what the modules' do: exact, 10, 50, 100, 200 and 300 bps.
    const router = new CrossChainRouter([0, 10, 50, 100, 200, 300].map((own) => venue(`own${own}`, own, seen)));
    const same = (await router.getQuotes(SAME))!;
    expect(asked(seen)).toEqual([50, 50, 50, 50, 50, 50]);
    expect(new Set(same.quotes.map((q) => q.minDestAmount))).toEqual(new Set(["995000"]));
    seen.length = 0;
    const cross = (await router.getQuotes(CROSS))!;
    expect(asked(seen)).toEqual([100, 100, 100, 100, 100, 100]);
    expect(new Set(cross.quotes.map((q) => q.minDestAmount))).toEqual(new Set(["990000"]));
    // getBestQuote is the same auction; the caller's own object is never written to.
    seen.length = 0;
    await router.getBestQuote(CROSS);
    expect(asked(seen)).toEqual([100, 100, 100, 100, 100, 100]);
    expect("slippageBps" in CROSS).toBe(false);
    expect("slippageBps" in SAME).toBe(false);
  });

  it("a caller's own slippage goes to every provider untouched — a named zero too", async () => {
    const seen: QuoteParams[] = [];
    const router = new CrossChainRouter([venue("a", 10, seen), venue("b", 200, seen)]);
    for (const named of [0, 1, 30, 50, 100, 250]) {
      seen.length = 0;
      await router.getQuotes({...SAME, slippageBps: named});
      await router.getQuotes({...CROSS, slippageBps: named});
      expect(asked(seen)).toEqual([named, named, named, named]);
    }
  });

  it("candidates (getQuotes), a routeId request and a pinned only() re-quote are asked at it too", async () => {
    const seen: QuoteParams[] = [];
    const multi: CrossChainProvider = {
      ...venue("multi", 300, seen),
      getQuote: async (p) => { seen.push(p); return {...(await venue("multi", 300).getQuote(p))!, routeId: p.routeId ?? "taxi"}; },
      getQuotes: async (p) => { seen.push(p); return Promise.all(["taxi", "bus"].map(async (routeId) => ({...(await venue("multi", 300).getQuote(p))!, routeId, intentId: routeId}))); },
    };
    const router = new CrossChainRouter([multi]);
    expect((await router.getQuotes(CROSS))!.quotes.map((q) => q.minDestAmount)).toEqual(["990000", "990000"]);
    await router.getQuotes({...CROSS, routeId: "bus"});
    await router.only("multi").getQuotes({...CROSS, routeId: "taxi", dry: false});
    expect(seen.map((p) => [p.routeId ?? null, p.dry ?? null, p.slippageBps])).toEqual([[null, true, 100], ["bus", null, 100], ["taxi", false, 100]]);
  });
});

describe("the dry quote and the execution quote of one swap are asked at the same slippage", () => {
  it("without a caller slippage: the route list, the quote and the execution re-quote all carry the router's default", async () => {
    const seen: QuoteParams[] = [], sent: string[] = [];
    const swap2 = new RouterSwap2Protocol(account(sent) as never, {fromChain: "eip155:1", providers: [venue("a", 10, seen), venue("b", 200, seen)]});
    const routes = await swap2.quoteSwap2Routes(crossOptions);
    expect(routes.map((r) => r.quote.toTokenAmountMin)).toEqual([990_000n, 990_000n]);
    const quote = await swap2.quoteSwap2(crossOptions);
    expect(quote.toTokenAmountMin).toBe(990_000n);
    expect(seen.map((p) => [p.dry, p.slippageBps])).toEqual([[true, 100], [true, 100], [true, 100], [true, 100]]);
    seen.length = 0;
    // Execution: the floor is the minimum the user was shown; the re-quote must be asked at the slippage it was made at.
    await swap2.swap2({...crossOptions, minAmountOut: quote.toTokenAmountMin});
    expect(seen.map((p) => [p.dry, p.slippageBps, p.minAmountOut])).toEqual([[false, 100, "990000"], [false, 100, "990000"]]);
    expect(sent).toEqual(["approve", "swap"]);
  });

  it("the route the user picked — using(provider) — is re-quoted at it as well", async () => {
    const seen: QuoteParams[] = [], sent: string[] = [];
    const swap2 = new RouterSwap2Protocol(account(sent) as never, {fromChain: "eip155:1", providers: [venue("a", 10, seen), venue("b", 200, seen)]});
    const [route] = await swap2.quoteSwap2Routes(crossOptions);
    seen.length = 0;
    await swap2.using("b").swap2({...crossOptions, minAmountOut: route!.quote.toTokenAmountMin});
    expect(seen.map((p) => [p.dry, p.slippageBps])).toEqual([[false, 100]]);
    expect(sent).toEqual(["approve", "swap"]);
  });

  it("a same-chain swap: 50 bps on the dry quote and on the execution quote", async () => {
    const seen: QuoteParams[] = [];
    const swap2 = new RouterSwap2Protocol(account() as never, {fromChain: "eip155:1", providers: [venue("a", 10, seen), venue("b", 200, seen)], reviewExecution: async () => { throw new Error("stopped at review"); }});
    const quote = await swap2.quoteSwap2(sameOptions);
    expect(quote.toTokenAmountMin).toBe(995_000n);
    await expect(swap2.swap2({...sameOptions, minAmountOut: quote.toTokenAmountMin})).rejects.toThrow("stopped at review");
    expect(seen.map((p) => [p.dry, p.slippageBps])).toEqual([[true, 50], [true, 50], [false, 50], [false, 50]]);
  });

  it("with a caller slippage: the caller's value on both, never the default", async () => {
    const seen: QuoteParams[] = [], sent: string[] = [];
    const swap2 = new RouterSwap2Protocol(account(sent) as never, {fromChain: "eip155:1", providers: [venue("a", 10, seen), venue("b", 200, seen)]});
    const options = {...crossOptions, slippage: 0.003};
    const quote = await swap2.quoteSwap2(options);
    expect(quote.toTokenAmountMin).toBe(997_000n);
    await swap2.swap2({...options, minAmountOut: quote.toTokenAmountMin});
    expect(seen.map((p) => [p.dry, p.slippageBps])).toEqual([[true, 30], [true, 30], [false, 30], [false, 30]]);
    expect(sent).toEqual(["approve", "swap"]);
  });

  it("the engine's own request carries the value the providers are asked for", () => {
    class Probe extends RouterSwap2Protocol {
      request(options: Swap2Options, dry: boolean): QuoteParams { return this.toParams(options, dry); }
    }
    const on = new Probe(undefined, {fromChain: "eip155:1", providers: []});
    expect(on.request(crossOptions, true).slippageBps).toBe(100);
    expect(on.request(crossOptions, false).slippageBps).toBe(100);
    expect(on.request(sameOptions, false).slippageBps).toBe(50);
    expect(on.request({...crossOptions, slippage: 0.003}, false).slippageBps).toBe(30);
    expect(on.request({...crossOptions, slippage: 0}, false).slippageBps).toBe(0);
    const off = new Probe(undefined, {fromChain: "eip155:1", providers: [], defaultSlippageBps: false});
    expect("slippageBps" in off.request(crossOptions, false)).toBe(false);
    // A ready router's own option is the one that counts.
    const shared = new Probe(undefined, {fromChain: "eip155:1", router: new CrossChainRouter([], {defaultSlippageBps: 75}), defaultSlippageBps: 20});
    expect(shared.request(sameOptions, true).slippageBps).toBe(75);
  });
});

describe("every quote is held to the value its provider was given", () => {
  /** A venue whose minimum sits `gapBps` under its output whatever it is asked (an auction's end, a backend's choice). */
  const fixed = (name: string, gapBps: number) => venue(name, 0, [], {minimum: () => (DEST * BigInt(10_000 - gapBps)) / 10_000n});

  it("a minimum further under the output than the router's default is refused, and the refusal says so", async () => {
    const router = new CrossChainRouter([fixed("within", 50), fixed("rounding", 51), fixed("past", 52)]);
    const set = (await quiet(() => router.getQuotes(SAME)))!;
    expect(set.quotes.map((q) => q.provider).sort()).toEqual(["rounding", "within"]);
    // The check is core's: one basis point past the request is the venues' rounding, more is refused.
    expect(slippageFloor(DEST, 50)).toBe(994_900n);
    expect(router.lastRefusals).toEqual([{provider: "past", reason: "price_check_failed", message: "past: rejected by validation (minDest=994800 is more than 50 bps under destAmount=1000000, the router's default slippage)"}]);
    // Between two chains the same venues are held to 100 bps.
    const cross = new CrossChainRouter([fixed("within", 100), fixed("rounding", 101), fixed("past", 102)]);
    expect((await quiet(() => cross.getQuotes(CROSS)))!.quotes.map((q) => q.provider).sort()).toEqual(["rounding", "within"]);
    expect(cross.lastRejections).toEqual(["past: rejected by validation (minDest=989800 is more than 100 bps under destAmount=1000000, the router's default slippage)"]);
  });

  it("a caller's slippage is the check's value instead, and is named as the caller's", async () => {
    const router = new CrossChainRouter([fixed("venue", 80)]);
    expect(await quiet(() => router.getQuotes(SAME))).toBeNull(); // 80 bps under: past the default 50
    expect((await router.getQuotes({...SAME, slippageBps: 80}))!.best.minDestAmount).toBe("992000");
    expect(await quiet(() => router.getQuotes({...SAME, slippageBps: 30}))).toBeNull();
    expect(router.lastRejections).toEqual(["venue: rejected by validation (minDest=992000 is more than 30 bps under destAmount=1000000, the requested slippage)"]);
  });

  it("a breach of the caller's floor keeps its own text", async () => {
    const router = new CrossChainRouter([fixed("venue", 300)]);
    expect(await quiet(() => router.getQuotes({...SAME, minAmountOut: "990000"}))).toBeNull();
    expect(router.lastRejections[0]).toMatch(/^venue: rejected by validation \(minDest=970000 vs floor=990000, /);
  });

  it("the execution quote is held to it too: a wider minimum at execution is refused before anything is sent", async () => {
    const sent: string[] = [];
    let live = false;
    const drifting = venue("drifting", 0, [], {minimum: (p) => { live = p.dry === false; return (DEST * BigInt(10_000 - (live ? 150 : 100))) / 10_000n; }});
    const swap2 = new RouterSwap2Protocol(account(sent) as never, {fromChain: "eip155:1", providers: [drifting]});
    expect((await swap2.quoteSwap2(crossOptions)).toTokenAmountMin).toBe(990_000n);
    await expect(quiet(() => swap2.swap2({...crossOptions, minAmountOut: 980_000n}))).rejects.toThrow(/no route available.*drifting: rejected by validation \(minDest=985000 is more than 100 bps under destAmount=1000000, the router's default slippage\)/);
    expect(live).toBe(true);
    expect(sent).toEqual([]);
  });

  it("a remote provider's backend is asked for the same value, and seals a quote held to it", async () => {
    const server: QuoteParams[] = [];
    const real: CrossChainProvider = {...venue("remote", 300, server), getQuote: async (p) => ({...(await venue("remote", 300, server).getQuote(p))!, txRequest: undefined as never, depositAddress: "0x5555555555555555555555555555555555555555"})};
    const handle = createSwap2Handler({providers: [real], sealSecret: "default-slippage-test-secret-of-32-bytes!", guard: () => {}});
    const bodies: {params: QuoteParams}[] = [];
    const fetchImpl = (async (url: string, init: {body: string}) => {
      const body = JSON.parse(init.body) as {params: QuoteParams};
      bodies.push(body);
      const response = await handle(String(url).split("/").pop()!, body, undefined);
      return Response.json(response.body, {status: response.status});
    }) as unknown as typeof fetch;
    const stub = remoteProvider({name: "remote", baseUrl: "https://backend.example/swap2", fetchImpl, depositAddressRoutes: true});
    const set = (await new CrossChainRouter([stub]).getQuotes(CROSS))!;
    expect(set.best.minDestAmount).toBe("990000");
    expect(bodies.map((b) => b.params.slippageBps)).toEqual([100]);
    expect(asked(server)).toEqual([100]);
    // Off: the backend gets no slippage and its provider's own default (300 here) sizes the minimum, as before.
    server.length = 0;
    const off = (await new CrossChainRouter([stub], {defaultSlippageBps: false}).getQuotes(CROSS))!;
    expect(off.best.minDestAmount).toBe("970000");
    expect(asked(server)).toEqual(["none"]);
  });
});

describe("ranking: two venues quoting the same output", () => {
  // `tight` keeps 10 bps of room by default and takes five minutes; `wide` keeps 200 bps and takes thirty seconds.
  const pair = (seen: QuoteParams[] = []) => [venue("tight", 10, seen, {eta: 300}), venue("wide", 200, seen, {eta: 30})];

  it("each on its own default (the behaviour before, `defaultSlippageBps: false`): the smaller default wins on its minimum alone", async () => {
    const set = (await new CrossChainRouter(pair(), {defaultSlippageBps: false}).getQuotes(SAME))!;
    expect(set.quotes.map((q) => [q.provider, q.destAmount, q.minDestAmount, q.relativeValue])).toEqual([["tight", "1000000", "999000", 1], ["wide", "1000000", "980000", 0.9809]]);
    expect(set.best.provider).toBe("tight");
  });

  it("at the router's one slippage they are the same price, and the tie-break (speed) decides", async () => {
    const seen: QuoteParams[] = [];
    const set = (await new CrossChainRouter(pair(seen)).getQuotes(SAME))!;
    expect(asked(seen)).toEqual([50, 50]);
    expect(set.quotes.map((q) => [q.provider, q.destAmount, q.minDestAmount, q.relativeValue])).toEqual([["wide", "1000000", "995000", 1], ["tight", "1000000", "995000", 1]]);
    expect(set.best.provider).toBe("wide");
    expect(set.best.tags).toEqual(["best", "fastest"]);
    // The same through the protocol's route list.
    const routes = await new RouterSwap2Protocol(undefined, {fromChain: "eip155:1", providers: pair()}).quoteSwap2Routes(sameOptions);
    expect(routes.map((r) => [r.provider, r.quote.toTokenAmountMin, r.relativeValue])).toEqual([["wide", 995_000n, 1], ["tight", 995_000n, 1]]);
  });

  it("a caller's slippage always did this; it still does", async () => {
    for (const options of [undefined, {defaultSlippageBps: false}] as (RouterOptions | undefined)[]) {
      const set = (await new CrossChainRouter(pair(), options).getQuotes({...SAME, slippageBps: 30}))!;
      expect(set.quotes.map((q) => [q.provider, q.minDestAmount])).toEqual([["wide", "997000"], ["tight", "997000"]]);
    }
  });
});

describe("the option: defaultSlippageBps", () => {
  // This one passes against the router before the option existed too: `false` is that router's requests, field for field.
  it("false switches the fill off: every request is exactly as it was, dry and at execution", async () => {
    const seen: QuoteParams[] = [], sent: string[] = [];
    const router = new CrossChainRouter([venue("a", 10, seen), venue("b", 200, seen)], {defaultSlippageBps: false});
    const set = (await router.getQuotes(SAME))!;
    await router.getQuotes(CROSS);
    await router.only("a").getQuotes({...CROSS, dry: false});
    expect(asked(seen)).toEqual(["none", "none", "none", "none", "none"]);
    expect(set.quotes.map((q) => [q.provider, q.minDestAmount])).toEqual([["a", "999000"], ["b", "980000"]]); // each its own default
    // Through the protocol: the dry quote, the execution quote, and the picked route.
    seen.length = 0;
    const swap2 = new RouterSwap2Protocol(account(sent) as never, {fromChain: "eip155:1", defaultSlippageBps: false, providers: [venue("a", 10, seen), venue("b", 200, seen)]});
    const quote = await swap2.quoteSwap2(crossOptions);
    expect(quote.toTokenAmountMin).toBe(999_000n);
    await swap2.swap2({...crossOptions, minAmountOut: 980_000n});
    await swap2.using("b").swap2({...crossOptions, minAmountOut: 980_000n});
    expect(seen.map((p) => [p.dry, "slippageBps" in p])).toEqual([[true, false], [true, false], [false, false], [false, false], [false, false]]);
    // A caller's slippage still goes through.
    seen.length = 0;
    await router.getQuotes({...CROSS, slippageBps: 30});
    expect(asked(seen)).toEqual([30, 30]);
  });

  it("a number sets both kinds; {sameChain, crossChain} sets each, a key left out keeps its default, false switches one off", async () => {
    const cases: [RouterOptions["defaultSlippageBps"], number | undefined, number | undefined][] = [
      [undefined, 50, 100],
      [30, 30, 30],
      [{}, 50, 100],
      [{sameChain: 25}, 25, 100],
      [{crossChain: 300}, 50, 300],
      [{sameChain: 10, crossChain: 150}, 10, 150],
      [{sameChain: false}, undefined, 100],
      [{crossChain: false}, 50, undefined],
      [{sameChain: false, crossChain: false}, undefined, undefined],
      [false, undefined, undefined],
    ];
    for (const [option, same, cross] of cases) {
      const seen: QuoteParams[] = [];
      const router = new CrossChainRouter([venue("a", 10, seen)], option === undefined ? {} : {defaultSlippageBps: option});
      expect([option, router.defaultSlippageBpsFor("eip155:1", "eip155:1"), router.defaultSlippageBpsFor("eip155:1", "eip155:8453")]).toEqual([option, same, cross]);
      await router.getQuotes(SAME);
      await router.getQuotes(CROSS);
      expect([option, ...asked(seen)]).toEqual([option, same ?? "none", cross ?? "none"]);
    }
  });

  it("refuses a value that is not whole basis points from 1 to 4999 (zero is not 'off': false is)", () => {
    for (const bad of [0, -1, 5000, 10_000, 12.5, Number.NaN, Infinity, "50", true, null, [50]]) {
      expect(() => new CrossChainRouter([], {defaultSlippageBps: bad as never}), String(bad)).toThrow(/defaultSlippageBps must be/);
      if (typeof bad !== "object") {
        expect(() => new CrossChainRouter([], {defaultSlippageBps: {sameChain: bad as never}}), String(bad)).toThrow(/defaultSlippageBps must be whole basis points from 1 to 4999/);
        expect(() => new CrossChainRouter([], {defaultSlippageBps: {crossChain: bad as never}}), String(bad)).toThrow(/defaultSlippageBps must be whole basis points from 1 to 4999/);
      }
    }
    expect(() => new RouterSwap2Protocol(undefined, {fromChain: "eip155:1", providers: [], defaultSlippageBps: 0})).toThrow(/defaultSlippageBps must be/);
    for (const good of [1, 50, 4999]) expect(new CrossChainRouter([], {defaultSlippageBps: good}).defaultSlippageBpsFor("a", "b")).toBe(good);
  });

  it("is read once: only() and using() keep it, and a later change to the caller's objects reaches neither", async () => {
    const seen: QuoteParams[] = [];
    const perKind = {sameChain: 20, crossChain: 70};
    const options: RouterOptions = {defaultSlippageBps: perKind};
    const router = new CrossChainRouter([venue("a", 10, seen), venue("b", 200, seen)], options);
    perKind.crossChain = 900;
    options.defaultSlippageBps = false;
    await router.getQuotes(CROSS);
    await router.only("b").getQuotes({...CROSS, dry: false});
    await router.only("b").only("b").getQuotes(SAME);
    expect(asked(seen)).toEqual([70, 70, 70, 20]);

    seen.length = 0;
    const config: ConstructorParameters<typeof RouterSwap2Protocol>[1] = {fromChain: "eip155:1", providers: [venue("a", 10, seen), venue("b", 200, seen)], defaultSlippageBps: {crossChain: 70}};
    const swap2 = new RouterSwap2Protocol(account() as never, config);
    config.defaultSlippageBps = false;
    await swap2.quoteSwap2(crossOptions);
    await swap2.using("b").swap2({...crossOptions, minAmountOut: 1n});
    expect(seen.map((p) => [p.dry, p.slippageBps])).toEqual([[true, 70], [true, 70], [false, 70]]);
  });
});
