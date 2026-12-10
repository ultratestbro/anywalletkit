// The compose route's two minimums. The bridge leg is exact: `minAmountLD` is the quoted output, enforced on the source
// chain. The destination swap runs on Ethereum minutes later: with no slippage named its `minReturn` used to be the
// quoted output itself (zero tolerance), now it sits the module's default under it; a named slippage is used as it was,
// zero included. Taxi is not touched. Synthetic RPC: no network, the pinned contracts' recorded bytecode.
import {readFileSync} from "node:fs";
import {describe, expect, it} from "vitest";
import {decodeAbiParameters, decodeFunctionData, encodeFunctionResult, multicall3Abi, parseAbi, zeroAddress, type Address, type Hex} from "viem";
import type {Quote, QuoteParams} from "@anywalletkit/protocol-swap2-core/types";
import {slippageFloor, validQuote} from "@anywalletkit/protocol-swap2-core/validate";
import {STARGATE_ABI} from "../src/abi.js";
import {LIFI_COMPOSE_ABI, LIFI_COMPOSE_PAYLOAD, LIFI_ETHEREUM_COMPOSER} from "../src/compose.js";
import {COMPOSE_DEX_PINS, COMPOSE_POOL_ABI, COMPOSE_UNOSWAP_ABI} from "../src/compose-dex.js";
import {STARGATE_COMPOSE_DEFAULT_SLIPPAGE_BPS, UNISWAP_V3_QUOTER_V2} from "../src/compose-route.js";
import {stargatePins} from "../src/pins.js";
import {stargateProvider} from "../src/provider.js";
import {actor, recipient, setup} from "./helpers/rpc.js";

const recorded = JSON.parse(readFileSync(new URL("./fixtures/compose.json", import.meta.url), "utf8")).cases[0] as {code: {receiver: Hex; executor: Hex}; dexEvidence: {code: {router: Hex; factory: Hex}}};
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", DAI = "0x6B175474E89094C44Da98b954EedeAC495271d0F";
const POOL_IN: Address = "0x00000000000000000000000000000000000000a1", POOL_OUT: Address = "0x00000000000000000000000000000000000000a2";
const QUOTER_ABI = parseAbi(["function quoteExactInput(bytes path, uint256 amountIn) view returns (uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)"]);
/** What the two pools pay for the bridged 9.9999 USDC; not a multiple of 10 000, so a floor is never exact by accident. */
const OUT = 9_998_123_456_789_012_347n;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Arbitrum USDC → Ethereum, with the Ethereum side of the compose route answered locally. */
function fixture() {
  const f = setup("eip155:42161", "eip155:1", 1);
  const usdc = f.destination.token;
  const state = {out: OUT};
  const code = new Map<string, Hex>([
    [LIFI_ETHEREUM_COMPOSER.receiver.toLowerCase(), recorded.code.receiver], [LIFI_ETHEREUM_COMPOSER.executor.toLowerCase(), recorded.code.executor],
    [COMPOSE_DEX_PINS.router.toLowerCase(), recorded.dexEvidence.code.router], [COMPOSE_DEX_PINS.factory.toLowerCase(), recorded.dexEvidence.code.factory],
  ]);
  // One path exists: USDC → WETH (0.05 %) → DAI (0.3 %).
  const pools: [Address, string, string, number][] = [[POOL_IN, usdc, WETH, 500], [POOL_OUT, DAI, WETH, 3000]];
  /** One Ethereum eth_call the registry helper does not know, or undefined. */
  function answer(to: string, data: Hex): Hex | undefined {
    if (same(to, LIFI_ETHEREUM_COMPOSER.receiver)) {
      const {functionName} = decodeFunctionData({abi: LIFI_COMPOSE_ABI, data});
      const result = functionName === "executor" ? LIFI_ETHEREUM_COMPOSER.executor : functionName === "endpointV2" ? f.destination.endpoint : functionName === "tokenMessaging" ? f.destination.tokenMessaging : 100_000n;
      return encodeFunctionResult({abi: LIFI_COMPOSE_ABI, functionName: functionName as "recoverGas", result: result as never});
    }
    if (same(to, COMPOSE_DEX_PINS.factory)) {
      const [a, b, fee] = decodeFunctionData({abi: COMPOSE_POOL_ABI, data}).args as [string, string, number];
      const pool = pools.find(([, t0, t1, tier]) => tier === fee && ((same(a, t0) && same(b, t1)) || (same(a, t1) && same(b, t0))));
      return encodeFunctionResult({abi: COMPOSE_POOL_ABI, functionName: "getPool", result: pool ? pool[0] : zeroAddress});
    }
    const pool = pools.find(([address]) => same(to, address));
    if (pool) {
      const {functionName} = decodeFunctionData({abi: COMPOSE_POOL_ABI, data});
      return encodeFunctionResult({abi: COMPOSE_POOL_ABI, functionName: functionName as "fee", result: (functionName === "token0" ? pool[1] : functionName === "token1" ? pool[2] : pool[3]) as never});
    }
    if (same(to, UNISWAP_V3_QUOTER_V2)) return encodeFunctionResult({abi: QUOTER_ABI, functionName: "quoteExactInput", result: [state.out, [], [], 0n]});
    return undefined;
  }
  const fetchImpl: typeof fetch = async (input, init) => {
    const body = JSON.parse(String(init?.body)) as {id: number; method: string; params: [{to: string; data: Hex}, string]};
    const reply = (result: unknown) => Response.json({jsonrpc: "2.0", id: body.id, result});
    if (String(input).includes("source")) return f.config.fetchImpl(input, init);
    if (body.method === "eth_getCode") return reply(code.get(String(body.params[0]).toLowerCase()) ?? "0x");
    if (body.method === "eth_call") {
      const {to, data} = body.params[0];
      if (same(to, MULTICALL3)) {
        const [calls] = decodeFunctionData({abi: multicall3Abi, data}).args as unknown as [readonly {target: string; callData: Hex}[]];
        return reply(encodeFunctionResult({abi: multicall3Abi, functionName: "aggregate3", result: calls.map((c) => ({success: true, returnData: answer(c.target, c.callData)!}))}));
      }
      const direct = answer(to, data);
      if (direct !== undefined) return reply(direct);
    }
    return f.config.fetchImpl(input, init);
  };
  const config = {...f.config, fetchImpl, compose: {enabled: true}};
  const params: QuoteParams = {sourceChain: f.source.chain, sourceToken: "USDC", destChain: "eip155:1", destToken: DAI, amountIn: String(f.request.amount), destAddress: recipient, refundAddress: actor, dry: false};
  return {...f, state, params, provider: stargateProvider({...config, enabled: true}), pins: stargatePins(config)};
}

/** The two minimums a compose quote's source call encodes: the bridge's `minAmountLD` and the swap's `minReturn`. */
function encoded(q: Quote) {
  const call = decodeFunctionData({abi: STARGATE_ABI, data: q.txRequest!.data as Hex});
  if (call.functionName !== "sendToken") throw new Error("not a sendToken call");
  const [sendParam] = call.args;
  const [, [swap]] = decodeAbiParameters(LIFI_COMPOSE_PAYLOAD, sendParam.composeMsg);
  const [, swapInput, minReturn] = decodeFunctionData({abi: COMPOSE_UNOSWAP_ABI, data: swap!.callData}).args;
  return {bridgeMinimum: sendParam.minAmountLD, swapInput, minReturn};
}
const ceilAt = (bps: number) => (OUT * BigInt(10_000 - bps) + 9999n) / 10_000n;

describe("compose: the destination swap's minimum", () => {
  it("no slippage named: the swap's minReturn sits the module's default (50 bps) under the quoted output, the bridge leg stays exact", async () => {
    const f = fixture();
    const q = (await f.provider.getQuote(f.params))!;
    expect(q.routeId).toBe("compose");
    expect(q.destAmount).toBe(String(OUT));
    const e = encoded(q);
    expect(e.minReturn).toBe(9_948_132_839_505_067_286n); // ceil(OUT × 0.995)
    expect(e.minReturn).toBe(ceilAt(50));
    expect(e.minReturn).toBeLessThan(OUT);
    expect(q.minDestAmount).toBe(String(e.minReturn));
    expect(STARGATE_COMPOSE_DEFAULT_SLIPPAGE_BPS).toBe(50);
    // The bridge: 10 USDC less Stargate's 0.0001 fee, nothing taken off for slippage, and exactly what the swap spends.
    expect(e.bridgeMinimum).toBe(9_999_900n);
    expect(e.swapInput).toBe(9_999_900n);
    expect(q.providerData!.bridgedAmount).toBe("9999900");
    // The quote holds to the engine's floor at 50 bps, and the client's own check takes it with or without a slippage named.
    expect(BigInt(q.minDestAmount)).toBeGreaterThanOrEqual(slippageFloor(OUT, 50));
    expect(validQuote(q, {...f.params, slippageBps: 50}, "stargate")).toBe(true);
    expect(validQuote(q, {...f.params, slippageBps: 49}, "stargate")).toBe(true); // one basis point of rounding
    expect(validQuote(q, {...f.params, slippageBps: 48}, "stargate")).toBe(false);
    expect(f.pins.verifyQuote!(f.params, q)).toBeNull();
    // Candidates (dry) are sized the same way.
    const candidates = await f.provider.getQuotes!({...f.params, dry: true});
    expect(candidates.map((c) => [c.routeId, c.minDestAmount])).toEqual([["compose", String(ceilAt(50))]]);
  });

  it("a named slippage is used exactly as before: 100, 50, 1 and a named zero", async () => {
    const f = fixture();
    for (const bps of [100, 50, 1, 0]) {
      const q = (await f.provider.getQuote({...f.params, slippageBps: bps}))!;
      const e = encoded(q);
      expect([bps, e.minReturn]).toEqual([bps, ceilAt(bps)]);
      expect([bps, q.minDestAmount, q.destAmount]).toEqual([bps, String(ceilAt(bps)), String(OUT)]);
      expect([bps, e.bridgeMinimum, e.swapInput]).toEqual([bps, 9_999_900n, 9_999_900n]);
    }
    expect(ceilAt(100)).toBe(9_898_142_222_221_122_224n);
    expect(ceilAt(0)).toBe(OUT); // zero stays what the caller asked for: the quoted output itself
  });

  it("a caller's floor above the slippage minimum still wins, and one above the output is refused", async () => {
    const f = fixture();
    const q = (await f.provider.getQuote({...f.params, minAmountOut: String(OUT - 1n)}))!;
    expect(encoded(q).minReturn).toBe(OUT - 1n);
    expect(q.minDestAmount).toBe(String(OUT - 1n));
    const low = (await f.provider.getQuote({...f.params, minAmountOut: "1"}))!;
    expect(encoded(low).minReturn).toBe(ceilAt(50));
    expect(await f.provider.getQuote({...f.params, minAmountOut: String(OUT + 1n)})).toBeNull();
  });

  it("the client preflight no longer refuses on any tick down: a move inside the default passes, one past the minimum is refused", async () => {
    const f = fixture();
    const q = (await f.provider.getQuote(f.params))!, tx = await f.provider.buildDeposit(q);
    const exact = (await f.provider.getQuote({...f.params, slippageBps: 0}))!, exactTx = await f.provider.buildDeposit(exact);
    const exactParams = {...f.params, slippageBps: 0};
    expect(await f.pins.verifyBuild!(q, tx, f.params)).toBeNull();
    expect(await f.pins.verifyBuild!(exact, exactTx, exactParams)).toBeNull();
    // The pools pay 0.3 % less by the time the user signs.
    f.state.out = (OUT * 9970n) / 10_000n;
    expect(await f.pins.verifyBuild!(q, tx, f.params)).toBeNull();
    expect(await f.pins.verifyBuild!(exact, exactTx, exactParams)).toBe("stargate: build differs from the client-validated quote");
    // One base unit: enough to refuse a zero-tolerance swap, which is what every unnamed request used to be.
    f.state.out = OUT - 1n;
    expect(await f.pins.verifyBuild!(exact, exactTx, exactParams)).toBe("stargate: build differs from the client-validated quote");
    // Past the default the reviewed minimum refuses too.
    f.state.out = ceilAt(50) - 1n;
    expect(await f.pins.verifyBuild!(q, tx, f.params)).toBe("stargate: build differs from the client-validated quote");
    f.state.out = ceilAt(50);
    expect(await f.pins.verifyBuild!(q, tx, f.params)).toBeNull();
  });
});

describe("taxi is unchanged by the compose default", () => {
  const usdcOnEthereum = (f: ReturnType<typeof fixture>): QuoteParams => ({...f.params, destToken: f.destination.token});

  it("no slippage named: the minimum is the quoted output, enforced by minAmountLD on the source chain", async () => {
    const f = fixture();
    const q = (await f.provider.getQuote(usdcOnEthereum(f)))!;
    expect(q.routeId).toBe("taxi");
    expect([q.destAmount, q.minDestAmount]).toEqual(["9999900", "9999900"]);
    const call = decodeFunctionData({abi: STARGATE_ABI, data: q.txRequest!.data as Hex});
    expect((call.args![0] as {minAmountLD: bigint; composeMsg: Hex}).minAmountLD).toBe(9_999_900n);
    expect((call.args![0] as {minAmountLD: bigint; composeMsg: Hex}).composeMsg).toBe("0x");
  });

  it("a named slippage sizes it as before (rounded up)", async () => {
    const f = fixture();
    const q = (await f.provider.getQuote({...usdcOnEthereum(f), slippageBps: 100}))!;
    expect([q.destAmount, q.minDestAmount]).toEqual(["9999900", "9899901"]); // ceil(9 999 900 × 0.99)
  });
});
