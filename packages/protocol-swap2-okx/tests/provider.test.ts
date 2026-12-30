import {afterEach, describe, expect, it, vi} from "vitest";
import {createHmac} from "node:crypto";
import type {QuoteParams} from "@anywalletkit/protocol-swap2-core/types";
import {okxSignature} from "../src/api.js";
import {okxProvider} from "../src/provider.js";
import {OKX_CHAINS, okxVerifyQuote} from "../src/router.js";
import swaps from "./fixtures/swaps.json" with {type: "json"};

const W = "0x4444444444444444444444444444444444444444";
const creds = {apiKey: "test-key", secretKey: "test-secret", passphrase: "test-pass"};
const base = swaps.find((f) => f.chainId === 8453 && f.fromToken.startsWith("0x833589"))!;
const params = (over: Partial<QuoteParams> = {}): QuoteParams => ({
  sourceChain: "eip155:8453", sourceToken: "USDC", destChain: "eip155:8453", destToken: base.toToken, amountIn: base.amount, destAddress: W, sender: W, slippageBps: 50, ...over,
});

/** OKX's API answering with the recorded swap, the clock set to when it was recorded; every request's headers kept. */
function api(seen: {url: string; headers: Record<string, string>}[], body: unknown = {code: "0", msg: "", data: [{routerResult: {fromTokenAmount: base.amount, toTokenAmount: base.toTokenAmount}, tx: base.tx}]}) {
  vi.useFakeTimers({toFake: ["Date"]});
  vi.setSystemTime(base.recordedAt * 1000);
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    seen.push({url, headers: init.headers as Record<string, string>});
    return new Response(JSON.stringify(body), {status: 200});
  });
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("OKX request signing", () => {
  it("signs as OKX documents: base64 HMAC-SHA256 of timestamp + method + path + body", async () => {
    const ts = "2026-12-14T10:00:00.000Z", path = "/api/v6/dex/aggregator/swap?chainIndex=8453";
    expect(await okxSignature("s3cret", ts, "GET", path)).toBe(createHmac("sha256", "s3cret").update(ts + "GET" + path).digest("base64"));
  });
});

describe("OKX provider", () => {
  it("quotes a dry swap from the checked calldata: TokenApprove as the spender, the trim as a fee line, no RFQ", async () => {
    const seen: {url: string; headers: Record<string, string>}[] = [];
    api(seen);
    const q = await okxProvider(creds).getQuote(params());
    expect(q).not.toBeNull();
    expect(q!.destAmount).toBe(base.toTokenAmount);
    expect(q!.providerData?.approvalAddress).toBe(OKX_CHAINS[8453]!.tokenApprove);
    expect(q!.fees?.[0]).toMatchObject({type: "protocol", amount: "0", included: true});
    expect(q!.fees?.[0]?.description).toMatch(/above this quote, at most 10.0%/);
    const u = new URL(seen[0]!.url);
    expect(u.searchParams.get("disableRFQ")).toBe("true");
    expect(u.searchParams.get("slippagePercent")).toBe("0.5");
    expect(seen[0]!.headers["OK-ACCESS-KEY"]).toBe("test-key");
    expect(seen[0]!.headers["OK-ACCESS-PASSPHRASE"]).toBe("test-pass");
    const path = u.pathname + u.search;
    expect(seen[0]!.headers["OK-ACCESS-SIGN"]).toBe(createHmac("sha256", "test-secret").update(seen[0]!.headers["OK-ACCESS-TIMESTAMP"] + "GET" + path).digest("base64"));
    expect(okxVerifyQuote(params(), q!)).toBeNull();
  });

  it("refuses a route whose calldata pays someone else", async () => {
    api([]);
    const why: string[] = [];
    const q = await okxProvider(creds).getQuote(params({destAddress: "0x5555555555555555555555555555555555555555", onRefusal: (r) => why.push(r)}));
    expect(q).toBeNull();
    expect(why.join()).toMatch(/pays/);
  });

  it("names OKX's own error codes", async () => {
    api([], {code: "51000", msg: "You do not have access to the Positive Slippage feature.", data: []});
    const why: string[] = [];
    expect(await okxProvider(creds).getQuote(params({onRefusal: (r) => why.push(r)}))).toBeNull();
    expect(why.join()).toMatch(/API code 51000/);
  });

  it("serves nothing without all three credentials, and refuses them under React Native", async () => {
    expect(okxProvider({apiKey: "k", secretKey: "s"}).enabled()).toBe(false);
    vi.stubGlobal("HermesInternal", {});
    expect(() => okxProvider(creds)).toThrow(/belong on a server/);
  });

  it("needs an RPC for an execution quote", async () => {
    api([]);
    const why: string[] = [];
    expect(await okxProvider(creds).getQuote(params({dry: false, onRefusal: (r) => why.push(r)}))).toBeNull();
    expect(why.join()).toMatch(/no RPC/);
  });
});
