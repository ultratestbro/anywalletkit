// The Trading API's refusals carry core's reasons like every other provider's (CS-13), and so do the app-side checks a
// remote stub runs (uniswapXPins.reasonOf).
import {afterEach, describe, expect, it, vi} from "vitest";
import type {QuoteParams} from "@anywalletkit/protocol-swap2-core/types";
import {uniswapXPins, uniswapXProvider} from "../src/provider.js";

afterEach(() => vi.unstubAllGlobals());
const ME = "0x4444444444444444444444444444444444444444";
const params = (onRefusal: QuoteParams["onRefusal"]): QuoteParams => ({
  sourceChain: "eip155:8453", destChain: "eip155:8453", sourceToken: "USDC", destToken: "0x4200000000000000000000000000000000000006", amountIn: "1000000", destAddress: ME, sender: ME, dry: true, onRefusal,
} as QuoteParams);
async function refusalFor(status: number, body: unknown, headers: Record<string, string> = {}) {
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body), {status, headers}));
  const seen: [string, unknown][] = [];
  expect(await uniswapXProvider({apiKey: "k"}).getQuote(params((text, info) => seen.push([text, info])))).toBeNull();
  return seen[0]!;
}

describe("Trading API refusals carry core's reasons", () => {
  it("429 → rate_limited with the wait; 401 → the key rejected; 5xx and an unreachable API → upstream_unavailable", async () => {
    expect(await refusalFor(429, {}, {"retry-after": "4"})).toEqual([expect.stringMatching(/rate limited/), {reason: "rate_limited", httpStatus: 429, retryAfterMs: 4000}]);
    expect((await refusalFor(401, {}))[0]).toMatch(/API key rejected/);
    expect(await refusalFor(503, {detail: "down"})).toEqual([expect.stringMatching(/HTTP 503/), {reason: "upstream_unavailable"}]);
    vi.stubGlobal("fetch", async () => { throw new TypeError("network"); });
    const seen: unknown[] = [];
    await uniswapXProvider({apiKey: "k"}).getQuote(params((_t, info) => seen.push(info)));
    expect(seen).toEqual([{reason: "upstream_unavailable"}]);
  });

  it("a chain the API does not serve → unsupported_pair; no route → no_route; a chain without a pinned reactor is not asked", async () => {
    expect((await refusalFor(404, {errorCode: "UniswapXNotSupportedOnChainError", detail: "UniswapX is not available on this chain"}))[1]).toEqual({reason: "unsupported_pair"});
    expect((await refusalFor(404, {errorCode: "QUOTE_ERROR", detail: "No quotes available"}))[1]).toEqual({reason: "no_route"});
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    const seen: unknown[] = [];
    await uniswapXProvider({apiKey: "k"}).getQuote({...params((_t, info) => seen.push(info)), sourceChain: "eip155:137", destChain: "eip155:137"});
    expect(fetched).not.toHaveBeenCalled();
    expect(seen).toEqual([{reason: "unsupported_pair"}]);
  });

  it("the app-side build check names its reasons for the remote stub", () => {
    const text = uniswapXPins.verifyBuild!({minDestAmount: "1"} as never, {chain: "eip155:8453", to: ME, value: "0", typedData: "{}", approvalAddress: ME}, params(undefined)) as string | null;
    expect(text).toMatch(/another spender than Permit2/);
    expect(uniswapXPins.reasonOf!(text!)).toEqual({reason: "vault_mismatch"});
  });
});
