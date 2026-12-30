import {afterEach, describe, expect, it, vi} from "vitest";
import {oneInchFusionPlusProxy, oneInchFusionPlusProxyAllows} from "../src/server.js";

const H = `0x${"ab".repeat(32)}`;
afterEach(() => vi.unstubAllGlobals());

describe("Fusion+ backend proxy", () => {
  it("forwards only the five Fusion+ requests", () => {
    expect(oneInchFusionPlusProxyAllows("GET", "/fusion-plus/quoter/v1.2/quote/receive?srcChain=8453&dstChain=42161")).toBe(true);
    expect(oneInchFusionPlusProxyAllows("POST", "/fusion-plus/relayer/v1.2/submit")).toBe(true);
    expect(oneInchFusionPlusProxyAllows("POST", "/fusion-plus/relayer/v1.2/submit/secret")).toBe(true);
    expect(oneInchFusionPlusProxyAllows("GET", `/fusion-plus/orders/v1.2/order/status/${H}`)).toBe(true);
    expect(oneInchFusionPlusProxyAllows("GET", `/fusion-plus/orders/v1.2/order/ready-to-accept-secret-fills/${H}`)).toBe(true);
    for (const [m, p] of [["GET", "/swap/v6.1/1/swap"], ["POST", "/fusion-plus/quoter/v1.2/quote/receive?x=1"], ["GET", "/fusion-plus/relayer/v1.2/submit"],
      ["GET", "/fusion-plus/orders/v1.2/order/status/0x12"], ["GET", "/fusion-plus/../swap/v6.1/1/swap"], ["GET", "/fusion-plus/quoter/v1.2/quote/receive?a=b c"]] as const) {
      expect(oneInchFusionPlusProxyAllows(m, p), `${m} ${p}`).toBe(false);
    }
  });
  it("adds the key, and answers 504 when 1inch does not", async () => {
    const seen: {url: string; auth: string}[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      seen.push({url, auth: (init.headers as Record<string, string>).authorization!});
      return new Response("{\"ok\":1}", {status: 200});
    });
    const proxy = oneInchFusionPlusProxy({apiKey: () => "test-key"});
    expect(await proxy("GET", `/fusion-plus/orders/v1.2/order/status/${H}`)).toEqual({status: 200, body: "{\"ok\":1}"});
    expect(seen).toEqual([{url: `https://api.1inch.com/fusion-plus/orders/v1.2/order/status/${H}`, auth: "Bearer test-key"}]);
    expect((await proxy("GET", "/swap/v6.1/1/swap")).status).toBe(404);
    expect((await proxy("POST", "/fusion-plus/relayer/v1.2/submit", "not json")).status).toBe(400);
    vi.stubGlobal("fetch", async () => { throw new TypeError("fetch failed"); });
    expect((await proxy("POST", "/fusion-plus/relayer/v1.2/submit", "{}")).status).toBe(504);
  });
  it("answers 503 without a key", async () => {
    expect((await oneInchFusionPlusProxy({apiKey: () => undefined})("POST", "/fusion-plus/relayer/v1.2/submit", "{}")).status).toBe(503);
  });
});
