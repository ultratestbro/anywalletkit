// The pinned chains and everything that lists them, Avalanche and Arc through the provider, the app-side checks and the
// engine, and Arc's native coin (USDC in 18 decimals), which is never an order's output.
import {readFileSync} from "node:fs";
import {afterEach, describe, expect, it, vi} from "vitest";
import {keccak256, stringToHex} from "viem";
import {privateKeyToAccount} from "viem/accounts";
import {PERMIT2_ADDRESS, readPermit2WitnessOrder} from "@anywalletkit/protocol-swap2-core";
import {refusalOf} from "@anywalletkit/protocol-swap2-core/errors";
import {remoteProvider} from "@anywalletkit/protocol-swap2-core/remote";
import {createSwap2Handler} from "@anywalletkit/protocol-swap2-core/server";
import {SingleProviderSwap2} from "@anywalletkit/protocol-swap2-core/swap2/single";
import type {Quote, QuoteParams} from "@anywalletkit/protocol-swap2-core/types";
import {checkUniswapXOrder, encodeUniswapXOrder, uniswapXNativeOutputRefused, uniswapXTypedData, type UniswapXOrder} from "../src/orders.js";
import {
  UNISWAPX_COSIGNERS, UNISWAPX_NO_NATIVE_OUTPUT, UNISWAPX_REACTORS, uniswapXCancelTargets, uniswapXIntentId, uniswapXKnownSpenders, uniswapXOrderHash,
  uniswapXPermit2OrderSpenders, uniswapXPins, uniswapXProvider, uniswapXVerifyBuild, uniswapXVerifyPermit2Order,
} from "../src/provider.js";
import {UniswapXSwap2Protocol} from "../src/protocol.js";

const signer = privateKeyToAccount(keccak256(stringToHex("protocol-swap2-uniswapx chains account")));
const ME = signer.address;
const ZERO = "0x0000000000000000000000000000000000000000";
const EEEE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const AVALANCHE = 43114;
const ARC = 5042;
// The catalog's tokens (`@anywalletkit/swap2-assets`): USDC on both chains (on Arc the ERC-20 view of the gas coin),
// USDT on Avalanche, EURC on Arc.
const USDC = {[AVALANCHE]: "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E", [ARC]: "0x3600000000000000000000000000000000000000"} as const;
const AVALANCHE_USDT = "0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7";
const ARC_EURC = "0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1";
const AMOUNT = 1_000_000_000n;
const START = 990_000_000n;
const MIN = 985_000_000n;

type V3 = Extract<UniswapXOrder, {type: "Dutch_V3"}>;
let nonce = 5000n;
/** A Dutch V3 order as the API builds it for `chainId`: the chain's reactor and cosigner, one output to the swapper. */
function order(chainId: number, tokenIn: string, tokenOut: string, over: (o: V3) => void = () => {}): V3 {
  const curve = {relativeBlocks: 0n, relativeAmounts: []};
  const o: V3 = {
    type: "Dutch_V3",
    info: {reactor: UNISWAPX_REACTORS[chainId]!.Dutch_V3!, swapper: ME, nonce: nonce++, deadline: BigInt(Math.floor(Date.now() / 1000) + 120), additionalValidationContract: ZERO, additionalValidationData: "0x"},
    cosigner: UNISWAPX_COSIGNERS[chainId]!, startingBaseFee: 0n,
    input: {token: tokenIn, startAmount: AMOUNT, curve, maxAmount: AMOUNT, adjustmentPerGweiBaseFee: 0n},
    outputs: [{token: tokenOut, startAmount: START, curve, recipient: ME, minAmount: MIN, adjustmentPerGweiBaseFee: 0n}],
    cosignerData: {decayStartBlock: 0n, exclusiveFiller: ZERO, exclusivityOverrideBps: 0n, inputAmount: 0n, outputAmounts: [0n]},
    cosignature: "0x",
  };
  over(o);
  return o;
}

/** The Trading API: an order for the pair and chain each /quote names. */
function tradingApi(over: (o: V3) => void = () => {}) {
  const calls: string[] = [];
  const bodies: {tokenInChainId: number; tokenIn: string; tokenOut: string}[] = [];
  const quoted: V3[] = [];
  const fetchImpl = (async (url: string, init?: {method?: string; body?: string}) => {
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {status});
    calls.push(`${init?.method ?? "GET"} ${url.replace(/^https:\/\/[^/]+\/v1/, "").replace(/=0x.*/, "=")}`);
    if (url.endsWith("/quote")) {
      const b = JSON.parse(init!.body!) as {tokenInChainId: number; tokenIn: string; tokenOut: string};
      bodies.push(b);
      const x = order(b.tokenInChainId, b.tokenIn, b.tokenOut, over);
      quoted.push(x);
      return json({routing: "DUTCH_V3", quote: {encodedOrder: encodeUniswapXOrder(x), orderId: uniswapXOrderHash(x, b.tokenInChainId)}});
    }
    if (url.endsWith("/order")) return json({orderStatus: "open"}, 201);
    if (url.includes("/orders?orderId=")) return json({orders: []});
    return json({}, 404);
  }) as unknown as typeof fetch;
  return {calls, bodies, quoted, fetchImpl};
}

const params = (chainId: number, destToken: string, over: Partial<QuoteParams> = {}): QuoteParams => ({
  sourceChain: `eip155:${chainId}`, destChain: `eip155:${chainId}`, sourceToken: "USDC", destToken, amountIn: AMOUNT.toString(),
  destAddress: ME, sender: ME, slippageBps: 100, dry: false, ...over,
} as QuoteParams);

/** The app's engine on `chainId`, over a stub of a backend that runs the provider with the key. */
function app(chainId: number) {
  const handle = createSwap2Handler({providers: [uniswapXProvider({apiKey: "k"})], sealSecret: "s".repeat(32), guard: () => {}});
  const fetchImpl = (async (url: string, init: {body: string}) => {
    const res = await handle(url.split("/").pop()!, JSON.parse(init.body), "user-1");
    return new Response(JSON.stringify(res.body), {status: res.status, headers: {"content-type": "application/json"}});
  }) as unknown as typeof fetch;
  const stub = remoteProvider({name: "uniswapx", baseUrl: "https://api.example.test/swap2", fetchImpl, supportsSameChain: true, ...uniswapXPins});
  class App extends SingleProviderSwap2 {
    protected readonly provider = stub;
    protected override chainSupported(): boolean { return true; }
  }
  const sent: {to: string; data?: string}[] = [];
  const signed: {domain: {chainId: number}; message: {spender: string; permitted: {token: string; amount: string}}}[] = [];
  const account = {
    getAddress: async () => ME, getChainId: async () => chainId, getBalance: async () => 10n ** 30n, getAllowance: async () => 0n,
    quoteSendTransaction: async () => ({fee: 1n}),
    sendTransaction: async (tx: {to: string; data?: string}) => { sent.push(tx); return {hash: `0x${String(sent.length).padStart(64, "0")}`}; },
    waitForTransaction: async () => {},
    signTypedData: async (td: never) => { signed.push(td); return signer.signTypedData(td); },
  };
  const p = new App(account as never, {fromChain: `eip155:${chainId}`});
  const swap = (toToken: string) => p.swap2({fromToken: "USDC", toToken, toChain: chainId, recipient: ME, fromTokenAmount: AMOUNT, minAmountOut: MIN, slippage: 0.01});
  return {sent, signed, swap};
}
const approve = (amount: bigint) => `0x095ea7b3${PERMIT2_ADDRESS.slice(2).toLowerCase().padStart(64, "0")}${amount.toString(16).padStart(64, "0")}`;
afterEach(() => vi.unstubAllGlobals());

describe("the pinned chains", () => {
  const pinned = Object.keys(UNISWAPX_REACTORS).map(Number).sort((a, b) => a - b);
  const file = (name: string) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), "utf8"));

  it("are the seven chains, each with a cosigner, and module.json lists exactly them", () => {
    expect(pinned).toEqual([1, 56, 4663, 5042, 8453, 42161, 43114]);
    expect(Object.keys(UNISWAPX_COSIGNERS).map(Number).sort((a, b) => a - b)).toEqual(pinned);
    expect((file("module.json").chains as string[]).map((c) => Number(c.replace("eip155:", ""))).sort((a, b) => a - b)).toEqual(pinned);
  });

  it("watch.json follows every pinned reactor and Permit2 on every pinned chain, and nothing else on chain", () => {
    const sources = (file("watch.json").sources as {type: string; chainId?: number; address?: string}[]).filter((s) => s.type === "evm-code");
    const watched = sources.map((s) => `${s.chainId}:${s.address!.toLowerCase()}`).sort();
    const want = pinned.flatMap((id) => [...Object.values(UNISWAPX_REACTORS[id]!), PERMIT2_ADDRESS].map((a) => `${id}:${a!.toLowerCase()}`)).sort();
    expect(watched).toEqual(want);
  });

  it("Avalanche and Arc: the Dutch V3 reactors of the SDK's map, Uniswap Labs' cosigner, Permit2 the only allowance and cancel target", () => {
    expect(UNISWAPX_REACTORS[AVALANCHE]).toEqual({Dutch_V3: "0x00000000862cCF095823fc7576Fa6C7e6b7385ef"});
    expect(UNISWAPX_REACTORS[ARC]).toEqual({Dutch_V3: "0x0000000015134054eA82AE0bb9fda66b36402C36"});
    for (const id of [AVALANCHE, ARC]) {
      const chain = `eip155:${id}`;
      const reactor = UNISWAPX_REACTORS[id]!.Dutch_V3!;
      expect(UNISWAPX_COSIGNERS[id]).toBe(UNISWAPX_COSIGNERS[1]);
      expect(uniswapXPermit2OrderSpenders(chain)).toEqual([reactor]);
      expect(uniswapXKnownSpenders(id)).toEqual({[reactor]: "UniswapX reactor"});
      expect(uniswapXPins.spenders(chain)).toEqual([PERMIT2_ADDRESS]);
      expect(uniswapXPins.callTargets(chain)).toEqual([]);
      expect(uniswapXCancelTargets(chain)).toEqual([PERMIT2_ADDRESS]);
      const p = uniswapXProvider({apiKey: "k"});
      expect(p.supportsChain!(chain)).toBe(true);
      expect(p.supportsChainPair!(chain, chain)).toBe(true);
      expect(p.supportsChainPair!(chain, "eip155:1")).toBe(false);
      expect(new UniswapXSwap2Protocol(undefined, {fromChain: chain, apiKey: "k"})).toBeInstanceOf(UniswapXSwap2Protocol);
    }
    // Only Arc refuses a native-coin output.
    expect(Object.keys(UNISWAPX_NO_NATIVE_OUTPUT)).toEqual([String(ARC)]);
  });
});

describe("Avalanche and Arc orders", () => {
  for (const [name, chainId, tokenOut] of [["Avalanche, paid in AVAX", AVALANCHE, ZERO], ["Avalanche, paid in USDT", AVALANCHE, AVALANCHE_USDT], ["Arc, paid in EURC", ARC, ARC_EURC]] as const) {
    it(`${name}: quoted, built for the chain's Permit2 domain and reactor, and accepted by the app-side checks`, async () => {
      const api = tradingApi();
      vi.stubGlobal("fetch", api.fetchImpl);
      const p = uniswapXProvider({apiKey: "k"});
      const q = (await p.getQuote(params(chainId, tokenOut)))!;
      expect(api.bodies[0]).toMatchObject({tokenInChainId: chainId, tokenOutChainId: chainId, tokenIn: USDC[chainId], tokenOut, protocols: ["UNISWAPX_LATEST"]});
      expect(q).toMatchObject({provider: "uniswapx", destAmount: START.toString(), minDestAmount: MIN.toString(), gasless: true});
      expect(q.intentId).toMatch(new RegExp(`^uniswapx:${chainId}:0x`));
      const tx = await p.buildDeposit(q);
      const reactor = UNISWAPX_REACTORS[chainId]!.Dutch_V3!;
      expect(tx).toMatchObject({chain: `eip155:${chainId}`, chainId, to: reactor, approvalAddress: PERMIT2_ADDRESS, value: "0"});
      const td = JSON.parse(tx.typedData!) as {domain: unknown; message: {spender: string; permitted: unknown; witness: {cosigner: string}}};
      expect(td.domain).toEqual({name: "Permit2", chainId, verifyingContract: PERMIT2_ADDRESS});
      expect(td.message).toMatchObject({spender: reactor, permitted: {token: USDC[chainId], amount: AMOUNT.toString()}});
      expect(td.message.witness.cosigner).toBe(UNISWAPX_COSIGNERS[chainId]);
      expect(uniswapXVerifyBuild(q, tx, params(chainId, tokenOut))).toBeNull();
      // The engine's hook, on the payload the engine itself read.
      const checked = readPermit2WitnessOrder(tx.typedData!, {chainId, token: USDC[chainId], amount: AMOUNT, spender: reactor, self: ME});
      const expected = {self: ME, recipient: ME, sourceToken: USDC[chainId], amount: AMOUNT, destToken: tokenOut, destChain: `eip155:${chainId}`, minDestAmount: MIN, chainId, now: Math.floor(Date.now() / 1000), quote: q};
      expect(uniswapXVerifyPermit2Order(checked, expected).type).toBe("V3DutchOrder");
    });
  }

  it("an order that names another chain's reactor, or another cosigner, is refused", async () => {
    for (const [over, why] of [
      [(o: V3) => { o.info.reactor = UNISWAPX_REACTORS[8453]!.Dutch_V3!; }, /not the pinned Dutch_V3 reactor/],
      [(o: V3) => { o.cosigner = "0x1111111111111111111111111111111111111111"; }, /not the one pinned for chain/],
    ] as const) {
      for (const [chainId, tokenOut] of [[AVALANCHE, AVALANCHE_USDT], [ARC, ARC_EURC]] as const) {
        vi.stubGlobal("fetch", tradingApi(over).fetchImpl);
        const seen: string[] = [];
        expect(await uniswapXProvider({apiKey: "k"}).getQuote(params(chainId, tokenOut, {onRefusal: (t) => seen.push(t)}))).toBeNull();
        expect(seen.join()).toMatch(why);
      }
    }
  });

  for (const [name, chainId, tokenOut] of [["Avalanche (USDC to AVAX)", AVALANCHE, ZERO], ["Arc (USDC to EURC)", ARC, ARC_EURC]] as const) {
    it(`${name} through the engine, behind a backend: one exact approval to Permit2, one signature in the chain's domain, the order registered`, async () => {
      const api = tradingApi();
      vi.stubGlobal("fetch", api.fetchImpl);
      const {sent, signed, swap} = app(chainId);
      const {id} = await swap(tokenOut);
      expect(decodeURIComponent(id)).toMatch(new RegExp(`uniswapx:${chainId}:0x`));
      expect(sent.map((t) => [t.to.toLowerCase(), t.data])).toEqual([[USDC[chainId].toLowerCase(), approve(AMOUNT)]]);
      expect(signed).toHaveLength(1);
      expect(Number(signed[0]!.domain.chainId)).toBe(chainId);
      const {spender, permitted} = signed[0]!.message;
      expect([spender.toLowerCase(), permitted.token.toLowerCase(), permitted.amount]).toEqual([UNISWAPX_REACTORS[chainId]!.Dutch_V3!.toLowerCase(), USDC[chainId].toLowerCase(), AMOUNT.toString()]);
      expect(api.calls.filter((c) => c.startsWith("POST"))).toEqual(["POST /quote", "POST /order"]);
    });
  }
});

describe("Arc: the native coin (USDC, 18 decimals natively) is never an output", () => {
  it("names the refusal for the zero address and 0xEeee…, on Arc only", () => {
    for (const native of [ZERO, EEEE, EEEE.toLowerCase(), ZERO.replace("0x", "0X"), EEEE.toUpperCase()]) {
      expect(uniswapXNativeOutputRefused(ARC, native)).toMatch(/no native-coin output on chain 5042: Arc's native coin is USDC; ask for its ERC-20, 0x3600000000000000000000000000000000000000/);
      for (const id of [1, 56, 4663, 8453, 42161, AVALANCHE]) expect(uniswapXNativeOutputRefused(id, native)).toBeUndefined();
    }
    for (const token of [USDC[ARC], ARC_EURC]) expect(uniswapXNativeOutputRefused(ARC, token)).toBeUndefined();
  });

  it("the provider refuses it as unsupported_pair before the API is asked, and does not offer the route", async () => {
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    const p = uniswapXProvider({apiKey: "k"});
    for (const native of [ZERO, EEEE, ZERO.replace("0x", "0X")]) {
      const seen: [string, unknown][] = [];
      expect(await p.getQuote(params(ARC, native, {onRefusal: (text, info) => seen.push([text, info])}))).toBeNull();
      expect(seen).toEqual([[expect.stringMatching(/^uniswapx: no native-coin output on chain 5042/), {reason: "unsupported_pair"}]]);
      expect(p.supportsRoute({chain: "eip155:5042", token: "USDC"}, {chain: "eip155:5042", token: native})).toBe(false);
    }
    expect(fetched).not.toHaveBeenCalled();
    // Its ERC-20 is an output like any other, and the coin of another chain is too.
    expect(p.supportsRoute({chain: "eip155:5042", token: "EURC"}, {chain: "eip155:5042", token: USDC[ARC]})).toBe(true);
    expect(p.supportsRoute({chain: "eip155:5042", token: "USDC"}, {chain: "eip155:5042", token: ARC_EURC})).toBe(true);
    expect(p.supportsRoute({chain: "eip155:43114", token: "USDC"}, {chain: "eip155:43114", token: ZERO})).toBe(true);
  });

  it("USDC as its ERC-20 is bought on Arc like any token", async () => {
    const api = tradingApi();
    vi.stubGlobal("fetch", api.fetchImpl);
    const q = await uniswapXProvider({apiKey: "k"}).getQuote(params(ARC, USDC[ARC], {sourceToken: "EURC"}));
    expect(q).toMatchObject({minDestAmount: MIN.toString()});
    expect(api.bodies[0]).toMatchObject({tokenIn: ARC_EURC, tokenOut: USDC[ARC]});
  });

  it("the order check refuses a swap that asks for the coin, whatever the order pays", () => {
    const expectation = (tokenOut: string) => ({
      chainId: ARC, reactor: UNISWAPX_REACTORS[ARC]!.Dutch_V3!, cosigner: UNISWAPX_COSIGNERS[ARC]!, swapper: ME, tokenIn: USDC[ARC], amountIn: AMOUNT,
      tokenOut, recipient: ME, minAmountOut: MIN, now: Math.floor(Date.now() / 1000), maxLifetime: 600,
    });
    for (const paid of [ZERO, ARC_EURC]) {
      const err = (() => { try { checkUniswapXOrder(order(ARC, USDC[ARC], paid), expectation(ZERO)); } catch (e) { return e; } return null; })();
      expect((err as Error).message).toMatch(/^uniswapx: no native-coin output on chain 5042/);
      expect(refusalOf(err)?.reason).toBe("unsupported_pair");
    }
    // A swap that asks for a token is not paid in the coin instead.
    expect(() => checkUniswapXOrder(order(ARC, USDC[ARC], ZERO), expectation(ARC_EURC))).toThrow(/buys another token/);
    expect(checkUniswapXOrder(order(ARC, USDC[ARC], ARC_EURC), expectation(ARC_EURC))).toEqual({floor: MIN});
    // The same order check on Avalanche pays AVAX.
    expect(checkUniswapXOrder(order(AVALANCHE, USDC[AVALANCHE], ZERO), {...expectation(ZERO), chainId: AVALANCHE, reactor: UNISWAPX_REACTORS[AVALANCHE]!.Dutch_V3!, tokenIn: USDC[AVALANCHE]})).toEqual({floor: MIN});
  });

  it("the app-side checks refuse a backend's order for it: verifyBuild and the engine's hook", () => {
    // What a backend without this refusal would build: an order on the pinned reactor that pays the zero address.
    const o = order(ARC, USDC[ARC], ZERO);
    const reactor = UNISWAPX_REACTORS[ARC]!.Dutch_V3!;
    const typedData = JSON.stringify(uniswapXTypedData(o, ARC));
    const quote = {provider: "uniswapx", intentId: uniswapXIntentId(o, ARC), destAmount: START.toString(), minDestAmount: MIN.toString()} as Quote;
    const build = {chain: "eip155:5042", to: reactor, value: "0", chainId: ARC, approvalAddress: PERMIT2_ADDRESS, typedData};
    for (const native of [ZERO, EEEE]) {
      const text = uniswapXVerifyBuild(quote, build, params(ARC, native));
      expect(text).toMatch(/^no native-coin output on chain 5042/);
      expect(uniswapXPins.reasonOf!(text!)).toEqual({reason: "unsupported_pair"});
      const checked = readPermit2WitnessOrder(typedData, {chainId: ARC, token: USDC[ARC], amount: AMOUNT, spender: reactor, self: ME});
      const expected = {self: ME, recipient: ME, sourceToken: USDC[ARC], amount: AMOUNT, destToken: native, destChain: "eip155:5042", minDestAmount: MIN, chainId: ARC, now: Math.floor(Date.now() / 1000), quote};
      const err = (() => { try { uniswapXVerifyPermit2Order(checked, expected); } catch (e) { return e; } return null; })();
      expect((err as Error).message).toMatch(/^uniswapx: no native-coin output on chain 5042/);
      expect(refusalOf(err)?.reason).toBe("unsupported_pair");
    }
    // The same order on Avalanche, where the coin is AVAX, passes both.
    const a = order(AVALANCHE, USDC[AVALANCHE], ZERO);
    const aQuote = {provider: "uniswapx", intentId: uniswapXIntentId(a, AVALANCHE), destAmount: START.toString(), minDestAmount: MIN.toString()} as Quote;
    const aData = JSON.stringify(uniswapXTypedData(a, AVALANCHE));
    expect(uniswapXVerifyBuild(aQuote, {chain: "eip155:43114", to: UNISWAPX_REACTORS[AVALANCHE]!.Dutch_V3!, value: "0", chainId: AVALANCHE, approvalAddress: PERMIT2_ADDRESS, typedData: aData}, params(AVALANCHE, ZERO))).toBeNull();
  });

  it("through the engine, behind a backend: nothing is approved, signed or asked of the API", async () => {
    const api = tradingApi();
    vi.stubGlobal("fetch", api.fetchImpl);
    const {sent, signed, swap} = app(ARC);
    const err = await swap(ZERO).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(refusalOf(err)?.reason).toBe("unsupported_pair");
    expect(sent).toEqual([]);
    expect(signed).toEqual([]);
    expect(api.calls).toEqual([]);
  });
});
