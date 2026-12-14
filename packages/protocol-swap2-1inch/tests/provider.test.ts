import {afterEach, describe, expect, it, vi} from "vitest";
import {decodeFunctionData, toFunctionSelector, type Hex} from "viem";
import {describeProtocolBehaviour, describeProtocolModule} from "@anywalletkit/conformance";
import type {Swap2RefusalInfo} from "@anywalletkit/protocol-swap2-core/errors";
import {refusalOf} from "@anywalletkit/protocol-swap2-core/errors";
import {oneInchProvider} from "../src/provider.js";
import {OneInchSwap2Protocol} from "../src/protocol.js";
import {ONEINCH_NATIVE, ONEINCH_ROUTER_ABI, ONEINCH_ROUTER_ARC, ONEINCH_ROUTER_HYPEREVM, ONEINCH_ROUTER_V6} from "../src/router.js";
import {ATTACKER, KEY, ME, RPC, USDC, WETH, ZERO, minimumAt, params, stub, type Stub} from "./helpers.js";

afterEach(() => vi.unstubAllGlobals());

const OUT = 400_000_000_000_000_000n;
const CONFIG = {apiKey: KEY, rpcUrls: RPC};
async function quote(p: Record<string, unknown>, o: Stub = {}, config: Record<string, unknown> = CONFIG) {
  vi.stubGlobal("fetch", stub(o));
  const refusals: {why: string; info?: Swap2RefusalInfo}[] = [];
  const q = await oneInchProvider(config).getQuote({...params(p), onRefusal: (why: string, info?: Swap2RefusalInfo) => refusals.push({why, ...(info ? {info} : {})})} as never);
  return {q, refusals, why: refusals.map((r) => r.why).join("; "), reason: refusals[0]?.info?.reason};
}
const exec = (over: Record<string, unknown> = {}) => ({dry: false, sender: ME, ...over});

describe("oneInchProvider.getQuote — dry", () => {
  it("asks /swap and /quote: bearer key, no redirects, no partner fee, PMMs excluded, the user's slippage in percent", async () => {
    const calls: NonNullable<Stub["calls"]> = [];
    const {q} = await quote({}, {calls});
    expect(calls.map((c) => new URL(c.url).pathname).sort()).toEqual(["/swap/v6.1/8453/quote", "/swap/v6.1/8453/swap"]);
    const quoteUrl = new URL(calls.find((c) => c.url.includes("/quote?"))!.url);
    expect(Object.fromEntries(quoteUrl.searchParams)).toEqual({src: USDC, dst: WETH, amount: "1000000000", excludePMMs: "true"});
    calls.splice(calls.findIndex((c) => c.url.includes("/quote?")), 1);
    const url = new URL(calls[0]!.url);
    expect(url.origin + url.pathname).toBe("https://api.1inch.com/swap/v6.1/8453/swap");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({src: USDC, dst: WETH, amount: "1000000000", from: ME, origin: ME, receiver: ME, slippage: "0.5", disableEstimate: "true", allowPartialFill: "false", excludePMMs: "true"});
    for (const k of ["fee", "referrer", "permit", "usePermit2", "minReturn"]) expect(url.searchParams.has(k)).toBe(false);
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0]!.redirect).toBe("error");
    expect(q).toMatchObject({provider: "oneinch", intentId: expect.stringMatching(/^oneinch:8453:[0-9a-f]{16}$/), sourceAmount: "1000000000", destAmount: OUT.toString(), minDestAmount: minimumAt(OUT, 50).toString(), feeUsd: 0, gasEstimate: "210000"});
    expect(q!.txRequest).toBeUndefined();
    expect(q!.providerData?.approvalAddress).toBe(ONEINCH_ROUTER_V6);
  });

  it("asks for the native coin by 1inch's sentinel", async () => {
    const calls: NonNullable<Stub["calls"]> = [];
    await quote({sourceToken: "ETH", destToken: USDC, amountIn: "1000000000000000000"}, {calls, out: 3_000_000_000n});
    expect(new URL(calls[0]!.url).searchParams.get("src")).toBe(ONEINCH_NATIVE);
  });

  it("refuses a route the API encodes through clipperSwap before it is shown", async () => {
    const r = await quote({}, {data: () => `${toFunctionSelector("clipperSwap(address,uint256,address,uint256,uint256,uint256,bytes32,bytes32)")}${"00".repeat(256)}` as Hex});
    expect(r.q).toBeNull();
    expect(r.why).toMatch(/clipperSwap/);
    expect(r.reason).toBe("policy_refused");
  });

  it("reuses a dry answer for the same request within a few seconds", async () => {
    const calls: NonNullable<Stub["calls"]> = [];
    vi.stubGlobal("fetch", stub({calls}));
    const p = oneInchProvider(CONFIG);
    await p.getQuote(params() as never);
    await p.getQuote(params() as never);
    await p.getQuote(params({amountIn: "2000000000"}) as never);
    // The second amount reuses the pair's fee percent: /swap only.
    expect(calls.map((c) => new URL(c.url).pathname.split("/").pop())).toEqual(["swap", "quote", "swap"]);
    const second = calls.length;
    // An execution quote reads the fee afresh.
    await p.getQuote(params({amountIn: "2000000000", dry: false}) as never);
    expect(calls.slice(second).map((c) => new URL(c.url).pathname.split("/").pop()).filter((x) => x === "swap" || x === "quote").sort()).toEqual(["quote", "swap"]);
  });

  it("asks nothing for the same token in and out, a cross-chain request, an unserved chain or without a key", async () => {
    const calls: NonNullable<Stub["calls"]> = [];
    expect((await quote({destToken: USDC}, {calls})).why).toMatch(/same token/);
    expect((await quote({destChain: "eip155:1"}, {calls})).reason).toBe("unsupported_pair");
    expect((await quote({sourceChain: "eip155:324", destChain: "eip155:324"}, {calls})).reason).toBe("unsupported_pair");
    expect((await quote({}, {calls}, {...CONFIG, enabledChains: [1]})).reason).toBe("unsupported_pair");
    expect((await quote({}, {calls}, {rpcUrls: RPC})).why).toMatch(/no API key/);
    expect((await quote({}, {calls}, {apiKey: "has space", rpcUrls: RPC})).why).toMatch(/no API key/);
    expect(calls).toHaveLength(0);
  });

  it("is disabled without a key, and never routes across chains or native ↔ wrapped", () => {
    expect(oneInchProvider({}).enabled()).toBe(false);
    expect(oneInchProvider({apiKey: () => KEY}).enabled()).toBe(true);
    const p = oneInchProvider(CONFIG);
    expect(p.supportsRoute({chain: "eip155:8453", token: "USDC"}, {chain: "eip155:8453", token: WETH})).toBe(true);
    expect(p.supportsRoute({chain: "eip155:8453", token: "WETH"}, {chain: "eip155:8453", token: ZERO})).toBe(false);
    expect(p.supportsRoute({chain: "eip155:8453", token: "USDC"}, {chain: "eip155:1", token: WETH})).toBe(false);
    expect(p.supportsRoute({chain: "eip155:324", token: "USDC"}, {chain: "eip155:324", token: WETH})).toBe(false);
    expect(p.supportsChain!("eip155:4663")).toBe(true);
    for (const id of [42161, 10, 100, 59144, 43114, 146, 130, 143, 999, 5042]) expect(p.supportsChain!(`eip155:${id}`)).toBe(true);
    // Native ↔ wrapped is the Wrap provider's on the new chains too (WXDAI on Gnosis).
    expect(p.supportsRoute({chain: "eip155:100", token: ZERO}, {chain: "eip155:100", token: "0xe91D153E0b41518A2Ce8Dd3D7944Fa863463a97d"})).toBe(false);
    expect(p.supportsRoute({chain: "eip155:100", token: "USDC"}, {chain: "eip155:100", token: ZERO})).toBe(true);
  });

  it("HyperEVM and Arc: quotes through the chain's own router only", async () => {
    for (const [id, router, usdc, out] of [
      [999, ONEINCH_ROUTER_HYPEREVM, "0xb88339CB7199b77E23DB6E890353E22632Ba630f", "0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb"],
      [5042, ONEINCH_ROUTER_ARC, "0x3600000000000000000000000000000000000000", "0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1"],
    ] as const) {
      const chain = `eip155:${id}`, config = {apiKey: KEY, rpcUrls: {[id]: ["https://rpc.test"]}};
      const leg = {sourceChain: chain, destChain: chain, sourceToken: "USDC", destToken: out};
      const through = (to: string) => ({tamperBody: (b: Record<string, unknown>) => ({...b, tx: {...(b.tx as object), to}})});
      const dry = await quote(leg, through(router), config);
      expect(dry.q).toMatchObject({provider: "oneinch", sourceAmount: "1000000000"});
      const wet = await quote({...leg, ...exec()}, through(router), config);
      expect(wet.q?.txRequest).toMatchObject({to: router, approvalAddress: router});
      expect(wet.q?.providerData).toMatchObject({inputToken: usdc});
      // The canonical address is not this chain's router (it has no code there).
      expect((await quote(leg, through(ONEINCH_ROUTER_V6), config)).reason).toBe("vault_mismatch");
    }
  });

  it("Arc: no native coin in the catalog, so a request that names it is refused before any API call", async () => {
    const calls: NonNullable<Stub["calls"]> = [];
    const arc = {sourceChain: "eip155:5042", destChain: "eip155:5042"}, config = {apiKey: KEY, rpcUrls: {5042: ["https://rpc.test"]}};
    const toNative = await quote({...arc, sourceToken: "USDC", destToken: ZERO}, {calls}, config);
    expect(toNative).toMatchObject({reason: "unsupported_pair", why: expect.stringMatching(/native coin on Arc is not a catalog asset here; swap its ERC-20/)});
    expect((await quote({...arc, sourceToken: "USDC", destToken: ONEINCH_NATIVE}, {calls}, config)).why).toMatch(/native coin on Arc/);
    const fromNative = await quote({...arc, sourceToken: ZERO, destToken: "0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1"}, {calls}, config);
    expect(fromNative).toMatchObject({reason: "unsupported_pair", why: expect.stringMatching(/unknown source token/)});
    expect(calls).toHaveLength(0);
    const p = oneInchProvider(config);
    // The catalog's USDC on Arc is the ERC-20 face of the gas coin: an ordinary token to this module.
    expect(p.supportsRoute({chain: "eip155:5042", token: "USDC"}, {chain: "eip155:5042", token: "0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1"})).toBe(true);
  });

  it("classifies API failures", async () => {
    expect((await quote({}, {error: {status: 429}})).reason).toBe("rate_limited");
    expect((await quote({}, {error: {status: 401}})).why).toMatch(/key rejected/);
    expect((await quote({}, {error: {status: 400, description: "insufficient liquidity"}})).reason).toBe("insufficient_liquidity");
    expect((await quote({}, {error: {status: 500}})).reason).toBe("upstream_unavailable");
    expect((await quote({}, {redirected: true})).why).toMatch(/redirect/);
    expect((await quote({}, {tamperBody: (b) => ({...b, tx: undefined})})).why).toMatch(/malformed/);
    expect((await quote({}, {tamperBody: (b) => ({...b, dstAmount: "0"})})).reason).toBe("no_route");
  });

  it("refuses a hostile API: another receiver, another router, another sender, a lower minimum, flags", async () => {
    expect((await quote({}, {tamper: (a) => ({...a, dstReceiver: ATTACKER})})).reason).toBe("recipient_mismatch");
    expect((await quote({}, {tamperBody: (b) => ({...b, tx: {...(b.tx as object), to: ATTACKER}})})).reason).toBe("vault_mismatch");
    expect((await quote({}, {tamperBody: (b) => ({...b, tx: {...(b.tx as object), from: ATTACKER}})})).why).toMatch(/another sender/);
    expect((await quote({}, {tamper: (a) => ({...a, minReturnAmount: a.minReturnAmount / 2n})})).reason).toBe("price_check_failed");
    expect((await quote({}, {tamper: (a) => ({...a, flags: 1n})})).why).toMatch(/partial fill/);
    expect((await quote({}, {tamper: (a) => ({...a, minReturnAmount: OUT + 1n})})).why).toMatch(/above the quoted output/);
  });

  it("accepts calldata with the API's 8-byte tag, its old 4-byte one or none, and no other tail", async () => {
    expect((await quote({})).q).not.toBeNull();
    expect((await quote({}, {tag: "c6d1a0e9"})).q).not.toBeNull();
    expect((await quote({}, {tag: ""})).q).not.toBeNull();
    for (const tag of ["c6", "c6d1a0e900", "3f45db47798ae8bc00", `3f45db47798ae8bc${"00".repeat(4)}`, "00".repeat(32)]) expect((await quote({}, {tag})).why).toMatch(/canonical/);
  });

  it("itemizes 1inch's fee from /quote: protocol, in the input token, already out of the output", async () => {
    const {q} = await quote({});
    expect(q!.fees).toEqual([{type: "protocol", amount: "3000000", token: USDC, included: true, description: expect.stringMatching(/1inch fee \(0\.30%/)}]);
    expect(q!.feeUsd).toBe(0);
    expect(q!.providerData?.feePercent).toBe("0.30");
    const native = await quote({sourceToken: "ETH", destToken: USDC, amountIn: "1000000000000000000"}, {out: 3_000_000_000n});
    expect(native.q!.fees).toEqual([expect.objectContaining({token: "native", amount: "3000000000000000"})]);
    expect((await quote({}, {fee: {amount: "0", percent: "0"}})).q!.fees).toEqual([]);
  });

  it("refuses a quote whose fee cannot be read, never showing it as free", async () => {
    expect((await quote({}, {fee: null})).why).toMatch(/does not say what 1inch charges/);
    expect((await quote({}, {fee: {token: WETH.toLowerCase()}})).why).toMatch(/another token/);
    expect((await quote({}, {fee: {amount: "1"}})).why).toMatch(/does not match/);
    expect((await quote({}, {fee: {percent: "5", amount: "50000000"}})).why).toMatch(/above 3%/);
    expect((await quote({}, {fee: {percent: "abc"}})).why).toMatch(/percent cannot be read/);
    expect((await quote({}, {quoteError: 429})).reason).toBe("rate_limited");
  });

  it("holds the minimum to the caller's floor", async () => {
    expect((await quote({minAmountOut: OUT.toString()})).reason).toBe("price_check_failed");
  });
});

describe("oneInchProvider.getQuote — execution", () => {
  it("simulates approval + swap in one block before asking for an approval", async () => {
    const calls: NonNullable<Stub["calls"]> = [];
    const {q} = await quote(exec(), {calls, allowance: 0n});
    expect(q).toMatchObject({txRequest: {to: ONEINCH_ROUTER_V6, value: "0", chainId: 8453, approvalAddress: ONEINCH_ROUTER_V6}, providerData: {simulated: "approve+swap", sender: ME}});
    expect(calls.some((c) => c.body?.method === "eth_simulateV1")).toBe(true);
    const call = decodeFunctionData({abi: ONEINCH_ROUTER_ABI, data: q!.txRequest!.data as Hex});
    expect((call.args[1] as {dstReceiver: string}).dstReceiver).toBe(ME);
  });

  it("runs the plain call when the allowance is already there", async () => {
    expect((await quote(exec())).q?.providerData?.simulated).toBe("swap");
  });

  it("refuses a route that reverts before any approval, by reason", async () => {
    expect((await quote(exec(), {allowance: 0n, simulate: "revert-min"})).reason).toBe("price_check_failed");
    expect((await quote(exec(), {allowance: 0n, simulate: "revert-other"})).reason).toBe("simulation_failed");
    expect((await quote(exec(), {ethCall: "revert-min"})).reason).toBe("price_check_failed");
  });

  it("skips the early check when the RPC cannot simulate a block (preflight still runs)", async () => {
    expect((await quote(exec(), {allowance: 0n, simulate: "unsupported"})).q?.providerData?.simulated).toBe("none");
  });

  it("simulates a native input with a balance override", async () => {
    const calls: NonNullable<Stub["calls"]> = [];
    const {q} = await quote(exec({sourceToken: "ETH", destToken: USDC, amountIn: "1000000000000000000"}), {calls, out: 3_000_000_000n});
    expect(q?.txRequest?.value).toBe("1000000000000000000");
    expect(q?.txRequest?.approvalAddress).toBeUndefined();
    const sim = calls.find((c) => c.body?.method === "eth_call");
    expect((sim!.body!.params as unknown[])[2]).toHaveProperty(ME);
  });

  it("needs an RPC to execute", async () => {
    expect((await quote(exec(), {}, {apiKey: KEY})).why).toMatch(/no RPC configured/);
  });
});

describe("preflightDeposit / buildDeposit / trackIntent", () => {
  async function executionQuote(o: Stub = {}) {
    vi.stubGlobal("fetch", stub(o));
    const p = oneInchProvider(CONFIG);
    const q = (await p.getQuote(params(exec()) as never))!;
    return {p, q, tx: await p.buildDeposit(q)};
  }

  it("simulates the exact quoted transaction and refuses any other", async () => {
    const {p, q, tx} = await executionQuote();
    await expect(p.preflightDeposit!(q, tx)).resolves.toBeUndefined();
    await expect(p.preflightDeposit!(q, {...tx, data: `${tx.data}00`})).rejects.toThrow(/not the quoted swap/);
    await expect(p.preflightDeposit!(q, {...tx, to: ATTACKER})).rejects.toThrow(/not the quoted swap/);
  });

  it("names the price when the router's minimum check reverts", async () => {
    const {p, q, tx} = await executionQuote();
    vi.stubGlobal("fetch", stub({ethCall: "revert-min"}));
    const e = await p.preflightDeposit!(q, tx).catch((x: unknown) => x);
    expect(refusalOf(e)?.reason).toBe("price_check_failed");
  });

  it("refuses when no RPC answers", async () => {
    const {p, q, tx} = await executionQuote();
    vi.stubGlobal("fetch", stub({ethCall: "down"}));
    await expect(p.preflightDeposit!(q, tx)).rejects.toThrow(/no RPC answered/);
  });

  it("never builds a dry quote", async () => {
    vi.stubGlobal("fetch", stub());
    const p = oneInchProvider(CONFIG);
    const dry = (await p.getQuote(params() as never))!;
    await expect(p.buildDeposit(dry)).rejects.toThrow(/not an execution quote/);
  });

  it("tracks a swap by its receipt", async () => {
    vi.stubGlobal("fetch", stub());
    const t = oneInchProvider(CONFIG);
    expect(await t.trackIntent({intentId: "oneinch:8453", sourceTxHash: "0xabc"} as never)).toEqual({state: "completed", destTxHash: "0xabc"});
    expect(await t.trackIntent({intentId: "oneinch:8453"} as never)).toEqual({state: "pending"});
  });
});

describe("configuration", () => {
  it("refuses a key under React Native, and a non-https API origin", () => {
    vi.stubGlobal("HermesInternal", {});
    expect(() => oneInchProvider({apiKey: KEY})).toThrow(/belongs on a server/);
    expect(() => oneInchProvider({})).not.toThrow();
    vi.unstubAllGlobals();
    expect(() => oneInchProvider({apiKey: KEY, baseUrl: "http://api.example.com"})).toThrow(/https/);
    expect(() => oneInchProvider({apiKey: KEY, baseUrl: "http://localhost:8080"})).not.toThrow();
  });
});

describe("the engine's fee caps over 1inch's itemized fee", () => {
  const options = {fromToken: "USDC", toToken: WETH, toChain: 8453, recipient: ME, fromTokenAmount: 1_000_000_000n};
  const account = {getAddress: async () => ME, chain: "eip155:8453"} as never;
  it("passes under maxProtocolFeeBps and refuses over it (0.30 % = 30 bps)", async () => {
    vi.stubGlobal("fetch", stub());
    await expect(new OneInchSwap2Protocol(account, {fromChain: "eip155:8453", skipAccountChainCheck: true, ...CONFIG, maxProtocolFeeBps: 50}).quoteSwap2(options)).resolves.toMatchObject({fromTokenAmount: 1_000_000_000n});
    await expect(new OneInchSwap2Protocol(account, {fromChain: "eip155:8453", skipAccountChainCheck: true, ...CONFIG, maxProtocolFeeBps: 20}).quoteSwap2(options)).rejects.toThrow(/protocol fee exceeds configured cap/);
  });
});

describeProtocolModule("protocol-swap2-1inch", {
  type: "swap2",
  Protocol: OneInchSwap2Protocol,
  config: {fromChain: "eip155:8453", skipAccountChainCheck: true, ...CONFIG},
  samples: {getSupportedChains: []}, mustResolve: ["getSupportedChains"],
});

const oneInchReceiver = (source: {kind: string; data?: string}): string[] => {
  const c = decodeFunctionData({abi: ONEINCH_ROUTER_ABI, data: source.data as Hex});
  return [String((c.args[1] as {dstReceiver: string}).dstReceiver)];
};
describeProtocolBehaviour("protocol-swap2-1inch", {
  type: "swap2",
  Protocol: OneInchSwap2Protocol,
  config: {fromChain: "eip155:8453", ...CONFIG},
  fixtures: [
    {name: "USDC → WETH (exact approve to the router, then swap)", options: {fromToken: "USDC", toToken: WETH, toChain: 8453, recipient: ME, fromTokenAmount: 1_000_000_000n, minAmountOut: 390_000_000_000_000_000n}, fetch: stub(), account: {address: ME, chain: "eip155:8453"}, own: [ME], spender: ONEINCH_ROUTER_V6, sourceToken: USDC, decode: oneInchReceiver},
    {name: "ETH → USDC (native value, no approval)", options: {fromToken: "ETH", toToken: USDC, toChain: 8453, recipient: ME, fromTokenAmount: 10n ** 18n, minAmountOut: 2_900_000_000n}, fetch: stub({out: 3_000_000_000n}), account: {address: ME, chain: "eip155:8453"}, own: [ME], callTargets: [ONEINCH_ROUTER_V6], decode: oneInchReceiver},
  ],
});
