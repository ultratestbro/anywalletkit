// Read-only live check of the UniswapX provider against the Trading API (nothing is signed or sent):
//   UNISWAP_API_KEY=… node scripts/verify-live.mjs             every pair
//   UNISWAP_API_KEY=… node scripts/verify-live.mjs 43114,5042  the pairs of these chains
// For each pair: an execution quote through uniswapXProvider (decode, orderId, checkUniswapXOrder), the build, the
// app-side uniswapXVerifyBuild, and the digest of the payload this module signs against the digest of the API's own
// permitData. Each line names the routing, the reactor and the cosigner of the API's own order, decoded here from the
// raw answer whether or not the provider accepted it, next to the pins; the last lines say what each chain's orders
// named. That is where a chain's reactor and cosigner pins are read from. Answers are compared in memory and never
// written down (Trading API Terms §2.4(g)); the tests use SDK-built answers (scripts/sdk-vectors.cjs).
import {hashTypedData} from "viem";
import {decodeUniswapXOrder} from "../dist/orders.js";
import {UNISWAPX_COSIGNERS, UNISWAPX_REACTORS, uniswapXProvider, uniswapXVerifyBuild} from "../dist/provider.js";

const KEY = process.env.UNISWAP_API_KEY;
if (!KEY) throw new Error("set UNISWAP_API_KEY");
const ME = "0x4444444444444444444444444444444444444444";
const ZERO = "0x0000000000000000000000000000000000000000";
/** A pair this module refuses itself: no quote, and the API is not asked. */
const REFUSED_HERE = "refused here";
const PAIRS = [
  ["ethereum-usdc-eth", 1, "USDC", ZERO, "2000000000"],
  ["ethereum-usdc-usdt", 1, "USDC", "0xdAC17F958D2ee523a2206206994597C13D831ec7", "2000000000"],
  ["base-usdc-weth", 8453, "USDC", "0x4200000000000000000000000000000000000006", "1000000000"],
  ["base-usdc-eth", 8453, "USDC", ZERO, "1000000000"],
  ["bsc-usdt-usdc", 56, "USDT", "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", "1000000000000000000000"],
  ["arbitrum-usdc-eth", 42161, "USDC", ZERO, "1000000000"],
  ["robinhood-usdg-eth", 4663, "USDG", ZERO, "1000000000"],
  ["avalanche-usdc-avax", 43114, "USDC", ZERO, "1000000000"],
  ["avalanche-usdc-usdt", 43114, "USDC", "0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7", "1000000000"],
  // Arc: ERC-20 outputs only. Its native coin is USDC in 18 decimals; a swap names the 6-decimal ERC-20, 0x3600…0000.
  ["arc-usdc-eurc", 5042, "USDC", "0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1", "1000000000"],
  ["arc-usdc-weth", 5042, "USDC", "0x128cC466B61f542da60c70e3aA11c10e19B84EDB", "1000000000"],
  ["arc-eurc-usdc", 5042, "EURC", "0x3600000000000000000000000000000000000000", "1000000000"],
  // A native-coin output on Arc: refused by this module before any request.
  ["arc-usdc-native", 5042, "USDC", ZERO, "1000000000", REFUSED_HERE],
  // Not shipped: the API serves no UniswapX on Polygon. Refused here as unsupported (no reactor pinned).
  ["polygon-usdc-usdt", 137, "USDC", "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", "1000000000", REFUSED_HERE],
];
const only = process.argv[2] ? new Set(process.argv[2].split(",").map(Number)) : null;

// Keep the last /quote answer in memory: the API digest comparison, and the reactor and cosigner its order names.
let last = null;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const res = await realFetch(url, init);
  const text = await res.clone().text();
  if (String(url).endsWith("/quote")) {
    let response = null;
    try { response = JSON.parse(text || "null"); } catch { /* not JSON: the provider reports it */ }
    last = {status: res.status, response};
  }
  return res;
};

const TYPES = {DUTCH_V2: "Dutch_V2", DUTCH_V3: "Dutch_V3"};
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const pinned = (got, pin) => (same(got, pin) ? `${got} (pinned)` : `${got} (NOT the pin ${pin ?? "none"})`);
/** What the API's own order names, read from the raw /quote answer; null when the answer carries no UniswapX order. */
function apiOrder(chainId) {
  const routing = last?.response?.routing;
  const type = TYPES[routing];
  const encoded = last?.response?.quote?.encodedOrder;
  if (!type || typeof encoded !== "string") return null;
  try {
    const order = decodeUniswapXOrder(type, encoded);
    const reactor = UNISWAPX_REACTORS[chainId]?.[type];
    const cosigner = UNISWAPX_COSIGNERS[chainId];
    const n = order.outputs.length;
    return {
      routing, reactor: order.info.reactor, cosigner: order.cosigner, pinsHeld: same(order.info.reactor, reactor) && same(order.cosigner, cosigner),
      text: `${routing} · reactor ${pinned(order.info.reactor, reactor)} · cosigner ${pinned(order.cosigner, cosigner)} · ${n} output${n === 1 ? "" : "s"}`,
    };
  } catch (e) {
    return {routing, pinsHeld: false, text: `${routing} · the order does not decode (${e instanceof Error ? e.message : String(e)})`};
  }
}

const provider = uniswapXProvider({apiKey: KEY});
const seen = new Map();
let failed = 0;
for (const [name, chainId, from, to, amount, expected] of PAIRS) {
  if (only && !only.has(chainId)) continue;
  const chain = `eip155:${chainId}`;
  const notes = [];
  const params = {sourceChain: chain, destChain: chain, sourceToken: from, destToken: to, amountIn: amount, destAddress: ME, sender: ME, slippageBps: 50, dry: false, onRefusal: (t) => notes.push(t)};
  last = null;
  const q = await provider.getQuote(params);
  if (expected === REFUSED_HERE) {
    const ok = !q && last === null;
    if (!ok) failed++;
    console.log(`${name}: ${ok ? "refused here, the API was not asked" : q ? "QUOTED, where a refusal was expected" : "refused, but the API WAS asked"} — ${notes.join("; ")}`);
    continue;
  }
  const api = apiOrder(chainId);
  if (api?.reactor) {
    const c = seen.get(chainId) ?? {routings: new Set(), reactors: new Set(), cosigners: new Set()};
    c.routings.add(api.routing);
    c.reactors.add(api.reactor);
    c.cosigners.add(api.cosigner);
    seen.set(chainId, c);
  }
  if (!q) {
    failed++;
    const answer = api ? ` · the API's order: ${api.text}` : last ? ` · HTTP ${last.status}, routing ${last.response?.routing ?? "none"}` : "";
    console.log(`${name}: refused — ${notes.join("; ")}${answer}`);
    if (last) await new Promise((r) => setTimeout(r, 700));
    continue;
  }
  const tx = await provider.buildDeposit(q);
  const verified = uniswapXVerifyBuild(q, tx, params);
  const td = JSON.parse(tx.typedData);
  const mine = hashTypedData(td);
  const p = last.response.permitData;
  const theirs = hashTypedData({domain: p.domain, types: p.types, primaryType: "PermitWitnessTransferFrom", message: p.values});
  const ok = verified === null && mine === theirs && api?.pinsHeld === true;
  if (!ok) failed++;
  console.log(`${name}: ${api?.text ?? `${q.providerData.orderType}, the answer's order was not read`} · min ${q.minDestAmount} of ${q.destAmount} · verifyBuild ${verified ?? "ok"} · digest ${mine === theirs ? "= API permitData" : "DIFFERS"}`);
  await new Promise((r) => setTimeout(r, 700));
}
// Per chain, what the API's orders named: the values the pins must equal.
for (const [chainId, c] of [...seen].sort((a, b) => a[0] - b[0])) {
  console.log(`chain ${chainId}: ${[...c.routings].join(", ")} · reactor ${[...c.reactors].join(", ")} · cosigner ${[...c.cosigners].join(", ")}`);
}
console.log(failed ? `FAILED: ${failed} pair${failed === 1 ? "" : "s"}` : "ok");
process.exitCode = failed ? 1 : 0;
