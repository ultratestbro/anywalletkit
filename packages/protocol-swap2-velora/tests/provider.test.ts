import {afterEach, describe, expect, it, vi} from "vitest";
import type {QuoteParams} from "@anywalletkit/protocol-swap2-core/types";
import {veloraProvider} from "../src/provider.js";
import {VELORA_AUGUSTUS_V6_2, veloraNetOut, veloraVerifyQuote} from "../src/router.js";
import swaps from "./fixtures/swaps.json" with {type: "json"};

const W = "0x4444444444444444444444444444444444444444";
const f = swaps.find((x) => x.chainId === 8453 && x.srcToken.startsWith("0x833589"))!;
const params = (over: Partial<QuoteParams> = {}): QuoteParams => ({
  sourceChain: "eip155:8453", sourceToken: "USDC", destChain: "eip155:8453", destToken: f.destToken, amountIn: f.amount, destAddress: W, sender: W, slippageBps: 50, ...over,
});
const route = (over: Record<string, unknown> = {}) => ({
  priceRoute: {version: "6.2", contractMethod: "swapExactAmountIn", contractAddress: VELORA_AUGUSTUS_V6_2.toLowerCase(), srcAmount: f.amount, destAmount: f.destAmount, gasCost: "230100",
    bestRoute: [{swaps: [{swapExchanges: f.exchanges.map((exchange) => ({exchange}))}]}], ...over},
});

/** Velora's API answering /prices and /transactions with the recorded swap; every request kept. */
function api(seen: {url: string; body?: unknown}[], prices: unknown = route()) {
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    seen.push({url, ...(init.body ? {body: JSON.parse(String(init.body))} : {})});
    const json = (b: unknown) => new Response(JSON.stringify(b), {status: 200});
    if (url.includes("/prices")) return json(prices);
    if (url.includes("/transactions/")) return json({from: W, to: f.tx.to, value: f.tx.value, data: f.tx.data, chainId: f.chainId});
    return new Response("{}", {status: 404});
  });
}
afterEach(() => vi.unstubAllGlobals());

describe("Velora provider", () => {
  it("quotes from the checked calldata: Augustus as the spender, the output after Velora's 1 bp fee, swapExactAmountIn only, no RFQ", async () => {
    const seen: {url: string; body?: unknown}[] = [];
    api(seen);
    const q = await veloraProvider().getQuote(params());
    expect(q).not.toBeNull();
    expect(q!.destAmount).toBe(veloraNetOut(BigInt(f.destAmount), 1).toString());
    expect(BigInt(q!.minDestAmount) < BigInt(q!.destAmount)).toBe(true);
    expect(q!.fees?.[0]).toMatchObject({type: "protocol", included: true, amount: (BigInt(f.destAmount) - veloraNetOut(BigInt(f.destAmount), 1)).toString()});
    expect(q!.providerData?.approvalAddress).toBe(VELORA_AUGUSTUS_V6_2);
    const u = new URL(seen[0]!.url);
    expect(u.searchParams.get("version")).toBe("6.2");
    expect(u.searchParams.get("includeContractMethods")).toBe("swapExactAmountIn");
    expect(u.searchParams.get("excludeRFQ")).toBe("true");
    expect(u.searchParams.has("partner")).toBe(false);
    expect((seen[1]!.body as {slippage: number}).slippage).toBe(50);
    expect(veloraVerifyQuote(params(), q!)).toBeNull();
  });

  it("refuses a route that fills from a market maker", async () => {
    api([], route({bestRoute: [{swaps: [{swapExchanges: [{exchange: "Dexalot"}]}]}]}));
    const why: string[] = [];
    expect(await veloraProvider().getQuote(params({onRefusal: (r) => why.push(r)}))).toBeNull();
    expect(why.join()).toMatch(/market maker/);
  });

  it("refuses a route that is not Augustus v6.2's swapExactAmountIn", async () => {
    api([], route({contractMethod: "swapExactAmountInOnUniswapV3"}));
    const why: string[] = [];
    expect(await veloraProvider().getQuote(params({onRefusal: (r) => why.push(r)}))).toBeNull();
    expect(why.join()).toMatch(/not an Augustus v6.2 swapExactAmountIn/);
  });

  it("sends a partner with no fee when one is set", async () => {
    const seen: {url: string; body?: unknown}[] = [];
    api(seen);
    await veloraProvider({partner: "my-wallet"}).getQuote(params());
    expect(new URL(seen[0]!.url).searchParams.get("partnerFeeBps")).toBe("0");
    expect(seen[1]!.body).toMatchObject({partner: "my-wallet", partnerFeeBps: "0"});
  });

  it("needs an RPC for an execution quote, and refuses a key under React Native", async () => {
    api([]);
    const why: string[] = [];
    expect(await veloraProvider().getQuote(params({dry: false, onRefusal: (r) => why.push(r)}))).toBeNull();
    expect(why.join()).toMatch(/no RPC/);
    vi.stubGlobal("HermesInternal", {});
    expect(() => veloraProvider({apiKey: "k"})).toThrow(/belongs on a server/);
    expect(veloraProvider().enabled()).toBe(true);
  });
});

describe("Velora RFQ setting", () => {
  it("excludes RFQ by default and lets it in with rfq: \"include\"", async () => {
    const seen: {url: string; body?: unknown}[] = [];
    api(seen, route({bestRoute: [{swaps: [{swapExchanges: [{exchange: "Dexalot"}]}]}]}));
    const q = await veloraProvider({rfq: "include"}).getQuote(params());
    expect(q).not.toBeNull();
    expect(new URL(seen[0]!.url).searchParams.has("excludeRFQ")).toBe(false);
    expect(() => veloraProvider({rfq: "maybe" as never})).toThrow(/rfq must be/);
  });
});
