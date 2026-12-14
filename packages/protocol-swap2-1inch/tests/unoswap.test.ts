// unoswap* / ethUnoswap*: what the calldata states (checkOneInchTransaction), and the pools proven on-chain
// (verifyOneInchPools): genuine CREATE2 children of a pinned factory, chained from the input to the output.
import {afterEach, describe, expect, it, vi} from "vitest";
import type {Hex} from "viem";
import {refusalOf} from "@anywalletkit/protocol-swap2-core/errors";
import {oneInchProvider} from "../src/provider.js";
import {oneInchEthCall, oneInchRemotePins, verifyOneInchPools} from "../src/pools.js";
import {ONEINCH_CHAINS, ONEINCH_DEX_BITS, ONEINCH_ROUTER_ROBINHOOD, ONEINCH_ROUTER_V6, checkOneInchTransaction, oneInchPins, type DecodedOneInchUnoswap, type ExpectedOneInchSwap} from "../src/router.js";
import {ATTACKER, CBBTC, KEY, ME, RPC, USDC, WETH, ZERO, dex, params, stub, unoswapCall, v2Pool, v3Pool, type TestPool} from "./helpers.js";

afterEach(() => vi.unstubAllGlobals());

const IN = 1_000_000_000n, MIN = 398_000_000_000_000_000n;
const V3 = v3Pool(USDC, WETH, 500);
const V2 = v2Pool(WETH, CBBTC);
const expected: ExpectedOneInchSwap = {chainId: 8453, tokenIn: USDC, tokenOut: WETH, amountIn: IN, sender: ME, receiver: ME, minAmountOut: MIN};
const toCall = (words: bigint[], value = 0n, name = "unoswapTo") => ({to: ONEINCH_ROUTER_V6, value, data: unoswapCall(name, words)});
const good = () => toCall([BigInt(ME), BigInt(USDC), IN, MIN, dex(V3, USDC)]);
const refused = (tx: {to: string; value: bigint; data: string}, exp: ExpectedOneInchSwap = expected) => {
  try {
    checkOneInchTransaction(tx, exp);
  } catch (e) {
    return {message: (e as Error).message, reason: refusalOf(e)?.reason};
  }
  return null;
};
/** An eth_call answering like the given pools. */
const poolCall = (pools: readonly TestPool[]) => async (to: string, data: Hex) => {
  const p = pools.find((x) => x.address.toLowerCase() === to.toLowerCase());
  if (!p) throw new Error("no such pool");
  const v = data === "0x0dfe1681" ? BigInt(p.token0) : data === "0xd21220a7" ? BigInt(p.token1) : BigInt(p.fee!);
  return `0x${v.toString(16).padStart(64, "0")}`;
};
const decodedOf = (tx: {to: string; value: bigint; data: string}, exp: ExpectedOneInchSwap = expected) => checkOneInchTransaction(tx, exp) as DecodedOneInchUnoswap;
const proven = async (tx: {to: string; value: bigint; data: string}, pools: readonly TestPool[], exp: ExpectedOneInchSwap = expected) => {
  try {
    return await verifyOneInchPools(poolCall(pools), exp.chainId, decodedOf(tx, exp), exp.tokenIn, exp.tokenOut);
  } catch (e) {
    return {message: (e as Error).message, reason: refusalOf(e)?.reason};
  }
};

describe("checkOneInchTransaction — unoswap*", () => {
  it("decodes unoswapTo through one UniswapV3 pool, the API's 8-byte or old 4-byte tag included", () => {
    expect(decodedOf(good())).toMatchObject({kind: "unoswap", entry: {name: "unoswapTo"}, receiver: ME, amount: IN, minReturnAmount: MIN, hops: [{protocol: "uniswap-v3", pool: V3.address, zeroForOne: false, unwrapWeth: false}]});
    expect(decodedOf(good()).tag).toBeUndefined();
    expect(decodedOf({...good(), data: `${good().data}3f45db47798ae8bc`}).tag).toBe("0x3f45db47798ae8bc");
    expect(decodedOf({...good(), data: `${good().data}c6d1a0e9`}).tag).toBe("0xc6d1a0e9");
  });

  it("refuses every other trailing length, an extra word among them (the same rule as swap())", () => {
    for (let n = 1; n <= 40; n++) {
      if (n === 4 || n === 8) continue;
      expect(refused({...good(), data: `${good().data}${"a5".repeat(n)}`}), `${n}-byte tail`).toMatchObject({reason: "policy_refused", message: expect.stringMatching(/not a canonical unoswapTo\(\) encoding \(plus nothing, or the API's 4- or 8-byte tag\)/)});
    }
    // One word short: the last argument is cut, whatever follows.
    expect(refused({...good(), data: good().data.slice(0, -64)})?.message).toMatch(/canonical/);
    expect(refused({...good(), data: `${good().data.slice(0, -64)}3f45db47798ae8bc`})?.message).toMatch(/canonical/);
  });

  it("pays the caller in unoswap (no To): accepted when the recipient is the sender", () => {
    const tx = toCall([BigInt(USDC), IN, MIN, dex(V3, USDC)], 0n, "unoswap");
    expect(refused(tx)).toBeNull();
    expect(refused(tx, {...expected, receiver: ATTACKER})).toMatchObject({reason: "recipient_mismatch"});
  });

  it("holds the receiver, token, amount, minimum and value to the request", () => {
    expect(refused(toCall([BigInt(ATTACKER), BigInt(USDC), IN, MIN, dex(V3, USDC)]))).toMatchObject({reason: "recipient_mismatch"});
    expect(refused(toCall([BigInt(ME), BigInt(WETH), IN, MIN, dex(V3, USDC)]))?.message).toMatch(/another token/);
    expect(refused(toCall([BigInt(ME), BigInt(USDC), IN - 1n, MIN, dex(V3, USDC)]))).toMatchObject({reason: "price_check_failed"});
    expect(refused(toCall([BigInt(ME), BigInt(USDC), IN, MIN - 1n, dex(V3, USDC)]))).toMatchObject({reason: "price_check_failed"});
    expect(refused(toCall([BigInt(ME), BigInt(USDC), IN, 0n, dex(V3, USDC)]))?.message).toMatch(/no minimum/);
    expect(refused(toCall([BigInt(ME), BigInt(USDC), IN, MIN, dex(V3, USDC)], 1n))?.message).toMatch(/must not send the native coin/);
    expect(refused(toCall([BigInt(ME) | (1n << 200n), BigInt(USDC), IN, MIN, dex(V3, USDC)]))?.message).toMatch(/receiver carries flags/);
  });

  it("takes the native coin only through ethUnoswap*, with value equal to the amount", () => {
    const eth = {...expected, tokenIn: ZERO};
    const tx = toCall([BigInt(ME), MIN, dex(V3, WETH)], IN, "ethUnoswapTo");
    expect(decodedOf(tx, eth)).toMatchObject({entry: {name: "ethUnoswapTo", eth: true}, amount: IN});
    expect(refused({...tx, value: IN - 1n}, eth)?.message).toMatch(/native value/);
    expect(refused(tx)?.message).toMatch(/sells the native coin/);
    expect(refused(good(), eth)?.message).toMatch(/sells a token/);
  });

  it("pays the native coin only when the last pool unwraps", () => {
    const native = {...expected, tokenOut: ZERO};
    expect(refused(toCall([BigInt(ME), BigInt(USDC), IN, MIN, dex(V3, USDC, {unwrap: true})]), native)).toBeNull();
    expect(refused(good(), native)?.message).toMatch(/does not pay the native coin/);
    expect(refused(toCall([BigInt(ME), BigInt(USDC), IN, MIN, dex(V3, USDC, {unwrap: true})]))?.message).toMatch(/was not asked for/);
    expect(refused(toCall([BigInt(ME), BigInt(USDC), IN, MIN, dex(V3, USDC, {unwrap: true}), dex(V2, WETH)], 0n, "unoswapTo2"), {...expected, tokenOut: CBBTC})?.message).toMatch(/not the last pool/);
  });

  it("refuses Curve, Permit2, an unknown protocol, unknown bits and an oversized V2 fee numerator", () => {
    const word = (extra: bigint, pool: TestPool = V3) => toCall([BigInt(ME), BigInt(USDC), IN, MIN, dex(pool, USDC) | extra]);
    expect(refused(toCall([BigInt(ME), BigInt(USDC), IN, MIN, (dex(V3, USDC) & ~ONEINCH_DEX_BITS.protocol) | (2n << 253n)]))?.message).toMatch(/Curve/);
    expect(refused(toCall([BigInt(ME), BigInt(USDC), IN, MIN, dex(V3, USDC) | (3n << 253n)]))?.message).toMatch(/unknown protocol/);
    expect(refused(word(ONEINCH_DEX_BITS.usePermit2))?.message).toMatch(/Permit2/);
    // "Do not wrap" is set by the API on token routes, where the router ignores it; on an ethUnoswap route's first pool it would revert.
    expect(refused(word(ONEINCH_DEX_BITS.notWrap))).toBeNull();
    expect(refused(toCall([BigInt(ME), MIN, dex(V3, WETH) | ONEINCH_DEX_BITS.notWrap], IN, "ethUnoswapTo"), {...expected, tokenIn: ZERO, tokenOut: USDC})?.message).toMatch(/does not wrap/);
    expect(refused(word(1n << 200n))?.message).toMatch(/bits this module does not read/);
    const v2 = v2Pool(USDC, WETH);
    expect(refused(word(2_000_000_000n << 160n, v2))?.message).toMatch(/numerator/);
    expect(refused(word(997_000_000n << 160n, v2))).toBeNull();
  });

  it("refuses unoswap on Robinhood Chain, where no pool factory is pinned", () => {
    const rh = {...expected, chainId: 4663, tokenIn: "0x5fc5360d0400a0fd4f2af552add042d716f1d168", tokenOut: ONEINCH_CHAINS[4663]!.wrappedNative};
    expect(refused({...toCall([BigInt(ME), BigInt(rh.tokenIn), IN, MIN, dex(V3, rh.tokenIn)]), to: ONEINCH_ROUTER_ROBINHOOD}, rh)?.message).toMatch(/no UniswapV3 factory/);
  });
});

describe("verifyOneInchPools", () => {
  it("proves a genuine UniswapV3 pool of the pinned factory", async () => {
    expect(await proven(good(), [V3])).toEqual([expect.objectContaining({factoryName: "Uniswap V3", pool: V3.address, tokenIn: USDC, tokenOut: WETH})]);
  });

  it("refuses a contract that answers like a pool but is not the factory's child", async () => {
    const fake = {...V3, address: ATTACKER};
    expect(await proven(toCall([BigInt(ME), BigInt(USDC), IN, MIN, dex(fake, USDC)]), [fake])).toMatchObject({reason: "vault_mismatch"});
    // A genuine pair of an unpinned UniswapV2 factory is not accepted either.
    const other = v2Pool(USDC, WETH, {name: "unknown", factory: ATTACKER, initCodeHash: ONEINCH_CHAINS[8453]!.uniswapV2[0]!.initCodeHash});
    expect(await proven(toCall([BigInt(ME), BigInt(USDC), IN, MIN, dex(other, USDC)]), [other])).toMatchObject({reason: "vault_mismatch"});
  });

  it("refuses a genuine pool that pays another token, or is swapped the wrong way", async () => {
    const wbtc = v3Pool(USDC, CBBTC, 3000);
    expect(await proven(toCall([BigInt(ME), BigInt(USDC), IN, MIN, dex(wbtc, USDC)]), [wbtc])).toMatchObject({reason: "policy_refused", message: expect.stringMatching(/not the requested/)});
    expect(await proven(toCall([BigInt(ME), BigInt(USDC), IN, MIN, dex(V3, WETH)]), [V3])).toMatchObject({message: expect.stringMatching(/takes/)});
  });

  it("chains two pools (UniswapV3 then a UniswapV2 pair) and refuses a broken chain", async () => {
    const two = toCall([BigInt(ME), BigInt(USDC), IN, MIN, dex(V3, USDC), dex(V2, WETH)], 0n, "unoswapTo2");
    const exp = {...expected, tokenOut: CBBTC};
    expect(await proven(two, [V3, V2], exp)).toHaveLength(2);
    const broken = v2Pool(USDC, CBBTC);
    expect(await proven(toCall([BigInt(ME), BigInt(USDC), IN, MIN, dex(V3, USDC), dex(broken, USDC)], 0n, "unoswapTo2"), [V3, broken], exp)).toMatchObject({message: expect.stringMatching(/takes/)});
  });

  it("Arbitrum and Optimism: proves a UniswapV3 pool of the router's factory and a pair of a pinned UniswapV2 factory", async () => {
    for (const [id, usdc] of [[42161, "0xaf88d065e77c8cC2239327C5EDb3A432268e5831"], [10, "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85"]] as const) {
      const chain = ONEINCH_CHAINS[id]!;
      const exp = {...expected, chainId: id, tokenIn: usdc, tokenOut: chain.wrappedNative};
      const v3 = v3Pool(usdc, chain.wrappedNative, 500, chain.uniswapV3!);
      expect(await proven(toCall([BigInt(ME), BigInt(usdc), IN, MIN, dex(v3, usdc)]), [v3], exp)).toEqual([expect.objectContaining({factoryName: "Uniswap V3", factory: chain.uniswapV3!.factory, pool: v3.address})]);
      for (const factory of chain.uniswapV2) {
        const pair = v2Pool(usdc, chain.wrappedNative, factory);
        expect(await proven(toCall([BigInt(ME), BigInt(usdc), IN, MIN, dex(pair, usdc)]), [pair], exp)).toEqual([expect.objectContaining({factoryName: factory.name, factory: factory.factory, pool: pair.address})]);
      }
      // Base's Uniswap V2 factory is not Arbitrum's or Optimism's: its pair is not accepted there.
      const foreign = v2Pool(usdc, chain.wrappedNative);
      expect(await proven(toCall([BigInt(ME), BigInt(usdc), IN, MIN, dex(foreign, usdc)]), [foreign], exp)).toMatchObject({reason: "vault_mismatch"});
    }
  });

  it("Gnosis and Linea: refuses a UniswapV3 pool (the router's factory address is no factory there), proves a pair of a pinned UniswapV2 factory", async () => {
    for (const [id, usdc] of [[100, "0x2a22f9c3b484c3629090FeED35F17Ff8F88f76F0"], [59144, "0x176211869cA2b568f2A7D4EE941E073a821EE1ff"]] as const) {
      const chain = ONEINCH_CHAINS[id]!;
      const exp = {...expected, chainId: id, tokenIn: usdc, tokenOut: chain.wrappedNative};
      expect(chain.uniswapV3).toBeUndefined();
      // A pool the Ethereum UniswapV3 factory address would give: refused before any pool is read.
      const v3 = v3Pool(usdc, chain.wrappedNative, 500, ONEINCH_CHAINS[1]!.uniswapV3!);
      expect(refused(toCall([BigInt(ME), BigInt(usdc), IN, MIN, dex(v3, usdc)]), exp)?.message).toMatch(new RegExp(`no UniswapV3 factory is pinned on ${chain.name}`));
      for (const factory of chain.uniswapV2) {
        const pair = v2Pool(usdc, chain.wrappedNative, factory);
        expect(await proven(toCall([BigInt(ME), BigInt(usdc), IN, MIN, dex(pair, usdc)]), [pair], exp)).toEqual([expect.objectContaining({factoryName: factory.name, pool: pair.address})]);
        // The native coin out: the pair pays the chain's wrapped coin (WXDAI on Gnosis), unwrapped.
        expect(await proven(toCall([BigInt(ME), BigInt(usdc), IN, MIN, dex(pair, usdc, {unwrap: true})]), [pair], {...exp, tokenOut: ZERO})).toHaveLength(1);
      }
    }
  });

  it("Avalanche: proves a UniswapV3 pool of the router's own factory there, and pairs of both pinned UniswapV2 factories", async () => {
    const chain = ONEINCH_CHAINS[43114]!, usdc = "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E";
    const exp = {...expected, chainId: 43114, tokenIn: usdc, tokenOut: chain.wrappedNative};
    const v3 = v3Pool(usdc, chain.wrappedNative, 500, chain.uniswapV3!);
    expect(await proven(toCall([BigInt(ME), BigInt(usdc), IN, MIN, dex(v3, usdc)]), [v3], exp)).toEqual([expect.objectContaining({factoryName: "Uniswap V3", factory: "0x740b1c1de25031C31FF4fC9A62f554A55cdC1baD", pool: v3.address})]);
    // A pool of the Ethereum factory address is not a pool of Avalanche's.
    const foreign = v3Pool(usdc, chain.wrappedNative, 500, ONEINCH_CHAINS[1]!.uniswapV3!);
    expect(await proven(toCall([BigInt(ME), BigInt(usdc), IN, MIN, dex(foreign, usdc)]), [foreign], exp)).toMatchObject({reason: "vault_mismatch"});
    expect(chain.uniswapV2.map((f) => f.name)).toEqual(["Uniswap V2", "SushiSwap"]);
    for (const factory of chain.uniswapV2) {
      const pair = v2Pool(usdc, chain.wrappedNative, factory);
      expect(await proven(toCall([BigInt(ME), BigInt(usdc), IN, MIN, dex(pair, usdc)]), [pair], exp)).toEqual([expect.objectContaining({factoryName: factory.name, factory: factory.factory, pool: pair.address})]);
    }
  });

  it("Sonic, Unichain, Monad, HyperEVM and Arc: refuses a UniswapV3 pool, proves a pair of the pinned UniswapV2 factory through the chain's own router", async () => {
    const chains = [[146, "0x29219dd400f2Bf60E5a23d13Be72B486D4038894"], [130, "0x078D782b760474a361dDA0AF3839290b0EF57AD6"], [143, "0x754704Bc059F8C67012fEd69BC8A327a5aafb603"], [999, "0xb88339CB7199b77E23DB6E890353E22632Ba630f"], [5042, "0x3600000000000000000000000000000000000000"]] as const;
    for (const [id, usdc] of chains) {
      const chain = ONEINCH_CHAINS[id]!;
      const exp = {...expected, chainId: id, tokenIn: usdc, tokenOut: chain.wrappedNative};
      const call = (word: bigint) => ({...toCall([BigInt(ME), BigInt(usdc), IN, MIN, word]), to: chain.router});
      expect(chain.uniswapV3).toBeUndefined();
      const v3 = v3Pool(usdc, chain.wrappedNative, 500, ONEINCH_CHAINS[1]!.uniswapV3!);
      expect(refused(call(dex(v3, usdc)), exp)?.message).toMatch(new RegExp(`no UniswapV3 factory is pinned on ${chain.name}`));
      expect(chain.uniswapV2).toHaveLength(1);
      const factory = chain.uniswapV2[0]!;
      const pair = v2Pool(usdc, chain.wrappedNative, factory);
      expect(await proven(call(dex(pair, usdc)), [pair], exp)).toEqual([expect.objectContaining({factoryName: factory.name, factory: factory.factory, pool: pair.address})]);
      // A pair of Base's factory is not this chain's, and the route goes through this chain's router only.
      const foreign = v2Pool(usdc, chain.wrappedNative);
      expect(await proven(call(dex(foreign, usdc)), [foreign], exp)).toMatchObject({reason: "vault_mismatch"});
      if (chain.router !== ONEINCH_ROUTER_V6) expect(refused(toCall([BigInt(ME), BigInt(usdc), IN, MIN, dex(pair, usdc)]), exp)).toMatchObject({reason: "vault_mismatch"});
      // The native coin out: the wrapped coin unwrapped, except on Arc, where the catalog lists no native coin.
      const unwrapped = await proven(call(dex(pair, usdc, {unwrap: true})), [pair], {...exp, tokenOut: ZERO});
      if (id === 5042) expect(unwrapped).toMatchObject({reason: "unsupported_pair", message: expect.stringMatching(/native coin on Arc/)});
      else expect(unwrapped).toHaveLength(1);
    }
  });

  it("starts an ethUnoswap route at the router build's wrapped native coin", async () => {
    const eth = {...expected, tokenIn: ZERO};
    expect(await proven(toCall([BigInt(ME), MIN, dex(V3, WETH)], IN, "ethUnoswapTo"), [V3], {...eth, tokenOut: USDC})).toHaveLength(1);
  });

  it("refuses when a pool read reverts or no RPC answers", async () => {
    vi.stubGlobal("fetch", stub({pools: []}));
    const call = oneInchEthCall(["https://rpc.test"]);
    await expect(call(V3.address, "0x0dfe1681")).resolves.toMatch(/^0x/);
    vi.stubGlobal("fetch", stub({ethCall: "down"}));
    await expect(verifyOneInchPools(oneInchEthCall(["https://rpc.test"]), 8453, decodedOf(good()), USDC, WETH)).rejects.toThrow(/no RPC answered/);
  });
});

describe("oneInchProvider — unoswap routes from the API", () => {
  const unoswapFrom = (pool: TestPool) => (a: {dstReceiver: string; amount: bigint; minReturnAmount: number | bigint}) => unoswapCall("unoswapTo", [BigInt(a.dstReceiver), BigInt(USDC), a.amount, BigInt(a.minReturnAmount), dex(pool, USDC)]);
  const quote = async (p: Record<string, unknown>, o: Parameters<typeof stub>[0], config: Record<string, unknown> = {apiKey: KEY, rpcUrls: RPC}) => {
    vi.stubGlobal("fetch", stub(o));
    const why: string[] = [];
    const q = await oneInchProvider(config).getQuote({...params(p), onRefusal: (w: string) => why.push(w)} as never);
    return {q, why: why.join("; ")};
  };

  it("accepts a route through genuine pools, dry and for execution", async () => {
    const dry = await quote({}, {data: unoswapFrom(V3) as never, pools: [V3]});
    expect(dry.q?.providerData).toMatchObject({entry: "unoswapTo", pools: `Uniswap V3 ${V3.address}`});
    const exec = await quote({dry: false, sender: ME}, {data: unoswapFrom(V3) as never, pools: [V3]});
    expect(exec.q?.txRequest).toMatchObject({to: ONEINCH_ROUTER_V6, approvalAddress: ONEINCH_ROUTER_V6});
    expect(exec.q?.providerData).toMatchObject({inputToken: USDC, simulated: "swap"});
  });

  it("refuses a route through a fake pool, and one it cannot verify without an RPC", async () => {
    const fake = {...V3, address: ATTACKER};
    expect((await quote({}, {data: unoswapFrom(fake) as never, pools: [fake]})).why).toMatch(/not a pool of a pinned UniswapV3 factory/);
    expect((await quote({}, {data: unoswapFrom(V3) as never, pools: [V3]}, {apiKey: KEY})).why).toMatch(/no RPC configured/);
  });
});

describe("pins — behind a backend", () => {
  const OUT = 400_000_000_000_000_000n;
  const execQuote = (data: Hex) => ({
    provider: "oneinch", intentId: "oneinch:8453", depositAddress: "", depositMemo: null, sourceAmount: IN.toString(), destAmount: OUT.toString(),
    minDestAmount: MIN.toString(), feeUsd: 0, fees: [], etaSeconds: 15, reliability: 0.95, validUntilMs: Date.now() + 30_000,
    txRequest: {to: ONEINCH_ROUTER_V6, data, value: "0", chainId: 8453, approvalAddress: ONEINCH_ROUTER_V6},
  });
  const p = {...params(), sender: ME, dry: false};
  const tx = (data: Hex) => ({chain: "eip155:8453", to: ONEINCH_ROUTER_V6, value: "0", data});

  it("oneInchPins refuses an unoswap route (it cannot read pools); oneInchRemotePins proves it with the app's RPC", async () => {
    const data = good().data;
    expect(oneInchPins.verifyQuote!(p as never, execQuote(data) as never)).toMatch(/oneInchRemotePins/);
    const pins = oneInchRemotePins({rpcUrls: RPC});
    expect(pins.verifyQuote!(p as never, execQuote(data) as never)).toBeNull();
    vi.stubGlobal("fetch", stub({pools: [V3]}));
    expect(await pins.verifyBuild(execQuote(data) as never, tx(data) as never, p as never)).toBeNull();
    const fake = {...V3, address: ATTACKER};
    const bad = toCall([BigInt(ME), BigInt(USDC), IN, MIN, dex(fake, USDC)]).data;
    vi.stubGlobal("fetch", stub({pools: [fake]}));
    expect(await pins.verifyBuild(execQuote(bad) as never, tx(bad) as never, p as never)).toMatch(/not a pool of a pinned/);
    expect(await oneInchRemotePins({rpcUrls: {}}).verifyBuild(execQuote(data) as never, tx(data) as never, p as never)).toMatch(/no RPC/);
    // The sender is the app's own, never the backend's providerData.
    const withSender = {...execQuote(data), providerData: {sender: ME}};
    expect(await pins.verifyBuild(withSender as never, tx(data) as never, {...p, sender: undefined} as never)).toMatch(/signing account is not known/);
  });
});
