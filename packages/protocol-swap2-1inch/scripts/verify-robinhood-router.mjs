#!/usr/bin/env node
// Read-only proof that the Robinhood Chain router 1inch's API settles through (ONEINCH_ROUTER_ROBINHOOD, source not
// published) is the verified AggregationRouterV6.robinhood.sol with both `_PERMIT2` constants set to the zero address.
//
//  1. Fetch the verified source and compiler settings from Sourcify (the canonical address on 4663, solc 0.8.30).
//  2. Compile it as is and compare with the canonical address's code (the method's own check), then with both
//     `_PERMIT2` constants zeroed and compare with ONEINCH_ROUTER_ROBINHOOD's code. Both comparisons mask only the
//     immutables (printed) and the trailing CBOR metadata.
//
//   npm i --prefix /tmp/solc-0.8.30 solc@0.8.30
//   SOLC=/tmp/solc-0.8.30/node_modules/solc node scripts/verify-robinhood-router.mjs [RPC]
import {createRequire} from "node:module";

const RPC = process.argv[2] ?? "https://rpc.mainnet.chain.robinhood.com";
const CANONICAL = "0x111111125421cA6dc452d289314280a0f8842A65";
const ROBINHOOD = "0x5A705DE8982235a7fa45bB83dCaCf03a211389C7";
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

function compare(label, built, onchain) {
  const cbor = (b) => b.readUInt16BE(b.length - 2) + 2;
  const masked = new Set();
  const values = [];
  for (const refs of Object.values(built.immutables)) {
    for (const {start, length} of refs) for (let i = start; i < start + length; i++) masked.add(i);
    values.push(`0x${onchain.subarray(refs[0].start, refs[0].start + refs[0].length).toString("hex")}`);
  }
  const n = built.code.length - cbor(built.code);
  let same = n === onchain.length - cbor(onchain);
  for (let i = 0; same && i < n; i++) if (!masked.has(i) && built.code[i] !== onchain[i]) same = false;
  console.log(`${label}: ${same ? "identical apart from immutables and metadata" : "DIFFERENT"} (${onchain.length} B)`);
  console.log(`  immutables: ${values.join(" ")}`);
  return same;
}

console.log(`Sourcify ${meta.match} · ${meta.compilation.fullyQualifiedName} · solc ${meta.compilation.compilerVersion}`);
const ok = compare(`${CANONICAL} (verified, as published)`, compile(false), await getCode(CANONICAL))
  & compare(`${ROBINHOOD} (the API's router, _PERMIT2 = 0)`, compile(true), await getCode(ROBINHOOD));
process.exitCode = ok ? 0 : 1;
