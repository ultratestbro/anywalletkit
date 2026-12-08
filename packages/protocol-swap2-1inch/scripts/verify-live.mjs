#!/usr/bin/env node
// Read-only. Nothing is signed or sent.
//
//  1. On every chain in ONEINCH_CHAINS over a public RPC (RPC_<chainId> overrides): the chain's pinned Aggregation
//     Router V6 has code with swap() and is not paused; owner() is printed. With the key, /approve/spender must name it.
//  2. With ONEINCH_API_KEY from the environment (never printed): a census of what 1inch's /swap encodes for a few
//     corridors and sizes — which router entry point (swap() and unoswap* are accepted, the latter once its pools are
//     proven; clipperSwap* and the rest are refused), and how a swap()'s minimum compares with the plain floor at the
//     asked slippage.
//  3. Through the provider: for each chain a stablecoin → native (or stable → stable) execution quote, with 1inch's fee
//     itemized from /quote — calldata checked
//     by checkOneInchTransaction, a native-input quote also simulated with a balance override — then the same back;
//     each quote held to the request by oneInchVerifyQuote. A token-input quote is then run as the account would send
//     it, by eth_call with the token balance and an exact allowance to the router written by a state override: the
//     swap must spend exactly the input and return at least the quote's minimum. Requests are paced.
//
//   ONEINCH_API_KEY=… node scripts/verify-live.mjs [--no-chain] [--no-census] [--no-quotes] [--only REGEX]
import {keccak256} from "viem";
import {CC_SOURCE_CHAINS} from "@anywalletkit/swap2-assets";
import {ONEINCH_CHAINS, ONEINCH_NATIVE, ONEINCH_REFUSED_SELECTORS, ONEINCH_SWAP_SELECTOR, ONEINCH_UNOSWAP_SELECTORS, oneInchNativeSwaps, oneInchProvider, oneInchRouter, oneInchVerifyQuote} from "../dist/index.js";

const args = process.argv.slice(2);
const ONLY = args.includes("--only") ? new RegExp(args[args.indexOf("--only") + 1], "i") : null;
// Each answers eth_call with a balance override (the native-input simulation). eth_simulateV1 (the approval and the
// swap as one block) is not served everywhere, and a public endpoint is a pool of nodes that may answer it one day and
// not the next: where it is missing the quote says simulated: "none" and the engine's dry run before signing is the
// check. Probed 2026-12-08 for the chains of the last two lines: Sonic, Unichain and Arc's publicnode endpoint answered
// it; Avalanche (publicnode, api.avax.network), Monad (rpc.monad.xyz, drpc), HyperEVM's and Arc's own endpoints did not
// (RPC_999=https://hyperliquid.drpc.org did).
const PUBLIC_RPC = {
  1: "https://ethereum-rpc.publicnode.com", 8453: "https://base-rpc.publicnode.com", 56: "https://bsc-rpc.publicnode.com",
  137: "https://polygon-bor-rpc.publicnode.com", 4663: "https://rpc.mainnet.chain.robinhood.com",
  42161: "https://arbitrum-one-rpc.publicnode.com", 10: "https://optimism-rpc.publicnode.com", 100: "https://gnosis-rpc.publicnode.com",
  59144: "https://linea-rpc.publicnode.com",
  43114: "https://avalanche-c-chain-rpc.publicnode.com", 146: "https://rpc.soniclabs.com", 130: "https://unichain-rpc.publicnode.com",
  143: "https://rpc.monad.xyz", 999: "https://rpc.hyperliquid.xyz/evm", 5042: "https://arc-rpc.publicnode.com",
};
const rpcFor = (id) => process.env[`RPC_${id}`] || PUBLIC_RPC[id];
const ids = Object.keys(ONEINCH_CHAINS).map(Number).filter((id) => !ONLY || ONLY.test(`${id} ${ONEINCH_CHAINS[id].name}`));
const SENDER = "0x1111111111111111111111111111111111111111";
const ZERO = "0x0000000000000000000000000000000000000000";
const apiKey = process.env.ONEINCH_API_KEY || undefined;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PACE_MS = 1_100;
const call = async (url, method, params) => {
  const res = await fetch(url, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({jsonrpc: "2.0", id: 1, method, params}), signal: AbortSignal.timeout(15_000)});
  const body = await res.json();
  if (body.error) throw new Error(body.error.message);
  return body.result;
};
let failed = 0;
const bad = (msg) => { failed++; console.log(`  ✗ ${msg}`); };

// --- a token-input swap under a state override --------------------------------------------------------------------
const word = (n) => `0x${BigInt(n).toString(16).padStart(64, "0")}`;
/** The storage key of `mapping[key]` for a mapping at `slot` (a 32-byte word). */
const mapKey = (key, slot) => keccak256(`0x${key.slice(2).toLowerCase().padStart(64, "0")}${slot.slice(2)}`);
// Where an ERC-20 may keep `balances` and `allowances`: the low slots, the upgradeable layouts (51, 52, 101, 102), and
// OpenZeppelin's namespaced ERC20 storage (ERC-7201).
const OZ_ERC20 = 0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n;
const SLOTS = [...Array(13).keys(), 51, 52, 101, 102].map((n) => word(n)).concat([word(OZ_ERC20), word(OZ_ERC20 + 1n)]);
const BALANCE_OF = "0x70a08231", ALLOWANCE = "0xdd62ed3e";
const arg = (a) => a.slice(2).toLowerCase().padStart(64, "0");
/**
 * Runs the quote's transaction from SENDER with `amount` of `token` and an allowance of exactly `amount` to the router,
 * both written by a state override, and returns what the router answers. The slots are found by probing: the one whose
 * override shows in balanceOf / allowance. A token whose balance is the account's native balance (USDC on Arc) needs no
 * balance slot: the native override covers it. Returns null when the token's layout is not found.
 */
async function simulateTokenInput(id, token, amount, tx) {
  const url = rpcFor(id), router = oneInchRouter(id), probe = word(amount * 7n);
  const rich = {[SENDER]: {balance: word(10n ** 24n).replace(/^0x0+/, "0x")}};
  const reads = async (data, overrides) => {
    try {
      return BigInt(await call(url, "eth_call", [{to: token, data}, "latest", overrides]));
    } catch {
      return null;
    }
  };
  let balanceSlot = null, allowanceSlot = null;
  for (const slot of SLOTS) {
    if (balanceSlot === null && (await reads(`${BALANCE_OF}${arg(SENDER)}`, {[token]: {stateDiff: {[mapKey(SENDER, slot)]: probe}}})) === BigInt(probe)) balanceSlot = slot;
    if (allowanceSlot === null && (await reads(`${ALLOWANCE}${arg(SENDER)}${arg(router)}`, {[token]: {stateDiff: {[mapKey(router, mapKey(SENDER, slot))]: probe}}})) === BigInt(probe)) allowanceSlot = slot;
    if (balanceSlot !== null && allowanceSlot !== null) break;
  }
  const nativeBacked = balanceSlot === null && ((await reads(`${BALANCE_OF}${arg(SENDER)}`, rich)) ?? 0n) >= amount;
  if (allowanceSlot === null || (balanceSlot === null && !nativeBacked)) return null;
  const stateDiff = {[mapKey(router, mapKey(SENDER, allowanceSlot))]: word(amount)};
  if (balanceSlot !== null) stateDiff[mapKey(SENDER, balanceSlot)] = word(amount);
  const out = await call(url, "eth_call", [{from: SENDER, to: tx.to, data: tx.data, value: "0x0"}, "latest", {...rich, [token]: {stateDiff}}]);
  return {returned: BigInt(`0x${out.slice(2, 66)}`), spent: BigInt(`0x${out.slice(66, 130)}`), nativeBacked};
}
const stableOf = (assets) => ["USDC", "USDT", "USDT0", "USDC.e", "USDG"].map((s) => assets.find((a) => a.symbol === s && a.contract)).find(Boolean);
const assetsOf = (id) => CC_SOURCE_CHAINS.find((c) => c.caip2 === `eip155:${id}`)?.assets ?? [];

if (!args.includes("--no-chain")) {
  console.log("1. contracts");
  for (const id of ids) {
    const c = ONEINCH_CHAINS[id], url = rpcFor(id);
    try {
      const router = oneInchRouter(id);
      const code = (await call(url, "eth_getCode", [router, "latest"])).toLowerCase();
      const swap = code.includes(`63${ONEINCH_SWAP_SELECTOR.slice(2)}`);
      const owner = `0x${(await call(url, "eth_call", [{to: router, data: "0x8da5cb5b"}, "latest"])).slice(26)}`;
      const paused = BigInt(await call(url, "eth_call", [{to: router, data: "0x5c975abb"}, "latest"])) !== 0n;
      let spender = "";
      if (apiKey) {
        const res = await fetch(`https://api.1inch.com/swap/v6.1/${id}/approve/spender`, {headers: {authorization: `Bearer ${apiKey}`}, redirect: "error", signal: AbortSignal.timeout(20_000)});
        spender = String((await res.json().catch(() => ({}))).address ?? `HTTP ${res.status}`);
        await sleep(PACE_MS);
      }
      const spenderOk = !apiKey || spender.toLowerCase() === router.toLowerCase();
      const ok = code.length > 2 && swap && !paused && spenderOk;
      console.log(`  ${ok ? "✓" : "✗"} ${c.name}: router ${router} ${(code.length - 2) / 2} B, swap() ${swap ? "present" : "MISSING"}, owner ${owner}, ${paused ? "PAUSED" : "not paused"}${apiKey ? `, API spender ${spenderOk ? "matches" : `is ${spender}`}` : ""}`);
      if (!ok) failed++;
    } catch (e) {
      bad(`${c.name}: ${String(e.message).slice(0, 100)}`);
    }
  }
}

if (!apiKey && !(args.includes("--no-census") && args.includes("--no-quotes"))) {
  console.log("ONEINCH_API_KEY is not set: the API parts are skipped.");
} else {
  if (!args.includes("--no-census")) {
    console.log("2. what /swap encodes (slippage 0.5 %)");
    const names = {[ONEINCH_SWAP_SELECTOR]: "swap", ...Object.fromEntries(Object.entries(ONEINCH_UNOSWAP_SELECTORS).map(([sel, e]) => [sel, e.name])), ...ONEINCH_REFUSED_SELECTORS};
    const accepted = (sel) => sel === ONEINCH_SWAP_SELECTOR || Object.prototype.hasOwnProperty.call(ONEINCH_UNOSWAP_SELECTORS, sel);
    const tally = {};
    for (const id of ids) {
      const assets = assetsOf(id), stable = stableOf(assets);
      const native = oneInchNativeSwaps(id) ? assets.find((a) => !a.contract) : undefined;
      const others = assets.filter((a) => a.contract && a !== stable).slice(0, 2);
      if (!stable) { console.log(`  – ${ONEINCH_CHAINS[id].name}: no stablecoin in the catalog`); continue; }
      const cases = [];
      for (const usd of [1n, 20n, 1000n]) {
        const amt = usd * 10n ** BigInt(stable.decimals);
        if (native) cases.push([stable, native, amt]);
        for (const o of others) cases.push([stable, o, amt]);
      }
      if (native) for (const units of [10n ** BigInt(native.decimals) / 1000n, 10n ** BigInt(native.decimals) / 10n]) cases.push([native, stable, units]);
      for (const [from, to, amount] of cases) {
        const q = new URLSearchParams({src: from.contract ?? ONEINCH_NATIVE, dst: to.contract ?? ONEINCH_NATIVE, amount: amount.toString(), from: SENDER, origin: SENDER, receiver: SENDER, slippage: "0.5", disableEstimate: "true", allowPartialFill: "false", excludePMMs: "true"});
        const res = await fetch(`https://api.1inch.com/swap/v6.1/${id}/swap?${q}`, {headers: {authorization: `Bearer ${apiKey}`, accept: "application/json"}, redirect: "error", signal: AbortSignal.timeout(20_000)});
        await sleep(PACE_MS);
        const label = `${ONEINCH_CHAINS[id].name} ${from.symbol} → ${to.symbol} ${amount}`;
        if (!res.ok) { console.log(`  · ${label}: HTTP ${res.status} ${(await res.text()).replace(/\s+/g, " ").slice(0, 120)}`); continue; }
        const body = await res.json();
        const sel = String(body.tx?.data ?? "").slice(0, 10).toLowerCase();
        const name = names[sel] ?? sel;
        tally[name] = (tally[name] ?? 0) + 1;
        let minNote = "";
        if (sel === ONEINCH_SWAP_SELECTOR) {
          const min = BigInt(`0x${body.tx.data.slice(10 + 64 * 6, 10 + 64 * 7)}`);
          const out = BigInt(body.dstAmount), floor = (out * 9_950n) / 10_000n;
          minNote = `, min ${min} = floor ${min - floor >= 0n ? "+" : ""}${min - floor}`;
        }
        const toOk = String(body.tx?.to ?? "").toLowerCase() === oneInchRouter(id).toLowerCase();
        console.log(`  ${accepted(sel) && toOk ? "✓" : "·"} ${label}: ${name}${minNote}, to ${toOk ? "the pinned router" : body.tx?.to}`);
      }
    }
    console.log(`  entry points: ${Object.entries(tally).map(([k, v]) => `${k} ×${v}`).join(", ")}`);
  }

  if (!args.includes("--no-quotes")) {
    console.log("3. execution quotes through the provider");
    const rpcUrls = Object.fromEntries(ids.map((id) => [id, [rpcFor(id)]]));
    const oneinch = oneInchProvider({apiKey: () => apiKey, rpcUrls});
    for (const id of ids) {
      const caip2 = `eip155:${id}`, assets = assetsOf(id), stable = stableOf(assets);
      const other = oneInchNativeSwaps(id) ? assets.find((a) => !a.contract) : assets.find((a) => a.contract && a !== stable);
      if (!stable || !other) { console.log(`  – ${ONEINCH_CHAINS[id].name}: no corridor in the catalog`); continue; }
      const leg = async (from, to, amount) => {
        const why = [];
        const params = {sourceChain: caip2, sourceToken: from.symbol, destChain: caip2, destToken: to.contract ?? ZERO, amountIn: amount.toString(), destAddress: SENDER, refundAddress: SENDER, sender: SENDER, slippageBps: 50, dry: false, onRefusal: (r, i) => why.push(`${r}${i?.reason ? ` [${i.reason}]` : ""}`)};
        const t = Date.now();
        const q = await oneinch.getQuote(params);
        await sleep(PACE_MS);
        if (!q) { bad(`${ONEINCH_CHAINS[id].name} ${from.symbol} → ${to.symbol}: ${why.join("; ").slice(0, 200)}`); return null; }
        const verdict = oneInchVerifyQuote(params, q);
        if (verdict) { bad(`${ONEINCH_CHAINS[id].name} ${from.symbol} → ${to.symbol}: oneInchVerifyQuote: ${verdict}`); return null; }
        const bps = ((BigInt(q.destAmount) - BigInt(q.minDestAmount)) * 10_000n) / BigInt(q.destAmount);
        // A token input, run with an exact allowance under a state override (the throwaway sender holds no tokens).
        let override = "";
        if (from.contract) {
          try {
            const sim = await simulateTokenInput(id, from.contract, amount, q.txRequest);
            if (!sim) override = "; under an override: token layout not found, not run";
            else if (sim.spent !== amount || sim.returned < BigInt(q.minDestAmount)) { bad(`${ONEINCH_CHAINS[id].name} ${from.symbol} → ${to.symbol}: under an override the swap spent ${sim.spent} and returned ${sim.returned}, min ${q.minDestAmount}`); return null; }
            else override = `; under an override${sim.nativeBacked ? " (the token is the native balance)" : ""}: spent ${sim.spent}, returned ${sim.returned}`;
          } catch (e) {
            bad(`${ONEINCH_CHAINS[id].name} ${from.symbol} → ${to.symbol}: under an override the swap fails: ${String(e instanceof Error ? e.message : e).slice(0, 160)}`);
            return null;
          }
        }
        console.log(`  ✓ ${ONEINCH_CHAINS[id].name} ${from.symbol} → ${to.symbol}: ${q.destAmount} (min ${q.minDestAmount}, ${bps} bps), ${q.txRequest.data.length / 2 - 1} B calldata, 1inch fee ${q.fees?.[0] ? `${q.fees[0].amount} (${q.providerData?.feePercent} %)` : "none"}, simulated: ${q.providerData?.simulated}${override}, ${Date.now() - t} ms`);
        return q;
      };
      const there = await leg(stable, other, 20n * 10n ** BigInt(stable.decimals));
      if (there) await leg(other, stable, BigInt(there.minDestAmount));
    }
  }
}
console.log(failed ? `${failed} problem(s)` : "all checks passed");
process.exit(failed ? 1 : 0);
