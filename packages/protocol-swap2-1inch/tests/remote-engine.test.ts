// Classic behind a backend, through the swap2 engine: the real provider behind createSwap2Handler, the app's stub
// (remoteProvider + oneInchPins / oneInchRemotePins) in front, a mocked account. No network, no keys.
import {afterEach, describe, expect, it, vi} from "vitest";
import {remoteProvider} from "@anywalletkit/protocol-swap2-core/remote";
import {createSwap2Handler} from "@anywalletkit/protocol-swap2-core/server";
import {SingleProviderSwap2} from "@anywalletkit/protocol-swap2-core/swap2/single";
import {ownGasLimit} from "@anywalletkit/protocol-swap2-core/validate";
import type {CrossChainProvider, QuoteParams} from "@anywalletkit/protocol-swap2-core/types";
import {oneInchProvider} from "../src/provider.js";
import {oneInchPins, ONEINCH_ROUTER_V6} from "../src/router.js";
import {oneInchRemotePins} from "../src/pools.js";
import {KEY, ME, RPC, WETH, params, stub} from "./helpers.js";

afterEach(() => vi.unstubAllGlobals());

const SECRET = "test-seal-secret-that-is-at-least-32-bytes-long";
const ESTIMATE = 180_000n;

function backend(): typeof fetch {
  vi.stubGlobal("fetch", stub());
  const handle = createSwap2Handler({providers: [oneInchProvider({apiKey: KEY, rpcUrls: RPC})], sealSecret: SECRET, guard: () => {}});
  return (async (url: string, init: RequestInit) => {
    const res = await handle(String(url).split("/").pop()!, JSON.parse(String(init.body)), "u");
    return new Response(JSON.stringify(res.body), {status: res.status, headers: {"content-type": "application/json"}});
  }) as unknown as typeof fetch;
}

type Call = {to?: string; data?: string; gasLimit?: bigint};
function account(sent: Call[]) {
  return {
    getAddress: async () => ME,
    getChainId: async () => 8453,
    getBalance: async () => 10n ** 18n,
    getAllowance: async () => 0n,
    quoteSendTransaction: async (t: Call) => ({fee: (t.gasLimit ?? ESTIMATE) * 10n, gas: t.gasLimit ?? ESTIMATE}),
    sendTransaction: async (t: Call) => {
      sent.push(t);
      return {hash: `0x${String(sent.length).padStart(64, "0")}`};
    },
    waitForTransaction: async () => {},
  };
}
function engine(p: CrossChainProvider, acc: unknown) {
  class P extends SingleProviderSwap2 {
    protected readonly provider = p;
    protected chainSupported(): boolean { return true; }
  }
  return new P(acc as never, {fromChain: "eip155:8453"});
}
const sale = {fromToken: "USDC", toToken: WETH, toChain: 8453, recipient: ME, fromTokenAmount: 1_000_000_000n, minAmountOut: 1n, slippage: 0.005};

describe("1inch Classic behind a backend, through the engine", () => {
  for (const [name, pins] of [["oneInchPins", oneInchPins], ["oneInchRemotePins", oneInchRemotePins({rpcUrls: RPC})]] as const) {
    it(`${name}: declares ownGasEstimate, so the router call goes out with the account's own limit`, async () => {
      expect(pins.ownGasEstimate).toBe(true);
      const stubProvider = remoteProvider({name: "oneinch", baseUrl: "https://api.example.test/swap2", fetchImpl: backend(), supportsSameChain: true, ...pins});
      expect(stubProvider.ownGasEstimate).toBe(true);
      const sent: Call[] = [];
      await engine(stubProvider, account(sent)).swap2(sale);
      const swaps = sent.filter((s) => s.to === ONEINCH_ROUTER_V6);
      expect(swaps).toHaveLength(1);
      expect(swaps[0]!.gasLimit).toBe(ownGasLimit(ESTIMATE));
    });

    it(`${name}: a dry quote between the build and the preflight (a route list refreshing) does not cost the swap`, async () => {
      const stubProvider = remoteProvider({name: "oneinch", baseUrl: "https://api.example.test/swap2", fetchImpl: backend(), supportsSameChain: true, ...pins});
      const preflight = stubProvider.preflightDeposit!.bind(stubProvider);
      const ids: string[] = [];
      stubProvider.preflightDeposit = async (q, tx) => {
        const dry = await stubProvider.getQuote({...params(), dry: true} as QuoteParams);
        ids.push(q.intentId, dry!.intentId);
        return preflight(q, tx);
      };
      const sent: Call[] = [];
      await engine(stubProvider, account(sent)).swap2(sale);
      expect(sent.filter((s) => s.to === ONEINCH_ROUTER_V6)).toHaveLength(1);
      // Every quote has its own id on the same chain.
      expect(ids[0]).toMatch(/^oneinch:8453:[0-9a-f]{16}~/);
      expect(ids[1]).toMatch(/^oneinch:8453:[0-9a-f]{16}~/);
      expect(ids[0]).not.toBe(ids[1]);
    });
  }
});
