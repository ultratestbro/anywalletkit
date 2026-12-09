// The pins against what was recorded: Nordstern's own /chains answer (fixtures/api/chains.json), the router code read
// from the chain (fixtures/router-code), the SDK's swap catalog, and this package's module.json.
import {readFileSync} from "node:fs";
import {describe, expect, it} from "vitest";
import {getAddress, keccak256, type Hex} from "viem";
import {CC_SOURCE_CHAINS} from "@anywalletkit/swap2-assets";
import {NORDSTERN_CHAINS, NORDSTERN_EXECUTORS_OBSERVED, NORDSTERN_NATIVE, NORDSTERN_ROUTER_BUILDS, nordsternChain, nordsternRouterCodeHash, type NordsternRouterBuild} from "../src/pins.js";
import {apiFixture, routerCode} from "./helpers.js";

const ids = Object.keys(NORDSTERN_CHAINS).map(Number);
const served = apiFixture("chains").answer.body as Record<string, {ChainID: string; ChainName: string; RouterAddress: string}>;
/** In the swap catalog, not in Nordstern's list (2026-12-09). */
const NOT_SERVED = [196, 324, 4326, 5042, 98866];

describe("NORDSTERN_CHAINS", () => {
  it("pins 26 chains, each router the one Nordstern's /chains names for that chain id", () => {
    expect(ids).toHaveLength(26);
    expect(Object.keys(served)).toHaveLength(79);
    for (const id of ids) {
      expect(served[id], String(id)).toBeDefined();
      expect(served[id]!.ChainID).toBe(String(id));
      expect(NORDSTERN_CHAINS[id]!.router, `${id} ${served[id]!.ChainName}`).toBe(served[id]!.RouterAddress);
    }
  });

  it("is exactly the swap catalog's EVM chains that Nordstern serves", () => {
    const catalog = CC_SOURCE_CHAINS.filter((c) => c.caip2.startsWith("eip155:")).map((c) => Number(c.caip2.slice(7)));
    expect(catalog).toHaveLength(31);
    expect(catalog.filter((id) => !(id in served)).sort((a, b) => a - b)).toEqual(NOT_SERVED);
    expect([...ids].sort((a, b) => a - b)).toEqual(catalog.filter((id) => id in served).sort((a, b) => a - b));
  });

  it("writes every address in its checksummed form", () => {
    for (const id of ids) {
      expect(getAddress(NORDSTERN_CHAINS[id]!.router), String(id)).toBe(NORDSTERN_CHAINS[id]!.router);
      expect(getAddress(NORDSTERN_EXECUTORS_OBSERVED[id]!.address), String(id)).toBe(NORDSTERN_EXECUTORS_OBSERVED[id]!.address);
    }
    expect(getAddress(NORDSTERN_NATIVE)).toBe(NORDSTERN_NATIVE);
  });

  it("looks a chain up by its own id only, never an inherited property", () => {
    expect(nordsternChain(8453)?.name).toBe("Base");
    for (const id of [324, 0, NaN, "constructor" as never, "__proto__" as never]) expect(nordsternChain(id)).toBeUndefined();
    expect(nordsternRouterCodeHash(1)).toBe(NORDSTERN_ROUTER_BUILDS.B.codeHash);
    expect(nordsternRouterCodeHash(324)).toBeUndefined();
  });
});

describe("NORDSTERN_ROUTER_BUILDS", () => {
  it("four builds with four code hashes; the recorded runtime code of each hashes to its pin", () => {
    const builds = Object.keys(NORDSTERN_ROUTER_BUILDS) as NordsternRouterBuild[];
    expect(builds).toEqual(["A", "A2", "B", "C"]);
    expect(new Set(builds.map((b) => NORDSTERN_ROUTER_BUILDS[b].codeHash)).size).toBe(4);
    for (const b of builds) {
      const code = routerCode(b);
      expect(keccak256(code as Hex), b).toBe(NORDSTERN_ROUTER_BUILDS[b].codeHash);
      expect((code.length - 2) / 2, b).toBe(NORDSTERN_ROUTER_BUILDS[b].size);
      // The one entry point's selector is dispatched in the code.
      expect(code, b).toContain("633f0bde25");
    }
  });

  it("A2 is A with another metadata hash: the code before the compiler's trailer is identical", () => {
    const body = (code: string) => code.slice(0, code.length - 2 * (2 + parseInt(code.slice(-4), 16)));
    expect(body(routerCode("A2"))).toBe(body(routerCode("A")));
    expect(routerCode("A2")).not.toBe(routerCode("A"));
    expect(body(routerCode("C"))).not.toBe(body(routerCode("B")));
  });

  it("which chains run which build", () => {
    const by = (b: NordsternRouterBuild) => ids.filter((id) => NORDSTERN_CHAINS[id]!.build === b).sort((x, y) => x - y);
    expect(by("B")).toEqual([1]);
    expect(by("A2")).toEqual([143, 9745]);
    expect(by("C")).toEqual([4663, 99901]);
    expect(by("A")).toHaveLength(21);
  });
});

describe("NORDSTERN_EXECUTORS_OBSERVED (a record, not a pin)", () => {
  it("names one executor per pinned chain", () => {
    expect(Object.keys(NORDSTERN_EXECUTORS_OBSERVED).map(Number).sort((a, b) => a - b)).toEqual([...ids].sort((a, b) => a - b));
    expect(new Set(ids.map((id) => NORDSTERN_EXECUTORS_OBSERVED[id]!.address)).size).toBe(12);
    expect(new Set(ids.map((id) => NORDSTERN_EXECUTORS_OBSERVED[id]!.codeHash)).size).toBe(9);
  });

  it("an executor is never its own chain's router — but the same address is a router on one chain and an executor on another", () => {
    for (const id of ids) expect(NORDSTERN_EXECUTORS_OBSERVED[id]!.address, String(id)).not.toBe(NORDSTERN_CHAINS[id]!.router);
    const routers = new Map<string, number[]>();
    for (const id of ids) routers.set(NORDSTERN_CHAINS[id]!.router, [...(routers.get(NORDSTERN_CHAINS[id]!.router) ?? []), id]);
    const reused = ids.filter((id) => routers.has(NORDSTERN_EXECUTORS_OBSERVED[id]!.address)).map((id) => `${id} executor = router of ${routers.get(NORDSTERN_EXECUTORS_OBSERVED[id]!.address)!.join(",")}`);
    // Why a router is only ever looked up by chain id.
    expect(reused).toEqual(["10 executor = router of 4663", "130 executor = router of 999,59144", "5000 executor = router of 10,43114", "59144 executor = router of 146", "80094 executor = router of 10,43114"]);
  });
});

describe("module.json", () => {
  it("lists exactly the pinned chains", () => {
    const manifest = JSON.parse(readFileSync(new URL("../module.json", import.meta.url), "utf8")) as {name: string; type: string; chains: string[]};
    expect(manifest.name).toBe("@anywalletkit/protocol-swap2-nordstern");
    expect(manifest.type).toBe("swap2");
    expect([...manifest.chains].sort()).toEqual(ids.map((id) => `eip155:${id}`).sort());
  });
});
