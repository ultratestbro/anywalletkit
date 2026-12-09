import {afterEach, describe, expect, it, vi} from "vitest";
import type {Swap2RefusalInfo} from "@anywalletkit/protocol-swap2-core/errors";
import {refusalOf} from "@anywalletkit/protocol-swap2-core/errors";
import {NORDSTERN_CHAINS, NORDSTERN_NATIVE, NORDSTERN_TRADE_TOPIC} from "../src/pins.js";
import {nordsternProvider, readNordsternAnswer} from "../src/provider.js";
import {NordsternSwap2Protocol} from "../src/protocol.js";
import {NordsternRefusal, decodeNordsternHeader, nordsternMinimum} from "../src/router.js";
import {ATTACKER, EXECUTOR, ME, OUT, ROUTER, RPC, USDC, WETH, ZERO, apiFixture, params, routerCode, stub, type Stub} from "./helpers.js";

afterEach(() => vi.unstubAllGlobals());

const ON = {enabled: true, rpcUrls: RPC};
const codeOf = (why: string) => /\[([a-z0-9-]+)\]$/.exec(why)?.[1];
async function quote(p: Record<string, unknown>, o: Stub = {}, config: Record<string, unknown> = ON) {
  vi.stubGlobal("fetch", stub(o));
  const refusals: {why: string; info?: Swap2RefusalInfo}[] = [];
  const q = await nordsternProvider(config).getQuote({...params(p), onRefusal: (why: string, info?: Swap2RefusalInfo) => refusals.push({why, ...(info ? {info} : {})})} as never);
  const why = refusals.map((r) => r.why).join("; ");
  return {q, refusals, why, code: codeOf(why), reason: refusals[0]?.info?.reason, info: refusals[0]?.info};
}
const exec = (over: Record<string, unknown> = {}) => ({dry: false, sender: ME, ...over});
const NATIVE_IN = {sourceToken: "ETH", destToken: USDC, amountIn: "1000000000000000000"};
const api = (calls: NonNullable<Stub["calls"]>) => calls.filter((c) => c.url.includes("/aggregator/"));
const rpcCalls = (calls: NonNullable<Stub["calls"]>, method: string) => calls.filter((c) => (c.body as {method?: string} | undefined)?.method === method);

describe("nordsternProvider — configuration", () => {
  it("is off until enabled: the module has not been run with funds", () => {
    expect(nordsternProvider().enabled()).toBe(false);
    expect(nordsternProvider({enabled: false}).enabled()).toBe(false);
    expect(nordsternProvider({enabled: "yes" as never}).enabled()).toBe(false);
    expect(nordsternProvider({enabled: true}).enabled()).toBe(true);
  });

  it("sends no Referer on its own, and the app's when one is set — nothing else names the caller", async () => {
    const calls: NonNullable<Stub["calls"]> = [];
    await quote({}, {calls}, {enabled: true});
    expect(Object.keys(api(calls)[0]!.headers).map((h) => h.toLowerCase())).toEqual(["accept"]);
    const named: NonNullable<Stub["calls"]> = [];
    await quote({}, {calls: named}, {enabled: true, referer: "https://wallet.example"});
    expect(api(named)[0]!.headers).toEqual({accept: "application/json", Referer: "https://wallet.example"});
    // The RPC never gets it.
    const withRpc: NonNullable<Stub["calls"]> = [];
    await quote(exec(), {calls: withRpc}, {...ON, referer: "https://wallet.example"});
    for (const c of withRpc.filter((x) => !x.url.includes("/aggregator/"))) expect(Object.keys(c.headers)).toEqual(["content-type"]);
  });

  it("refuses a referer that is not an http(s) URL, or that could smuggle a second header", () => {
    for (const referer of ["", "wallet.example", "ftp://wallet.example", "https://wallet.example\r\nX-Evil: 1", "https://wallet example", 5 as never, `https://${"a".repeat(300)}`]) {
      expect(() => nordsternProvider({referer}), String(referer).slice(0, 30)).toThrow(/referer must be an http\(s\) URL/);
    }
  });

  it("refuses a default slippage it could not hold a quote to", () => {
    for (const defaultSlippageBps of [-1, 0.5, 5001, NaN]) expect(() => nordsternProvider({defaultSlippageBps})).toThrow(/defaultSlippageBps/);
    expect(() => nordsternProvider({defaultSlippageBps: 0})).not.toThrow();
  });
});

describe("nordsternProvider.getQuote — dry", () => {
  it("is one GET with src, dst, amount, recipient and slippage — never a fee parameter — and no RPC call", async () => {
    const calls: NonNullable<Stub["calls"]> = [];
    const {q} = await quote({}, {calls}, {enabled: true});
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url);
    expect(`${url.origin}${url.pathname}`).toBe("https://api.nordstern.finance/aggregator/8453");
    expect(Object.fromEntries(url.searchParams)).toEqual({src: USDC, dst: WETH, amount: "1000000000", recipient: ME, slippage: "0.50"});
    expect(calls[0]!.method).toBe("GET");
    expect(q).toMatchObject({provider: "nordstern", sourceAmount: "1000000000", destAmount: OUT.toString(), minDestAmount: nordsternMinimum(OUT, 50).toString(), feeUsd: 0, gasEstimate: "152829", gasEstimateSource: "venue"});
    expect(q!.intentId).toMatch(/^nordstern:8453:[0-9a-f]{16}$/);
    expect(q!.txRequest).toBeUndefined();
    // The spender a token sale will approve: the pinned router.
    expect(q!.providerData).toMatchObject({approvalAddress: ROUTER, sources: "uniswap_v3", simulationBlock: "68153738"});
  });

  it("the spender a dry quote shows is the pinned router, whatever address the answer names", async () => {
    for (const to of [ATTACKER, ROUTER.toLowerCase(), EXECUTOR]) {
      const {q} = await quote({}, {tamperBody: (b) => ({...b, tx: {...(b.tx as object), to}})}, {enabled: true});
      expect(q!.providerData?.approvalAddress, to).toBe(ROUTER);
    }
  });

  it("names the native coin by the router's sentinel, both ways, and carries no spender for a native input", async () => {
    const calls: NonNullable<Stub["calls"]> = [];
    const sell = await quote(NATIVE_IN, {calls, out: 3_000_000_000n}, {enabled: true});
    expect(new URL(calls[0]!.url).searchParams.get("src")).toBe(NORDSTERN_NATIVE);
    expect(sell.q!.providerData?.approvalAddress).toBeUndefined();
    const buy = await quote({destToken: ZERO}, {calls}, {enabled: true});
    expect(new URL(calls[1]!.url).searchParams.get("dst")).toBe(NORDSTERN_NATIVE);
    expect(buy.q).not.toBeNull();
  });

  it("prices a dry quote without a recipient for a placeholder (the API requires one) and never builds from it", async () => {
    const calls: NonNullable<Stub["calls"]> = [];
    const {q} = await quote({destAddress: ""}, {calls}, {enabled: true});
    expect(new URL(calls[0]!.url).searchParams.get("recipient")).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(q!.txRequest).toBeUndefined();
    await expect(nordsternProvider(ON).buildDeposit(q!)).rejects.toThrow(/dry quote cannot be executed/);
  });

  it("uses the request's slippage, else the default, and every quote has its own id", async () => {
    const calls: NonNullable<Stub["calls"]> = [];
    const a = await quote({slippageBps: 37}, {calls}, {enabled: true});
    const b = await quote({slippageBps: undefined}, {calls}, {enabled: true, defaultSlippageBps: 120});
    expect(calls.map((c) => new URL(c.url).searchParams.get("slippage"))).toEqual(["0.37", "1.20"]);
    expect(a.q!.minDestAmount).toBe(nordsternMinimum(OUT, 37).toString());
    expect(a.q!.intentId).not.toBe(b.q!.intentId);
  });

  it("reuses a dry answer for the same request within a few seconds, and not a failed one", async () => {
    const calls: NonNullable<Stub["calls"]> = [];
    vi.stubGlobal("fetch", stub({calls}));
    const p = nordsternProvider({enabled: true});
    const first = await p.getQuote(params() as never);
    const second = await p.getQuote(params() as never);
    await p.getQuote(params({amountIn: "2000000000"}) as never);
    await p.getQuote(params({slippageBps: 10}) as never);
    expect(calls).toHaveLength(3);
    expect(first!.intentId).not.toBe(second!.intentId);
    const failing: NonNullable<Stub["calls"]> = [];
    vi.stubGlobal("fetch", stub({calls: failing, error: {status: 500}}));
    const f = nordsternProvider({enabled: true});
    await f.getQuote(params() as never);
    await f.getQuote(params() as never);
    expect(failing).toHaveLength(2);
  });

  it("asks nothing for the same token both ways, a wrap, a cross-chain request, an unserved or disabled chain, a bad amount, slippage or floor", async () => {
    const calls: NonNullable<Stub["calls"]> = [];
    expect(await quote({destToken: USDC}, {calls})).toMatchObject({code: "same-token", reason: "unsupported_pair"});
    expect(await quote({sourceToken: "ETH", destToken: WETH}, {calls})).toMatchObject({code: "wrap", reason: "unsupported_pair"});
    expect(await quote({sourceToken: "WETH", destToken: ZERO}, {calls})).toMatchObject({code: "wrap"});
    expect(await quote({destChain: "eip155:1"}, {calls})).toMatchObject({code: "request-invalid", reason: "unsupported_pair"});
    expect(await quote({sourceChain: "eip155:324", destChain: "eip155:324"}, {calls})).toMatchObject({code: "chain-unpinned", reason: "unsupported_pair"});
    expect(await quote({}, {calls}, {enabled: true, enabledChains: [1]})).toMatchObject({code: "chain-unpinned"});
    expect(await quote({flex: true}, {calls})).toMatchObject({code: "request-invalid"});
    expect(await quote({sourceToken: "NOPE"}, {calls})).toMatchObject({code: "request-invalid"});
    expect(await quote({destToken: "WETH"}, {calls})).toMatchObject({code: "request-invalid"});
    expect(await quote({amountIn: "0"}, {calls})).toMatchObject({code: "request-invalid"});
    expect(await quote({amountIn: "1.5"}, {calls})).toMatchObject({code: "request-invalid"});
    expect(await quote({amountIn: (1n << 128n).toString()}, {calls})).toMatchObject({code: "amount-too-large", reason: "amount_too_large"});
    expect(await quote({slippageBps: 5001}, {calls})).toMatchObject({code: "slippage-invalid", reason: "policy_refused"});
    expect(await quote({slippageBps: 0.5}, {calls})).toMatchObject({code: "slippage-invalid"});
    expect(await quote({minAmountOut: "0"}, {calls})).toMatchObject({code: "floor-invalid", reason: "policy_refused"});
    expect(calls).toHaveLength(0);
  });

  it("refuses the native coin on Celo, whose catalog lists it as an ERC-20 only, and takes that ERC-20", async () => {
    const calls: NonNullable<Stub["calls"]> = [];
    const celo = {sourceChain: "eip155:42220", destChain: "eip155:42220"};
    expect(await quote({...celo, sourceToken: "USDC", destToken: ZERO}, {calls})).toMatchObject({code: "native-unsupported", reason: "unsupported_pair"});
    expect(calls).toHaveLength(0);
    expect((await quote({...celo, sourceToken: "USDC", destToken: "0x471EcE3750Da237f93B8E339c536989b8978a438"}, {calls})).q).not.toBeNull();
  });

  it("holds the answer to the request: the floor, the slippage, the echoes — and to no fee", async () => {
    expect(await quote({minAmountOut: OUT.toString()})).toMatchObject({code: "minimum-floor", reason: "price_check_failed"});
    expect(await quote({}, {tamperBody: (b) => ({...b, minToAmount: (BigInt(b.minToAmount as string) - 1n).toString()})})).toMatchObject({code: "minimum-slippage", reason: "price_check_failed"});
    expect(await quote({slippageBps: 5000}, {out: 1n, tamperBody: (b) => ({...b, minToAmount: "0"})})).toMatchObject({code: "minimum-zero", reason: "price_check_failed"});
    expect(await quote({}, {tamperBody: (b) => ({...b, src: WETH})})).toMatchObject({code: "echo-src", reason: "policy_refused"});
    expect(await quote({}, {tamperBody: (b) => ({...b, dst: USDC})})).toMatchObject({code: "echo-dst", reason: "policy_refused"});
    expect(await quote({}, {tamperBody: (b) => ({...b, fromAmount: "1"})})).toMatchObject({code: "echo-amount", reason: "price_check_failed"});
    expect(await quote({}, {tamperBody: (b) => ({...b, toAmount: "0", minToAmount: "0"})})).toMatchObject({code: "response-amounts", reason: "price_check_failed"});
    expect(await quote({}, {tamperBody: (b) => ({...b, minToAmount: (OUT + 1n).toString()})})).toMatchObject({code: "response-amounts"});
  });

  it("fee: refuses an answer with any fee field, whatever its value", async () => {
    for (const extra of [{convenienceFee: 0.5, convenienceFeeAmount: "72059", convenienceFeeRecipient: ATTACKER}, {convenienceFee: 0}, {convenienceFeeAmount: "0"}, {convenienceFeeRecipient: null}, {protocolFee: "1"}, {FEE: 1}]) {
      expect(await quote({}, {tamperBody: (b) => ({...b, ...extra})}), JSON.stringify(extra)).toMatchObject({q: null, code: "fee-field", reason: "policy_refused"});
    }
  });

  it("refuses an answer in another shape", async () => {
    for (const tamper of [() => [] as never, (b: Record<string, unknown>) => ({...b, toAmount: 400}), (b: Record<string, unknown>) => ({...b, minToAmount: "0x1"}), (b: Record<string, unknown>) => ({...b, tx: null}), (b: Record<string, unknown>) => ({...b, tx: {...(b.tx as object), data: 5}}), (b: Record<string, unknown>) => ({...b, tx: {...(b.tx as object), value: "0x0"}})]) {
      expect(await quote({}, {tamperBody: tamper})).toMatchObject({code: "response-shape", reason: "upstream_unavailable"});
    }
    expect(await quote({}, {error: {status: 200, body: null}})).toMatchObject({code: "response-shape"});
  });

  it("keeps the optional fields optional: no gas figure, no simulation block (a wrap's answer has none), odd pool types", async () => {
    const {q} = await quote({}, {tamperBody: ({gasEstimate: _g, simulationBlock: _s, ...b}) => ({...b, swaps: [{route: [{type: "uniswap_v3"}, {type: "<script>"}, {type: 5}, null]}, "x"]})});
    expect(q!.gasEstimate).toBeUndefined();
    expect(q!.gasEstimateSource).toBeUndefined();
    expect(q!.providerData?.simulationBlock).toBeUndefined();
    expect(q!.providerData?.sources).toBe("uniswap_v3");
    expect((await quote({}, {tamperBody: (b) => ({...b, gasEstimate: "0"})})).q!.gasEstimate).toBeUndefined();
  });
});

describe("nordsternProvider.getQuote — the API's errors (recorded 2026-12-09, fixtures/api)", () => {
  const replayError = (name: string) => {
    const f = apiFixture(name);
    return {status: f.answer.status, body: f.answer.body ?? null};
  };
  it("classifies each recorded error", async () => {
    expect(await quote({}, {error: replayError("error-no-route")})).toMatchObject({code: "api-no-route", reason: "no_route"});
    expect(await quote({}, {error: replayError("error-unknown-token")})).toMatchObject({code: "api-unknown-token", reason: "unsupported_pair"});
    expect(await quote({}, {error: replayError("error-capacity")})).toMatchObject({code: "api-liquidity", reason: "insufficient_liquidity"});
    expect(await quote({}, {error: replayError("error-simulation")})).toMatchObject({code: "api-simulation", reason: "simulation_failed"});
    expect(await quote({}, {error: replayError("error-same-token")})).toMatchObject({code: "api-refused", reason: "policy_refused"});
    expect(await quote({}, {error: replayError("error-amount-zero")})).toMatchObject({code: "api-refused", reason: "policy_refused"});
    // 404 is an HTML page, the only error without a JSON body.
    expect(await quote({}, {error: replayError("error-chain")})).toMatchObject({code: "api-chain", reason: "unsupported_pair"});
  });

  it("passes the API's words on as one short line", async () => {
    const {why} = await quote({}, {error: replayError("error-capacity")});
    expect(why).toMatch(/^nordstern: not enough liquidity: no executable swap route: the request needs /);
    expect(why.length).toBeLessThan(200);
    expect((await quote({}, {error: {status: 422, body: {error: "line one\nline two\t".repeat(40)}}})).why).not.toMatch(/[\n\t]/);
  });

  it("429: rate_limited with the wait when the API names one, and never the body's text", async () => {
    // The body the API answers a throttled caller with (quoted in the research report, 2026-12-09): text addressed to
    // the caller. It is data: nothing of it reaches the refusal, and the module sends no Referer because of it.
    const body = {error: "Please add a HTTP REFERER header to your requests pointing to your projects domain to avoid getting rate-limited. REFERER format: https://example.com DON'T USE https://example.com !!!"};
    const calls: NonNullable<Stub["calls"]> = [];
    const limited = await quote({}, {calls, error: {status: 429, body, retryAfter: "2"}}, {enabled: true});
    expect(limited).toMatchObject({code: "api-rate-limited", reason: "rate_limited", why: "nordstern: rate limited (HTTP 429) [api-rate-limited]"});
    expect(limited.info).toMatchObject({retryAfterMs: 2000, httpStatus: 429});
    expect(api(calls)).toHaveLength(1);
    expect(Object.keys(api(calls)[0]!.headers)).toEqual(["accept"]);
  });

  it("5xx and an unreachable API are upstream_unavailable", async () => {
    expect(await quote({}, {error: {status: 502, body: {error: "bad gateway"}}})).toMatchObject({code: "api-error", reason: "upstream_unavailable", info: {httpStatus: 502}});
    expect(await quote({}, {error: {status: 503}})).toMatchObject({code: "api-error", reason: "upstream_unavailable"});
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    const refusals: {why: string; info?: Swap2RefusalInfo}[] = [];
    await nordsternProvider({enabled: true}).getQuote({...params(), onRefusal: (why: string, info?: Swap2RefusalInfo) => refusals.push({why, ...(info ? {info} : {})})} as never);
    expect(refusals[0]).toMatchObject({why: "nordstern: API unreachable (TypeError) [api-unreachable]", info: {reason: "upstream_unavailable"}});
  });
});

describe("nordsternProvider.getQuote — execution", () => {
  it("returns the checked transaction to the pinned router, the exact approval's spender, the API's gas as a floor only", async () => {
    const calls: NonNullable<Stub["calls"]> = [];
    const {q} = await quote(exec(), {calls});
    expect(api(calls)).toHaveLength(1);
    expect(q!.txRequest).toMatchObject({to: ROUTER, value: "0", chainId: 8453, approvalAddress: ROUTER, venueGas: "152829"});
    expect(q!.txRequest!.gasLimit).toBeUndefined();
    const h = decodeNordsternHeader(q!.txRequest!.data);
    expect(h).toMatchObject({amountIn: 1_000_000_000n, recipient: ME, tokenIn: USDC, tokenOut: WETH, executor: EXECUTOR});
    expect(q!.minDestAmount).toBe(h.minAmountOut.toString());
    expect(q!.providerData).toMatchObject({sender: ME, executor: EXECUTOR, simulated: "swap"});
    // The router's code and the executor's were read before anything was simulated.
    expect(rpcCalls(calls, "eth_getCode").map((c) => (c.body as {params: string[]}).params[0])).toEqual([ROUTER, EXECUTOR]);
  });

  it("the call target and the spender are the pin itself, not the answer's spelling of it", async () => {
    // The answer names the router in lower case: it passes the check, and what is signed and approved is still the pin.
    const {q} = await quote(exec(), {tamperBody: (b) => ({...b, tx: {...(b.tx as object), to: ROUTER.toLowerCase()}})});
    expect(q!.txRequest!.to).toBe(ROUTER);
    expect(q!.txRequest!.approvalAddress).toBe(ROUTER);
    expect(ROUTER).not.toBe(ROUTER.toLowerCase());
  });

  it("shows what the simulation paid when that is under the quoted output, never more than the quote", async () => {
    expect((await quote(exec(), {paid: OUT - 4_321n})).q).toMatchObject({destAmount: (OUT - 4_321n).toString(), providerData: {toAmount: OUT.toString(), simulatedOut: (OUT - 4_321n).toString()}});
    expect((await quote(exec(), {paid: OUT + 4_321n})).q).toMatchObject({destAmount: OUT.toString(), providerData: {simulatedOut: (OUT + 4_321n).toString()}});
  });

  it("refuses without a recipient, with the router as recipient, and without an RPC to check on — before asking the API", async () => {
    const calls: NonNullable<Stub["calls"]> = [];
    expect(await quote(exec({destAddress: ""}), {calls})).toMatchObject({code: "recipient-zero", reason: "recipient_mismatch"});
    expect(await quote(exec({destAddress: ZERO}), {calls})).toMatchObject({code: "recipient-zero"});
    expect(await quote(exec({destAddress: ROUTER}), {calls})).toMatchObject({code: "recipient-is-router", reason: "recipient_mismatch"});
    expect(await quote(exec(), {calls}, {enabled: true})).toMatchObject({code: "no-rpc", reason: "upstream_unavailable"});
    expect(calls).toHaveLength(0);
  });

  it("refuses a tampered header, each by its own check", async () => {
    expect(await quote(exec(), {tamperBody: (b) => ({...b, tx: {...(b.tx as object), to: ATTACKER}})})).toMatchObject({q: null, code: "router-mismatch", reason: "vault_mismatch"});
    expect(await quote(exec(), {tamperData: (d) => `0xdeadbeef${d.slice(10)}`})).toMatchObject({code: "selector", reason: "policy_refused"});
    expect(await quote(exec(), {tamperData: (d) => d.slice(0, 2 + 138 * 2)})).toMatchObject({code: "calldata-length", reason: "policy_refused"});
    expect(await quote(exec(), {tamperData: (d) => `${d}zz`})).toMatchObject({code: "calldata-malformed", reason: "policy_refused"});
    expect(await quote(exec(), {tamperHeader: (h) => ({...h, amountIn: h.amountIn + 1n})})).toMatchObject({code: "amount-in", reason: "price_check_failed"});
    expect(await quote(exec(), {tamperHeader: (h) => ({...h, tokenIn: WETH})})).toMatchObject({code: "token-in", reason: "policy_refused"});
    expect(await quote(exec(), {tamperHeader: (h) => ({...h, tokenOut: USDC})})).toMatchObject({code: "token-out", reason: "policy_refused"});
    expect(await quote(exec(), {tamperHeader: (h) => ({...h, recipient: ATTACKER})})).toMatchObject({code: "recipient", reason: "recipient_mismatch"});
    expect(await quote(exec(), {tamperHeader: (h) => ({...h, executor: ME})})).toMatchObject({code: "recipient-is-executor", reason: "recipient_mismatch"});
    expect(await quote(exec(), {tamperHeader: (h) => ({...h, executor: ROUTER})})).toMatchObject({code: "executor-alias", reason: "policy_refused"});
    expect(await quote(exec(), {tamperHeader: (h) => ({...h, minAmountOut: h.minAmountOut - 1n})})).toMatchObject({code: "minimum-slippage", reason: "price_check_failed"});
    expect(await quote(exec(), {tamperHeader: (h) => ({...h, minAmountOut: h.minAmountOut + 1n})})).toMatchObject({code: "minimum-mismatch", reason: "price_check_failed"});
    expect(await quote(exec(), {tamperBody: (b) => ({...b, tx: {...(b.tx as object), value: "1"}})})).toMatchObject({code: "token-value", reason: "price_check_failed"});
    expect(await quote(exec(NATIVE_IN), {out: 3_000_000_000n, tamperBody: (b) => ({...b, tx: {...(b.tx as object), value: "999999999999999999"}})})).toMatchObject({code: "native-value", reason: "price_check_failed"});
    expect(await quote(exec(NATIVE_IN), {out: 3_000_000_000n, tamperHeader: (h) => ({...h, firstTokenReceiver: ATTACKER})})).toMatchObject({code: "native-receiver", reason: "policy_refused"});
  });

  it("holds the header to the caller's floor, not just to the slippage", async () => {
    const min = nordsternMinimum(OUT, 50);
    expect((await quote(exec({minAmountOut: min.toString()}))).q).not.toBeNull();
    // The answer's stated minimum clears the floor, the calldata's does not: an API that states one minimum and encodes another.
    const lied = await quote(exec({minAmountOut: min.toString(), slippageBps: 100}), {tamperHeader: (h) => ({...h, minAmountOut: nordsternMinimum(OUT, 100)}), tamperBody: (b) => ({...b, minToAmount: min.toString()})});
    expect(lied).toMatchObject({q: null, code: "minimum-floor", reason: "price_check_failed"});
  });

  it("router code: refuses when the code at the pinned address is not the pinned build — another build's, none, or no answer", async () => {
    const calls: NonNullable<Stub["calls"]> = [];
    expect(await quote(exec(), {calls, routerCodeAt: routerCode("B")})).toMatchObject({q: null, code: "router-code", reason: "vault_mismatch"});
    // Refused before the swap is simulated.
    expect(rpcCalls(calls, "eth_call")).toHaveLength(0);
    expect(await quote(exec(), {routerCodeAt: "0x"})).toMatchObject({code: "router-code"});
    expect(await quote(exec(), {routerCodeAt: `${routerCode("A")}00`})).toMatchObject({code: "router-code"});
    expect(await quote(exec(), {routerCodeAt: "not hex"})).toMatchObject({code: "router-code"});
    // Each chain is held to its own build: Ethereum's router is build B, and A's code there is refused.
    const eth = {sourceChain: "eip155:1", destChain: "eip155:1", destToken: "0xdAC17F958D2ee523a2206206994597C13D831ec7"};
    expect((await quote(exec(eth))).q).not.toBeNull();
    expect(await quote(exec(eth), {routerCodeAt: routerCode("A")})).toMatchObject({code: "router-code"});
  });

  it("executor: refuses an address without code and an EIP-7702 delegated account; any contract passes (it is not pinned)", async () => {
    expect(await quote(exec(), {executorCodeAt: "0x"})).toMatchObject({q: null, code: "executor-code", reason: "policy_refused"});
    expect(await quote(exec(), {executorCodeAt: `0xef0100${"ab".repeat(20)}`})).toMatchObject({code: "executor-code"});
    const other = await quote(exec(), {tamperHeader: (h) => ({...h, executor: ATTACKER, firstTokenReceiver: ATTACKER})});
    expect(other.q!.providerData?.executor?.toLowerCase()).toBe(ATTACKER.toLowerCase());
  });

  it("simulates a native-coin swap with the sender funded for the run; a revert refuses it", async () => {
    const calls: NonNullable<Stub["calls"]> = [];
    const ok = await quote(exec(NATIVE_IN), {calls, out: 3_000_000_000n});
    expect(ok.q!.txRequest).toMatchObject({to: ROUTER, value: "1000000000000000000"});
    expect(ok.q!.txRequest!.approvalAddress).toBeUndefined();
    const sim = rpcCalls(calls, "eth_call")[0]!.body as {params: [{from: string; to: string; value: string}, string, Record<string, {balance: string}>]};
    expect(sim.params[0]).toMatchObject({from: ME, to: ROUTER, value: "0xde0b6b3a7640000"});
    expect(BigInt(sim.params[2][ME]!.balance)).toBeGreaterThan(10n ** 18n);
    expect(decodeNordsternHeader(ok.q!.txRequest!.data).tokenIn).toBe(NORDSTERN_NATIVE);
    expect(await quote(exec(NATIVE_IN), {out: 3_000_000_000n, ethCall: "revert-min"})).toMatchObject({q: null, code: "simulation-minimum", reason: "price_check_failed"});
    expect(await quote(exec(NATIVE_IN), {out: 3_000_000_000n, ethCall: "revert-other"})).toMatchObject({code: "simulation-reverted", reason: "simulation_failed", why: expect.stringMatching(/pool locked/)});
    expect(await quote(exec(NATIVE_IN), {out: 3_000_000_000n, ethCall: "down"})).toMatchObject({code: "rpc-unavailable", reason: "upstream_unavailable"});
    expect(await quote(exec(NATIVE_IN), {out: 3_000_000_000n, ethCall: "odd-shape"})).toMatchObject({code: "simulation-output", reason: "simulation_failed"});
    // A node's own error ("insufficient funds", a missing method) is not the chain's answer: with no other endpoint, no RPC answered.
    expect(await quote(exec(NATIVE_IN), {out: 3_000_000_000n, ethCall: "no-funds"})).toMatchObject({code: "rpc-unavailable", reason: "upstream_unavailable"});
  });

  it("refuses a simulated swap that paid under its minimum without reverting", async () => {
    expect(await quote(exec(NATIVE_IN), {out: 3_000_000_000n, paid: nordsternMinimum(3_000_000_000n, 50) - 1n})).toMatchObject({q: null, code: "simulation-output", reason: "price_check_failed"});
    expect((await quote(exec(NATIVE_IN), {out: 3_000_000_000n, paid: nordsternMinimum(3_000_000_000n, 50)})).q).not.toBeNull();
  });

  it("checks a token sale before any approval: approval + swap simulated in one block, a revert refuses it", async () => {
    const calls: NonNullable<Stub["calls"]> = [];
    const ok = await quote(exec(), {calls, allowance: 0n});
    expect(ok.q!.providerData).toMatchObject({simulated: "approve+swap", simulatedOut: (OUT - 100n).toString()});
    const block = (rpcCalls(calls, "eth_simulateV1")[0]!.body as {params: [{blockStateCalls: [{calls: {from: string; to: string; data: string}[]}]; validation: boolean}]}).params[0];
    expect(block.validation).toBe(false);
    const [approve, swap] = block.blockStateCalls[0].calls;
    expect(block.blockStateCalls[0].calls).toHaveLength(2);
    // approve(the pinned router, exactly the input) on the input token.
    expect(approve).toMatchObject({from: ME, to: USDC, data: `0x095ea7b3${ROUTER.slice(2).toLowerCase().padStart(64, "0")}${(1_000_000_000n).toString(16).padStart(64, "0")}`});
    expect(swap).toMatchObject({from: ME, to: ROUTER, data: ok.q!.txRequest!.data});
    expect(await quote(exec(), {allowance: 0n, simulate: "revert-other"})).toMatchObject({q: null, code: "simulation-reverted", reason: "simulation_failed", why: expect.stringMatching(/TRANSFER_FROM_FAILED/)});
    expect(await quote(exec(), {allowance: 0n, simulate: "revert-min"})).toMatchObject({code: "simulation-minimum", reason: "price_check_failed"});
    // The swap "succeeded" without the router's one return value: not the pinned router's answer.
    expect(await quote(exec(), {allowance: 0n, simulate: "odd-shape"})).toMatchObject({q: null, code: "simulation-output", reason: "simulation_failed"});
  });

  it("dates the simulated block one second after the head, not a node's default twelve (oracle-priced pools run only on a fresh price)", async () => {
    const calls: NonNullable<Stub["calls"]> = [];
    const ok = await quote(exec(), {calls, allowance: 0n, headTime: 1_796_823_925});
    expect(ok.q!.providerData!.simulated).toBe("approve+swap");
    const block = (rpcCalls(calls, "eth_simulateV1")[0]!.body as {params: [{blockStateCalls: [{blockOverrides?: {time: string}}]}, string]}).params;
    expect(block[0].blockStateCalls[0].blockOverrides).toEqual({time: `0x${(1_796_823_926).toString(16)}`});
    expect(block[1]).toBe("latest");
    // A node that names no head time: the block is simulated as the node dates it.
    const bare: NonNullable<Stub["calls"]> = [];
    expect((await quote(exec(), {calls: bare, allowance: 0n, headTime: null})).q!.providerData!.simulated).toBe("approve+swap");
    expect((rpcCalls(bare, "eth_simulateV1")[0]!.body as {params: [{blockStateCalls: [Record<string, unknown>]}]}).params[0].blockStateCalls[0]).not.toHaveProperty("blockOverrides");
    // The head moved past the time just read: asked once more, then the early check is skipped (never a refusal).
    const moved: NonNullable<Stub["calls"]> = [];
    expect((await quote(exec(), {calls: moved, allowance: 0n, simulate: "head-moved-once"})).q!.providerData!.simulated).toBe("approve+swap");
    expect(rpcCalls(moved, "eth_simulateV1")).toHaveLength(2);
    const moving: NonNullable<Stub["calls"]> = [];
    expect((await quote(exec(), {calls: moving, allowance: 0n, simulate: "head-moves"})).q!.providerData!.simulated).toBe("none");
    expect(rpcCalls(moving, "eth_simulateV1")).toHaveLength(2);
  });

  it("resets a partial allowance first (USDT-style tokens), and uses a plain call when the allowance is already there", async () => {
    const calls: NonNullable<Stub["calls"]> = [];
    await quote(exec(), {calls, allowance: 5n});
    const sent = (rpcCalls(calls, "eth_simulateV1")[0]!.body as {params: [{blockStateCalls: [{calls: {data: string}[]}]}]}).params[0].blockStateCalls[0].calls;
    expect(sent).toHaveLength(3);
    expect(sent[0]!.data.slice(-64)).toBe("0".repeat(64));
    const plain: NonNullable<Stub["calls"]> = [];
    const ok = await quote(exec(), {calls: plain});
    expect(ok.q!.providerData!.simulated).toBe("swap");
    expect(rpcCalls(plain, "eth_simulateV1")).toHaveLength(0);
    expect(await quote(exec(), {ethCall: "revert-other"})).toMatchObject({code: "simulation-reverted"});
  });

  it("skips the early check (the pre-signing one still simulates) without the input, on an RPC that cannot simulate a block, or when the approval itself fails", async () => {
    for (const o of [{balance: 1n, allowance: 0n}, {allowance: 0n, simulate: "unsupported" as const}, {allowance: 0n, simulate: "approve-fails" as const}]) {
      const r = await quote(exec(), {...o, ethCall: "revert-other"});
      expect(r.q, JSON.stringify(o, (_, v) => (typeof v === "bigint" ? v.toString() : v))).not.toBeNull();
      expect(r.q!.providerData).toMatchObject({simulated: "none"});
      expect(r.q!.providerData!.simulatedOut).toBeUndefined();
      expect(r.q!.destAmount).toBe(OUT.toString());
    }
    // No RPC answers at all: refused, as for native input.
    expect(await quote(exec(), {ethCall: "down"})).toMatchObject({code: "rpc-unavailable", reason: "upstream_unavailable"});
  });

  it("binds the simulation to the signer the engine names, not to the recipient", async () => {
    const calls: NonNullable<Stub["calls"]> = [];
    const other = "0x5555555555555555555555555555555555555555";
    const {q} = await quote(exec({...NATIVE_IN, sender: other}), {calls, out: 3_000_000_000n});
    expect(q!.providerData!.sender).toBe(other);
    expect((rpcCalls(calls, "eth_call")[0]!.body as {params: [{from: string}]}).params[0].from).toBe(other);
    expect(decodeNordsternHeader(q!.txRequest!.data).recipient).toBe(ME);
  });
});

describe("readNordsternAnswer", () => {
  const want = {tokenIn: ZERO, tokenOut: USDC, amountIn: 10n ** 16n};
  it("refuses the recorded answer that carries an integrator fee (asked for the recording only; the module never asks)", () => {
    const f = apiFixture("fee-answer");
    expect(f.answer.body).toMatchObject({convenienceFee: 0.5, convenienceFeeRecipient: "0x000000000000000000000000000000000000dEaD"});
    let refusal: unknown;
    try { readNordsternAnswer(f.answer.body, want); } catch (e) { refusal = e; }
    expect(refusal).toBeInstanceOf(NordsternRefusal);
    expect(refusal).toMatchObject({code: "fee-field", reason: "policy_refused"});
    // Without the three fee fields the same answer reads.
    const {convenienceFee: _a, convenienceFeeAmount: _b, convenienceFeeRecipient: _c, ...plain} = f.answer.body!;
    expect(readNordsternAnswer(plain, want)).toMatchObject({toAmount: BigInt(plain.toAmount as string), sources: ["uniswap_v3"]});
  });
});

describe("nordsternProvider.preflightDeposit", () => {
  async function execQuote(p: Record<string, unknown> = {}, o: Stub = {}) {
    vi.stubGlobal("fetch", stub(o));
    const provider = nordsternProvider(ON);
    const q = (await provider.getQuote(params({dry: false, sender: ME, ...p}) as never))!;
    return {p: provider, q, tx: await provider.buildDeposit(q)};
  }
  const refusedWith = (code: string, reason: string) => (e: unknown) => e instanceof NordsternRefusal && e.code === code && refusalOf(e)?.reason === reason;

  it("passes the quoted transaction when the checks and the simulation hold, simulating from the sender without funding it", async () => {
    const {p, q, tx} = await execQuote();
    const calls: NonNullable<Stub["calls"]> = [];
    vi.stubGlobal("fetch", stub({calls}));
    await expect(p.preflightDeposit!(q, tx)).resolves.toBeUndefined();
    expect(tx).toMatchObject({to: ROUTER, approvalAddress: ROUTER, venueGas: "152829", chainId: 8453});
    expect(rpcCalls(calls, "eth_getCode")).toHaveLength(2);
    const sim = rpcCalls(calls, "eth_call")[0]!.body as {params: unknown[]};
    expect(sim.params).toHaveLength(2);
    expect(sim.params[0]).toMatchObject({from: ME, to: ROUTER, data: tx.data});
  });

  it("refuses another transaction than the quoted one", async () => {
    const {p, q, tx} = await execQuote();
    await expect(p.preflightDeposit!(q, {...tx, to: ATTACKER})).rejects.toSatisfy(refusedWith("tx-mismatch", "policy_refused"));
    await expect(p.preflightDeposit!(q, {...tx, value: "1"})).rejects.toSatisfy(refusedWith("tx-mismatch", "policy_refused"));
    await expect(p.preflightDeposit!(q, {...tx, data: `${tx.data}00`})).rejects.toSatisfy(refusedWith("tx-mismatch", "policy_refused"));
  });

  it("refuses a quote whose own transaction is not a swap through the pinned router with the quoted minimum and value", async () => {
    const {p, q, tx} = await execQuote();
    const forged = (over: Record<string, unknown>, quoteOver: Record<string, unknown> = {}) => {
      const txRequest = {...q.txRequest!, ...over};
      return p.preflightDeposit!({...q, ...quoteOver, txRequest}, {...tx, to: txRequest.to!, data: txRequest.data!, value: txRequest.value!});
    };
    await expect(forged({to: ATTACKER})).rejects.toSatisfy(refusedWith("router-mismatch", "vault_mismatch"));
    await expect(forged({data: `0xdeadbeef${tx.data!.slice(10)}`})).rejects.toSatisfy(refusedWith("selector", "policy_refused"));
    await expect(forged({}, {minDestAmount: (BigInt(q.minDestAmount) + 1n).toString()})).rejects.toSatisfy(refusedWith("minimum-mismatch", "price_check_failed"));
    await expect(forged({value: "1"})).rejects.toSatisfy(refusedWith("token-value", "price_check_failed"));
    const native = await execQuote(NATIVE_IN, {out: 3_000_000_000n});
    const txRequest = {...native.q.txRequest!, value: "5"};
    await expect(native.p.preflightDeposit!({...native.q, txRequest}, {...native.tx, value: "5"})).rejects.toSatisfy(refusedWith("native-value", "price_check_failed"));
  });

  it("reads the router's code and the executor's again, and refuses on either", async () => {
    const {p, q, tx} = await execQuote();
    vi.stubGlobal("fetch", stub({routerCodeAt: routerCode("C")}));
    await expect(p.preflightDeposit!(q, tx)).rejects.toSatisfy(refusedWith("router-code", "vault_mismatch"));
    vi.stubGlobal("fetch", stub({executorCodeAt: "0x"}));
    await expect(p.preflightDeposit!(q, tx)).rejects.toSatisfy(refusedWith("executor-code", "policy_refused"));
  });

  it("refuses when the simulation reverts (the price, the wallet's input, or anything else) and when no RPC answers — fail closed", async () => {
    const {p, q, tx} = await execQuote();
    vi.stubGlobal("fetch", stub({ethCall: "revert-min"}));
    await expect(p.preflightDeposit!(q, tx)).rejects.toSatisfy(refusedWith("simulation-minimum", "price_check_failed"));
    vi.stubGlobal("fetch", stub({ethCall: "revert-other"}));
    await expect(p.preflightDeposit!(q, tx)).rejects.toSatisfy(refusedWith("simulation-reverted", "simulation_failed"));
    // The router's own "Insufficient output" is the price even when an allowance read comes back short: the input was pulled.
    vi.stubGlobal("fetch", stub({ethCall: "revert-min", allowance: 0n}));
    await expect(p.preflightDeposit!(q, tx)).rejects.toSatisfy(refusedWith("simulation-minimum", "price_check_failed"));
    vi.stubGlobal("fetch", stub({ethCall: "revert-other", balance: 1n}));
    await expect(p.preflightDeposit!(q, tx)).rejects.toThrow(/the wallet's balance is below the amount \(1 < 1000000000\)\. Nothing was sent \[simulation-input\]/);
    vi.stubGlobal("fetch", stub({ethCall: "revert-other", allowance: 0n}));
    await expect(p.preflightDeposit!(q, tx)).rejects.toSatisfy(refusedWith("simulation-input", "simulation_failed"));
    vi.stubGlobal("fetch", stub({ethCall: "down"}));
    await expect(p.preflightDeposit!(q, tx)).rejects.toSatisfy(refusedWith("rpc-unavailable", "upstream_unavailable"));
    vi.stubGlobal("fetch", stub({paid: BigInt(q.minDestAmount) - 1n}));
    await expect(p.preflightDeposit!(q, tx)).rejects.toSatisfy(refusedWith("simulation-output", "price_check_failed"));
  });

  it("names the wallet's own shortfall when a node will not run a native swap the sender cannot fund", async () => {
    const {p, q, tx} = await execQuote(NATIVE_IN, {out: 3_000_000_000n});
    vi.stubGlobal("fetch", stub({ethCall: "no-funds", nativeBalance: 5n}));
    await expect(p.preflightDeposit!(q, tx)).rejects.toSatisfy(refusedWith("simulation-input", "simulation_failed"));
    vi.stubGlobal("fetch", stub({ethCall: "no-funds"}));
    await expect(p.preflightDeposit!(q, tx)).rejects.toSatisfy(refusedWith("rpc-unavailable", "upstream_unavailable"));
  });

  it("refuses a dry quote", async () => {
    vi.stubGlobal("fetch", stub());
    const p = nordsternProvider(ON);
    const q = (await p.getQuote(params() as never))!;
    await expect(p.buildDeposit(q)).rejects.toSatisfy(refusedWith("quote-not-executable", "policy_refused"));
    await expect(p.preflightDeposit!(q, {chain: "", to: ROUTER, value: "0", data: "0x"})).rejects.toSatisfy(refusedWith("quote-not-executable", "policy_refused"));
  });
});

describe("nordsternProvider routing surface", () => {
  const p = nordsternProvider({enabled: true});
  it("same-chain only, on pinned chains, never native ↔ wrapped, own gas estimate, no standing-allowance restriction", () => {
    expect(p.name).toBe("nordstern");
    expect(p.supportsSameChain).toBe(true);
    expect(p.ownGasEstimate).toBe(true);
    expect(p.exactAllowanceOnly!("eip155:8453")).toBe(false);
    expect(p.exactAllowanceOnly!("eip155:324")).toBe(true);
    expect(p.supportsRoute({chain: "eip155:8453", token: "USDC"}, {chain: "eip155:8453", token: WETH})).toBe(true);
    expect(p.supportsRoute({chain: "eip155:8453", token: "ETH"}, {chain: "eip155:8453", token: USDC})).toBe(true);
    expect(p.supportsRoute({chain: "eip155:8453", token: "ETH"}, {chain: "eip155:8453", token: WETH})).toBe(false);
    expect(p.supportsRoute({chain: "eip155:8453", token: "WETH"}, {chain: "eip155:8453", token: ZERO})).toBe(false);
    expect(p.supportsRoute({chain: "eip155:8453", token: "USDC"}, {chain: "eip155:1", token: WETH})).toBe(false);
    expect(p.supportsRoute({chain: "eip155:324", token: "USDC"}, {chain: "eip155:324", token: WETH})).toBe(false);
    expect(p.supportsRoute({chain: "eip155:42220", token: "USDC"}, {chain: "eip155:42220", token: ZERO})).toBe(false);
    expect(p.supportsRoute({chain: "eip155:42220", token: "USDC"}, {chain: "eip155:42220", token: "0x471EcE3750Da237f93B8E339c536989b8978a438"})).toBe(true);
    expect(p.supportsChain!("eip155:747474")).toBe(true);
    expect(p.supportsChain!("eip155:196")).toBe(false);
    expect(p.supportsChainPair!("eip155:8453", "eip155:10")).toBe(false);
    expect(nordsternProvider({enabled: true, enabledChains: [1]}).supportsChain!("eip155:8453")).toBe(false);
  });

  it("tracks a swap by its receipt: completed only with the router's AggregatedTrade event", async () => {
    const receipt = (over: Record<string, unknown> = {}) => ({status: "0x1", logs: [{address: USDC, topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"]}, {address: ROUTER.toLowerCase(), topics: [NORDSTERN_TRADE_TOPIC.toUpperCase().replace("0X", "0x")]}], ...over});
    const track = async (r: unknown, ref: Record<string, unknown> = {}) => {
      vi.stubGlobal("fetch", stub({receipt: r}));
      return nordsternProvider(ON).trackIntent({intentId: "nordstern:8453:00000000000000aa", sourceTxHash: "0xabc", ...ref} as never);
    };
    expect(await track(receipt())).toEqual({state: "completed", destTxHash: "0xabc"});
    expect(await track(receipt({status: "0x0"}))).toEqual({state: "failed"});
    // A successful transaction that was not a swap through the router (the fallback took it, or another contract's event).
    expect(await track(receipt({logs: []}))).toEqual({state: "failed"});
    expect(await track(receipt({logs: [{address: ATTACKER, topics: [NORDSTERN_TRADE_TOPIC]}]}))).toEqual({state: "failed"});
    expect(await track(undefined)).toEqual({state: "pending"});
    expect(await track(receipt(), {sourceTxHash: null})).toEqual({state: "pending"});
    expect(await track(receipt(), {intentId: "nordstern:324:00000000000000aa"})).toEqual({state: "pending"});
    expect(await track(receipt(), {intentId: "kyberswap:8453"})).toEqual({state: "pending"});
    vi.stubGlobal("fetch", stub({ethCall: "down"}));
    expect(await nordsternProvider(ON).trackIntent({intentId: "nordstern:8453:00000000000000aa", sourceTxHash: "0xabc"} as never)).toEqual({state: "pending"});
  });
});

describe("NordsternSwap2Protocol", () => {
  it("lists a chain only when it is pinned, enabled and has an RPC", async () => {
    const chains = async (config: Record<string, unknown>) => ((await new NordsternSwap2Protocol(undefined, {fromChain: "eip155:8453", ...config} as never).getSupportedChains()) as {chainId?: unknown; caip2?: string}[]).length;
    expect(await chains({enabled: true, rpcUrls: RPC})).toBe(Object.keys(NORDSTERN_CHAINS).length);
    expect(await chains({enabled: true, rpcUrls: {8453: ["https://rpc.test/8453"]}})).toBe(1);
    expect(await chains({enabled: true, rpcUrls: RPC, enabledChains: [1, 8453, 324]})).toBe(2);
    expect(await chains({rpcUrls: RPC})).toBe(0);
  });
});
