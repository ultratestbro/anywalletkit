// The module on real 1inch answers (fixtures/quotes, recorded by scripts/record-fixtures.mjs): each recording holds the
// request and the API's /swap and /quote answers verbatim. The provider must ask exactly that request, and accept the
// answers — calldata checked, fee itemized, minimum held to the slippage — dry and for execution.
import {readdirSync, readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it, vi} from "vitest";
import type {QuoteParams} from "@anywalletkit/protocol-swap2-core/types";
import {oneInchProvider} from "../src/provider.js";
import {ONEINCH_CHAINS, ONEINCH_NATIVE, checkOneInchTransaction, oneInchRouter, oneInchVerifyQuote} from "../src/router.js";

afterEach(() => vi.unstubAllGlobals());

interface Recording {
  name: string;
  request: {chainId: number; tokenIn: string; tokenOut: string; amountIn: string; sender: string; recipient: string; slippageBps: number; swapQuery: Record<string, string>; quoteQuery: Record<string, string>};
  swap: {dstAmount: string; tx: {to: string; data: string; value: string; from: string}};
  quote: {dstAmount: string; feeAmount: string; feeToken: string; feePercent: string};
}

const dir = fileURLToPath(new URL("../fixtures/quotes/", import.meta.url));
const RECORDINGS: Recording[] = readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => ({name: f.slice(0, -5), ...(JSON.parse(readFileSync(`${dir}${f}`, "utf8")) as Omit<Recording, "name">)}));
const ZERO = "0x0000000000000000000000000000000000000000";
const token = (t: string) => (t.toLowerCase() === ONEINCH_NATIVE.toLowerCase() ? ZERO : t);

const paramsOf = (r: Recording, dry: boolean): QuoteParams => ({
  sourceChain: `eip155:${r.request.chainId}`, destChain: `eip155:${r.request.chainId}`, sourceToken: token(r.request.tokenIn), destToken: token(r.request.tokenOut),
  amountIn: r.request.amountIn, destAddress: r.request.recipient, refundAddress: r.request.sender, slippageBps: r.request.slippageBps, dry,
  ...(dry ? {} : {sender: r.request.sender}),
}) as QuoteParams;

/** The recorded answers in place of the API (each query held to the recorded one), and an RPC under which the swap succeeds. */
function replay(r: Recording, asked: {path: string; query: Record<string, string>}[]): typeof fetch {
  return vi.fn(async (url: string, init: {body?: string} = {}) => {
    if (url.startsWith("https://api.1inch.com/")) {
      const u = new URL(url);
      asked.push({path: u.pathname, query: Object.fromEntries(u.searchParams)});
      return new Response(JSON.stringify(u.pathname.endsWith("/swap") ? r.swap : r.quote));
    }
    const {method} = JSON.parse(init.body ?? "{}") as {method: string};
    if (method === "eth_call") return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: `0x${(10n ** 30n).toString(16).padStart(64, "0")}`}));
    return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: null}));
  }) as unknown as typeof fetch;
}

const provider = (r: Recording) => oneInchProvider({apiKey: "recorded", rpcUrls: {[r.request.chainId]: ["https://rpc.test"]}});

describe("real 1inch answers (fixtures/quotes)", () => {
  it("has real answers with both tags: 8 bytes (2026-12-14) and 4 (earlier)", () => {
    expect(RECORDINGS.filter((r) => r.name.startsWith("tag8-")).map((r) => r.name)).toEqual(["tag8-base-usdc-eth", "tag8-ethereum-eth-usdc"]);
    expect(RECORDINGS.filter((r) => !r.name.startsWith("tag8-")).length).toBeGreaterThan(20);
  });

  it("has recordings on every pinned chain (fifteen)", () => {
    expect([...new Set(RECORDINGS.map((r) => r.request.chainId))].sort((a, b) => a - b)).toEqual([1, 10, 56, 100, 130, 137, 143, 146, 999, 4663, 5042, 8453, 42161, 43114, 59144]);
    expect(new Set(RECORDINGS.map((r) => r.request.chainId))).toEqual(new Set(Object.keys(ONEINCH_CHAINS).map(Number)));
  });

  for (const r of RECORDINGS) {
    describe(r.name, () => {
      it("asks the API exactly the recorded request", async () => {
        const asked: {path: string; query: Record<string, string>}[] = [];
        vi.stubGlobal("fetch", replay(r, asked));
        await provider(r).getQuote(paramsOf(r, true));
        expect(asked.find((a) => a.path.endsWith("/swap"))?.query).toEqual(r.request.swapQuery);
        expect(asked.find((a) => a.path.endsWith("/quote"))?.query).toEqual(r.request.quoteQuery);
      });

      it("decodes the calldata as the request's swap through the chain's router", () => {
        const decoded = checkOneInchTransaction({to: r.swap.tx.to, value: BigInt(r.swap.tx.value), data: r.swap.tx.data}, {
          chainId: r.request.chainId, tokenIn: token(r.request.tokenIn), tokenOut: token(r.request.tokenOut), amountIn: BigInt(r.request.amountIn),
          sender: r.request.sender, receiver: r.request.recipient, minAmountOut: 1n,
        });
        expect(r.swap.tx.to.toLowerCase()).toBe(oneInchRouter(r.request.chainId)!.toLowerCase());
        // 1inch's minimum is exactly floor(dstAmount × (1 − slippage)).
        expect(decoded.minReturnAmount).toBe((BigInt(r.swap.dstAmount) * BigInt(10_000 - r.request.slippageBps)) / 10_000n);
        // The API's tag: 4 bytes until 2026-12-08, 8 since (the tag8-* recordings of 2026-12-14).
        expect(decoded.tag).toMatch(r.name.startsWith("tag8-") ? /^0x[0-9a-f]{16}$/ : /^0x[0-9a-f]{8}$/);
      });

      it("quotes it dry and for execution, fee itemized, and the app's own check agrees", async () => {
        vi.stubGlobal("fetch", replay(r, []));
        const dry = await provider(r).getQuote(paramsOf(r, true));
        expect(dry).toMatchObject({destAmount: r.swap.dstAmount, sourceAmount: r.request.amountIn});
        expect(dry!.fees).toEqual(BigInt(r.quote.feeAmount) > 0n ? [expect.objectContaining({type: "protocol", amount: r.quote.feeAmount, included: true})] : []);
        const exec = await provider(r).getQuote(paramsOf(r, false));
        expect(exec?.txRequest).toMatchObject({data: r.swap.tx.data, value: r.swap.tx.value});
        expect(oneInchVerifyQuote(paramsOf(r, false), exec!)).toBeNull();
      });
    });
  }
});
