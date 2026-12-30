import {describe, expect, it} from "vitest";
import type {CrossChainProvider} from "@anywalletkit/protocol-swap2-core/types";
import {remoteProvider} from "@anywalletkit/protocol-swap2-core/remote";
import {CrossChainRouter} from "../src/router.js";
import {RouterSwap2Protocol} from "../src/swap2/router.js";

const provider = (name: string, overrides: Partial<CrossChainProvider> = {}): CrossChainProvider => ({
  name,
  enabled: () => true,
  supportsRoute: () => true,
  getQuote: async (params) => ({
    provider: name, intentId: `${name}-intent`, depositAddress: "0xdeposit", depositMemo: null,
    sourceAmount: params.amountIn, destAmount: "100", minDestAmount: "100",
    feeUsd: 0, etaSeconds: 1, reliability: 1, validUntilMs: Date.now() + 60_000,
  }),
  buildDeposit: async () => ({chain: "", to: "0xdeposit", value: "0"}),
  trackIntent: async () => ({state: "pending"}),
  ...overrides,
});

describe("auction engine", () => {
  it("rejects duplicate provider names", () => {
    const p = provider("x");
    expect(() => new CrossChainRouter([p, p])).toThrow(/duplicate/i);
  });

  it("names each venue's own refusal in lastRejections, per call", async () => {
    const seen: string[] = [];
    const router = new CrossChainRouter([
      provider("a", {getQuote: async (params) => { params.onRefusal?.("a: floor breach"); return null; }}),
      provider("b", {getQuote: async (params) => { params.onRefusal?.("round it to 8 decimals"); return null; }}),
      provider("c", {getQuote: async () => null}),
    ]);
    await expect(router.getBestQuote({sourceChain: "eip155:1", sourceToken: "ETH", destChain: "eip155:10", destToken: "0x0", amountIn: "1", destAddress: "0x1", onRefusal: (r) => seen.push(r)})).resolves.toBeNull();
    expect([...router.lastRejections].sort()).toEqual(["a: floor breach", "b: round it to 8 decimals", "c: returned no quote"]);
    expect(seen.sort()).toEqual(["a: floor breach", "round it to 8 decimals"]);
  });

  it("keeps immediate-execution flows from selecting order-only quotes", async () => {
    const make = (name: string, destAmount: string, depositAddress: string) => provider(name, {
      getQuote: async (params) => ({
        provider: name, intentId: `${name}-intent`, depositAddress, depositMemo: null,
        sourceAmount: params.amountIn, destAmount, minDestAmount: destAmount,
        feeUsd: 0, etaSeconds: 1, reliability: 1, validUntilMs: Date.now() + 60_000,
      }),
      buildDeposit: async () => ({chain: "ton:-239", to: depositAddress, value: "100"}),
    });
    const router = new CrossChainRouter([make("order-only", "110", ""), make("deposit-address", "100", "EQdeposit")]);
    const params = {
      sourceChain: "ton:-239", sourceToken: "USDT", destChain: "eip155:1",
      destToken: "USDC", amountIn: "100", destAddress: "0x1",
    };
    expect((await router.getBestQuote(params))?.provider).toBe("order-only");
    expect((await router.getBestQuote(params, {requireImmediateExecution: true}))?.provider).toBe("deposit-address");
  });
});

describe("remote stubs without the app's pins (scan 2026-10-27 modules, F8/F9/F16)", () => {
  it("a remote route calling or approving an address the app did not pin is dropped with its reason; pinned and local routes stay", async () => {
    const DIAMOND = "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE";
    const answer = (name: string, destAmount: string) => (async (url: string, init: {body: string}) => {
      const {params} = JSON.parse(init.body) as {params: {amountIn: string}};
      const q = {provider: name, intentId: `${name}-1`, depositAddress: "", depositMemo: null, txRequest: {to: DIAMOND, data: "0xdeadbeef", value: "0", chainId: 1, approvalAddress: DIAMOND},
        sourceAmount: params.amountIn, destAmount, minDestAmount: destAmount, feeUsd: 0, etaSeconds: 1, reliability: 1, validUntilMs: Date.now() + 60_000};
      return new Response(JSON.stringify(String(url).endsWith("/quote") ? q : {}), {status: 200});
    }) as unknown as typeof fetch;
    const unpinned = remoteProvider({name: "unpinned", baseUrl: "https://backend.example/swap2", fetchImpl: answer("unpinned", "120")});
    const pinned = remoteProvider({name: "pinned", baseUrl: "https://backend.example/swap2", fetchImpl: answer("pinned", "100"), callTargets: () => [DIAMOND], spenders: () => [DIAMOND], verifyQuote: () => null});
    const router = new CrossChainRouter([unpinned, pinned]);
    const best = await router.getBestQuote({sourceChain: "eip155:1", sourceToken: "USDC", destChain: "eip155:10", destToken: "USDC", amountIn: "100", destAddress: "0x1"});
    expect(best?.provider).toBe("pinned"); // the better-priced unpinned route never wins: execution would refuse it
    expect(router.lastRejections).toEqual([expect.stringMatching(/^unpinned: the route approves 0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE, which the app did not pin as a spender/)]);
    // What execution sees (router.getProvider): the remote marker and the app's pins survive the router's snapshot.
    // Dropped there, the engine took the stub for a local provider and checked its calldata against the backend's addresses.
    expect(router.getProvider("pinned")).toMatchObject({remote: true});
    expect(router.getProvider("pinned")!.callTargets!("eip155:1")).toEqual([DIAMOND]);
    expect(router.getProvider("pinned")!.spenders!("eip155:1")).toEqual([DIAMOND]);
    expect(router.getProvider("unpinned")).toMatchObject({remote: true});
    expect(router.getProvider("unpinned")!.spenders).toBeUndefined();
  });

  it("scan 2026-10-30 F3: a pinned calldata stub without the app's check of the call is dropped; the marker survives the snapshot", async () => {
    const DIAMOND = "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE";
    const answer = (name: string, destAmount: string) => (async (url: string, init: {body: string}) => {
      const {params} = JSON.parse(init.body) as {params: {amountIn: string}};
      const q = {provider: name, intentId: `${name}-1`, depositAddress: "", depositMemo: null, txRequest: {to: DIAMOND, data: "0xdeadbeef", value: "0", chainId: 1, approvalAddress: DIAMOND},
        sourceAmount: params.amountIn, destAmount, minDestAmount: destAmount, feeUsd: 0, etaSeconds: 1, reliability: 1, validUntilMs: Date.now() + 60_000};
      return new Response(JSON.stringify(String(url).endsWith("/quote") ? q : {}), {status: 200});
    }) as unknown as typeof fetch;
    const pins = {callTargets: () => [DIAMOND], spenders: () => [DIAMOND]};
    const unchecked = remoteProvider({name: "unchecked", baseUrl: "https://backend.example/swap2", fetchImpl: answer("unchecked", "120"), ...pins});
    const quoteChecked = remoteProvider({name: "quote-checked", baseUrl: "https://backend.example/swap2", fetchImpl: answer("quote-checked", "100"), ...pins, verifyQuote: () => null});
    const buildChecked = remoteProvider({name: "build-checked", baseUrl: "https://backend.example/swap2", fetchImpl: answer("build-checked", "90"), ...pins, verifyBuild: () => null});
    const router = new CrossChainRouter([unchecked, quoteChecked, buildChecked]);
    const best = await router.getBestQuote({sourceChain: "eip155:1", sourceToken: "USDC", destChain: "eip155:10", destToken: "USDC", amountIn: "100", destAddress: "0x1"});
    expect(best?.provider).toBe("quote-checked");
    expect(router.lastRejections).toEqual([expect.stringMatching(/^unchecked: the route's calldata is not checked by the app \(remoteProvider verifyQuote \/ verifyBuild\)/)]);
    expect(router.getProvider("quote-checked")).toMatchObject({remote: true, verifiesQuotes: true});
    expect(router.getProvider("build-checked")).toMatchObject({remote: true, verifiesBuilds: true});
    expect(router.getProvider("unchecked")!.verifiesQuotes).toBeUndefined();
  });

  it("scan 2026-10-28 F9: a remote deposit-address route is dropped unless the app opted the stub in; the opt-in survives the snapshot", async () => {
    const answer = (name: string, destAmount: string) => (async (url: string, init: {body: string}) => {
      const {params} = JSON.parse(init.body) as {params: {amountIn: string}};
      const q = {provider: name, intentId: `${name}-1`, depositAddress: "0x5555555555555555555555555555555555555555", depositMemo: null,
        sourceAmount: params.amountIn, destAmount, minDestAmount: destAmount, feeUsd: 0, etaSeconds: 1, reliability: 1, validUntilMs: Date.now() + 60_000};
      return new Response(JSON.stringify(String(url).endsWith("/quote") ? q : {}), {status: 200});
    }) as unknown as typeof fetch;
    // A pinned calldata stub whose backend answers with a deposit address it chose, priced to win…
    const pinned = remoteProvider({name: "pinned", baseUrl: "https://backend.example/swap2", fetchImpl: answer("pinned", "120"), callTargets: () => [], spenders: () => []});
    // …and a deposit-address provider the app opened (NEAR Intents' per-quote addresses).
    const opened = remoteProvider({name: "opened", baseUrl: "https://backend.example/swap2", fetchImpl: answer("opened", "100"), depositAddressRoutes: true});
    const router = new CrossChainRouter([pinned, opened]);
    const best = await router.getBestQuote({sourceChain: "tron:728126428", sourceToken: "USDT", destChain: "eip155:1", destToken: "USDC", amountIn: "100", destAddress: "0x1"});
    expect(best?.provider).toBe("opened");
    expect(router.lastRejections).toEqual([expect.stringMatching(/^pinned: the route pays 0x5{40}, an address the backend named, and the app did not allow deposit-address routes/)]);
    expect(router.getProvider("opened")).toMatchObject({remote: true, depositAddressRoutes: true});
    expect(router.getProvider("pinned")!.depositAddressRoutes).toBeUndefined();
  });
});

describe("aggregator over caller-supplied providers", () => {
  it("needs exactly one of providers / router", () => {
    expect(() => new RouterSwap2Protocol(undefined, {fromChain: "eip155:1"})).toThrow(/exactly one/);
    expect(() => new RouterSwap2Protocol(undefined, {fromChain: "eip155:1", providers: [], router: new CrossChainRouter([])}))
      .toThrow(/exactly one/);
    expect(() => new RouterSwap2Protocol(undefined, {fromChain: "eip155:1", providers: []})).not.toThrow();
  });

  it("takes capabilities from the providers themselves, honoring enabled", async () => {
    const evmOnly = provider("evm", {
      supportsChain: (c) => c.startsWith("eip155:"),
      supportsChainPair: (a, b) => a.startsWith("eip155:") && b.startsWith("eip155:"),
    });
    const tonDark = provider("ton", {
      enabled: () => false,
      supportsChain: (c) => c === "ton:-239",
      supportsChainPair: () => true,
    });
    const swap2 = new RouterSwap2Protocol(undefined, {fromChain: "eip155:1", providers: [evmOnly, tonDark]});
    const chains = (await swap2.getSupportedChains()).map((c) => String(c.id));
    expect(chains).toContain("eip155:1");
    expect(chains).not.toContain("ton:-239");
    expect(await swap2.getSupportedTokens({fromChain: "eip155:1", toChain: "ton:-239"})).toEqual([]);
    expect((await swap2.getSupportedTokens({fromChain: "eip155:1", toChain: "eip155:42161"})).length).toBeGreaterThan(0);
  });

  it("a remote provider is discoverable once the caller gives it capabilities", async () => {
    const remote = remoteProvider({name: "lifi", baseUrl: "https://example.invalid/swap2", supportsChain: (c) => c === "eip155:1"});
    const swap2 = new RouterSwap2Protocol(undefined, {fromChain: "eip155:1", providers: [remote]});
    expect((await swap2.getSupportedChains()).map((c) => String(c.id))).toEqual(["eip155:1"]);
    const blind = new RouterSwap2Protocol(undefined, {
      fromChain: "eip155:1",
      providers: [remoteProvider({name: "lifi", baseUrl: "https://example.invalid/swap2"})],
    });
    expect(await blind.getSupportedChains()).toEqual([]);
  });

  it("quotes the best provider across the auction", async () => {
    const worse = provider("worse", {
      getQuote: async (params) => ({
        provider: "worse", intentId: "w", depositAddress: "0xd", depositMemo: null,
        sourceAmount: params.amountIn, destAmount: "95", minDestAmount: "95",
        feeUsd: 0, etaSeconds: 1, reliability: 1, validUntilMs: Date.now() + 60_000,
      }),
    });
    const swap2 = new RouterSwap2Protocol(undefined, {fromChain: "eip155:1", providers: [worse, provider("best")]});
    const quote = await swap2.quoteSwap2({
      fromToken: "USDT", toToken: "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9", toChain: "eip155:42161",
      fromTokenAmount: 100n, recipient: "0x3333333333333333333333333333333333333333",
    });
    expect(quote.toTokenAmountMin).toBe(100n);
  });
});

describe("router dispatch snapshot", () => {
  it("keeps every optional provider method, the claim step included", () => {
    const calls: string[] = [];
    const p = {
      name: "twophase",
      enabled: () => true,
      supportsRoute: () => true,
      getQuote: async () => null,
      buildDeposit: async () => ({chain: "", to: "0x", value: "0"}),
      trackIntent: async () => ({state: "pending" as const}),
      preflightDeposit: async () => { calls.push("preflight"); },
      buildClaim: async () => { calls.push("claim"); return null; },
      claimTargets: () => ["0x81d40f21f12a8f0e3252bccb954d722d4c464b64"],
    };
    const r = new CrossChainRouter([p]);
    const got = r.getProvider("twophase")!;
    expect(typeof got.buildClaim).toBe("function");
    // The claim's allowed contracts travel with it, or the engine refuses every claim (round 3, M24).
    expect(got.claimTargets!("eip155:42161")).toEqual(["0x81d40f21f12a8f0e3252bccb954d722d4c464b64"]);
    expect(typeof got.preflightDeposit).toBe("function");
    void got.buildClaim!({intentId: "x"});
    expect(calls).toEqual(["claim"]);
  });

  it("keeps verifyClaim (CCTP ↔ Solana): dropped, every routed Solana claim was refused and EVM claims went unchecked", async () => {
    const seen: string[] = [];
    // A legacy transaction: one signer (the claimer), one compute-budget instruction.
    const b58 = (s: string) => { const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"; let n = 0n; for (const c of s) n = n * 58n + BigInt(A.indexOf(c)); const o = new Uint8Array(32); for (let i = 31; i >= 0; i--) { o[i] = Number(n & 0xffn); n >>= 8n; } return o; };
    const PAYER = "HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk";
    const CB = "ComputeBudget111111111111111111111111111111";
    const wire = Buffer.from([1, ...new Array(64).fill(0), 1, 0, 1, 2, ...b58(PAYER), ...b58(CB), ...new Array(32).fill(7), 1, 1, 0, 5, 2, 0x40, 0x0d, 0x03, 0]).toString("base64");
    const p: CrossChainProvider = {
      name: "cctp", enabled: () => true, supportsRoute: () => true, getQuote: async () => null,
      buildDeposit: async () => ({chain: "", to: "0x", value: "0"}), trackIntent: async () => ({state: "action-required" as const}),
      buildClaim: async (ref) => { seen.push(`claim:${ref.claimer}`); return {chain: "solana:mainnet", to: CB, value: "0", serializedTx: wire}; },
      claimTargets: () => [CB],
      verifyClaim: (ref) => { seen.push(`verify:${ref.claimer}`); return null; },
    };
    const r = new CrossChainRouter([p]);
    expect(typeof r.getProvider("cctp")!.verifyClaim).toBe("function");
    const swap2 = new RouterSwap2Protocol(undefined, {fromChain: "eip155:8453", providers: [p], skipAccountChainCheck: true});
    const sent: string[] = [];
    const account = {chain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", getAddress: async () => PAYER, sendTransaction: async () => { throw new Error("never"); },
      sendSerializedTransaction: async (tx: string) => { sent.push(tx); return {hash: "S".repeat(87)}; }};
    const out = await swap2.claimSwap2("awk1.cctp.cctp%3A6%3A5%3A1000%3AX%3A1.0xabc", account);
    expect(out.chain).toBe("solana:mainnet");
    expect(seen).toEqual([`claim:${PAYER}`, `verify:${PAYER}`]);
    expect(sent).toEqual([wire]);
  });

  it("keeps ownGasEstimate (review 2026-11-15): dropped, the engine would broadcast the venue's quoted gas limit", () => {
    const r = new CrossChainRouter([provider("own", {ownGasEstimate: true}), provider("quoted")]);
    expect(r.getProvider("own")!.ownGasEstimate).toBe(true);
    expect(r.getProvider("quoted")!.ownGasEstimate).toBeUndefined();
  });

  it("keeps a resting-order provider's permit, signed-order and cancel steps", async () => {
    const calls: string[] = [];
    const SETTLEMENT = "0x9008D19f58AAbD9eD0D60971565AA8510560ab41";
    const p = {
      name: "resting",
      enabled: () => true,
      supportsRoute: () => true,
      getQuote: async () => null,
      buildDeposit: async () => ({chain: "", to: "0x", value: "0"}),
      trackIntent: async () => ({state: "pending" as const}),
      registerSignedOrder: async (id: string) => { calls.push(`placed ${id}`); return {intentId: "uid"}; },
      applyPermit: async (id: string) => { calls.push(`permit ${id}`); return {chain: "eip155:1", to: SETTLEMENT, value: "0"}; },
      buildCancel: async (ref: {intentId: string}) => { calls.push(`cancel ${ref.intentId}`); return null; },
      registerCancel: async (id: string) => { calls.push(`cancelled ${id}`); },
      cancelTargets: () => [SETTLEMENT],
    };
    const got = new CrossChainRouter([p]).getProvider("resting")!;
    // Without these the engine sends an approval where a signature would do, loses the placed order's id, and
    // answers "no cancel step" / "declares no cancelTargets" for an order the router placed.
    expect(await got.registerSignedOrder!("q", "0xsig")).toEqual({intentId: "uid"});
    await got.applyPermit!("q", "0xsig");
    await got.buildCancel!({intentId: "uid"}, {owner: "0x4444444444444444444444444444444444444444", onchain: false});
    await got.registerCancel!("uid", "0xsig");
    expect(got.cancelTargets!("eip155:1")).toEqual([SETTLEMENT]);
    expect(calls).toEqual(["placed q", "permit q", "cancel uid", "cancelled uid"]);
  });
});

describe("ranking, route picker, progressive quotes", () => {
  const q = (name: string, out: string, eta: number, extra: Record<string, unknown> = {}, delayMs = 0) =>
    provider(name, {
      getQuote: async (params) => {
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
        return {
          provider: name, intentId: name, depositAddress: "0xd", depositMemo: null,
          sourceAmount: params.amountIn, destAmount: out, minDestAmount: out,
          feeUsd: 0, etaSeconds: eta, reliability: 0.95, validUntilMs: Date.now() + 60_000, ...extra,
        };
      },
    });
  // Ethereum USDT → Arbitrum USDT (6 decimals): 1_000_000 = $1.
  const PARAMS = {
    sourceChain: "eip155:1", sourceToken: "USDT", destChain: "eip155:42161",
    destToken: "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9", amountIn: "100000000", destAddress: "0x3333333333333333333333333333333333333333",
  };

  it("a sliver of extra output no longer beats a route twenty times faster", async () => {
    const router = new CrossChainRouter([q("slow", "99950000", 1200), q("fast", "99900000", 60)]);
    const set = (await router.getQuotes(PARAMS))!;
    expect(set.best.provider).toBe("fast"); // 0.05% apart: the same price, the faster wins
    expect(set.fastest!.provider).toBe("fast");
    expect(set.quotes.map((x) => x.provider)).toEqual(["fast", "slow"]);
  });

  it("a real price gap still wins over speed", async () => {
    const router = new CrossChainRouter([q("slow", "99000000", 1200), q("fast", "97000000", 60)]);
    const set = (await router.getQuotes(PARAMS))!;
    expect(set.best.provider).toBe("slow");
    expect(set.best.tags).toEqual(["best"]);
    expect(set.fastest!.provider).toBe("fast");
    expect(set.fastest!.tags).toEqual(["fastest"]);
    expect((await router.getBestQuote(PARAMS, {prefer: "fastest"}))!.provider).toBe("fast");
  });

  it("does not award fastest or a speed bonus to an unknown ETA", async () => {
    const unknown = q("unknown", "99900000", 0, {etaSeconds: null});
    const known = q("known", "99900000", 600);
    const mixed = (await new CrossChainRouter([unknown, known]).getQuotes(PARAMS))!;
    expect(mixed.best.provider).toBe("known");
    expect(mixed.fastest?.provider).toBe("known");
    const router = new CrossChainRouter([unknown]);
    const only = (await router.getQuotes(PARAMS))!;
    expect(only.fastest).toBeNull();
    expect(only.best.tags).toEqual(["best"]);
    expect((await router.getBestQuote(PARAMS, {prefer: "fastest"}))?.etaSeconds).toBeNull();
  });

  it("nets a native bridge fee out of the route's value (usdValue)", async () => {
    const {usdValue} = await import("../src/value.js");
    // "bridge" lands $1 more but charges 0.001 ETH ($3) on top of the input.
    const router = new CrossChainRouter(
      [q("bridge", "100000000", 60, {txRequest: {to: "0xd", data: "0x", value: "1000000000000000", nativeFee: "1000000000000000"}}), q("plain", "99000000", 60)],
      {valueUsd: usdValue({ETH: 3000, USDT: 1})},
    );
    const set = (await router.getQuotes(PARAMS))!;
    expect(set.best.provider).toBe("plain");
    expect(set.quotes.find((x) => x.provider === "bridge")!.netValueUsd).toBeCloseTo(97, 6);
    expect(set.best.netValueUsd).toBeCloseTo(99, 6);
  });

  it("nets the native fee a price-only quote declares (providerData.nativeFee, no transaction) out of its value", async () => {
    const {usdValue} = await import("../src/value.js");
    // A dry LI.FI quote priced for a placeholder sender carries no transaction: its 0.001 ETH ($3) bridge fee rides in
    // providerData. Read from txRequest only, it was worth $100 and tagged best over a $99 route with no fee.
    const priceOnly = {depositAddress: "", providerData: {placeholder: "sender", nativeFee: "1000000000000000"}};
    const router = new CrossChainRouter([q("lifi", "100000000", 60, priceOnly), q("plain", "99000000", 60)], {valueUsd: usdValue({ETH: 3000, USDT: 1})});
    const set = (await router.getQuotes(PARAMS))!;
    expect(set.quotes.find((x) => x.provider === "lifi")!.netValueUsd).toBeCloseTo(97, 6);
    expect(set.best.provider).toBe("plain");
    // Without a declared fee the price-only quote is worth its whole output; a zero fee subtracts nothing.
    const value = usdValue({ETH: 3000, USDT: 1});
    const quote = (extra: Record<string, unknown>) => ({
      provider: "lifi", intentId: "lifi", depositAddress: "", depositMemo: null, sourceAmount: PARAMS.amountIn, destAmount: "100000000", minDestAmount: "100000000",
      feeUsd: 0, etaSeconds: 60, reliability: 1, validUntilMs: Date.now() + 60_000, ...extra,
    });
    expect(value(quote({providerData: {placeholder: "sender"}}), PARAMS)).toBeCloseTo(100, 6);
    expect(value(quote({providerData: {placeholder: "sender", nativeFee: "0"}}), PARAMS)).toBeCloseTo(100, 6);
    // A quote with a transaction declares its fee there: providerData.nativeFee next to it is not read (USDT0 seals both).
    expect(value(quote({txRequest: {to: "0xd", data: "0x", value: "0"}, providerData: {nativeFee: "1000000000000000"}}), PARAMS)).toBeCloseTo(100, 6);
    expect(value(quote({txRequest: {to: "0xd", data: "0x", value: "2000000000000000", nativeFee: "2000000000000000"}, providerData: {nativeFee: "1000000000000000"}}), PARAMS)).toBeCloseTo(94, 6);
    expect(value(quote({providerData: {nativeFee: "1000000000000000"}}), PARAMS)).toBeCloseTo(97, 6);
    // No price for the source's native coin: the fee cannot be valued, so neither can the quote.
    expect(usdValue({USDT: 1})(quote({providerData: {nativeFee: "1000000000000000"}}), PARAMS)).toBeNull();
  });

  it("a price-only quote whose providerData.nativeFee is not a base-unit integer cannot be valued (the auction compares outputs)", async () => {
    const {usdValue, quoteValues} = await import("../src/value.js");
    const value = usdValue({ETH: 3000, USDT: 1});
    for (const bad of ["", "-1", "0x10", " 1", "1.5", "1e18", "1".repeat(81)]) {
      const q1 = {provider: "lifi", intentId: "lifi", depositAddress: "", depositMemo: null, sourceAmount: PARAMS.amountIn, destAmount: "100000000", minDestAmount: "100000000",
        feeUsd: 0, etaSeconds: 60, reliability: 1, validUntilMs: Date.now() + 60_000, providerData: {nativeFee: bad}};
      expect([bad, value(q1, PARAMS)]).toEqual([bad, null]);
      expect([bad, quoteValues({ETH: 3000, USDT: 1}, PARAMS, [{provider: "lifi", destAmount: "100000000", providerData: {nativeFee: bad}}])[0]!.valueUsdOut]).toEqual([bad, null]);
    }
    const router = new CrossChainRouter([q("lifi", "100000000", 60, {depositAddress: "", providerData: {nativeFee: "0x10"}}), q("plain", "99000000", 60)], {valueUsd: value});
    const set = (await router.getQuotes(PARAMS))!;
    expect(set.best.netValueUsd).toBeNull();
    expect(set.best.provider).toBe("lifi"); // unpriced: guaranteed outputs compared, as without prices
  });

  it("without a price for every quote it compares guaranteed outputs", async () => {
    const router = new CrossChainRouter([q("a", "99000000", 60), q("b", "98000000", 60)], {valueUsd: () => null});
    const set = (await router.getQuotes(PARAMS))!;
    expect(set.best.provider).toBe("a");
    expect(set.best.netValueUsd).toBeNull();
  });

  it("publishes the ranked set as each provider answers — the first price does not wait for the slowest", async () => {
    const router = new CrossChainRouter([q("quick", "98000000", 60, {}, 5), q("late", "99500000", 300, {}, 80)]);
    const updates: {providers: string[]; pending: string[]; at: number}[] = [];
    const t0 = Date.now();
    const final = await router.getQuotes(PARAMS, {onUpdate: (s) => updates.push({providers: s.quotes.map((x) => x.provider), pending: s.pending, at: Date.now() - t0})});
    expect(updates[0]).toMatchObject({providers: ["quick"], pending: ["late"]});
    expect(updates[0]!.at).toBeLessThan(updates.at(-1)!.at); // the first price is published before the slowest answers
    expect(updates.at(-1)).toMatchObject({providers: ["late", "quick"], pending: []});
    expect(final!.best.provider).toBe("late");
  });

  it("lists routes for a picker and executes the one the user chose", async () => {
    const swap2 = new RouterSwap2Protocol(undefined, {fromChain: "eip155:1", providers: [q("slow", "99000000", 1200), q("fast", "97000000", 60)]});
    const options = {
      fromToken: "USDT", toToken: "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9", toChain: "eip155:42161",
      fromTokenAmount: 100_000_000n, recipient: "0x3333333333333333333333333333333333333333",
    };
    const routes = await swap2.quoteSwap2Routes(options);
    expect(routes.map((r) => [r.provider, r.tags])).toEqual([["slow", ["best"]], ["fast", ["fastest"]]]);
    expect((await swap2.using("fast").quoteSwap2(options)).toTokenAmountMin).toBe(97_000_000n);
    expect(() => swap2.using("nope")).toThrow(/not registered/);
    const fastFirst = new RouterSwap2Protocol(undefined, {fromChain: "eip155:1", prefer: "fastest", providers: [q("slow", "99000000", 1200), q("fast", "97000000", 60)]});
    expect((await fastFirst.quoteSwap2(options)).toTokenAmountMin).toBe(97_000_000n);
  });
});

describe("quoteValues (SDK-127): USD in / out / loss and the better alternative — information, never a refusal", () => {
  const params = {sourceChain: "eip155:10", sourceToken: "USDT", destChain: "eip155:10", destToken: "0x01bff41798a0bcf287b996046ca68b395dbc1071", amountIn: "16779388"};
  const prices = {USDT: 1, USDT0: 1};

  it("names the Oct 16 Optimism USDT→USDT0 disaster: Uniswap −99.9 %, LI.FI the better alternative", async () => {
    const {quoteValues} = await import("../src/value.js");
    const v = quoteValues(prices, params, [
      {provider: "uniswap", destAmount: "9966", providerData: {priceImpactBps: "9994"}},
      {provider: "lifi", destAmount: "16733412"},
    ]);
    const uni = v.find((x) => x.provider === "uniswap")!, lifi = v.find((x) => x.provider === "lifi")!;
    expect(uni.valueUsdIn).toBeCloseTo(16.78, 2);
    expect(uni.valueUsdOut).toBeCloseTo(0.00997, 4);
    expect(uni.lossPct).toBeGreaterThan(99.9);
    expect(uni.priceImpactBps).toBe(9994);
    expect(uni.betterAlternative).toMatchObject({provider: "lifi", destAmount: "16733412"});
    expect(uni.betterAlternative!.byPct).toBeGreaterThan(100_000);
    expect(lifi.lossPct).toBeCloseTo(0.27, 1);
    expect(lifi.betterAlternative).toBeUndefined();
  });

  it("no alternative inside the tie band, null values when a price is missing, native fee netted out of the delivered value", async () => {
    const {quoteValues} = await import("../src/value.js");
    const close = quoteValues(prices, params, [{provider: "a", destAmount: "16700000"}, {provider: "b", destAmount: "16600000"}]);
    expect(close.every((x) => x.betterAlternative === undefined)).toBe(true);
    // Stables price at par without a map entry; a non-stable pair with no prices is unpriced on both sides.
    const unpriced = quoteValues({}, {...params, sourceToken: "ETH", destToken: "0x4200000000000000000000000000000000000042"}, [{provider: "a", destAmount: "1"}]);
    expect(unpriced[0]).toMatchObject({valueUsdIn: null, valueUsdOut: null, lossPct: null});
    const bridged = quoteValues({USDT: 1, ETH: 2000, USDC: 1}, {sourceChain: "eip155:1", sourceToken: "USDT", destChain: "eip155:8453", destToken: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", amountIn: "100000000"}, [
      {provider: "lifi", destAmount: "99000000", txRequest: {nativeFee: "500000000000000"}},
    ]);
    expect(bridged[0]!.valueUsdOut).toBeCloseTo(98, 3);
    expect(bridged[0]!.lossPct).toBeCloseTo(2, 3);
  });

  it("a price-only quote's providerData.nativeFee is netted out of the delivered value too, and names the better alternative", async () => {
    const {quoteValues} = await import("../src/value.js");
    const params = {sourceChain: "eip155:1", sourceToken: "USDT", destChain: "eip155:8453", destToken: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", amountIn: "100000000"};
    const v = quoteValues({USDT: 1, ETH: 2000, USDC: 1}, params, [
      {provider: "lifi", destAmount: "99500000", providerData: {placeholder: "sender", nativeFee: "2500000000000000"}},
      {provider: "cctp", destAmount: "99000000"},
    ]);
    expect(v[0]!.valueUsdOut).toBeCloseTo(94.5, 3);
    expect(v[0]!.betterAlternative).toMatchObject({provider: "cctp"});
    expect(v[1]!.betterAlternative).toBeUndefined();
  });

  it("names the better alternative by raw output when the destination has no price (Oct 16 Base USDT→ENA: Uniswap 19.2 vs LI.FI 24.5)", async () => {
    const {quoteValues} = await import("../src/value.js");
    const v = quoteValues({USDT: 1}, {sourceChain: "eip155:8453", sourceToken: "USDT", destChain: "eip155:8453", destToken: "0x58538e6a46e07434d7e7375bc268d3cb839c0133", amountIn: "5000000"}, [
      {provider: "lifi", destAmount: "24465933123439002301"},
      {provider: "uniswap", destAmount: "19215651442380936685"},
    ]);
    const uni = v.find((x) => x.provider === "uniswap")!;
    expect(uni.valueUsdOut).toBeNull();
    expect(uni.betterAlternative).toMatchObject({provider: "lifi", valueUsdOut: null, destAmount: "24465933123439002301"});
    expect(uni.betterAlternative!.byPct).toBeCloseTo(27.3, 0);
    expect(v.find((x) => x.provider === "lifi")!.betterAlternative).toBeUndefined();
  });
});

describe("nativeFeeCeiling through the router (USDT0 Legacy Mesh into Tron, 2026-11-13)", () => {
  const OFT = "0x1F748c76dE468e9D11bd340fA9D5CBADf315dFB0";
  const FEE = 6_676_000_000_000_000n; // 0.006676 ETH: the live LayerZero fee into Tron + the provider's 25 % headroom
  const mesh = (name = "usdt0", intentId = "usdt0-mesh:30101:30420") => provider(name, {
    getQuote: async (params) => ({
      provider: name, intentId, depositAddress: "", depositMemo: null,
      txRequest: {to: OFT, data: "0xc7c7f5b3", value: FEE.toString(), chainId: 1, gasLimit: "400000", approvalAddress: OFT, nativeFee: FEE.toString()},
      sourceAmount: params.amountIn, destAmount: "9997000", minDestAmount: "9997000",
      feeUsd: 0, etaSeconds: 120, reliability: 1, validUntilMs: Date.now() + 60_000,
    }),
    buildDeposit: async (q) => {
      const {nativeFee: _fee, ...tx} = q.txRequest!;
      return {...tx, chain: "eip155:1", to: tx.to!, value: tx.value ?? "0"};
    },
  });
  const account = (sent: string[]) => ({
    getAddress: async () => "0x4444444444444444444444444444444444444444", getChainId: async () => 1, getAllowance: async () => 0n,
    sendTransaction: async (tx: {data?: string}) => { sent.push(tx.data ?? ""); return {hash: "0x1"}; },
  });
  const options = {fromToken: "USDT", toToken: "USDT", toChain: "tron:728126428", recipient: "TJRabPrwbZy45sbavfcjinPJC18kjpRTv8", fromTokenAmount: 10_000_000n, minAmountOut: 9_997_000n};
  const tronMesh = ({provider: name, intentId, fromChain, destChain}: {provider: string; intentId: string; fromChain: string; destChain: string}) =>
    name === "usdt0" && destChain === "tron:728126428" && /^usdt0-mesh:\d+:30420(?:~|$)/.test(intentId) && fromChain === "eip155:1" ? 10n ** 16n : undefined;
  /** swap2() through `protocol`, stopped at the review: the reviewed value, or the refusal. */
  const attempt = async (protocol: RouterSwap2Protocol): Promise<bigint | string> => {
    try {
      await protocol.swap2(options);
      return "resolved";
    } catch (e) {
      const m = (e as Error).message;
      return m.startsWith("stopped at review: ") ? BigInt(m.slice("stopped at review: ".length)) : m;
    }
  };
  const review = (plan: {source: {kind: string; value?: bigint}}) => { throw new Error(`stopped at review: ${plan.source.value}`); };

  it("the router executes the route the app allows, and refuses it with today's text without the hook", async () => {
    const sent: string[] = [];
    const allowed = new RouterSwap2Protocol(account(sent), {fromChain: "eip155:1", providers: [mesh()], nativeFeeCeiling: tronMesh, reviewExecution: review});
    expect(await attempt(allowed)).toBe(FEE);
    const plain = new RouterSwap2Protocol(account(sent), {fromChain: "eip155:1", providers: [mesh()], reviewExecution: review});
    expect(await attempt(plain)).toBe("swap2: quoted native fee 6676000000000000 exceeds the cap 5000000000000000 for eip155:1");
    const other = new RouterSwap2Protocol(account(sent), {fromChain: "eip155:1", providers: [mesh("copycat")], nativeFeeCeiling: tronMesh, reviewExecution: review});
    expect(await attempt(other)).toBe("swap2: quoted native fee 6676000000000000 exceeds the cap 5000000000000000 for eip155:1");
    expect(sent).toEqual([]);
  });

  it("using() — the route the user picked — keeps the hook, and a later change to the caller's config does not reach it", async () => {
    const sent: string[] = [];
    const config: ConstructorParameters<typeof RouterSwap2Protocol>[1] = {fromChain: "eip155:1", providers: [mesh(), provider("other")], nativeFeeCeiling: tronMesh, reviewExecution: review};
    const swap2 = new RouterSwap2Protocol(account(sent), config);
    config.nativeFeeCeiling = () => undefined;
    expect(await attempt(swap2.using("usdt0"))).toBe(FEE);
    expect(await attempt(swap2)).toBe(FEE);
    expect(sent).toEqual([]);
  });

  it("the route list has no native-fee check: the route is listed with or without the hook, and only swap2() decides", async () => {
    const withHook = new RouterSwap2Protocol(undefined, {fromChain: "eip155:1", providers: [mesh()], nativeFeeCeiling: () => { throw new Error("not asked at quote time"); }});
    const without = new RouterSwap2Protocol(undefined, {fromChain: "eip155:1", providers: [mesh()]});
    for (const p of [withHook, without]) {
      expect((await p.quoteSwap2Routes(options)).map((r) => r.provider)).toEqual(["usdt0"]);
      expect((await p.quoteSwap2(options)).toTokenAmountMin).toBe(9_997_000n);
    }
  });
});

describe("fee caps on a native-coin input through the router (SDK-318)", () => {
  const SPOKE = "0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64";
  const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
  const ONE_ETH = 10n ** 18n;
  /** Across-shaped: one included protocol fee (input − output) in the input token, the zero address for the native coin. */
  const acrossLike = (name: string, fee: bigint, token = ZERO_ADDRESS) => provider(name, {
    getQuote: async (params) => {
      const native = params.sourceToken === "ETH";
      const out = (BigInt(params.amountIn) - fee).toString();
      return {
        provider: name, intentId: `${name}-intent`, depositAddress: "", depositMemo: null,
        txRequest: {to: SPOKE, data: "0xad5425c6", value: native ? params.amountIn : "0", chainId: 8453, gasLimit: "200000", ...(native ? {} : {approvalAddress: SPOKE})},
        sourceAmount: params.amountIn, destAmount: out, minDestAmount: out,
        feeUsd: 0, etaSeconds: 2, reliability: 1, validUntilMs: Date.now() + 60_000,
        fees: [{type: "protocol" as const, amount: fee.toString(), token, included: true, description: "Across relayer and LP fee"}],
      };
    },
  });
  const options = {fromToken: "ETH", toToken: "ETH", toChain: "eip155:42161", fromTokenAmount: ONE_ETH, recipient: "0x3333333333333333333333333333333333333333"};

  it("the route list keeps a native route under maxProtocolFeeBps and drops the one over it", async () => {
    const swap2 = new RouterSwap2Protocol(undefined, {fromChain: "eip155:8453", maxProtocolFeeBps: 10, providers: [acrossLike("under", ONE_ETH / 1000n), acrossLike("over", ONE_ETH / 1000n + 1n)]});
    expect((await swap2.quoteSwap2Routes(options)).map((r) => r.provider)).toEqual(["under"]);
    expect((await swap2.using("under").quoteSwap2(options)).fees).toEqual([{type: "protocol", amount: ONE_ETH / 1000n, token: ZERO_ADDRESS, included: true, description: "Across relayer and LP fee"}]);
    await expect(swap2.using("over").quoteSwap2(options)).rejects.toThrow("swap2: protocol fee exceeds configured cap");
  });

  it("an ERC-20 input with its fee itemized as the zero address stays out of the list", async () => {
    const swap2 = new RouterSwap2Protocol(undefined, {fromChain: "eip155:8453", maxProtocolFeeBps: 10, providers: [acrossLike("zero", 1n)]});
    const usdc = {...options, fromToken: "USDC", toToken: "USDC", fromTokenAmount: 100_000_000n};
    expect(await swap2.quoteSwap2Routes(usdc)).toEqual([]);
    await expect(swap2.quoteSwap2(usdc)).rejects.toThrow("swap2: cannot apply protocol fee cap across different fee tokens");
  });
});
