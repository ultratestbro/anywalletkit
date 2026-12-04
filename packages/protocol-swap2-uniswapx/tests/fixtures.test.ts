// Real Trading API answers (scripts/verify-live.mjs --record, 2026-12-04) replayed through the provider at the time
// they were recorded: each order decodes, matches its orderId, passes checkUniswapXOrder and the app-side
// uniswapXVerifyBuild, and the payload this module signs hashes to the API's own permitData.
import {readdirSync, readFileSync} from "node:fs";
import {afterEach, describe, expect, it, vi} from "vitest";
import {hashTypedData} from "viem";
import {uniswapXProvider, uniswapXVerifyBuild} from "../src/provider.js";

const dir = new URL("../fixtures/quotes/", import.meta.url);
const fixtures = readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => ({name: f, ...JSON.parse(readFileSync(new URL(f, dir), "utf8"))}));
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("UniswapX on real Trading API answers (fixtures/quotes)", () => {
  for (const fx of fixtures) {
    it(`${fx.name}`, async () => {
      vi.useFakeTimers({now: new Date(fx.recordedAt), toFake: ["Date"]});
      vi.stubGlobal("fetch", async () => new Response(JSON.stringify(fx.response), {status: fx.status}));
      const notes: string[] = [];
      const params = {...fx.params, onRefusal: (t: string) => notes.push(t)};
      const p = uniswapXProvider({apiKey: "fixture"});
      const q = await p.getQuote(params);
      if (fx.status !== 200) {
        expect(q).toBeNull();
        expect(notes.join(" ")).toMatch(/not available on this chain/);
        return;
      }
      expect(notes).toEqual([]);
      const tx = await p.buildDeposit(q!);
      expect(uniswapXVerifyBuild(q!, tx, params)).toBeNull();
      const perm = fx.response.permitData;
      expect(hashTypedData(JSON.parse(tx.typedData!))).toBe(hashTypedData({domain: perm.domain, types: perm.types, primaryType: "PermitWitnessTransferFrom", message: perm.values}));
      expect(BigInt(q!.minDestAmount)).toBeLessThanOrEqual(BigInt(q!.destAmount));
    });
  }
});
