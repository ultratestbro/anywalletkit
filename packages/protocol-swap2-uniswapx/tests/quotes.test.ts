// Trading API /quote answers synthesized with @uniswap/uniswapx-sdk (scripts/sdk-vectors.cjs quotes), shaped like the
// live ones of 2026-12-04 — no recorded API answer is kept (Trading API Terms §2.4(g)). Each runs through the provider at
// the answer's clock: the order decodes, matches its orderId, passes checkUniswapXOrder (pinned reactor and cosigner),
// the app-side uniswapXVerifyBuild, and the payload this module signs hashes to the SDK's own Permit2 digest.
import {afterEach, describe, expect, it, vi} from "vitest";
import {hashTypedData} from "viem";
import {uniswapXProvider, uniswapXVerifyBuild} from "../src/provider.js";
import quotes from "./vectors/sdk-quotes.json" with {type: "json"};

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("UniswapX on SDK-built Trading API answers (tests/vectors/sdk-quotes.json)", () => {
  for (const fx of quotes) {
    it(fx.name, async () => {
      vi.useFakeTimers({now: fx.nowSeconds * 1000, toFake: ["Date"]});
      vi.stubGlobal("fetch", async () => new Response(JSON.stringify(fx.response), {status: 200}));
      const notes: string[] = [];
      const params = {...fx.params, onRefusal: (t: string) => notes.push(t)};
      const p = uniswapXProvider({apiKey: "fixture"});
      const q = await p.getQuote(params);
      expect(notes).toEqual([]);
      const tx = await p.buildDeposit(q!);
      expect(uniswapXVerifyBuild(q!, tx, params)).toBeNull();
      expect(hashTypedData(JSON.parse(tx.typedData!))).toBe(fx.digest);
      expect(BigInt(q!.minDestAmount)).toBeLessThan(BigInt(q!.destAmount));
    });
  }
});
