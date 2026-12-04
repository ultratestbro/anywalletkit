// Read-only live check of the UniswapX provider against the Trading API (nothing is signed or sent):
//   UNISWAP_API_KEY=… node scripts/verify-live.mjs [--record]
// For each pair: an execution quote through uniswapXProvider (decode, orderId, checkUniswapXOrder), the build, the
// app-side uniswapXVerifyBuild, and the digest of the payload this module signs against the digest of the API's own
// permitData. --record writes the raw /quote request and answer to fixtures/quotes/ (no key, no headers).
import {writeFileSync, mkdirSync} from "node:fs";
import {hashTypedData} from "viem";
import {uniswapXProvider, uniswapXVerifyBuild} from "../dist/provider.js";

const KEY = process.env.UNISWAP_API_KEY;
if (!KEY) throw new Error("set UNISWAP_API_KEY");
const record = process.argv.includes("--record");
const ME = "0x4444444444444444444444444444444444444444";
const ZERO = "0x0000000000000000000000000000000000000000";
const PAIRS = [
  ["ethereum-usdc-eth", 1, "USDC", ZERO, "2000000000"],
  ["ethereum-usdc-usdt", 1, "USDC", "0xdAC17F958D2ee523a2206206994597C13D831ec7", "2000000000"],
  ["base-usdc-weth", 8453, "USDC", "0x4200000000000000000000000000000000000006", "1000000000"],
  ["base-usdc-eth", 8453, "USDC", ZERO, "1000000000"],
  ["bsc-usdt-usdc", 56, "USDT", "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", "1000000000000000000000"],
  ["robinhood-usdg-eth", 4663, "USDG", ZERO, "1000000000"],
  ["polygon-usdc-usdt", 137, "USDC", "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", "1000000000"],
];

// Keep each /quote exchange for the API digest comparison (and --record).
let last = null;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const res = await realFetch(url, init);
  const text = await res.clone().text();
  if (String(url).endsWith("/quote")) last = {request: JSON.parse(init.body), status: res.status, response: JSON.parse(text || "null")};
  return res;
};

const provider = uniswapXProvider({apiKey: KEY});
let failed = 0;
for (const [name, chainId, from, to, amount] of PAIRS) {
  const chain = `eip155:${chainId}`;
  const notes = [];
  const params = {sourceChain: chain, destChain: chain, sourceToken: from, destToken: to, amountIn: amount, destAddress: ME, sender: ME, slippageBps: 50, dry: false, onRefusal: (t) => notes.push(t)};
  last = null;
  const q = await provider.getQuote(params);
  if (record && last) {
    mkdirSync(new URL("../fixtures/quotes/", import.meta.url), {recursive: true});
    writeFileSync(new URL(`../fixtures/quotes/${name}.json`, import.meta.url), `${JSON.stringify({recordedAt: new Date().toISOString(), params: {...params, onRefusal: undefined}, ...last}, null, 2)}\n`);
  }
  if (!q) {
    console.log(`${name}: refused — ${notes.join("; ")}`);
    if (chainId !== 137) failed++;
    continue;
  }
  const tx = await provider.buildDeposit(q);
  const verified = uniswapXVerifyBuild(q, tx, params);
  const td = JSON.parse(tx.typedData);
  const mine = hashTypedData(td);
  const p = last.response.permitData;
  const theirs = hashTypedData({domain: p.domain, types: p.types, primaryType: "PermitWitnessTransferFrom", message: p.values});
  const ok = verified === null && mine === theirs;
  if (!ok) failed++;
  console.log(`${name}: ${q.providerData.orderType} min ${q.minDestAmount} of ${q.destAmount} · verifyBuild ${verified ?? "ok"} · digest ${mine === theirs ? "= API permitData" : "DIFFERS"}`);
  await new Promise((r) => setTimeout(r, 700));
}
process.exitCode = failed ? 1 : 0;
