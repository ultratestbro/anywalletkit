#!/usr/bin/env node
// Read-only proofs, without a compiler, of the contracts this module pins on Avalanche, Sonic, Unichain, Monad and
// HyperEVM. A router or a settlement is pinned only when Sourcify holds its source as an exact match, or its runtime
// code is proven. Sourcify has no record of the Fusion settlement on any of these chains, nor of Unichain's router, so
// each of those is proven to be a "twin" of a contract that is an exact match on another chain:
//
//  1. The twin's Sourcify record must be an exact match: its runtime code and its metadata hash were both reproduced
//     from the verified source. The record says where the build's immutables sit.
//  2. The code on this chain (read from two RPC operators, which must agree) must equal the twin's code byte for byte
//     everywhere outside those immutables, the compiler's metadata included. An identical metadata hash means the same
//     sources and the same settings.
//  3. Where the metadata hash differs, the 32 bytes of the hash are the only other bytes allowed to differ, and the
//     hash on this chain must be the hash of the twin's verified metadata with exactly the one named change (another
//     `evmVersion`, another name for the source file): the same sources, with that one stated difference.
//  4. Every immutable must hold exactly the word expected on this chain, each in its own place (the twin's own words
//     say which immutable is which): the pinned router, the wrapped native coin and the access token for a settlement;
//     the chain id, the address itself, the EIP-712 name and version, the cached domain separator and the wrapped
//     native coin for a router.
//
// The routers that are exact matches on Sourcify themselves (Avalanche, Sonic, HyperEVM) go through the same checks
// against their own record. The settlement's access token on Monad and HyperEVM is shown to be 1inch's KycNFT build
// (its code, outside the immutables and the metadata hash); it is not a pinned contract.
// Monad's and Arc's routers and Arc's settlement differ from every verified build in a constant or in the compiler:
// scripts/verify-builds.mjs compiles them.
//
// Exits non-zero unless every check holds. Run after `pnpm build` (the pins come from dist).
//
//   node scripts/verify-twins.mjs [--only REGEX]        RPC_<chainId>=url[,url] replaces a chain's two public operators
import {FUSION_SETTLEMENTS, ONEINCH_CHAINS} from "../dist/index.js";
import {accessTokenWords, checkImmutables, immutableOffsets, metadataHash, metadataOf, onchainCode, routerWords, sameCode, settlementWords, sourcifyExact} from "./proof-lib.mjs";

const args = process.argv.slice(2);
const ONLY = args.includes("--only") ? new RegExp(args[args.indexOf("--only") + 1], "i") : null;

/** The settlement's access token (KycNFT) of the first rollout: 1inch's fusion-protocol README and `deployments/`. */
const ACCESS_TOKEN = "0xAccE550000863572B867E661647CD7D97b72C507";
/** The access token of the settlements at 0x6549…B30F: "Resolver Access Token" (RES), the same address on each chain. */
const ACCESS_TOKEN_2 = "0x826Ff268eE2d9e7e7275b780d0F4A9d7Aab0E533";

const chain = (id) => ONEINCH_CHAINS[id];
const settlement = (id) => FUSION_SETTLEMENTS[id][0];
const routerOf = (id) => ({address: chain(id).router, words: routerWords(id, chain(id).router, chain(id).wrappedNative)});
const settlementOf = (id, accessToken) => ({address: settlement(id), words: settlementWords(chain(id).router, chain(id).wrappedNative, accessToken)});
const accessTokenOf = (id, address) => ({address, words: accessTokenWords(id, address)});
/** Another `evmVersion` in the settings. */
const evmVersion = (version) => ({says: `with evmVersion "${version}"`, derive: (m) => ({...m, settings: {...m.settings, evmVersion: version}})});
/** The one source file under another name (the compilation target follows it). */
const sourceNamed = (path) => ({
  says: `with the source file named ${path}`,
  derive: (m) => {
    const [[old, source], ...rest] = Object.entries(m.sources);
    if (rest.length) throw new Error("the metadata names more than one source");
    return {...m, sources: {[path]: source}, settings: {...m.settings, compilationTarget: {[path]: m.settings.compilationTarget[old]}}};
  },
});

// what is proven, on which chain, against which exact match; `metadata` says how the metadata hash may differ.
const PROOFS = [
  {id: 43114, what: "router", ...routerOf(43114), twin: {id: 43114, ...routerOf(43114)}},
  {id: 43114, what: "Fusion settlement", ...settlementOf(43114, ACCESS_TOKEN), twin: {id: 59144, ...settlementOf(59144, ACCESS_TOKEN)}, metadata: evmVersion("paris")},
  {id: 146, what: "router", ...routerOf(146), twin: {id: 146, ...routerOf(146)}},
  {id: 146, what: "Fusion settlement", ...settlementOf(146, ACCESS_TOKEN), twin: {id: 8453, ...settlementOf(8453, ACCESS_TOKEN)}},
  {id: 130, what: "router", ...routerOf(130), twin: {id: 10, ...routerOf(10)}, metadata: sourceNamed("contracts/AggregationRouterV6.unichain.sol")},
  {id: 130, what: "Fusion settlement", ...settlementOf(130, ACCESS_TOKEN), twin: {id: 8453, ...settlementOf(8453, ACCESS_TOKEN)}},
  {id: 143, what: "Fusion settlement", ...settlementOf(143, ACCESS_TOKEN_2), twin: {id: 8453, ...settlementOf(8453, ACCESS_TOKEN)}},
  {id: 143, what: "access token (not pinned)", ...accessTokenOf(143, ACCESS_TOKEN_2), twin: {id: 8453, ...accessTokenOf(8453, ACCESS_TOKEN)}, metadata: "differs"},
  {id: 999, what: "router", ...routerOf(999), twin: {id: 999, ...routerOf(999)}},
  {id: 999, what: "Fusion settlement", ...settlementOf(999, ACCESS_TOKEN_2), twin: {id: 8453, ...settlementOf(8453, ACCESS_TOKEN)}},
  {id: 999, what: "access token (not pinned)", ...accessTokenOf(999, ACCESS_TOKEN_2), twin: {id: 8453, ...accessTokenOf(8453, ACCESS_TOKEN)}, metadata: "differs"},
];

const records = new Map();
const recordOf = (id, address) => {
  const key = `${id}:${address.toLowerCase()}`;
  if (!records.has(key)) records.set(key, sourcifyExact(id, address));
  return records.get(key);
};

async function prove(p) {
  const problems = [];
  const self = p.twin.id === p.id && p.twin.address.toLowerCase() === p.address.toLowerCase();
  const title = `${chain(p.id).name} · ${p.what} ${p.address}`;
  let lines = [];
  try {
    const twin = await recordOf(p.twin.id, p.twin.address);
    const {code, operators} = await onchainCode(p.id, p.address);
    lines.push(`  ${self ? "its own record" : `twin: ${chain(p.twin.id).name} ${p.twin.address}`} · ${twin.label}`);
    lines.push(`  code: ${code.length} B, the same from ${operators.join(" and ")}`);
    const masked = immutableOffsets(twin.refs);
    const mine = metadataOf(code), theirs = metadataOf(twin.code);
    if (sameCode(code, twin.code, masked)) {
      lines.push(`  identical to ${self ? "the record" : "the twin"} outside the immutables, metadata hash included (${mine.hash.slice(0, 8)}…, solc ${mine.solc})`);
      if (p.metadata) problems.push("the metadata hash was expected to differ: tighten this proof");
    } else if (!p.metadata) {
      problems.push("the code differs from the twin outside the immutables");
    } else if (!sameCode(code, twin.code, masked, mine.hashStart) || mine.hashStart !== theirs.hashStart) {
      problems.push("the code differs from the twin outside the immutables and the metadata hash");
    } else if (p.metadata === "differs") {
      lines.push(`  identical to the twin outside the immutables and the 32-byte metadata hash (${mine.hash.slice(0, 8)}…, solc ${mine.solc}); the hash is not reproduced`);
    } else {
      lines.push(`  identical to the twin outside the immutables and the 32-byte metadata hash (solc ${mine.solc})`);
      // The serialization is checked on the twin's own hash first.
      if (metadataHash(twin.metadata) !== theirs.hash) problems.push("the twin's metadata does not hash to the twin's metadata hash");
      else if (metadataHash(p.metadata.derive(twin.metadata)) !== mine.hash) problems.push(`the metadata hash is not the twin's metadata ${p.metadata.says}`);
      else lines.push(`  metadata hash ${mine.hash.slice(0, 8)}… = the hash of the twin's verified metadata ${p.metadata.says}`);
    }
    const checked = checkImmutables(code, twin.refs, {code: twin.code, refs: twin.refs, words: p.twin.words}, p.words, problems);
    lines = lines.concat(checked.lines);
  } catch (e) {
    problems.push(e instanceof Error ? e.message : String(e));
  }
  console.log(`${title}: ${problems.length ? "FAILED" : "proven"}`);
  for (const l of lines) console.log(l);
  for (const problem of problems) console.log(`  ✗ ${problem}`);
  return problems.length === 0;
}

let failed = 0;
for (const p of PROOFS.filter((x) => !ONLY || ONLY.test(`${x.id} ${chain(x.id).name} ${x.what}`))) if (!(await prove(p))) failed++;
console.log(failed ? `${failed} proof(s) failed` : "every proof holds");
process.exitCode = failed ? 1 : 0;
