// Shared by the scripts in this folder. Read-only: public JSON-RPC endpoints (RPC_<chainId> overrides the first one)
// and Nordstern's public API, asked at most once per 1.2 s, with no Referer and no client name of ours.
export const NORDSTERN_API = "https://api.nordstern.finance";
export const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
export const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";

/** Public endpoints per chain id (two operators where the chain has them). `simulate`: one that serves eth_simulateV1. */
export const PUBLIC_RPC = {
  1: ["https://ethereum-rpc.publicnode.com", "https://eth.drpc.org"],
  10: ["https://optimism-rpc.publicnode.com", "https://mainnet.optimism.io"],
  14: ["https://flare-api.flare.network/ext/C/rpc", "https://flare.rpc.thirdweb.com"],
  56: ["https://bsc-rpc.publicnode.com", "https://bsc-dataseed.bnbchain.org"],
  100: ["https://rpc.gnosischain.com", "https://gnosis-rpc.publicnode.com"],
  130: ["https://mainnet.unichain.org", "https://unichain-rpc.publicnode.com"],
  137: ["https://polygon-bor-rpc.publicnode.com", "https://polygon.drpc.org"],
  143: ["https://rpc.monad.xyz", "https://monad.drpc.org"],
  146: ["https://rpc.soniclabs.com", "https://sonic-rpc.publicnode.com"],
  480: ["https://worldchain-mainnet.g.alchemy.com/public", "https://worldchain.drpc.org"],
  999: ["https://hyperliquid.drpc.org", "https://rpc.hyperliquid.xyz/evm"],
  1329: ["https://evm-rpc.sei-apis.com", "https://sei.drpc.org"],
  2818: ["https://rpc.morphl2.io", "https://rpc-quicknode.morphl2.io"],
  4663: ["https://rpc.mainnet.chain.robinhood.com", "https://robinhood.drpc.org"],
  5000: ["https://rpc.mantle.xyz", "https://mantle-rpc.publicnode.com"],
  8453: ["https://base-rpc.publicnode.com", "https://mainnet.base.org"],
  9745: ["https://rpc.plasma.to", "https://plasma.gateway.tenderly.co"],
  42161: ["https://arbitrum-one-rpc.publicnode.com", "https://arb1.arbitrum.io/rpc"],
  42220: ["https://forno.celo.org", "https://celo.drpc.org"],
  43114: ["https://avalanche-c-chain-rpc.publicnode.com", "https://api.avax.network/ext/bc/C/rpc"],
  57073: ["https://rpc-gel.inkonchain.com", "https://ink.drpc.org"],
  59144: ["https://linea-rpc.publicnode.com", "https://rpc.linea.build"],
  80094: ["https://rpc.berachain.com", "https://berachain-rpc.publicnode.com"],
  99901: ["https://rpc.elysium.kinetiq.xyz"],
  534352: ["https://rpc.scroll.io", "https://scroll-rpc.publicnode.com"],
  747474: ["https://rpc.katana.network", "https://katana.drpc.org"],
};
/** The endpoints of a chain: RPC_<chainId> (one URL, or several separated by commas) first, then the public ones. */
export const rpcUrlsFor = (id) => [...new Set([...(process.env[`RPC_${id}`] ?? "").split(",").map((u) => u.trim()).filter(Boolean), ...(PUBLIC_RPC[id] ?? [])])];
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const hex = (n) => `0x${BigInt(n).toString(16)}`;

/** One JSON-RPC call at one endpoint. A JSON-RPC error is thrown with `rpc: true` and its `code` / `data`. */
export async function rpcAt(url, method, params, timeoutMs = 20_000) {
  const res = await fetch(url, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({jsonrpc: "2.0", id: 1, method, params}), signal: AbortSignal.timeout(timeoutMs)});
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { throw new Error(`HTTP ${res.status}, not JSON`); }
  if (body.error) throw Object.assign(new Error(String(body.error.message ?? "rpc error").slice(0, 300)), {rpc: true, code: body.error.code, data: body.error.data});
  return body.result;
}
const isRevert = (e) => e.rpc && (e.code === 3 || e.code === -32015 || /^(execution reverted|vm execution error|revert)/i.test(e.message));
/** The call at the chain's endpoints in turn; a revert is the chain's answer and is thrown as it is (`revert: true`). */
export async function rpc(id, method, params, timeoutMs) {
  let last;
  for (const url of rpcUrlsFor(id)) {
    try { return await rpcAt(url, method, params, timeoutMs); } catch (e) { if (isRevert(e)) throw Object.assign(e, {revert: true}); last = e; }
  }
  throw last ?? new Error(`no RPC for chain ${id}`);
}

let lastAsk = 0;
/** `GET {NORDSTERN_API}{path}`, paced; the status, the JSON body (or the first bytes of a non-JSON one) and how long it took. */
export async function nordsternGet(path) {
  const wait = 1_200 - (Date.now() - lastAsk);
  if (wait > 0) await sleep(wait);
  lastAsk = Date.now();
  const res = await fetch(`${NORDSTERN_API}${path}`, {headers: {accept: "application/json"}, signal: AbortSignal.timeout(30_000)});
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* an HTML error page */ }
  return {at: new Date(lastAsk).toISOString(), status: res.status, ms: Date.now() - lastAsk, ...(body !== null ? {body} : {text: text.slice(0, 200)})};
}
export const quotePath = (chainId, q) => `/aggregator/${chainId}?${new URLSearchParams(q)}`;
