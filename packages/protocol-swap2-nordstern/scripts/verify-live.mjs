#!/usr/bin/env node
// Read-only. Nothing is signed or sent; no key, no Referer; the recipient is a throwaway address made here (its key is
// dropped at once) unless --recipient names one. Public RPCs (RPC_<chainId> overrides) and Nordstern's public API,
// asked at most once per 1.2 s.
//
//  0. GET /chains: every pinned chain is still listed with the pinned router; catalog chains Nordstern has started to
//     serve are named.
//  1. Per chain, on chain: eth_chainId, the router's code hash against its pinned build on every endpoint that answers,
//     and its EIP-1967 slots (empty: not a proxy).
//  2. Per chain, a live swap each way, through the provider (so every check of the module runs on a real answer: the
//     header against the request, the router's code hash, the executor's code) and then nordsternVerifyQuote:
//       native → stablecoin   sender = recipient = the throwaway address; simulated by the provider itself (eth_call,
//                             the sender funded by a state override)
//       stablecoin → native   sender = the throwaway address, recipient = a SECOND throwaway address, so that what the
//                             recipient receives can be read from its own balance, untouched by the sender's gas.
//                             Simulated here: as one eth_simulateV1 block — the sender given the token by a storage
//                             override, an exact approval, the swap — with the recipient's balance read before and
//                             after; where the token's balance slot is not found, the block buys the token first
//                             with the native-in swap; on an RPC without eth_simulateV1, by eth_call with the token's
//                             balance and allowance slots overridden (then the figure is the router's return value).
//                             Storage slots are found on chain by probing, never taken from the API.
//     What the recipient received is compared with the quote. The executor the answer names is compared with the ones
//     recorded in src/pins.ts: a new one is a warning line (the module does not pin it).
//
//   node scripts/verify-live.mjs [--only REGEX] [--no-chain] [--no-quotes] [--recipient 0x…]
//
// A line starting with ✗ fails the run (exit 1). A line with WARN does not.
import {encodeFunctionData, getAddress, keccak256, parseAbi, parseUnits} from "viem";
import {generatePrivateKey, privateKeyToAddress} from "viem/accounts";
import {CC_SOURCE_CHAINS} from "@anywalletkit/swap2-assets";
import {MULTICALL3, hex, nordsternGet, rpc, rpcAt, rpcUrlsFor, sleep} from "./lib.mjs";
import {NORDSTERN_CHAINS, NORDSTERN_EXECUTORS_OBSERVED, NORDSTERN_ROUTER_BUILDS, decodeNordsternHeader, nordsternNativeSwaps, nordsternProvider, nordsternVerifyQuote} from "../dist/index.js";

const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const ONLY = opt("--only") ? new RegExp(opt("--only"), "i") : null;
const ME = getAddress(opt("--recipient") ?? privateKeyToAddress(generatePrivateKey()));
/** Receives the token sales, so its balance shows exactly what a recipient gets (the sender's gas does not touch it). */
const RECIPIENT = getAddress(privateKeyToAddress(generatePrivateKey()));
const ids = Object.keys(NORDSTERN_CHAINS).map(Number).filter((id) => !ONLY || ONLY.test(`${id} ${NORDSTERN_CHAINS[id].name}`));
const ZERO = "0x0000000000000000000000000000000000000000";
const SLIPPAGE_BPS = 50;
let failed = 0, warned = 0;
const bad = (msg) => { failed++; console.log(`  ✗ ${msg}`); };
const warn = (msg) => { warned++; console.log(`  WARN ${msg}`); };
const bps = (got, quoted) => `${(Number(((got - quoted) * 1_000_000n) / quoted) / 100).toFixed(2)} bps`;
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function allowance(address, address) view returns (uint256)", "function approve(address, uint256)"]);
const MC3 = parseAbi(["function getEthBalance(address) view returns (uint256)"]);
const call = (abi, functionName, a) => encodeFunctionData({abi, functionName, args: a});

console.log(`sender ${ME}, second recipient ${RECIPIENT} (both throwaway)`);

if (!args.includes("--no-chain")) {
  console.log("0. Nordstern's chain list");
  const list = await nordsternGet("/chains");
  if (list.status !== 200 || !list.body) bad(`GET /chains answered HTTP ${list.status}`);
  else {
    for (const id of ids) {
      const row = list.body[id];
      if (!row) bad(`${NORDSTERN_CHAINS[id].name} (${id}) left Nordstern's chain list`);
      else if (String(row.RouterAddress).toLowerCase() !== NORDSTERN_CHAINS[id].router.toLowerCase()) bad(`${NORDSTERN_CHAINS[id].name}: the API now names router ${String(row.RouterAddress).slice(0, 42)}, the pin is ${NORDSTERN_CHAINS[id].router}`);
    }
    const catalog = CC_SOURCE_CHAINS.filter((c) => c.caip2.startsWith("eip155:")).map((c) => Number(c.caip2.slice(7)));
    const unpinned = catalog.filter((id) => list.body[id] && !NORDSTERN_CHAINS[id]);
    console.log(`  ${Object.keys(list.body).length} chains listed; ${ids.length} pinned ones checked${unpinned.length ? `; served but without a pin here: ${unpinned.join(", ")}` : ""}`);
  }

  console.log("1. routers on chain");
  const SLOTS = ["0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc", "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103", "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50"];
  for (const id of ids) {
    const c = NORDSTERN_CHAINS[id], pin = NORDSTERN_ROUTER_BUILDS[c.build];
    let answered = 0;
    const notes = [];
    for (const url of rpcUrlsFor(id)) {
      try {
        const chainId = parseInt(await rpcAt(url, "eth_chainId", []), 16);
        const code = await rpcAt(url, "eth_getCode", [c.router, "latest"]);
        const slots = await Promise.all(SLOTS.map((s) => rpcAt(url, "eth_getStorageAt", [c.router, s, "latest"])));
        answered++;
        if (chainId !== id) notes.push(`an endpoint answers for chain ${chainId}`);
        if (code.length <= 2 || keccak256(code) !== pin.codeHash) notes.push(`code hash ${code.length > 2 ? keccak256(code) : "(no code)"} is not build ${c.build}`);
        if (!slots.every((v) => /^0x0*$/.test(v))) notes.push("an EIP-1967 slot is set");
      } catch {
        // this endpoint did not answer; another one may
      }
    }
    if (!answered) bad(`${c.name}: no RPC answered`);
    else if (notes.length) bad(`${c.name}: ${[...new Set(notes)].join("; ")}`);
    else console.log(`  ✓ ${c.name}: router ${c.router}, build ${c.build} (${pin.size} B) on ${answered} endpoint${answered > 1 ? "s" : ""}, no proxy slots`);
  }
}

// About $15–30 of each native coin: only the order of magnitude matters.
const NATIVE_AMOUNT = {ETH: "0.01", BNB: "0.04", POL: "100", xDAI: "25", MON: "1000", S: "150", HYPE: "0.5", AVAX: "1", BERA: "20", FLR: "1500", SEI: "100", MNT: "30", XPL: "150"};
const OZ_ERC20_STORAGE = 0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n;
const word = (v) => BigInt(v).toString(16).padStart(64, "0");
const slotOf = (...words) => keccak256(`0x${words.map(word).join("")}`);

/**
 * The storage slots of `holder`'s balance and of its allowance to `spender`. Candidates: the slots the token's own
 * `balanceOf` / `allowance` call touches (eth_createAccessList, where the node serves it), then the usual layouts (a
 * mapping at slots 0–20, key first or slot first, and OpenZeppelin's namespaced ERC-20 storage). A candidate is the
 * slot when the token's own call answers the value written there under an override. Null when none does.
 */
async function findSlots(id, token, holder, spender) {
  const MAGIC = 0x1234567890abcdef1234567n;
  const read = async (data, slot) => {
    try { return BigInt(await rpc(id, "eth_call", [{to: token, data}, "latest", {[token]: {stateDiff: {[slot]: `0x${word(MAGIC)}`}}}])); } catch { return null; }
  };
  const touched = async (data) => {
    try {
      // No sender: some nodes (Flare) will not build a list for an account that cannot pay for the call.
      const r = await rpc(id, "eth_createAccessList", [{to: token, data, gas: "0x7a120"}, "latest"]);
      return (r.accessList ?? []).filter((e) => e.address.toLowerCase() === token.toLowerCase()).flatMap((e) => e.storageKeys);
    } catch { return []; }
  };
  // Slots 51 / 101 / 151 / 201: where OpenZeppelin's upgradeable ERC-20 (v4) lands behind its storage gaps.
  const bases = [...Array.from({length: 21}, (_, i) => BigInt(i)), 51n, 101n, 151n, 201n, OZ_ERC20_STORAGE];
  const find = async (data, guesses) => {
    for (const slot of [...(await touched(data)), ...guesses]) if ((await read(data, slot)) === MAGIC) return slot;
    return null;
  };
  const balance = await find(call(ERC20, "balanceOf", [holder]), bases.flatMap((base) => [slotOf(holder, base), slotOf(base, holder)]));
  const allowance = await find(call(ERC20, "allowance", [holder, spender]), [...bases, 52n, 102n, 152n, 202n, OZ_ERC20_STORAGE + 1n].map((base) => slotOf(spender, BigInt(slotOf(holder, base)))));
  return {balance, allowance};
}

if (!args.includes("--no-quotes")) {
  console.log("2. live swaps, checked by the module and simulated for the throwaway address");
  const rpcUrls = Object.fromEntries(ids.map((id) => [id, rpcUrlsFor(id)]));
  const nordstern = nordsternProvider({enabled: true, rpcUrls});
  let lastAsk = 0;
  /** An execution quote through the provider (paced), held to the request again by nordsternVerifyQuote. */
  const quote = async (caip2, from, to, amount, recipient = ME) => {
    const wait = 1_200 - (Date.now() - lastAsk);
    if (wait > 0) await sleep(wait);
    lastAsk = Date.now();
    const why = [];
    const params = {sourceChain: caip2, sourceToken: from.symbol, destChain: caip2, destToken: to.contract ?? ZERO, amountIn: amount.toString(), destAddress: recipient, refundAddress: ME, sender: ME, slippageBps: SLIPPAGE_BPS, dry: false, onRefusal: (text, info) => why.push({text, reason: info?.reason})};
    const q = await nordstern.getQuote(params);
    if (!q) return {refused: why[0] ?? {text: "no quote"}};
    const verdict = nordsternVerifyQuote(params, q);
    return verdict ? {refused: {text: `nordsternVerifyQuote: ${verdict}`}} : {q, header: decodeNordsternHeader(q.txRequest.data)};
  };
  const executorNote = (id, name, header) => {
    const seen = NORDSTERN_EXECUTORS_OBSERVED[id];
    if (seen && seen.address.toLowerCase() === header.executor.toLowerCase()) return;
    warn(`${name}: executor ${header.executor} not found in the list observed on 2026-12-09 (${seen?.address ?? "none"}): the API named a new one (not pinned; record it in src/pins.ts)`);
  };

  for (const id of ids) {
    const caip2 = `eip155:${id}`, name = NORDSTERN_CHAINS[id].name, router = NORDSTERN_CHAINS[id].router;
    const assets = CC_SOURCE_CHAINS.find((c) => c.caip2 === caip2)?.assets ?? [];
    const stable = ["USDC", "USDT0", "USDT", "USDC.e", "USDG"].map((s) => assets.find((a) => a.symbol === s && a.contract)).find(Boolean);
    const native = nordsternNativeSwaps(id) ? assets.find((a) => !a.contract) : null;
    // Where the catalog has no native coin (Celo), the stablecoin is sold for the first other catalog token.
    const other = native ?? assets.find((a) => a.contract && a !== stable);
    if (!stable || !other) { console.log(`  – ${name}: no corridor in the catalog`); continue; }
    try {
      // Native → stablecoin: the provider simulates it itself, with the sender funded for the run.
      let a = null;
      if (native) {
        const amount = parseUnits(NATIVE_AMOUNT[native.symbol] ?? "1", native.decimals);
        const r = await quote(caip2, native, stable, amount);
        if (r.refused) {
          if (r.refused.reason === "no_route" || r.refused.reason === "insufficient_liquidity") console.log(`  – ${name} ${native.symbol} → ${stable.symbol}: no route today (${r.refused.text.slice(0, 90)})`);
          else bad(`${name} ${native.symbol} → ${stable.symbol}: ${r.refused.text.slice(0, 200)}`);
        } else {
          a = r;
          const quoted = BigInt(r.q.providerData.toAmount), paid = BigInt(r.q.providerData.simulatedOut);
          console.log(`  ✓ ${name} ${native.symbol} → ${stable.symbol}: quote ${quoted} (min ${r.q.minDestAmount}), simulated ${paid} (${bps(paid, quoted)}) by eth_call with a funded sender; ${r.q.txRequest.data.length / 2 - 1} B via ${r.q.providerData.sources ?? "?"}; executor ${r.header.executor}`);
          executorNote(id, name, r.header);
        }
      }
      // Stablecoin → native (or the other token), paid to the second address: the provider checks the answer; the swap is simulated here.
      const sold = a ? BigInt(a.q.minDestAmount) : parseUnits("20", stable.decimals);
      const pair = `${name} ${stable.symbol} → ${other.symbol}`;
      const b = await quote(caip2, stable, other, sold, RECIPIENT);
      if (b.refused) {
        if (b.refused.reason === "no_route" || b.refused.reason === "insufficient_liquidity") {
          if (a) console.log(`  – ${pair}: no route today (${b.refused.text.slice(0, 90)})`);
          else bad(`${name}: no route either way today (${b.refused.text.slice(0, 120)})`);
        } else bad(`${pair}: ${b.refused.text.slice(0, 200)}`);
        continue;
      }
      executorNote(id, name, b.header);
      if (b.header.recipient !== RECIPIENT) bad(`${pair}: the header pays ${b.header.recipient}, not the second address`);
      const quoted = BigInt(b.q.providerData.toAmount), min = BigInt(b.q.minDestAmount);
      const swapB = {from: ME, to: router, data: b.q.txRequest.data, value: "0x0"};
      const fund = {[ME]: {balance: hex(10n ** 24n)}};
      const slots = await findSlots(id, stable.contract, ME, router);
      const amount = `0x${word(sold)}`;
      // The recipient's own balance of what is bought: the native coin through Multicall3, a token through balanceOf.
      const hasMc3 = other.contract ? false : (await rpc(id, "eth_getCode", [MULTICALL3, "latest"]).catch(() => "0x")).length > 2;
      const gained = other.contract ? [{from: ME, to: other.contract, data: call(ERC20, "balanceOf", [RECIPIENT])}] : hasMc3 ? [{from: ME, to: MULTICALL3, data: call(MC3, "getEthBalance", [RECIPIENT])}] : [];
      const approve = {from: ME, to: stable.contract, data: call(ERC20, "approve", [router, sold])};
      const left = {from: ME, to: stable.contract, data: call(ERC20, "allowance", [ME, router])};
      // Two ways to put the token in the sender's hands inside one simulated block, then the same tail: approve exactly, sell.
      const blocks = [
        ...(slots.balance ? [{how: "the sender given the token by a storage override", overrides: {...fund, [stable.contract]: {stateDiff: {[slots.balance]: amount}}}, head: []}] : []),
        ...(a ? [{how: "the token bought first with the native-in swap", overrides: fund, head: [{from: ME, to: router, data: a.q.txRequest.data, value: hex(a.q.txRequest.value)}]}] : []),
      ];
      let paid = null, how = "", refusal = "";
      for (const block of blocks) {
        const calls = [...block.head, approve, ...gained, swapB, ...gained, left];
        let ran;
        try {
          // The next block, one second after the head (as the module dates it): an oracle-priced pool runs only on a fresh price.
          const head = await rpc(id, "eth_getBlockByNumber", ["latest", false]);
          ran = (await rpc(id, "eth_simulateV1", [{blockStateCalls: [{blockOverrides: {time: hex(BigInt(head.timestamp) + 1n)}, stateOverrides: block.overrides, calls}], validation: false}, "latest"]))[0].calls;
        } catch {
          break; // no eth_simulateV1 on this chain's endpoints: the eth_call way below
        }
        const at = block.head.length + 1 + gained.length;
        const stopped = ran.findIndex((c) => c.status !== "0x1");
        if (stopped !== -1) { refusal = `the simulated block (${block.how}) stopped at ${stopped === at ? "the swap" : `call ${stopped + 1} of ${ran.length}`}: ${String(ran[stopped].error?.message ?? "").slice(0, 60)} ${String(ran[stopped].returnData ?? "").slice(0, 138)}`; continue; }
        paid = BigInt(ran[at].returnData);
        refusal = "";
        const allowanceLeft = BigInt(ran[ran.length - 1].returnData);
        if (allowanceLeft !== 0n) bad(`${pair}: ${allowanceLeft} of the exact approval is left after the swap`);
        const grew = gained.length ? BigInt(ran[at + 1].returnData) - BigInt(ran[at - 1].returnData) : null;
        if (grew !== null && grew !== paid) bad(`${pair}: the router reports ${paid}, the recipient's balance grew by ${grew}`);
        how = `eth_simulateV1 (${block.how}, an exact approval, the swap${grew !== null ? "; the recipient's balance read before and after" : ""})`;
        break;
      }
      if (paid === null && !refusal && slots.balance && slots.allowance) {
        try {
          paid = BigInt(await rpc(id, "eth_call", [swapB, "latest", {...fund, [stable.contract]: {stateDiff: {[slots.balance]: amount, [slots.allowance]: amount}}}]));
          how = "eth_call with the token's balance and allowance slots overridden (the router's own figure for the recipient)";
        } catch (e) {
          refusal = `the simulated swap was refused by the chain (${String(e.message).slice(0, 100)})`;
        }
      }
      if (refusal) bad(`${pair}: ${refusal}`);
      else if (paid === null) console.log(`  – ${pair}: quote ${quoted} passed the module's checks; the swap was NOT simulated (no eth_simulateV1 on this chain's endpoints and the token's storage slots were not located)`);
      else if (paid < min) bad(`${pair}: simulated ${paid}, under the minimum ${min}`);
      else console.log(`  ✓ ${pair}: quote ${quoted} (min ${min}), recipient got ${paid} (${bps(paid, quoted)}) by ${how}; ${b.q.txRequest.data.length / 2 - 1} B via ${b.q.providerData.sources ?? "?"}`);
    } catch (e) {
      bad(`${name}: ${String(e instanceof Error ? e.message : e).replace(/https?:\/\/\S+/g, "<url>").slice(0, 200)}`);
    }
  }
}
console.log(failed ? `\n${failed} check(s) did not pass${warned ? `, ${warned} warning(s)` : ""}` : `\nall checks passed${warned ? `, ${warned} warning(s)` : ""}`);
process.exit(failed ? 1 : 0);
