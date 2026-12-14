#!/usr/bin/env node
// Records real 1inch answers for tests/fixtures.test.ts and tests/fusion-provider.test.ts: for each case, the request the
// module makes and the API's answers, verbatim — Classic `/swap` and `/quote`, and the Fusion quoter. Read-only (nothing is signed or sent). The key comes from ONEINCH_API_KEY and
// is never written: only the request's parameters and the answers' bodies are.
//
//   ONEINCH_API_KEY=… node scripts/record-fixtures.mjs [--only REGEX] [--refused]
//
// `--only` records the cases whose name or chain id matches (case-insensitive) and leaves the other recordings as they
// are: `--only 'avalanche|sonic|unichain|monad|hyperevm|arc'`. A case the API refuses is reported and the rest are still recorded;
// the script then exits 1. `--refused` records only the answers kept in fixtures/fusion-refused (see FUSION_REFUSED_CASES).
import {writeFileSync, mkdirSync} from "node:fs";
import {fileURLToPath} from "node:url";

const apiKey = process.env.ONEINCH_API_KEY;
if (!apiKey) throw new Error("ONEINCH_API_KEY is not set");
const args = process.argv.slice(2);
const ONLY = args.includes("--only") ? new RegExp(args[args.indexOf("--only") + 1], "i") : null;
const wanted = ([name, chainId]) => !ONLY || ONLY.test(`${name} ${chainId}`);
let failed = 0;
const out = fileURLToPath(new URL("../fixtures/quotes/", import.meta.url));
mkdirSync(out, {recursive: true});
const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
// A throwaway sender = recipient: /swap is asked with disableEstimate, so it needs no balance.
const ME = "0x1111111111111111111111111111111111111111";
const CASES = [
  ["ethereum-usdc-eth", 1, "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", NATIVE, "250000000"],
  ["ethereum-eth-usdc", 1, NATIVE, "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", "100000000000000000"],
  ["ethereum-usdc-usdt", 1, "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", "0xdAC17F958D2ee523a2206206994597C13D831ec7", "1000000000"],
  ["base-usdc-eth", 8453, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", NATIVE, "100000000"],
  ["base-usdc-cbbtc", 8453, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", "300000000"],
  ["bsc-usdt-bnb", 56, "0x55d398326f99059fF775485246999027B3197955", NATIVE, "50000000000000000000"],
  ["polygon-pol-usdc", 137, NATIVE, "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", "100000000000000000000"],
  ["robinhood-usdg-eth", 4663, "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", NATIVE, "20000000"],
  // Arbitrum, Optimism, Gnosis, Linea (added 2026-12-08): the catalog's USDC of each chain (USDC.e on Gnosis) and the
  // native coin, both ways on Arbitrum and on Gnosis (whose native coin is xDAI, wrapped as WXDAI).
  ["arbitrum-usdc-eth", 42161, "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", NATIVE, "100000000"],
  ["arbitrum-eth-usdc", 42161, NATIVE, "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", "50000000000000000"],
  ["optimism-usdc-eth", 10, "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", NATIVE, "100000000"],
  ["gnosis-usdc-xdai", 100, "0x2a22f9c3b484c3629090FeED35F17Ff8F88f76F0", NATIVE, "50000000"],
  ["gnosis-xdai-usdc", 100, NATIVE, "0x2a22f9c3b484c3629090FeED35F17Ff8F88f76F0", "50000000000000000000"],
  ["linea-usdc-eth", 59144, "0x176211869cA2b568f2A7D4EE941E073a821EE1ff", NATIVE, "50000000"],
  // Avalanche, Sonic, Unichain, Monad, HyperEVM, Arc (added 2026-12-08): the catalog's USDC of each chain and the native
  // coin (AVAX, S, ETH, MON, HYPE), both ways on Avalanche and on HyperEVM. Arc has no native coin in the catalog (its
  // gas coin is USDC, whose ERC-20 face 0x3600…0000 the catalog lists): USDC and EURC there, both ways.
  ["avalanche-usdc-avax", 43114, "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E", NATIVE, "100000000"],
  ["avalanche-avax-usdc", 43114, NATIVE, "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E", "5000000000000000000"],
  ["sonic-usdc-s", 146, "0x29219dd400f2Bf60E5a23d13Be72B486D4038894", NATIVE, "50000000"],
  ["unichain-usdc-eth", 130, "0x078D782b760474a361dDA0AF3839290b0EF57AD6", NATIVE, "50000000"],
  ["monad-usdc-mon", 143, "0x754704Bc059F8C67012fEd69BC8A327a5aafb603", NATIVE, "50000000"],
  ["hyperevm-usdc-hype", 999, "0xb88339CB7199b77E23DB6E890353E22632Ba630f", NATIVE, "50000000"],
  ["hyperevm-hype-usdc", 999, NATIVE, "0xb88339CB7199b77E23DB6E890353E22632Ba630f", "2000000000000000000"],
  ["arc-usdc-eurc", 5042, "0x3600000000000000000000000000000000000000", "0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1", "50000000"],
  ["arc-eurc-usdc", 5042, "0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1", "0x3600000000000000000000000000000000000000", "50000000"],
  // Recorded 2026-12-14, when the API's tag after the ABI encoding had grown from 4 bytes to 8 (README, "The tag"):
  // the two swaps of that day's live check. The recordings above keep the 4-byte answers of 2026-12-03 … 12-08.
  ["tag8-ethereum-eth-usdc", 1, NATIVE, "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", "700000000000000000"],
  ["tag8-base-usdc-eth", 8453, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", NATIVE, "1000000000"],
];
const SLIPPAGE_BPS = 50;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = async (url) => {
  const res = await fetch(url, {headers: {authorization: `Bearer ${apiKey}`, accept: "application/json"}, redirect: "error", signal: AbortSignal.timeout(20_000)});
  // The API's own words for a refusal (never the request: its headers carry the key).
  if (!res.ok) throw new Error(`${url.split("?")[0]}: HTTP ${res.status} ${(await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 160)}`);
  return res.json();
};
/** One case: a refusal or a network error is reported, and the next case still runs. */
const record = async (label, run) => {
  try {
    await run();
  } catch (e) {
    failed++;
    console.log(`✗ ${label}: ${e instanceof Error ? e.message : String(e)}`);
    await sleep(1_100);
  }
};

for (const [name, chainId, tokenIn, tokenOut, amountIn] of (args.includes("--refused") ? [] : CASES).filter(wanted)) {
  await record(name, async () => {
    // The module's own query (provider.ts swapCall), so the test can hold the provider to it.
    const swapQuery = {src: tokenIn, dst: tokenOut, amount: amountIn, from: ME, origin: ME, receiver: ME, slippage: String(SLIPPAGE_BPS / 100), disableEstimate: "true", allowPartialFill: "false", excludePMMs: "true"};
    const quoteQuery = {src: tokenIn, dst: tokenOut, amount: amountIn, excludePMMs: "true"};
    const swap = await get(`https://api.1inch.com/swap/v6.1/${chainId}/swap?${new URLSearchParams(swapQuery)}`);
    await sleep(1_100);
    const quote = await get(`https://api.1inch.com/swap/v6.1/${chainId}/quote?${new URLSearchParams(quoteQuery)}`);
    await sleep(1_100);
    const recording = {
      note: `1inch Classic Swap API v6.1 answers recorded ${new Date().toISOString()} for the request below (no key, no headers): GET /swap and GET /quote as the module asks them.`,
      request: {chainId, tokenIn, tokenOut, amountIn, sender: ME, recipient: ME, slippageBps: SLIPPAGE_BPS, swapQuery, quoteQuery},
      swap,
      quote,
    };
    writeFileSync(`${out}${name}.json`, `${JSON.stringify(recording, null, 2)}\n`);
    console.log(`${name}: ${swap.tx?.data?.slice(0, 10)} → ${swap.tx?.to}, fee ${quote.feePercent}%`);
  });
}

// Fusion: the quoter's answer for a token sale (Fusion takes no native-coin input here), as the module asks it: with the
// case's own slippage (150 bps → `slippage=1.5`), the first request of a quote. The recordings of 2026-12-03 and
// 2026-12-08 were asked for 10 bps less, as the module then did (`slippage=1.4` for 150 bps, nothing for Base's 50):
// tests/fusion-provider.test.ts replays each for the caller whose slippage is the one in its recorded query, and pins
// which of them end past the floor (its first test). When an answer ends past the floor the module asks again,
// tighter; that second answer is not recorded here.
const fusionOut = fileURLToPath(new URL("../fixtures/fusion/", import.meta.url));
mkdirSync(fusionOut, {recursive: true});
const FUSION_CASES = [
  ["ethereum-usdc-eth", 1, "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", NATIVE, "250000000", 150],
  ["base-usdc-eth", 8453, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", NATIVE, "100000000", 50],
  ["bsc-usdt-usdc", 56, "0x55d398326f99059fF775485246999027B3197955", "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", "50000000000000000000", 150],
  ["polygon-usdc-usdt", 137, "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", "30000000", 150],
  ["robinhood-usdg-eth", 4663, "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", NATIVE, "20000000", 150],
  // Arbitrum, Optimism, Gnosis, Linea (added 2026-12-08): USDC for the native coin, which the order pays as the chain's
  // wrapped coin, unwrapped (WETH; WXDAI on Gnosis).
  ["arbitrum-usdc-eth", 42161, "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", NATIVE, "100000000", 150],
  ["optimism-usdc-eth", 10, "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", NATIVE, "100000000", 150],
  ["gnosis-usdc-xdai", 100, "0x2a22f9c3b484c3629090FeED35F17Ff8F88f76F0", NATIVE, "50000000", 150],
  ["linea-usdc-eth", 59144, "0x176211869cA2b568f2A7D4EE941E073a821EE1ff", NATIVE, "50000000", 150],
  // Avalanche, Sonic, Unichain, Monad, HyperEVM (added 2026-12-08): USDC for the native coin, paid as the chain's
  // wrapped coin, unwrapped (WAVAX, wS, WETH, WMON, WHYPE). Arc: USDC for EURC, no native coin there.
  // Avalanche is asked for 5,000 USDC. There, as on Ethereum, the quoter lowers the auction's end by the order's gas
  // cost on top of the slippage it is asked for, and at 100 USDC the answer is one the provider refuses
  // (FUSION_REFUSED_CASES).
  ["avalanche-usdc-avax", 43114, "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E", NATIVE, "5000000000", 150],
  ["sonic-usdc-s", 146, "0x29219dd400f2Bf60E5a23d13Be72B486D4038894", NATIVE, "50000000", 150],
  ["unichain-usdc-eth", 130, "0x078D782b760474a361dDA0AF3839290b0EF57AD6", NATIVE, "50000000", 150],
  ["monad-usdc-mon", 143, "0x754704Bc059F8C67012fEd69BC8A327a5aafb603", NATIVE, "50000000", 150],
  ["hyperevm-usdc-hype", 999, "0xb88339CB7199b77E23DB6E890353E22632Ba630f", NATIVE, "50000000", 150],
  ["arc-usdc-eurc", 5042, "0x3600000000000000000000000000000000000000", "0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1", "50000000", 150],
];
/**
 * Real answers the provider does not take as they are, kept as they were recorded so that stays tested on them
 * (tests/fusion-provider.test.ts): the provider asks the quoter again, tighter, and refuses when the answer does not
 * move. Recorded only with `--refused`: a later answer may well be one the provider accepts at once.
 * - Avalanche, 100 USDC (2026-12-08): asked for 1.4 %, the quoter ended the auction 1.61 % under its start.
 *   On top of the slippage it lowers the end by the order's gas cost (`gasBumpEstimate` 21154, 0.21 % at this size).
 *   The same day it answered 1.63 % for 100 USDC on Ethereum, 1.40 % for 10,000 USDC on Avalanche, and 1.40 % at any
 *   size on Sonic, Polygon and BNB Chain, where it prices no gas.
 */
const FUSION_REFUSED_CASES = [
  ["avalanche-usdc-avax-100", 43114, "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E", NATIVE, "100000000", 150],
];
const refusedOut = fileURLToPath(new URL("../fixtures/fusion-refused/", import.meta.url));
const REFUSED = args.includes("--refused");
if (REFUSED) mkdirSync(refusedOut, {recursive: true});
for (const [name, chainId, tokenIn, tokenOut, amountIn, slippageBps] of (REFUSED ? FUSION_REFUSED_CASES : FUSION_CASES).filter(wanted)) {
  await record(`fusion ${name}`, async () => {
    // The module's own first request (fusion-provider.ts getQuote): the caller's slippage as it is, in percent.
    const quoteQuery = {fromTokenAddress: tokenIn, toTokenAddress: tokenOut, amount: amountIn, walletAddress: ME, enableEstimate: "true", surplus: "true", slippage: String(slippageBps / 100)};
    const quote = await get(`https://api.1inch.com/fusion/quoter/v2.0/${chainId}/quote/receive?${new URLSearchParams(quoteQuery)}`);
    await sleep(1_100);
    const recording = {
      note: `1inch Fusion quoter v2.0 answer recorded ${new Date().toISOString()} for the request below (no key, no headers), as the module asks it.`,
      request: {chainId, tokenIn, tokenOut, amountIn, maker: ME, recipient: ME, slippageBps, quoteQuery},
      quote,
    };
    writeFileSync(`${REFUSED ? refusedOut : fusionOut}${name}.json`, `${JSON.stringify(recording, null, 2)}\n`);
    console.log(`fusion ${name}: settlement ${quote.settlementAddress}, preset ${quote.recommended_preset}, end ${quote.presets?.[quote.recommended_preset]?.auctionEndAmount}`);
  });
}
if (failed) console.log(`${failed} case(s) not recorded`);
process.exit(failed ? 1 : 0);
