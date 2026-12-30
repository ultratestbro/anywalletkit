// Records tests/fixtures/swaps.json from Velora's live API (no key): GET /prices (version 6.2, swapExactAmountIn
// only) then POST /transactions for sender 0x4444…4444 at 0.5 % slippage. Only the transaction and the amounts are
// kept. Run from this package after a build: node scripts/record-fixtures.mjs
// With the argument `receiver` it records tests/fixtures/swaps-receiver.json instead: the same pairs paid to another
// address, market makers excluded as the provider does by default.
import {writeFileSync} from "node:fs";
import {decodeFunctionData, encodeFunctionData} from "viem";
import {VELORA_ABI as abi} from "../dist/router.js";
const RECEIVER = process.argv[2] === "receiver" ? "0x5555555555555555555555555555555555555555" : null;
const OUT = new URL(`../tests/fixtures/${RECEIVER ? "swaps-receiver" : "swaps"}.json`, import.meta.url);
const E = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE", W = "0x4444444444444444444444444444444444444444";
const cases = [
  [1, "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", 6, E, 18, "100000000"],
  [1, E, 18, "0xdAC17F958D2ee523a2206206994597C13D831ec7", 6, "50000000000000000"],
  [1, "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", 6, "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599", 8, "5000000000"],
  [8453, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", 6, "0x4200000000000000000000000000000000000006", 18, "1000000000"],
  [8453, E, 18, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", 6, "10000000000000000"],
  [56, "0x55d398326f99059fF775485246999027B3197955", 18, E, 18, "100000000000000000000"],
  [56, "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", 18, "0x55d398326f99059fF775485246999027B3197955", 18, "10000000000000000000"],
  [137, "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", 6, E, 18, "50000000"],
  [137, "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", 6, "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", 6, "20000000"],
  [42161, "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", 6, E, 18, "100000000"],
  [42161, E, 18, "0x912CE59144191C1204E64559FE8253a0e49E6548", 18, "30000000000000000"],
];
const out = [];
for (const [chain, src, sd, dst, dd, amount] of cases) {
  const q = new URLSearchParams({srcToken: src, srcDecimals: sd, destToken: dst, destDecimals: dd, amount, side: "SELL", network: chain, version: "6.2", userAddress: W, includeContractMethods: "swapExactAmountIn", ...(RECEIVER ? {excludeRFQ: "true"} : {})});
  const p = await (await fetch(`https://api.velora.xyz/prices?${q}`)).json();
  if (!p.priceRoute) { console.log(chain, "prices error", p.error); continue; }
  const r = p.priceRoute;
  const body = {srcToken: src, srcDecimals: sd, destToken: dst, destDecimals: dd, srcAmount: amount, slippage: 50, priceRoute: r, userAddress: W, ...(RECEIVER ? {receiver: RECEIVER} : {})};
  const t = await (await fetch(`https://api.velora.xyz/transactions/${chain}?ignoreChecks=true&ignoreGasEstimate=true`, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify(body)})).json();
  if (!t.data) { console.log(chain, "tx error", t.error); continue; }
  const {functionName, args} = decodeFunctionData({abi, data: t.data});
  const canon = encodeFunctionData({abi, functionName, args});
  const tail = t.data.slice(canon.length);
  const exchanges = r.bestRoute.flatMap((b) => b.swaps.flatMap((s) => s.swapExchanges.map((x) => x.exchange)));
  out.push({chainId: chain, ...(RECEIVER ? {receiver: RECEIVER} : {}), srcToken: src, destToken: dst, amount, destAmount: r.destAmount, recordedAt: Math.floor(Date.now() / 1000), tx: {to: t.to, data: t.data, value: t.value}, exchanges});
  console.log(chain, functionName, "executor", args[0], "pAF", "0x" + (functionName === "swapExactAmountIn" ? args[2].toString(16) : "?"), "tail", tail.length / 2, "| quoted", functionName === "swapExactAmountIn" ? args[1].quotedAmount === BigInt(r.destAmount) : "?", "|", [...new Set(exchanges)].join(","));
  await new Promise((s) => setTimeout(s, 1500));
}
writeFileSync(OUT, JSON.stringify(out, null, 1) + "\n");
