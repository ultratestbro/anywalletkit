// checkOneInchTransaction: one refused vector per check, each before any approval.
import {describe, expect, it} from "vitest";
import {toFunctionSelector} from "viem";
import {refusalOf} from "@anywalletkit/protocol-swap2-core/errors";
import type {Quote} from "@anywalletkit/protocol-swap2-core/types";
import {slippageFloor} from "@anywalletkit/protocol-swap2-core/validate";
import {
  ONEINCH_CHAINS, ONEINCH_FLAGS, ONEINCH_UNOSWAP_SELECTORS, ONEINCH_NATIVE, ONEINCH_REFUSED_SELECTORS, ONEINCH_RETURN_NOT_ENOUGH, ONEINCH_ROUTER_ROBINHOOD, ONEINCH_ROUTER_V6, ONEINCH_SWAP_SELECTOR,
  checkOneInchTransaction, oneInchExactAllowanceOnly, oneInchMinimumFloor, oneInchPins, oneInchVerifyQuote, type ExpectedOneInchSwap,
} from "../src/router.js";
import {oneInchRemotePins} from "../src/pools.js";
import {ATTACKER, EXECUTOR, ME, USDC, WETH, ZERO, params, swapData, type SwapArgs} from "./helpers.js";

const IN = 1_000_000_000n, MIN = 398_000_000_000_000_000n;
const expected: ExpectedOneInchSwap = {chainId: 8453, tokenIn: USDC, tokenOut: WETH, amountIn: IN, sender: ME, receiver: ME, minAmountOut: MIN};
const good: SwapArgs = {srcToken: USDC, dstToken: WETH, dstReceiver: ME, amount: IN, minReturnAmount: MIN};
const tx = (a: Partial<SwapArgs> = {}, over: {to?: string; value?: bigint; data?: string} = {}) => ({to: ONEINCH_ROUTER_V6, value: 0n, data: swapData({...good, ...a}), ...over});
const refused = (t: ReturnType<typeof tx>, exp: ExpectedOneInchSwap = expected) => {
  try {
    checkOneInchTransaction(t, exp);
  } catch (e) {
    return {message: (e as Error).message, reason: refusalOf(e)?.reason};
  }
  return null;
};

describe("router constants", () => {
  it("pins nine chains and the V6 swap() selector", () => {
    expect(Object.keys(ONEINCH_CHAINS).map(Number).sort((a, b) => a - b)).toEqual([1, 10, 56, 100, 137, 4663, 8453, 42161, 59144]);
    expect(Object.entries(ONEINCH_CHAINS).filter(([, c]) => c.router !== ONEINCH_ROUTER_V6).map(([id]) => Number(id))).toEqual([4663]);
    expect(ONEINCH_SWAP_SELECTOR).toBe("0x07ed2379");
    expect(ONEINCH_RETURN_NOT_ENOUGH).toBe(toFunctionSelector("ReturnAmountIsNotEnough(uint256,uint256)"));
    expect(Object.values(ONEINCH_REFUSED_SELECTORS).sort()).toEqual(["clipperSwap", "clipperSwapTo", "fillContractOrder", "fillContractOrderArgs", "fillOrder", "fillOrderArgs", "permitAndCall"]);
    expect(Object.values(ONEINCH_UNOSWAP_SELECTORS).map((e) => e.name).sort()).toEqual(["ethUnoswap", "ethUnoswap2", "ethUnoswap3", "ethUnoswapTo", "ethUnoswapTo2", "ethUnoswapTo3", "unoswap", "unoswap2", "unoswap3", "unoswapTo", "unoswapTo2", "unoswapTo3"]);
    expect(ONEINCH_UNOSWAP_SELECTORS[toFunctionSelector("unoswapTo(uint256,uint256,uint256,uint256,uint256)")]).toEqual({name: "unoswapTo", to: true, eth: false, pools: 1});
    expect(ONEINCH_REFUSED_SELECTORS[ONEINCH_SWAP_SELECTOR]).toBeUndefined();
  });
});

describe("checkOneInchTransaction", () => {
  it("accepts the swap the API encodes (token in, executor, flags 0)", () => {
    const d = checkOneInchTransaction(tx(), expected);
    expect(d).toMatchObject({kind: "swap", amount: IN, minReturnAmount: MIN, flags: 0n});
    expect(d.kind === "swap" && d.executor.toLowerCase()).toBe(EXECUTOR);
  });

  it("accepts a native-coin input with value equal to the amount", () => {
    expect(refused(tx({srcToken: ONEINCH_NATIVE}, {value: IN}), {...expected, tokenIn: ZERO})).toBeNull();
  });

  it("accepts a zero dstReceiver only when the router then pays the requested recipient (the sender)", () => {
    expect(refused(tx({dstReceiver: ZERO}))).toBeNull();
    expect(refused(tx({dstReceiver: ZERO}), {...expected, receiver: "0x5555555555555555555555555555555555555555"})).toMatchObject({reason: "recipient_mismatch"});
  });

  it("refuses another contract", () => {
    expect(refused(tx({}, {to: ATTACKER}))).toMatchObject({reason: "vault_mismatch"});
  });

  it("holds each chain to its own router: Robinhood Chain's deployment there, the canonical address elsewhere", () => {
    const rh = {...expected, chainId: 4663, tokenIn: "0x5fc5360d0400a0fd4f2af552add042d716f1d168", tokenOut: "0xcec185eb182c47d1ba1efc84e6959e18cd620be4"};
    const leg = {srcToken: rh.tokenIn, dstToken: rh.tokenOut};
    expect(refused(tx(leg, {to: ONEINCH_ROUTER_ROBINHOOD}), rh)).toBeNull();
    expect(refused(tx(leg, {to: ONEINCH_ROUTER_V6}), rh)).toMatchObject({reason: "vault_mismatch"});
    expect(refused(tx({}, {to: ONEINCH_ROUTER_ROBINHOOD}))).toMatchObject({reason: "vault_mismatch"});
    expect(refused(tx({...leg, executor: ONEINCH_ROUTER_ROBINHOOD}, {to: ONEINCH_ROUTER_ROBINHOOD}), rh)?.message).toMatch(/executor/);
  });

  it("Arbitrum, Optimism, Gnosis and Linea: the canonical router, the chain's wrapped native coin, a UniswapV3 factory only where the router's is one", () => {
    const pins = [
      {id: 42161, name: "Arbitrum", wrapped: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1", usdc: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", v3: "0x1F98431c8aD98523631AE4a59f267346ea31F984", v2: ["Uniswap V2", "SushiSwap"]},
      {id: 10, name: "Optimism", wrapped: "0x4200000000000000000000000000000000000006", usdc: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", v3: "0x1F98431c8aD98523631AE4a59f267346ea31F984", v2: ["Uniswap V2", "SushiSwap"]},
      {id: 100, name: "Gnosis", wrapped: "0xe91D153E0b41518A2Ce8Dd3D7944Fa863463a97d", usdc: "0x2a22f9c3b484c3629090FeED35F17Ff8F88f76F0", v3: undefined, v2: ["SushiSwap"]},
      {id: 59144, name: "Linea", wrapped: "0xe5D7C2a44FfDDf6b295A15c148167daaAf5Cf34f", usdc: "0x176211869cA2b568f2A7D4EE941E073a821EE1ff", v3: undefined, v2: ["Uniswap V2", "SushiSwap"]},
    ];
    for (const pin of pins) {
      const chain = ONEINCH_CHAINS[pin.id]!;
      expect(chain).toMatchObject({name: pin.name, router: ONEINCH_ROUTER_V6, wrappedNative: pin.wrapped});
      expect(chain.uniswapV3?.factory).toBe(pin.v3);
      expect(chain.uniswapV2.map((f) => f.name)).toEqual(pin.v2);
      expect(oneInchPins.callTargets(`eip155:${pin.id}`)).toEqual([ONEINCH_ROUTER_V6]);
      expect(oneInchPins.spenders(`eip155:${pin.id}`)).toEqual([ONEINCH_ROUTER_V6]);
      // A token sale, a native-coin sale and a sale for the native coin through the canonical router; nothing else.
      const exp = {...expected, chainId: pin.id, tokenIn: pin.usdc, tokenOut: pin.wrapped};
      const leg = {srcToken: pin.usdc, dstToken: pin.wrapped};
      expect(refused(tx(leg), exp)).toBeNull();
      expect(refused(tx({srcToken: ONEINCH_NATIVE, dstToken: pin.usdc}, {value: IN}), {...exp, tokenIn: ZERO, tokenOut: pin.usdc})).toBeNull();
      expect(refused(tx({...leg, dstToken: ONEINCH_NATIVE}), {...exp, tokenOut: ZERO})).toBeNull();
      expect(refused(tx(leg, {to: ONEINCH_ROUTER_ROBINHOOD}), exp)).toMatchObject({reason: "vault_mismatch"});
    }
  });

  it("refuses clipper, LOP fills, permitAndCall and any other selector by name", () => {
    const body = tx().data.slice(10);
    for (const [sel, name] of Object.entries(ONEINCH_REFUSED_SELECTORS)) expect(refused(tx({}, {data: `${sel}${body}`}))?.message).toContain(name);
    expect(refused(tx({}, {data: `0x12345678${body}`}))?.message).toMatch(/not a router swap/);
  });

  it("accepts the API's 4-byte tag after the canonical encoding, whatever its value", () => {
    expect(checkOneInchTransaction(tx({}, {data: `${tx().data}c6d1a0e9`}), expected).tag).toBe("0xc6d1a0e9");
    expect(refused(tx({}, {data: `${tx().data}deadbeef`}))).toBeNull();
    expect(checkOneInchTransaction(tx(), expected).tag).toBeUndefined();
  });

  it("refuses any other trailing length, a non-canonical encoding and oversized calldata", () => {
    expect(refused(tx({}, {data: `${tx().data}00`}))).toMatchObject({reason: "policy_refused"});
    expect(refused(tx({}, {data: `${tx().data}c6d1a0e900`}))?.message).toMatch(/canonical/);
    expect(refused(tx({}, {data: `${tx().data}${"00".repeat(32)}`}))?.message).toMatch(/canonical/);
    // The data's offset moved one word on: still decodes, but is not the canonical encoding.
    const d = tx().data;
    const moved = `${d.slice(0, 10)}${d.slice(10, 10 + 64 * 8)}${(0x140).toString(16).padStart(64, "0")}${d.slice(10 + 64 * 9)}${"0".repeat(64)}`;
    expect(refused(tx({}, {data: moved}))).not.toBeNull();
    expect(refused(tx({data: `0x${"ab".repeat(70_000)}`}))?.message).toMatch(/larger/);
    expect(refused(tx({}, {data: "0x07ed"}))?.message).toMatch(/malformed/);
  });

  it("refuses a zero or self executor", () => {
    expect(refused(tx({executor: ZERO}))?.message).toMatch(/executor/);
    expect(refused(tx({executor: ONEINCH_ROUTER_V6}))?.message).toMatch(/executor/);
  });

  it("refuses other tokens", () => {
    expect(refused(tx({srcToken: WETH}))).toMatchObject({reason: "policy_refused"});
    expect(refused(tx({dstToken: USDC}))?.message).toMatch(/other tokens/);
  });

  it("refuses another amount and a value that does not match the input", () => {
    expect(refused(tx({amount: IN - 1n}))).toMatchObject({reason: "price_check_failed"});
    expect(refused(tx({}, {value: 1n}))?.message).toMatch(/must not send the native coin/);
    expect(refused(tx({srcToken: ONEINCH_NATIVE}, {value: IN - 1n}), {...expected, tokenIn: ZERO})?.message).toMatch(/native value/);
  });

  it("refuses another receiver", () => {
    expect(refused(tx({dstReceiver: ATTACKER}))).toMatchObject({reason: "recipient_mismatch"});
  });

  it("refuses a zero minimum and one under the quoted floor", () => {
    expect(refused(tx({minReturnAmount: 0n}))?.message).toMatch(/no minimum/);
    expect(refused(tx({minReturnAmount: MIN - 1n}))).toMatchObject({reason: "price_check_failed"});
  });

  it("refuses every flag: partial fill, extra native value, Permit2, unknown bits", () => {
    expect(refused(tx({flags: ONEINCH_FLAGS.partialFill}))?.message).toMatch(/partial fill/);
    expect(refused(tx({flags: ONEINCH_FLAGS.requiresExtraEth}))?.message).toMatch(/extra native value/);
    expect(refused(tx({flags: ONEINCH_FLAGS.usePermit2}))?.message).toMatch(/Permit2/);
    expect(refused(tx({flags: 1n << 200n}))).toMatchObject({reason: "policy_refused"});
  });

  it("refuses an unpinned chain, an invalid receiver, the same token and a native leg off the catalog", () => {
    expect(refused(tx(), {...expected, chainId: 324})).toMatchObject({reason: "unsupported_pair"});
    expect(refused(tx({dstReceiver: ZERO}), {...expected, receiver: ZERO})).toMatchObject({reason: "recipient_mismatch"});
    expect(refused(tx(), {...expected, tokenOut: USDC})?.message).toMatch(/same token/);
  });
});

describe("oneInchMinimumFloor", () => {
  it("is the engine's own slippage floor", () => {
    expect(oneInchMinimumFloor(10n ** 18n, 50)).toBe(slippageFloor(10n ** 18n, 50));
    expect(oneInchMinimumFloor(400n, 50)).toBeLessThan(400n);
  });
});

describe("oneInchVerifyQuote / oneInchPins", () => {
  const OUT = 400_000_000_000_000_000n;
  const q = (over: {[K in keyof Quote]?: Quote[K] | undefined} = {}): Quote => ({
    provider: "oneinch", intentId: "oneinch:8453", depositAddress: "", depositMemo: null, sourceAmount: "1000000000", destAmount: OUT.toString(),
    minDestAmount: MIN.toString(), feeUsd: 0, fees: [{type: "protocol", amount: "3000000", token: USDC, included: true}], etaSeconds: 15, reliability: 0.95, validUntilMs: Date.now() + 30_000,
    txRequest: {to: ONEINCH_ROUTER_V6, data: swapData(good), value: "0", chainId: 8453, approvalAddress: ONEINCH_ROUTER_V6}, ...over,
  } as Quote);

  it("accepts a quote whose transaction matches the app's request", () => {
    expect(oneInchVerifyQuote({...params(), sender: ME, dry: false} as never, q())).toBeNull();
    expect(oneInchVerifyQuote(params() as never, q({txRequest: undefined}))).toBeNull();
  });

  it("refuses a quote that does not itemize 1inch's fee, or itemizes something else", () => {
    expect(oneInchVerifyQuote(params() as never, q({fees: undefined}))).toMatch(/does not itemize/);
    expect(oneInchVerifyQuote(params() as never, q({fees: [{type: "affiliate", amount: "1", token: USDC, included: true}]}))).toMatch(/not 1inch's fee/);
    expect(oneInchVerifyQuote(params() as never, q({fees: [{type: "protocol", amount: "1", token: WETH, included: true}]}))).toMatch(/not 1inch's fee/);
    expect(oneInchVerifyQuote(params() as never, q({fees: [{type: "protocol", amount: "2000000000", token: USDC, included: true}]}))).toMatch(/not 1inch's fee/);
    expect(oneInchVerifyQuote(params() as never, q({fees: []}))).toBeNull();
  });

  it("refuses a backend that pays someone else, approves another spender or allows more slippage", () => {
    const evil = q({txRequest: {to: ONEINCH_ROUTER_V6, data: swapData({...good, dstReceiver: ATTACKER}), value: "0", chainId: 8453}});
    expect(oneInchVerifyQuote({...params(), sender: ME} as never, evil)).toMatch(/pays/);
    expect(oneInchPins.reasonOf!(oneInchVerifyQuote({...params(), sender: ME} as never, evil)!)?.reason).toBe("recipient_mismatch");
    expect(oneInchVerifyQuote(params() as never, q({txRequest: {to: ONEINCH_ROUTER_V6, data: swapData(good), value: "0", approvalAddress: ATTACKER}}))).toMatch(/another spender/);
    expect(oneInchVerifyQuote(params() as never, q({minDestAmount: (OUT / 2n).toString()}))).toMatch(/more slippage/);
    expect(oneInchVerifyQuote({...params(), dry: false} as never, q({txRequest: undefined}))).toMatch(/no router transaction/);
    expect(oneInchVerifyQuote(params({destChain: "eip155:1"}) as never, q())).toMatch(/same-chain/);
  });

  it("holds the minimum to the default slippage when the request names none (both stubs)", () => {
    // A backend's normal expected amount with a minimum of one unit: the router would guarantee nothing.
    const open = {...params(), slippageBps: undefined};
    expect(oneInchPins.verifyQuote!(open as never, q({minDestAmount: "1"}))).toMatch(/more slippage/);
    expect(oneInchRemotePins({rpcUrls: {}}).verifyQuote!(open as never, q({minDestAmount: "1"}))).toMatch(/more slippage/);
    expect(oneInchPins.verifyQuote!(open as never, q())).toBeNull();
    // A backend with a wider default: the app says so (or passes its own slippage).
    const half = q({minDestAmount: (OUT / 2n).toString(), txRequest: undefined});
    expect(oneInchRemotePins({rpcUrls: {}}).verifyQuote!(open as never, half)).toMatch(/more slippage/);
    const wide = q({minDestAmount: (OUT * 85n / 100n).toString(), txRequest: undefined});
    expect(oneInchRemotePins({rpcUrls: {}}).verifyQuote!(open as never, wide)).toMatch(/more slippage/);
    expect(oneInchRemotePins({rpcUrls: {}, defaultSlippageBps: 1_500}).verifyQuote!(open as never, wide)).toBeNull();
    // Held to the provider's bound: a default no backend on this module can produce is refused.
    expect(oneInchRemotePins({rpcUrls: {}, defaultSlippageBps: 5_000}).verifyQuote!(open as never, half)).toMatch(/invalid slippage/);
    expect(oneInchVerifyQuote({...params(), slippageBps: 2_000} as never, q())).toMatch(/invalid slippage/);
    expect(oneInchVerifyQuote({...params(), slippageBps: 12.5} as never, q())).toMatch(/invalid slippage/);
    expect(oneInchVerifyQuote({...params(), slippageBps: 10_000} as never, q())).toMatch(/invalid slippage/);
  });

  it("refuses an execution quote without the app's own sender (never the backend's providerData)", () => {
    expect(oneInchVerifyQuote({...params(), dry: false} as never, q({providerData: {sender: ME}}))).toMatch(/signing account is not known/);
  });

  it("pins the router as the only call target and spender, with an exact allowance everywhere", () => {
    expect(oneInchPins.callTargets("eip155:8453")).toEqual([ONEINCH_ROUTER_V6]);
    expect(oneInchPins.spenders("eip155:4663")).toEqual([ONEINCH_ROUTER_ROBINHOOD]);
    expect(oneInchPins.callTargets("eip155:1")).toEqual([ONEINCH_ROUTER_V6]);
    expect(oneInchPins.callTargets("eip155:324")).toEqual([]);
    expect(oneInchExactAllowanceOnly("eip155:1")).toBe(true);
    expect(oneInchPins.exactAllowanceOnly!("eip155:8453")).toBe(true);
  });
});
