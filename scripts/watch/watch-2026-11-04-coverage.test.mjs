// node --test scripts/watch/watch-2026-11-04-coverage.test.mjs — watch triage 2026-11-04: the manifests cover what the
// modules pin, read from the modules' own sources, so a new chain or Diamond in the code without a watch entry fails here.
//   - protocol-swap2-lifi: one evm-selectors source per EVM chain in LIFI_CHAIN, at the Diamond diamondFor() trusts there
//     (LIFI_DIAMONDS, else LIFI_DIAMOND), reading BRIDGE_CALLS + GENERIC_SWAPS from src/calldata.ts;
//   - protocol-lending-morpho-evm: every Morpho / Vault V1 / Vault V2 factory address in src/chains.ts;
//   - protocol-lending-lido-evm: every address in src/pins.ts, and the state the module gates on;
//   - protocol-prediction-trueo-evm: every address in src/pins.ts;
//   - protocol-swap2-nordstern: every router in src/pins.ts on its own chain (severity high), every executor recorded
//     there, and the API's /chains list the pins were taken from.
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import {addressMapFromSource, keysFromSource, selectorsFromSource} from "./pins.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const manifest = (pkg) => JSON.parse(read(`packages/${pkg}/watch.json`));

test("LI.FI: an evm-selectors source for every EVM chain the provider routes, at the Diamond it trusts there", () => {
  const provider = read("packages/protocol-swap2-lifi/src/provider.ts");
  const canonical = /const LIFI_DIAMOND = "(0x[0-9a-fA-F]{40})"/.exec(provider)?.[1]?.toLowerCase();
  assert.ok(canonical, "LIFI_DIAMOND is a literal address");
  const diamonds = addressMapFromSource(provider, "LIFI_DIAMONDS");
  const expected = keysFromSource(provider, "LIFI_CHAIN").filter((c) => c.startsWith("eip155:"))
    .map((c) => `${c.slice(7)} ${diamonds[c] ?? canonical}`).sort();
  assert.ok(expected.length >= 30, `${expected.length} EVM chains`);
  const sources = manifest("protocol-swap2-lifi").sources.filter((s) => s.type === "evm-selectors");
  assert.deepEqual(sources.map((s) => `${s.chainId} ${s.address.toLowerCase()}`).sort(), expected);
  for (const s of sources) assert.deepEqual(s.selectors, {file: "src/calldata.ts", consts: ["BRIDGE_CALLS", "GENERIC_SWAPS"]}, s.id);
});

test("LI.FI: the selector list read at runtime is every BRIDGE_CALLS and GENERIC_SWAPS entry", () => {
  const calldata = read("packages/protocol-swap2-lifi/src/calldata.ts");
  const got = selectorsFromSource(calldata, ["BRIDGE_CALLS", "GENERIC_SWAPS"]);
  // Counted another way: the entry shapes of the two tables ({sourceSwaps, facet} and {single, from?, to?}).
  const bridge = new Set([...calldata.matchAll(/"(0x[0-9a-f]{8})": \{sourceSwaps: (?:true|false), facet: "/g)].map((m) => m[1]));
  const generic = new Set([...calldata.matchAll(/"(0x[0-9a-f]{8})": \{single: (?:true|false)/g)].map((m) => m[1]));
  assert.ok(bridge.size > 40 && generic.size > 5, `${bridge.size} bridge, ${generic.size} generic`);
  assert.deepEqual(Object.keys(got), [...new Set([...bridge, ...generic])].sort());
  assert.ok(Object.values(got).every((name) => /^(start|swapAndStart)BridgeTokensVia|^swapTokens/.test(name)), "every entry carries its function name");
  // The refused bridges are not watched as accepted calls.
  const refused = keysFromSource(calldata, "UNBOUND_BRIDGES");
  assert.ok(refused.length > 0);
  for (const k of refused) assert.ok(!(k in got), `${k} is refused, not watched as accepted`);
});

test("Morpho: every address src/chains.ts pins has an on-chain source on its chain", () => {
  const chains = read("packages/protocol-lending-morpho-evm/src/chains.ts");
  const body = chains.slice(chains.indexOf("MORPHO_CHAINS"), chains.indexOf("MORPHO_CHAIN_IDS"));
  const pinned = [];
  for (const m of body.matchAll(/^\s*(\d+): chain\(\d+, '[^']+', ('0x[0-9a-fA-F]{40}'),\s*\[([^\]]*)\], \[([^\]]*)\]\)/gm)) {
    for (const a of [m[2], m[3], m[4]].join(",").match(/0x[0-9a-fA-F]{40}/g) ?? []) pinned.push(`${m[1]} ${a.toLowerCase()}`);
  }
  assert.ok(pinned.length >= 34, `${pinned.length} pins parsed`);
  const watched = new Set(manifest("protocol-lending-morpho-evm").sources.filter((s) => s.type === "evm-proxy" || s.type === "evm-code").map((s) => `${s.chainId} ${s.address.toLowerCase()}`));
  assert.deepEqual(pinned.filter((p) => !watched.has(p)), []);
  assert.ok(watched.has("130 0xc9b34c108014b44e5a189a830e7e04c56704a0c9"), "Unichain VaultV2Factory (docs.morpho.org, 2026-11-04)");
});

test("Lido Lend: every address src/pins.ts pins has an on-chain source on Ethereum, proxies as proxies", () => {
  const pins = read("packages/protocol-lending-lido-evm/src/pins.ts");
  // Address literals in code (a constant), not the ones quoted in comments.
  const code = pins.split("\n").filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join("\n");
  const pinned = [...new Set([...code.matchAll(/'(0x[0-9a-fA-F]{40})'/g)].map((m) => m[1].toLowerCase()))];
  assert.equal(pinned.length, 20, `${pinned.length} pins parsed: six proxies, six implementations, the rate model, the Agent, two tokens, Multicall3, the bundler and its two adapters`);
  const sources = manifest("protocol-lending-lido-evm").sources;
  assert.ok(sources.every((s) => s.chainId === undefined || s.chainId === 1), "every on-chain source is on Ethereum");
  const watched = new Set(sources.filter((s) => s.type === "evm-proxy" || s.type === "evm-code").map((s) => s.address.toLowerCase()));
  assert.deepEqual(pinned.filter((p) => !watched.has(p)), []);
  // The six proxies are watched as proxies (implementation and admin slots), with high severity: an upgrade refuses deposits.
  const proxies = [...code.matchAll(/export const (LIDO_LEND_(?:CORE|VAULT|CONTROLLER|ORACLE|IRM_ROUTER|GUARDIAN_SIGNALS)): Address = '(0x[0-9a-fA-F]{40})'/g)].map((m) => m[2].toLowerCase());
  assert.equal(proxies.length, 6);
  for (const p of proxies) {
    const s = sources.find((x) => x.type === "evm-proxy" && x.address.toLowerCase() === p);
    assert.ok(s, `${p} is watched as evm-proxy`);
    assert.equal(s.severity, "high", `${p} severity`);
  }
  // What code cannot show is read as a view: the market's wiring, the rate route, and the state the module gates on.
  const id = /LIDO_LEND_WETH_WSTETH_MARKET_ID: Hex = '(0x[0-9a-f]{64})'/.exec(code)?.[1];
  assert.ok(id, "the market id is a literal");
  const calls = new Map(sources.filter((s) => s.type === "evm-call").map((s) => [`${s.to.toLowerCase()} ${s.signature}`, s]));
  const [core, vault, controller, oracle, router, signals] = proxies;
  for (const want of [
    `${core} idToMarketParams(bytes32)`, `${core} marketController(bytes32)`, `${core} isSettlementEnabled(bytes32)`, `${core} owner()`,
    `${vault} LIDO_LEND()`, `${vault} marketId()`, `${vault} controller()`, `${vault} asset()`,
    `${controller} LIDO_LEND()`, `${controller} marketId()`, `${controller} guardianSignals()`, `${controller} isPaused()`, `${controller} isFrozen()`, `${controller} hasBadDebt()`,
    `${controller} supplyCap()`, `${controller} collateralActivationConfig()`, `${controller} settlementConfig()`,
    `${router} MORPHO()`, `${router} marketIrm(bytes32)`, `${oracle} WSTETH()`, `${signals} getQuorum()`,
  ]) assert.ok(calls.has(want), `watch.json reads ${want}`);
  for (const [key, s] of calls) if (/\(bytes32\)$/.test(key)) assert.deepEqual(s.args, [id], `${s.id} reads the pinned market`);
});

test("Trueo: every address src/pins.ts pins has an on-chain source on Base", () => {
  const pins = read("packages/protocol-prediction-trueo-evm/src/pins.ts");
  // Address literals in code (a constant, a table row), not the ones quoted in comments.
  const code = pins.split("\n").filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join("\n");
  const pinned = [...new Set([...code.matchAll(/'(0x[0-9a-fA-F]{40})'/g)].map((m) => m[1].toLowerCase()))];
  assert.ok(pinned.length >= 17, `${pinned.length} pins parsed`);
  const sources = manifest("protocol-prediction-trueo-evm").sources;
  assert.ok(sources.every((s) => s.chainId === undefined || s.chainId === 8453), "every on-chain source is on Base");
  const watched = new Set(sources.filter((s) => s.type === "evm-proxy" || s.type === "evm-code").map((s) => s.address.toLowerCase()));
  assert.deepEqual(pinned.filter((p) => !watched.has(p)), []);
  // What a pin's code cannot show is read as a view: the proxy's owner, the hooks' fee, the vault's state.
  const calls = new Set(sources.filter((s) => s.type === "evm-call").map((s) => `${s.to.toLowerCase()} ${s.signature}`));
  for (const want of ["0x61a98bef11867c69489b91f340fe545eefc695d7 owner()", "0x61a98bef11867c69489b91f340fe545eefc695d7 truthMarketV2Mastercopy()", "0x3e83479b2276ecfb7c7181f67b5d092d3511e0c4 feeNumerator()", "0x1cfead8e66cebc5e51093dfd247ad34f841740c4 feeNumerator()", "0xb13cf163d916917d9cd6e836905ca5f12a1def4b isShutdown()"]) {
    assert.ok(calls.has(want), `watch.json reads ${want}`);
  }
});

test("Nordstern: every pinned router and every recorded executor has an on-chain source on its own chain, and /chains is watched", () => {
  const pins = read("packages/protocol-swap2-nordstern/src/pins.ts");
  // `  8453: pin("Base", "0x…", "A"),` and `  8453: seen("0x…", …),` — table rows, never an address quoted in a comment.
  const routers = [...pins.matchAll(/^\s*(\d+): pin\("[^"]+", "(0x[0-9a-fA-F]{40})", "(?:A|A2|B|C)"\),$/gm)].map((m) => `${m[1]} ${m[2].toLowerCase()}`);
  const executors = [...pins.matchAll(/^\s*(\d+): seen\("(0x[0-9a-fA-F]{40})", /gm)].map((m) => `${m[1]} ${m[2].toLowerCase()}`);
  assert.equal(routers.length, 26, `${routers.length} routers parsed`);
  assert.equal(executors.length, 26, `${executors.length} executors parsed`);
  const sources = manifest("protocol-swap2-nordstern").sources;
  const code = sources.filter((s) => s.type === "evm-code");
  const at = (s) => `${s.chainId} ${s.address.toLowerCase()}`;
  // The same address is a router on one chain and an executor on another: a source is matched with its chain id.
  assert.deepEqual(code.filter((s) => s.id.startsWith("router-")).map(at).sort(), [...routers].sort());
  assert.deepEqual(code.filter((s) => s.id.startsWith("executor-")).map(at).sort(), [...executors].sort());
  assert.equal(code.length, 52, "nothing else is watched as code");
  // A pinned router is held to its code hash by the module: a change there stops every swap on the chain.
  for (const s of code) assert.equal(s.severity, s.id.startsWith("router-") ? "high" : "low", s.id);
  // The list the router addresses came from, at the base URL the provider requests.
  const provider = read("packages/protocol-swap2-nordstern/src/provider.ts");
  const base = /const PUBLIC_BASE_URL = "(https:\/\/[^"]+)"/.exec(provider)?.[1];
  assert.ok(base, "PUBLIC_BASE_URL is a literal");
  const chains = sources.find((s) => s.id === "chains");
  assert.deepEqual({type: chains?.type, url: chains?.url, severity: chains?.severity}, {type: "http-json", url: `${base}/chains`, severity: "high"});
});
