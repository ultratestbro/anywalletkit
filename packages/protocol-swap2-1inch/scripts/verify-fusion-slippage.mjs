#!/usr/bin/env node
// Read-only. What the Fusion quoter does with the slippage this module asks it for, live.
//
// Only `GET /fusion/quoter/v2.0/{chain}/quote/receive` is called: no order is built, signed or placed, and nothing is
// sent to a chain. The key comes from ONEINCH_API_KEY and is never printed (an API failure prints its status and the
// API's own words, never the request).
//
// For each pair and each slippage the script does what `oneInchFusionProvider.getQuote` does, with the module's own
// rule from `dist` (`fusionQuoterSlippage`, `fusionTighterSlippageBps`, `FUSION_QUOTER_TRIES`) and the engine's
// `slippageFloor`: it asks the quoter for exactly the caller's slippage; when the answer's auction ends past the floor
// for that slippage it asks again, tighter by what the answer overshot, three requests at most. It prints every
// slippage sent, how far under the quote each answer ended, whether a retry was needed, and where the returned minimum
// sits. A first row per pair sends no slippage: the quoter's own spread, held to FUSION_DEFAULT_SLIPPAGE_BPS.
//
//   pnpm build
//   ONEINCH_API_KEY=… node scripts/verify-fusion-slippage.mjs [--every-chain] [--only REGEX] [--slippages 1,5,10,47,50,110,150] [--pace 1150]
//
// By default: eight pairs on six chains. `--every-chain` adds one pair on each of the other nine pinned chains (the
// cases of scripts/record-fixtures.mjs), none of which the measurement of 2026-12-10 covered. `--only` keeps the pairs
// whose label matches (case-insensitive): `--only 'ethereum|avalanche'`. `--slippages` is a list of basis points. The
// default list has two probes of what that measurement did not cover: 1 bp (0.05 % was the lowest slippage asked) and
// 47 bps (every slippage asked was a multiple of 0.05 %; a retry asks for values like 0.47 %). Requests are paced
// (`--pace`, milliseconds between them; the provider itself does not pace).
// Exits 1 when a request failed or an answer named an unpinned settlement or no quote id, 2 without a key.
import {slippageFloor} from "@anywalletkit/protocol-swap2-core/validate";
import {
  FUSION_DEFAULT_SLIPPAGE_BPS, FUSION_QUOTER_TRIES, FUSION_SETTLEMENTS, ONEINCH_CHAINS, ONEINCH_NATIVE, fusionQuoterSlippage, fusionTighterSlippageBps,
} from "../dist/index.js";

const apiKey = process.env.ONEINCH_API_KEY;
if (!apiKey) {
  console.error("ONEINCH_API_KEY is not set");
  process.exit(2);
}
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const ONLY = option("--only") ? new RegExp(option("--only"), "i") : null;
const SLIPPAGES = (option("--slippages") ?? "1,5,10,47,50,110,150").split(",").map((s) => Number(s.trim()));
if (!SLIPPAGES.length || SLIPPAGES.some((b) => !Number.isInteger(b) || b < 1 || b >= 2000)) {
  console.error("--slippages takes whole basis points from 1 to 1999, comma-separated");
  process.exit(2);
}
const PACE_MS = Number(option("--pace") ?? 1_150);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A throwaway maker, as scripts/record-fixtures.mjs uses: the quoter prices without a balance.
const MAKER = "0x1111111111111111111111111111111111111111";
const USDC = {
  1: ["0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", 6], 8453: ["0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", 6], 42161: ["0xaf88d065e77c8cC2239327C5EDb3A432268e5831", 6],
  56: ["0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", 18], 137: ["0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", 6], 43114: ["0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E", 6],
};
const USDT = {1: "0xdAC17F958D2ee523a2206206994597C13D831ec7", 56: "0x55d398326f99059fF775485246999027B3197955"};
// [chain id, what is bought, USDC sold]. "wrapped" is the chain's wrapped native coin (the module's pin); "native" the
// native coin, which the order pays as that wrapped coin, unwrapped. All but Avalanche's are pairs of the measurement
// of 2026-12-10 (the overshoot was steady on Ethereum, jumped on Arbitrum, and was about nothing on Base and Polygon);
// Avalanche for 100 USDC is the recording kept in fixtures/fusion-refused (the order's gas was 0.21 % of it).
const DEFAULT_CASES = [
  [1, "wrapped", 1_000], [1, "USDT", 1_000], [1, "USDT", 200_000], [8453, "wrapped", 1_000], [42161, "wrapped", 1_000],
  [56, "USDT", 1_000], [43114, "native", 100], [137, "wrapped", 1_000],
].map(([chainId, buy, usd]) => {
  const chain = ONEINCH_CHAINS[chainId], [usdc, decimals] = USDC[chainId];
  const to = buy === "wrapped" ? chain.wrappedNative : buy === "native" ? ONEINCH_NATIVE : USDT[chainId];
  return {chainId, label: `${chain.name} USDC → ${buy === "USDT" ? "USDT" : buy === "native" ? "native coin" : "wrapped native"} ${usd.toLocaleString("en-US")}`, from: usdc, to, amount: (BigInt(usd) * 10n ** BigInt(decimals)).toString()};
});
// `--every-chain`: the other nine pinned chains, each with the case scripts/record-fixtures.mjs records there (the
// chain's stablecoin for the native coin; USDC for EURC on Arc, which has no native coin in the catalog). All of these
// stablecoins count 6 decimals.
const EURC_ARC = "0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1";
const OTHER_CASES = [
  [10, "USDC", "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", ONEINCH_NATIVE, "native coin", 100],
  [100, "USDC.e", "0x2a22f9c3b484c3629090FeED35F17Ff8F88f76F0", ONEINCH_NATIVE, "native coin", 50],
  [59144, "USDC", "0x176211869cA2b568f2A7D4EE941E073a821EE1ff", ONEINCH_NATIVE, "native coin", 50],
  [146, "USDC", "0x29219dd400f2Bf60E5a23d13Be72B486D4038894", ONEINCH_NATIVE, "native coin", 50],
  [130, "USDC", "0x078D782b760474a361dDA0AF3839290b0EF57AD6", ONEINCH_NATIVE, "native coin", 50],
  [143, "USDC", "0x754704Bc059F8C67012fEd69BC8A327a5aafb603", ONEINCH_NATIVE, "native coin", 50],
  [999, "USDC", "0xb88339CB7199b77E23DB6E890353E22632Ba630f", ONEINCH_NATIVE, "native coin", 50],
  [5042, "USDC", "0x3600000000000000000000000000000000000000", EURC_ARC, "EURC", 50],
  [4663, "USDG", "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", ONEINCH_NATIVE, "native coin", 20],
].map(([chainId, sell, from, to, buy, usd]) => ({chainId, label: `${ONEINCH_CHAINS[chainId].name} ${sell} → ${buy} ${usd}`, from, to, amount: (BigInt(usd) * 10n ** 6n).toString()}));
const CASES = [...DEFAULT_CASES, ...(args.includes("--every-chain") ? OTHER_CASES : [])].filter((c) => !ONLY || ONLY.test(c.label));

let requests = 0, failed = 0;
/** How far `end` is under `dest`, in basis points to two decimals. */
const under = (dest, end) => Number(((dest - end) * 1_000_000n) / dest) / 100;
const fmt = (x) => x.toFixed(2);

/** One quoter request as the module asks it (`slippage` in basis points, or undefined for none), and the amounts the module reads from the answer. */
async function ask(c, slippage) {
  const q = new URLSearchParams({fromTokenAddress: c.from, toTokenAddress: c.to, amount: c.amount, walletAddress: MAKER, enableEstimate: "true", surplus: "true"});
  if (slippage !== undefined) q.set("slippage", fusionQuoterSlippage(slippage));
  if (requests++) await sleep(PACE_MS);
  let res;
  try {
    res = await fetch(`https://api.1inch.com/fusion/quoter/v2.0/${c.chainId}/quote/receive?${q}`, {headers: {authorization: `Bearer ${apiKey}`, accept: "application/json"}, redirect: "error", signal: AbortSignal.timeout(20_000)});
  } catch (e) {
    return {ok: false, why: `unreachable (${e instanceof Error ? e.name : "error"})`};
  }
  const text = await res.text().catch(() => "");
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) return {ok: false, why: `HTTP ${res.status} ${String(body?.description ?? body?.error ?? body?.message ?? text).replace(/\s+/g, " ").slice(0, 120)}`.trim()};
  const preset = body?.presets?.[body?.recommended_preset];
  if (!preset || !/^\d+$/.test(String(preset.auctionEndAmount)) || !/^\d+$/.test(String(preset.auctionStartAmount)) || !/^\d+$/.test(String(body.toTokenAmount))) return {ok: false, why: "an answer without a recommended preset"};
  // As getQuote: the amount shown is the auction's start, never above the market estimate; the minimum is its end.
  const start = BigInt(preset.auctionStartAmount), end = BigInt(preset.auctionEndAmount), market = BigInt(body.toTokenAmount);
  const top = market < start ? market : start;
  const pinned = (FUSION_SETTLEMENTS[c.chainId] ?? []).some((s) => s.toLowerCase() === String(body.settlementAddress).toLowerCase());
  return {ok: true, dest: top > end ? top : end, end, pinned, quoteId: typeof body.quoteId === "string" && body.quoteId !== ""};
}

const tally = {quotes: 0, atOnce: 0, afterOne: 0, afterTwo: 0, refused: 0, errors: 0, tightest: 0, loosest: 0};
console.log(`Fusion quoter, slippage as the module asks it: ${CASES.length} pair(s) × ${SLIPPAGES.join(", ")} bps, at most ${FUSION_QUOTER_TRIES} requests a quote, ${PACE_MS} ms between requests`);
for (const c of CASES) {
  console.log(`\n${c.label}`);
  // No slippage named: nothing is sent, the quoter chooses its own spread, and the module holds it to its default.
  const own = await ask(c, undefined);
  if (!own.ok) {
    failed++;
    console.log(`  ✗ no slippage sent: ${own.why}`);
  } else {
    const within = own.end >= slippageFloor(own.dest, FUSION_DEFAULT_SLIPPAGE_BPS);
    console.log(`  · no slippage sent: the quoter's own spread ends ${fmt(under(own.dest, own.end))} bps under the quote — ${within ? "inside" : "PAST"} the ${FUSION_DEFAULT_SLIPPAGE_BPS} bps default${own.pinned ? "" : " · ✗ the settlement is not the pinned one"}${own.quoteId ? "" : " · ✗ no quote id"}`);
    if (!own.pinned || !own.quoteId) failed++;
  }
  for (const bps of SLIPPAGES) {
    tally.quotes++;
    const trail = [];
    let slippage = bps, last = null, error = null;
    while (trail.length < FUSION_QUOTER_TRIES) {
      const a = await ask(c, slippage);
      if (!a.ok) {
        error = `sent ${fusionQuoterSlippage(slippage)} % → ${a.why}`;
        break;
      }
      last = a;
      const inFloor = a.end >= slippageFloor(a.dest, bps);
      trail.push(`sent ${fusionQuoterSlippage(slippage)} % → ${fmt(under(a.dest, a.end))} bps under${inFloor ? "" : " (past the floor)"}${a.pinned ? "" : " ✗ unpinned settlement"}`);
      if (!a.pinned) failed++;
      if (inFloor) break;
      const next = fusionTighterSlippageBps({destAmount: a.dest, auctionEnd: a.end, slippageBps: bps, askedBps: slippage});
      if (next === null) break;
      slippage = next;
    }
    const sent = trail.length;
    const returned = last !== null && error === null && last.end >= slippageFloor(last.dest, bps);
    let verdict;
    if (error !== null) {
      tally.errors++;
      failed++;
      verdict = `✗ ${error}`;
    } else if (returned) {
      const u = under(last.dest, last.end), tighter = bps - u;
      tally[sent === 1 ? "atOnce" : sent === 2 ? "afterOne" : "afterTwo"]++;
      tally.tightest = Math.max(tally.tightest, tighter);
      tally.loosest = Math.min(tally.loosest, tighter);
      verdict = `returned ${sent === 1 ? "at once, no retry" : `after ${sent - 1} retr${sent === 2 ? "y" : "ies"}`}: minimum ${fmt(u)} bps under the quote (${tighter >= 0 ? `${fmt(tighter)} bps tighter than asked` : `${fmt(-tighter)} bps past the asked slippage, inside the floor's basis point`})`;
    } else {
      tally.refused++;
      verdict = `refused after ${sent} request${sent === 1 ? "" : "s"}: still past the floor${sent < FUSION_QUOTER_TRIES ? ", and the slippage it would take is under 0.01 %" : ""}`;
    }
    console.log(`  ${error !== null ? "✗" : returned ? "✓" : "–"} ${String(bps).padStart(4)} bps: ${trail.join(" · ")}${trail.length ? " · " : ""}${verdict}`);
  }
}
console.log(`\n${tally.quotes} quotes, ${requests} requests: ${tally.atOnce} returned at once, ${tally.afterOne} after one retry, ${tally.afterTwo} after two, ${tally.refused} refused, ${tally.errors} failed request(s).`);
console.log(`A returned minimum sat at most ${fmt(tally.tightest)} bps tighter than the slippage asked and at most ${fmt(-tally.loosest)} bps past it (the engine's floor allows 1).`);
console.log("Every first request carried the caller's own slippage; every returned minimum is at or above slippageFloor(quote, slippage).");
console.log(failed ? `${failed} problem(s)` : "all checks passed");
process.exit(failed ? 1 : 0);
