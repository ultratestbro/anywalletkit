#!/usr/bin/env node
// Records what the tests replay, verbatim. Read-only: nothing is signed or sent, no key, no Referer.
//
//   fixtures/api/chains.json        GET /chains
//   fixtures/router-code/<build>    the runtime code of one pinned router per build, read with eth_getCode
//   fixtures/quotes/<name>.json     GET /aggregator/{chainId} for a throwaway recipient, three per build — native in,
//                                   token → native, token → token — each with the swap simulated right after:
//                                   native in by eth_call with the sender funded by a state override; the two token
//                                   sales as one eth_simulateV1 block (the native-in swap, an exact approval, the sale)
//   fixtures/api/<name>.json        answers the module must refuse or classify: a fee answer (asked here with
//                                   convenienceFee — the module never sends it), and the API's errors
//
//   node scripts/record-fixtures.mjs [--recipient 0x…] [--only REGEX]
//
// The recipient is a throwaway address: `--recipient`, or one generated here whose key is dropped at once.
import {mkdirSync, writeFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {encodeFunctionData, getAddress, keccak256, parseAbi} from "viem";
import {generatePrivateKey, privateKeyToAddress} from "viem/accounts";
import {NATIVE, hex, nordsternGet, quotePath, rpc} from "./lib.mjs";
import {NORDSTERN_CHAINS, NORDSTERN_ROUTER_BUILDS, decodeNordsternHeader} from "../dist/index.js";

const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const ONLY = opt("--only") ? new RegExp(opt("--only"), "i") : null;
const ME = getAddress(opt("--recipient") ?? privateKeyToAddress(generatePrivateKey()));
const SLIPPAGE_BPS = 50;
const root = fileURLToPath(new URL("../fixtures/", import.meta.url));
for (const d of ["api", "quotes", "router-code"]) mkdirSync(`${root}${d}`, {recursive: true});
const save = (rel, value) => writeFileSync(`${root}${rel}`, `${JSON.stringify(value, null, 2)}\n`);
const ERC20 = parseAbi(["function approve(address, uint256)"]);
let failed = 0;

// One chain per router build. `stable` is sold in the two token cases; `other` is what the token → token case buys.
const BUILDS = [
  {build: "A", chainId: 8453, slug: "base", native: "eth", amount: 10n ** 16n, stable: ["usdc", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"], other: ["cbbtc", "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf"]},
  {build: "A2", chainId: 9745, slug: "plasma", native: "xpl", amount: 100n * 10n ** 18n, stable: ["usdt0", "0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb"], other: ["weth", "0x9895D81bB462A195b4922ED7De0e3ACD007c32CB"]},
  // USDT on Ethereum: its transferFrom returns nothing, which this build (IERC20Unsafe) is the one to accept.
  {build: "B", chainId: 1, slug: "ethereum", native: "eth", amount: 10n ** 16n, stable: ["usdt", "0xdAC17F958D2ee523a2206206994597C13D831ec7"], other: ["usdc", "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"]},
  {build: "C", chainId: 4663, slug: "robinhood", native: "eth", amount: 10n ** 16n, stable: ["usdg", "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168"], other: ["weth", "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73"]},
];
const wanted = (name) => !ONLY || ONLY.test(name);
const query = (src, dst, amount, extra = {}) => ({src, dst, amount: amount.toString(), recipient: ME, slippage: "0.50", ...extra});

async function chainFacts(chainId, data) {
  const h = decodeNordsternHeader(data);
  const [head, routerCode, executorCode] = await Promise.all([rpc(chainId, "eth_blockNumber", []), rpc(chainId, "eth_getCode", [NORDSTERN_CHAINS[chainId].router, "latest"]), rpc(chainId, "eth_getCode", [h.executor, "latest"])]);
  return {head: parseInt(head, 16), routerCodeHash: keccak256(routerCode), executor: h.executor, executorCodeHash: keccak256(executorCode), executorSize: (executorCode.length - 2) / 2};
}
const requestOf = (chainId, q) => ({chainId, src: q.src, dst: q.dst, amount: q.amount, recipient: q.recipient, slippageBps: SLIPPAGE_BPS, query: new URLSearchParams(q).toString()});

console.log(`recipient ${ME} (throwaway)`);
if (wanted("chains")) {
  const r = await nordsternGet("/chains");
  save("api/chains.json", {note: `GET /chains, recorded ${r.at} (no key, no headers).`, request: {path: "/chains"}, answer: {status: r.status, body: r.body}});
  console.log(`✓ api/chains.json: ${Object.keys(r.body ?? {}).length} chains`);
}

for (const b of BUILDS) {
  if (wanted(`router-code ${b.build}`)) {
    const code = await rpc(b.chainId, "eth_getCode", [NORDSTERN_CHAINS[b.chainId].router, "latest"]);
    const pin = NORDSTERN_ROUTER_BUILDS[b.build];
    if (keccak256(code) !== pin.codeHash) { failed++; console.log(`✗ router-code ${b.build}: the code on ${b.slug} does not hash to the pin`); continue; }
    save(`router-code/${b.build}.json`, {note: `Runtime code of the Nordstern router on ${NORDSTERN_CHAINS[b.chainId].name} (${NORDSTERN_CHAINS[b.chainId].router}), eth_getCode at "latest", read ${new Date().toISOString()}.`, build: b.build, chainId: b.chainId, router: NORDSTERN_CHAINS[b.chainId].router, codeHash: pin.codeHash, size: (code.length - 2) / 2, code});
    console.log(`✓ router-code/${b.build}.json: ${(code.length - 2) / 2} B`);
  }
  const [stableName, stable] = b.stable, [otherName, other] = b.other;
  const names = {a: `${b.slug}-${b.native}-${stableName}`, b: `${b.slug}-${stableName}-${b.native}`, c: `${b.slug}-${stableName}-${otherName}`};
  if (!Object.values(names).some(wanted)) continue;
  try {
    const router = NORDSTERN_CHAINS[b.chainId].router;
    const qa = query(NATIVE, stable, b.amount);
    const a = await nordsternGet(quotePath(b.chainId, qa));
    if (a.status !== 200) throw new Error(`${names.a}: HTTP ${a.status} ${JSON.stringify(a.body ?? a.text).slice(0, 160)}`);
    const sold = BigInt(a.body.minToAmount);
    const qb = query(stable, NATIVE, sold), qc = query(stable, other, sold);
    const bq = await nordsternGet(quotePath(b.chainId, qb));
    const cq = await nordsternGet(quotePath(b.chainId, qc));
    for (const [n, r] of [[names.b, bq], [names.c, cq]]) if (r.status !== 200) throw new Error(`${n}: HTTP ${r.status} ${JSON.stringify(r.body ?? r.text).slice(0, 160)}`);
    const fund = {[ME]: {balance: hex(10n ** 24n)}};
    const swapA = {from: ME, to: router, data: a.body.tx.data, value: hex(a.body.tx.value)};
    // Native in: the call alone.
    const outA = BigInt(await rpc(b.chainId, "eth_call", [swapA, "latest", fund]));
    const gasA = parseInt(await rpc(b.chainId, "eth_estimateGas", [swapA, "latest", fund]), 16);
    // The token sales: the wallet first buys the token (the native-in swap), approves exactly what it sells, then sells it.
    const sale = async (q) => {
      const calls = [swapA, {from: ME, to: stable, data: encodeFunctionData({abi: ERC20, functionName: "approve", args: [router, sold]})}, {from: ME, to: router, data: q.body.tx.data, value: "0x0"}];
      const ran = (await rpc(b.chainId, "eth_simulateV1", [{blockStateCalls: [{stateOverrides: fund, calls}], validation: false}, "latest"]))[0].calls;
      if (ran.some((c) => c.status !== "0x1")) throw new Error(`simulated block failed: ${ran.map((c) => c.status).join(",")}`);
      return {method: "eth_simulateV1", steps: ["native-in swap", "approve(router, amount)", "this swap"], sender: ME, out: BigInt(ran[2].returnData).toString(), gasUsed: parseInt(ran[2].gasUsed, 16)};
    };
    const simB = await sale(bq), simC = await sale(cq);
    const how = "simulated: the swap run for the recipient right after the answer, at the latest block, never sent.";
    if (wanted(names.a)) save(`quotes/${names.a}.json`, {note: `Nordstern GET /aggregator/${b.chainId} recorded ${a.at} for a throwaway recipient (no key, no headers). Native coin in. ${how}`, build: b.build, request: requestOf(b.chainId, qa), answer: {status: a.status, body: a.body}, chain: await chainFacts(b.chainId, a.body.tx.data), simulated: {method: "eth_call (sender funded by a state override)", sender: ME, out: outA.toString(), gasEstimate: gasA}});
    if (wanted(names.b)) save(`quotes/${names.b}.json`, {note: `Nordstern GET /aggregator/${b.chainId} recorded ${bq.at} for a throwaway recipient (no key, no headers). ERC-20 in, native coin out. ${how}`, build: b.build, request: requestOf(b.chainId, qb), answer: {status: bq.status, body: bq.body}, chain: await chainFacts(b.chainId, bq.body.tx.data), simulated: simB});
    if (wanted(names.c)) save(`quotes/${names.c}.json`, {note: `Nordstern GET /aggregator/${b.chainId} recorded ${cq.at} for a throwaway recipient (no key, no headers). ERC-20 in, ERC-20 out. ${how}`, build: b.build, request: requestOf(b.chainId, qc), answer: {status: cq.status, body: cq.body}, chain: await chainFacts(b.chainId, cq.body.tx.data), simulated: simC});
    console.log(`✓ ${b.build} ${b.slug}: ${names.a} out ${outA} (quote ${a.body.toAmount}), ${names.b} out ${simB.out} (quote ${bq.body.toAmount}), ${names.c} out ${simC.out} (quote ${cq.body.toAmount})`);
  } catch (e) {
    failed++;
    console.log(`✗ ${b.build} ${b.slug}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// Native in on the second chain of build A2 (Monad's public RPCs serve no eth_simulateV1), and a split route on Base.
const SINGLES = [
  ["monad-mon-usdc", "A2", 143, NATIVE, "0x754704Bc059F8C67012fEd69BC8A327a5aafb603", 1000n * 10n ** 18n],
  ["base-eth-usdc-large", "A", 8453, NATIVE, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", 300n * 10n ** 18n],
];
for (const [name, build, chainId, src, dst, amount] of SINGLES.filter(([n]) => wanted(n))) {
  try {
    const q = query(src, dst, amount);
    const r = await nordsternGet(quotePath(chainId, q));
    if (r.status !== 200) throw new Error(`HTTP ${r.status} ${JSON.stringify(r.body ?? r.text).slice(0, 160)}`);
    const call = {from: ME, to: NORDSTERN_CHAINS[chainId].router, data: r.body.tx.data, value: hex(r.body.tx.value)};
    const out = BigInt(await rpc(chainId, "eth_call", [call, "latest", {[ME]: {balance: hex(amount + 10n ** 24n)}}]));
    save(`quotes/${name}.json`, {note: `Nordstern GET /aggregator/${chainId} recorded ${r.at} for a throwaway recipient (no key, no headers). Native coin in. simulated: the swap run for the recipient right after the answer, at the latest block, never sent.`, build, request: requestOf(chainId, q), answer: {status: r.status, body: r.body}, chain: await chainFacts(chainId, r.body.tx.data), simulated: {method: "eth_call (sender funded by a state override)", sender: ME, out: out.toString()}});
    console.log(`✓ ${name}: out ${out} (quote ${r.body.toAmount}), ${r.body.tx.data.length / 2 - 1} B calldata, ${r.body.swaps.length} legs`);
  } catch (e) {
    failed++;
    console.log(`✗ ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// Answers the module refuses or classifies. The fee case is asked HERE with convenienceFee; the module never sends it.
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const OTHERS = [
  ["fee-answer", 8453, query(NATIVE, USDC, 10n ** 16n, {convenienceFee: "0.5", convenienceFeeRecipient: "0x000000000000000000000000000000000000dEaD"}), "A 200 answer WITH an integrator fee (0.5 %, recipient the dead address). The module asks for no fee and must refuse an answer that carries one."],
  ["error-unknown-token", 8453, query("0x000000000000000000000000000000000000bEEF", USDC, 10n ** 18n), "422: a token without liquidity."],
  ["error-no-route", 14, query(NATIVE, "0xe7cd86e13AC4309349F30B3435a9d337750fC82D", 1500n * 10n ** 18n), "422: no route for the pair and amount (Flare, FLR → USDT0, 2026-12-09)."],
  ["error-capacity", 8453, query(NATIVE, USDC, 1n << 127n), "422: more input than the pools can take."],
  ["error-simulation", 42220, query("0xcebA9300f2b948710d2653dD7B07f33A8B32118C", NATIVE, 20_000_000n), "422: Nordstern's own simulation of the route reverted (Celo, USDC → the native sentinel)."],
  ["error-same-token", 8453, query(USDC, USDC, 1_000_000n), "403: src == dst."],
  ["error-amount-zero", 8453, query(NATIVE, USDC, 0n), "400: an invalid parameter."],
  ["error-chain", 5042, query(NATIVE, USDC, 1n), "404: a chain Nordstern does not serve (Arc); the body is not JSON."],
];
for (const [name, chainId, q, what] of OTHERS.filter(([n]) => wanted(n))) {
  const r = await nordsternGet(quotePath(chainId, q));
  save(`api/${name}.json`, {note: `Nordstern GET /aggregator/${chainId} recorded ${r.at} for a throwaway recipient (no key, no headers). ${what}`, request: {chainId, ...q}, answer: {status: r.status, ...(r.body !== undefined ? {body: r.body} : {text: r.text})}});
  console.log(`✓ api/${name}.json: HTTP ${r.status} ${r.body?.error ? String(r.body.error).slice(0, 110) : r.body ? "a quote" : "(no JSON body)"}`);
}
console.log(failed ? `\n${failed} case(s) not recorded` : "\nall recorded");
process.exit(failed ? 1 : 0);
