#!/usr/bin/env node
// Records real 1inch answers for tests/fixtures.test.ts and tests/fusion-fixtures.test.ts: for each case, the request the
// module makes and the API's answers, verbatim — Classic `/swap` and `/quote`, and the Fusion quoter. Read-only (nothing is signed or sent). The key comes from ONEINCH_API_KEY and
// is never written: only the request's parameters and the answers' bodies are.
//
//   ONEINCH_API_KEY=… node scripts/record-fixtures.mjs
import {writeFileSync, mkdirSync} from "node:fs";
import {fileURLToPath} from "node:url";

const apiKey = process.env.ONEINCH_API_KEY;
if (!apiKey) throw new Error("ONEINCH_API_KEY is not set");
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
];
const SLIPPAGE_BPS = 50;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = async (url) => {
  const res = await fetch(url, {headers: {authorization: `Bearer ${apiKey}`, accept: "application/json"}, redirect: "error", signal: AbortSignal.timeout(20_000)});
  if (!res.ok) throw new Error(`${url.split("?")[0]}: HTTP ${res.status}`);
  return res.json();
};

for (const [name, chainId, tokenIn, tokenOut, amountIn] of CASES) {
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
}

// Fusion: the quoter's answer for a token sale (Fusion takes no native-coin input here), as the module asks it.
const fusionOut = fileURLToPath(new URL("../fixtures/fusion/", import.meta.url));
mkdirSync(fusionOut, {recursive: true});
const FUSION_CASES = [
  ["ethereum-usdc-eth", 1, "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", NATIVE, "250000000", 150],
  ["base-usdc-eth", 8453, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", NATIVE, "100000000", 50],
  ["bsc-usdt-usdc", 56, "0x55d398326f99059fF775485246999027B3197955", "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", "50000000000000000000", 150],
  ["polygon-usdc-usdt", 137, "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", "30000000", 150],
  ["robinhood-usdg-eth", 4663, "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", NATIVE, "20000000", 150],
];
for (const [name, chainId, tokenIn, tokenOut, amountIn, slippageBps] of FUSION_CASES) {
  const quoteQuery = {fromTokenAddress: tokenIn, toTokenAddress: tokenOut, amount: amountIn, walletAddress: ME, enableEstimate: "true", surplus: "true", ...(slippageBps >= 110 ? {slippage: String((slippageBps - 10) / 100)} : {})};
  const quote = await get(`https://api.1inch.com/fusion/quoter/v2.0/${chainId}/quote/receive?${new URLSearchParams(quoteQuery)}`);
  await sleep(1_100);
  const recording = {
    note: `1inch Fusion quoter v2.0 answer recorded ${new Date().toISOString()} for the request below (no key, no headers), as the module asks it.`,
    request: {chainId, tokenIn, tokenOut, amountIn, maker: ME, recipient: ME, slippageBps, quoteQuery},
    quote,
  };
  writeFileSync(`${fusionOut}${name}.json`, `${JSON.stringify(recording, null, 2)}\n`);
  console.log(`fusion ${name}: settlement ${quote.settlementAddress}, preset ${quote.recommended_preset}, end ${quote.presets?.[quote.recommended_preset]?.auctionEndAmount}`);
}
