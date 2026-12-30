// Records tests/fixtures/swaps.json from OKX's live API: read-only GET /api/v6/dex/aggregator/swap for a few pairs per
// pinned chain (disableRFQ=true, 0.5 % slippage, sender 0x4444…4444). Only the transaction and the amounts are kept: no
// headers, no credentials. Run from this package with the credentials in a file outside the repository:
//   node --env-file=/path/to/okx.env scripts/record-fixtures.mjs
// With the argument `receiver` it records tests/fixtures/swaps-receiver.json instead: the same pairs paid to another
// address (swapReceiverAddress), the only way the API answers with the router's `…To` entry points.
// (OKX_API_KEY, OKX_SECRET_KEY, OKX_PASSPHRASE). The trial tier allows one request a second.
import {createHmac} from "node:crypto";
import {writeFileSync} from "node:fs";

const {OKX_API_KEY: KEY, OKX_SECRET_KEY: SECRET, OKX_PASSPHRASE: PASS} = process.env;
if (!KEY || !SECRET || !PASS) throw new Error("set OKX_API_KEY, OKX_SECRET_KEY and OKX_PASSPHRASE (node --env-file=…)");
const E = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE", W = "0x4444444444444444444444444444444444444444";
const RECEIVER = process.argv[2] === "receiver" ? "0x5555555555555555555555555555555555555555" : null;
const PAIRS = [
  [1, "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", E, "100000000"],
  [1, E, "0xdAC17F958D2ee523a2206206994597C13D831ec7", "50000000000000000"],
  [1, "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599", "5000000000"],
  [8453, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "0x4200000000000000000000000000000000000006", "1000000000"],
  [8453, E, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "10000000000000000"],
  [56, "0x55d398326f99059fF775485246999027B3197955", E, "100000000000000000000"],
  [56, "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", "0x55d398326f99059fF775485246999027B3197955", "10000000000000000000"],
  [137, "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", E, "50000000"],
  [137, "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", "20000000"],
  [42161, "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", E, "100000000"],
  [42161, E, "0x912CE59144191C1204E64559FE8253a0e49E6548", "30000000000000000"],
];

async function get(path, query) {
  const requestPath = `${path}?${new URLSearchParams(query)}`;
  const ts = new Date().toISOString();
  const sign = createHmac("sha256", SECRET).update(ts + "GET" + requestPath).digest("base64");
  const res = await fetch(`https://web3.okx.com${requestPath}`, {headers: {"OK-ACCESS-KEY": KEY, "OK-ACCESS-SIGN": sign, "OK-ACCESS-TIMESTAMP": ts, "OK-ACCESS-PASSPHRASE": PASS}});
  return res.json();
}

const out = [];
for (const [chain, from, to, amount] of PAIRS) {
  const body = await get("/api/v6/dex/aggregator/swap", {chainIndex: chain, amount, fromTokenAddress: from, toTokenAddress: to, slippagePercent: "0.5", userWalletAddress: W, disableRFQ: "true", ...(RECEIVER ? {swapReceiverAddress: RECEIVER} : {})});
  const d = body?.data?.[0];
  if (body?.code !== "0" || !d) throw new Error(`chain ${chain}: code ${body?.code} ${body?.msg}`);
  const r = d.routerResult, tx = d.tx;
  out.push({
    chainId: chain, ...(RECEIVER ? {receiver: RECEIVER} : {}), fromToken: r.fromToken.tokenContractAddress, toToken: r.toToken.tokenContractAddress, amount: r.fromTokenAmount, toTokenAmount: r.toTokenAmount,
    recordedAt: Math.floor(Date.now() / 1000), tx: {to: tx.to, data: tx.data, value: tx.value || "0", gas: tx.gas}, dexes: r.dexRouterList.map((x) => x.dexProtocol?.dexName),
  });
  console.log(chain, from.slice(0, 8), "→", to.slice(0, 8), tx.data.slice(0, 10));
  await new Promise((s) => setTimeout(s, 1200));
}
writeFileSync(new URL(`../tests/fixtures/${RECEIVER ? "swaps-receiver" : "swaps"}.json`, import.meta.url), JSON.stringify(out, null, 1) + "\n");
