#!/usr/bin/env node
// Read-only proofs, with solc 0.8.30, of the contracts this module pins on Monad and Arc that are no twin of a
// verified contract (scripts/verify-twins.mjs): they differ from every exact match on Sourcify in one constant, or in
// the compiler version. Each is rebuilt from a Sourcify exact match with exactly one named change and compared with
// the code on the chain, read from two RPC operators that must agree:
//
//  - Monad's router (the canonical address) and Arc's router (ONEINCH_ROUTER_ARC): HyperEVM's verified
//    AggregationRouterV6.hyperevm.sol, built with solc 0.8.30, with only its `_WETH` constant set to the chain's
//    wrapped native coin. Byte for byte apart from the immutables and the metadata hash (the published file names the
//    network, so its hash cannot be reproduced from HyperEVM's). The method's own check comes first: the source as
//    published must compile to HyperEVM's router exactly, metadata hash included.
//  - Arc's Fusion settlement: the verified SimpleSettlement sources (Base's record, built with solc 0.8.23) with only
//    their `pragma solidity 0.8.23;` lines moved to 0.8.30, compiled with the record's own settings. Byte for byte
//    outside the immutables, metadata hash included: the code on Arc carries the hash of exactly these sources and
//    settings.
//  - The settlement's access token on Arc (not a pinned contract): the verified KycNFT sources with the same pragma
//    change. Byte for byte apart from the immutables and the metadata hash.
//
// Every immutable must hold exactly the word expected on its chain, each in its own place (the verified record's own
// words say which immutable is which): the chain id, the address itself, the EIP-712 name and version, the cached
// domain separator and the wrapped native coin for a router; the pinned router, the wrapped native coin and the access
// token for the settlement.
//
// Exits non-zero unless every check holds. Run after `pnpm build` (the pins come from dist).
//
//   npm i --prefix /tmp/solc-0.8.30 solc@0.8.30
//   SOLC=/tmp/solc-0.8.30/node_modules/solc node scripts/verify-builds.mjs [--only REGEX]
//   RPC_<chainId>=url[,url] replaces a chain's two public operators
import {createRequire} from "node:module";
import {getAddress} from "viem";
import {FUSION_SETTLEMENTS, ONEINCH_CHAINS, ONEINCH_ROUTER_HYPEREVM} from "../dist/index.js";
import {accessTokenWords, checkImmutables, immutableOffsets, metadataOf, onchainCode, routerWords, sameCode, settlementWords, sourcifyExact} from "./proof-lib.mjs";

const args = process.argv.slice(2);
const ONLY = args.includes("--only") ? new RegExp(args[args.indexOf("--only") + 1], "i") : null;
const solc = createRequire(import.meta.url)(process.env.SOLC ?? "solc");
if (!solc.version().startsWith("0.8.30+")) throw new Error(`solc ${solc.version()}: 0.8.30 is needed`);

/** The settlement's access token (KycNFT) of the first rollout, and the one of the settlements at 0x6549…B30F. */
const ACCESS_TOKEN = "0xAccE550000863572B867E661647CD7D97b72C507";
const ACCESS_TOKEN_2 = "0x826Ff268eE2d9e7e7275b780d0F4A9d7Aab0E533";
const HYPEREVM = 999, BASE = 8453, MONAD = 143, ARC = 5042;
const chain = (id) => ONEINCH_CHAINS[id];
const routerOf = (id) => ({address: chain(id).router, words: routerWords(id, chain(id).router, chain(id).wrappedNative)});
const settlementOf = (id, accessToken) => ({address: FUSION_SETTLEMENTS[id][0], words: settlementWords(chain(id).router, chain(id).wrappedNative, accessToken)});
const accessTokenOf = (id, address) => ({address, words: accessTokenWords(id, address)});

/** Replaces `from` by `to` in the sources, and refuses unless it occurs exactly `count` times. */
function replacing(from, to, count) {
  return (sources) => {
    let hits = 0;
    const out = Object.fromEntries(Object.entries(sources).map(([path, {content}]) => {
      const parts = content.split(from);
      hits += parts.length - 1;
      return [path, {content: parts.join(to)}];
    }));
    if (hits !== count) throw new Error(`expected ${count} of "${from}" in the verified source, found ${hits}`);
    return out;
  };
}
const WETH_CONSTANT = "address private constant _WETH = 0x5555555555555555555555555555555555555555;";
const wethConstant = (id) => ({says: `with the _WETH constant set to ${getAddress(chain(id).wrappedNative)}`, edit: replacing(WETH_CONSTANT, `address private constant _WETH = ${getAddress(chain(id).wrappedNative)};`, 1)});
const PRAGMA = {says: "with `pragma solidity 0.8.23;` moved to 0.8.30", edit: null};

// what is proven, on which chain, from which exact match with which change; `metadata: true` requires the hash too.
const PROOFS = [
  {id: HYPEREVM, what: "router (the method's own check)", ...routerOf(HYPEREVM), from: {id: HYPEREVM, ...routerOf(HYPEREVM)}, change: null, metadata: true},
  {id: MONAD, what: "router", ...routerOf(MONAD), from: {id: HYPEREVM, ...routerOf(HYPEREVM)}, change: wethConstant(MONAD)},
  {id: ARC, what: "router", ...routerOf(ARC), from: {id: HYPEREVM, ...routerOf(HYPEREVM)}, change: wethConstant(ARC)},
  {id: ARC, what: "Fusion settlement", ...settlementOf(ARC, ACCESS_TOKEN_2), from: {id: BASE, ...settlementOf(BASE, ACCESS_TOKEN)}, change: PRAGMA, pragmas: 4, metadata: true},
  {id: ARC, what: "access token (not pinned)", ...accessTokenOf(ARC, ACCESS_TOKEN_2), from: {id: BASE, ...accessTokenOf(BASE, ACCESS_TOKEN)}, change: PRAGMA, pragmas: 1},
];
if (chain(HYPEREVM).router !== ONEINCH_ROUTER_HYPEREVM) throw new Error("HyperEVM's pinned router is not ONEINCH_ROUTER_HYPEREVM");

const records = new Map();
const recordOf = (id, address) => {
  const key = `${id}:${address.toLowerCase()}`;
  if (!records.has(key)) records.set(key, sourcifyExact(id, address));
  return records.get(key);
};

/** The record's sources, with the change, compiled with the record's own settings. */
function compile(record, p) {
  const [file, name] = record.compilation.fullyQualifiedName.split(":");
  const edit = p.change === PRAGMA ? replacing("pragma solidity 0.8.23;", "pragma solidity 0.8.30;", p.pragmas) : p.change?.edit;
  const sources = Object.fromEntries(Object.entries(record.sources).map(([path, {content}]) => [path, {content}]));
  const settings = {...record.compilation.compilerSettings, outputSelection: {[file]: {[name]: ["evm.deployedBytecode.object", "evm.deployedBytecode.immutableReferences"]}}};
  const out = JSON.parse(solc.compile(JSON.stringify({language: "Solidity", sources: edit ? edit(sources) : sources, settings})));
  const errors = (out.errors ?? []).filter((e) => e.severity === "error");
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join("\n"));
  const c = out.contracts[file][name].evm.deployedBytecode;
  return {code: Buffer.from(c.object, "hex"), refs: c.immutableReferences};
}

async function prove(p) {
  const problems = [];
  let lines = [];
  try {
    const record = await recordOf(p.from.id, p.from.address);
    const built = compile(record, p);
    const {code, operators} = await onchainCode(p.id, p.address);
    lines.push(`  source: ${chain(p.from.id).name} ${p.from.address} · ${record.label}`);
    lines.push(`  built with solc ${solc.version().split("+")[0]}${p.change ? ` ${p.change.says}` : ", as published"}: ${built.code.length} B`);
    lines.push(`  code: ${code.length} B, the same from ${operators.join(" and ")}`);
    const masked = immutableOffsets(built.refs);
    const mine = metadataOf(code), theirs = metadataOf(built.code);
    if (sameCode(code, built.code, masked)) {
      lines.push(`  identical to the build outside the immutables, metadata hash included (${mine.hash.slice(0, 8)}…, solc ${mine.solc})`);
    } else if (p.metadata) {
      problems.push("the code differs from the build outside the immutables (the metadata hash must match too)");
    } else if (!sameCode(code, built.code, masked, mine.hashStart) || mine.hashStart !== theirs.hashStart) {
      problems.push("the code differs from the build outside the immutables and the metadata hash");
    } else {
      lines.push(`  identical to the build outside the immutables and the 32-byte metadata hash (${mine.hash.slice(0, 8)}…, solc ${mine.solc})`);
    }
    // Which immutable is which comes from the verified record: the same source has the same immutable ids.
    const checked = checkImmutables(code, built.refs, {code: record.code, refs: record.refs, words: p.from.words}, p.words, problems);
    lines = lines.concat(checked.lines);
  } catch (e) {
    problems.push(e instanceof Error ? e.message : String(e));
  }
  console.log(`${chain(p.id).name} · ${p.what} ${p.address}: ${problems.length ? "FAILED" : "proven"}`);
  for (const l of lines) console.log(l);
  for (const problem of problems) console.log(`  ✗ ${problem}`);
  return problems.length === 0;
}

let failed = 0;
for (const p of PROOFS.filter((x) => !ONLY || ONLY.test(`${x.id} ${chain(x.id).name} ${x.what}`))) if (!(await prove(p))) failed++;
console.log(failed ? `${failed} proof(s) failed` : "every proof holds");
process.exitCode = failed ? 1 : 0;
