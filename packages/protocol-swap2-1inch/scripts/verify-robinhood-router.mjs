#!/usr/bin/env node
// Read-only proof that the Robinhood Chain router 1inch's API settles through (ONEINCH_ROUTER_ROBINHOOD, source not
// published) is the verified AggregationRouterV6.robinhood.sol with both `_PERMIT2` constants set to the zero address.
//
//  1. Fetch the verified source and compiler settings from Sourcify (the canonical address on 4663, solc 0.8.30).
//  2. Compile it as is and compare with the canonical address's code (the method's own check), then with both
//     `_PERMIT2` constants zeroed and compare with ONEINCH_ROUTER_ROBINHOOD's code. Both comparisons mask only the
//     immutables and the trailing CBOR metadata.
//  3. Assert the masked immutables: every occurrence of each holds the same word, and the words are exactly chain id
//     4663, the contract's own address, ONEINCH_CHAINS[4663].wrappedNative, and the EIP-712 domain "1inch Aggregation
//     Router" / "6" for that address on 4663 (name and version hashes, short strings, cached domain separator).
//
// Exits non-zero unless every check holds. Run after `pnpm build` (it reads the pinned addresses from dist).
//
//   npm i --prefix /tmp/solc-0.8.30 solc@0.8.30
//   SOLC=/tmp/solc-0.8.30/node_modules/solc node scripts/verify-robinhood-router.mjs [RPC]
import {createRequire} from "node:module";
import {encodeAbiParameters, keccak256, padHex, stringToHex, toHex} from "viem";
import {ONEINCH_CHAINS, ONEINCH_ROUTER_ROBINHOOD} from "../dist/index.js";

const RPC = process.argv[2] ?? "https://rpc.mainnet.chain.robinhood.com";
const CANONICAL = "0x111111125421cA6dc452d289314280a0f8842A65";
const ROBINHOOD = ONEINCH_ROUTER_ROBINHOOD;
const CHAIN_ID = 4663;
const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
const solc = createRequire(import.meta.url)(process.env.SOLC ?? "solc");
if (!solc.version().startsWith("0.8.30+")) throw new Error(`solc ${solc.version()}: 0.8.30 is needed`);

const meta = await (await fetch(`https://sourcify.dev/server/v2/contract/4663/${CANONICAL}?fields=all`)).json();
const [file, name] = meta.compilation.fullyQualifiedName.split(":");
const getCode = async (address) => {
  const res = await fetch(RPC, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [address, "latest"]})});
  return Buffer.from((await res.json()).result.slice(2), "hex");
};

function compile(zeroPermit2) {
  const sources = {};
  for (const [path, {content}] of Object.entries(meta.sources)) {
    const hits = content.split(`_PERMIT2 = ${PERMIT2};`).length - 1;
    if (zeroPermit2 && hits !== 2) throw new Error(`expected 2 _PERMIT2 constants, found ${hits}`);
    sources[path] = {content: zeroPermit2 ? content.split(`_PERMIT2 = ${PERMIT2};`).join("_PERMIT2 = 0x0000000000000000000000000000000000000000;") : content};
  }
  const settings = {...meta.compilation.compilerSettings, outputSelection: {[file]: {[name]: ["evm.deployedBytecode.object", "evm.deployedBytecode.immutableReferences"]}}};
  const out = JSON.parse(solc.compile(JSON.stringify({language: "Solidity", sources, settings})));
  const errors = (out.errors ?? []).filter((e) => e.severity === "error");
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join("\n"));
  const c = out.contracts[file][name].evm.deployedBytecode;
  return {code: Buffer.from(c.object, "hex"), immutables: c.immutableReferences};
}

/** The words the router's immutables must hold at `address` on Robinhood Chain (OpenZeppelin EIP712 + the router's WETH). */
function expectedImmutables(address) {
  const word = (hex) => padHex(hex, {size: 32}).toLowerCase();
  // OpenZeppelin ShortString: the bytes left-aligned, the length in the last byte.
  const shortString = (text) => {
    const bytes = stringToHex(text).slice(2);
    return `0x${bytes.padEnd(62, "0")}${(bytes.length / 2).toString(16).padStart(2, "0")}`;
  };
  const nameHash = keccak256(stringToHex("1inch Aggregation Router"));
  const versionHash = keccak256(stringToHex("6"));
  const typeHash = keccak256(stringToHex("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"));
  const separator = keccak256(encodeAbiParameters([{type: "bytes32"}, {type: "bytes32"}, {type: "bytes32"}, {type: "uint256"}, {type: "address"}], [typeHash, nameHash, versionHash, BigInt(CHAIN_ID), address]));
  return new Map([
    [separator.toLowerCase(), "cached EIP-712 domain separator"],
    [word(toHex(CHAIN_ID)), "chain id 4663"],
    [word(address), "the contract's own address"],
    [nameHash.toLowerCase(), "hash of the name \"1inch Aggregation Router\""],
    [versionHash.toLowerCase(), "hash of the version \"6\""],
    [shortString("1inch Aggregation Router"), "the name as a short string"],
    [shortString("6"), "the version as a short string"],
    [word(ONEINCH_CHAINS[CHAIN_ID].wrappedNative), "WETH (ONEINCH_CHAINS[4663].wrappedNative)"],
  ]);
}

function compare(label, address, built, onchain) {
  const cbor = (b) => b.readUInt16BE(b.length - 2) + 2;
  const masked = new Set();
  const problems = [];
  const found = new Map();
  for (const [id, refs] of Object.entries(built.immutables)) {
    const words = refs.map(({start, length}) => {
      for (let i = start; i < start + length; i++) masked.add(i);
      return `0x${onchain.subarray(start, start + length).toString("hex")}`;
    });
    if (new Set(words).size !== 1) problems.push(`immutable ${id} holds different words at its ${refs.length} occurrences`);
    found.set(id, words[0]);
  }
  const n = built.code.length - cbor(built.code);
  let same = n === onchain.length - cbor(onchain);
  for (let i = 0; same && i < n; i++) if (!masked.has(i) && built.code[i] !== onchain[i]) same = false;
  if (!same) problems.push("the code differs outside the immutables and the metadata");
  // Exactly the expected words, each once: no unexpected immutable, none missing.
  const expected = expectedImmutables(address);
  const seen = new Set();
  for (const [id, value] of found) {
    if (!expected.has(value)) problems.push(`immutable ${id} holds an unexpected word ${value}`);
    else if (seen.has(value)) problems.push(`two immutables hold ${expected.get(value)}`);
    seen.add(value);
  }
  for (const [value, what] of expected) if (!seen.has(value)) problems.push(`no immutable holds ${what}`);
  console.log(`${label}: ${problems.length ? "FAILED" : "identical apart from the metadata; immutables as expected"} (${onchain.length} B)`);
  for (const [id, value] of found) console.log(`  ${id}: ${expected.get(value) ?? "?"}`);
  for (const p of problems) console.log(`  ✗ ${p}`);
  return problems.length === 0;
}

console.log(`Sourcify ${meta.match} · ${meta.compilation.fullyQualifiedName} · solc ${meta.compilation.compilerVersion}`);
const asPublished = compare(`${CANONICAL} (verified, as published)`, CANONICAL, compile(false), await getCode(CANONICAL));
const apiRouter = compare(`${ROBINHOOD} (the API's router, _PERMIT2 = 0)`, ROBINHOOD, compile(true), await getCode(ROBINHOOD));
const ok = asPublished && apiRouter;
process.exitCode = ok ? 0 : 1;
