#!/usr/bin/env node
// Records a real mainnet transaction as an activity fixture (fixtures/activity/<name>.json), read-only from a public
// RPC: the transaction, its receipt and its block. `own` is the sender unless --own names another address.
//
//   node scripts/record-activity.mjs <chainId> <txHash> <name> [--own 0x…] [--negative "why it is not this module's"]
//
// transfers: the native value sent, every ERC-20 Transfer log that touches `own`, and — the chain reports it as an
// internal transfer, which a receipt does not show — a native-coin output, taken from the router's own AggregatedTrade
// event (amountOut for `user`), paid by the executor the event names.
import {writeFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {getAddress} from "viem";
import {rpc} from "./lib.mjs";
import {NORDSTERN_NATIVE, NORDSTERN_TRADE_TOPIC, decodeNordsternHeader, nordsternChain} from "../dist/index.js";

const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const [chainArg, hash, name] = args;
const chainId = Number(chainArg);
if (!Number.isInteger(chainId) || !/^0x[0-9a-f]{64}$/.test(hash ?? "") || !name) throw new Error("usage: record-activity.mjs <chainId> <txHash> <name> [--own 0x…] [--negative why]");
const negative = opt("--negative");
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const lower = (a) => a.toLowerCase();
const topicAddress = (t) => `0x${t.slice(26)}`;

const [tx, receipt] = await Promise.all([rpc(chainId, "eth_getTransactionByHash", [hash]), rpc(chainId, "eth_getTransactionReceipt", [hash])]);
if (!tx || !receipt) throw new Error("transaction not found on this chain");
const block = await rpc(chainId, "eth_getBlockByNumber", [receipt.blockNumber, false]);
const own = lower(opt("--own") ?? tx.from);
const transfers = [];
if (BigInt(tx.value) > 0n) transfers.push({token: null, from: lower(tx.from), to: lower(tx.to), amount: BigInt(tx.value).toString()});
for (const log of receipt.logs) {
  if (log.topics[0] !== TRANSFER || log.topics.length !== 3 || log.data.length !== 66) continue;
  const from = topicAddress(log.topics[1]), to = topicAddress(log.topics[2]);
  if (from !== own && to !== own) continue;
  transfers.push({token: lower(log.address), from, to, amount: BigInt(log.data).toString(), standard: "erc20"});
}
// The router's own record of the swap: tokens, executor, amounts. A native output is only visible here.
const router = nordsternChain(chainId)?.router;
const trades = receipt.logs.filter((l) => router && lower(l.address) === lower(router) && l.topics[0] === NORDSTERN_TRADE_TOPIC);
const events = trades.map((l) => {
  const w = (i) => l.data.slice(2 + i * 64, 2 + (i + 1) * 64);
  return {id: parseInt(l.topics[1], 16), user: topicAddress(l.topics[2]), tokenIn: getAddress(`0x${w(0).slice(24)}`), tokenOut: getAddress(`0x${w(1).slice(24)}`), executor: getAddress(`0x${w(2).slice(24)}`), amountIn: BigInt(`0x${w(3)}`).toString(), amountOut: BigInt(`0x${w(4)}`).toString(), minAmountOut: BigInt(`0x${w(5)}`).toString()};
});
for (const e of events) if (e.tokenOut === NORDSTERN_NATIVE && e.user === own) transfers.push({token: null, from: lower(e.executor), to: own, amount: e.amountOut});

const direct = router && lower(tx.to ?? "") === lower(router);
let header = null;
try { header = direct ? decodeNordsternHeader(tx.input) : null; } catch { /* another call */ }
const fee = BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice ?? tx.gasPrice ?? "0x0") + BigInt(receipt.l1Fee ?? "0x0");
const sum = (token, out) => transfers.filter((t) => (t.token === token) && (out ? t.from === own : t.to === own)).reduce((s, t) => s + BigInt(t.amount), 0n);
const tokens = [...new Set(transfers.map((t) => t.token))];
const net = tokens.map((token) => ({token, delta: sum(token, false) - sum(token, true)})).filter((n) => n.delta !== 0n);
const fixture = {
  note: negative
    ? `NOT this module's: ${negative} (public tx, read ${new Date().toISOString().slice(0, 10)})`
    : `Nordstern swap sent straight to the pinned router on ${nordsternChain(chainId).name} (public tx, read ${new Date().toISOString().slice(0, 10)}; the sender is \`own\`)${events[0]?.tokenOut === NORDSTERN_NATIVE ? "; the native output is the router's AggregatedTrade amountOut, an internal transfer" : ""}`,
  own: [own],
  tx: {
    chain: `eip155:${chainId}`,
    hash,
    time: parseInt(block.timestamp, 16),
    status: receipt.status === "0x1" ? "confirmed" : "failed",
    address: own,
    from: lower(tx.from),
    to: tx.to ? lower(tx.to) : null,
    nativeValue: BigInt(tx.value).toString(),
    transfers,
    fee: fee.toString(),
    call: {to: lower(tx.to), selector: tx.input.slice(0, 10), data: tx.input},
    block: BigInt(receipt.blockNumber).toString(),
  },
  expect: negative
    ? {kind: "contract"}
    : {kind: "swap", title: "Swapped", assetsOut: net.filter((n) => n.delta < 0n).map((n) => ({token: n.token, amount: (-n.delta).toString()})), assetsIn: net.filter((n) => n.delta > 0n).map((n) => ({token: n.token, amount: n.delta.toString()})), counterparty: lower(tx.to)},
  // What the chain itself says about the swap (not read by the activity suite; the header test compares the calldata with it).
  ...(events.length ? {trades: events} : {}),
};
writeFileSync(fileURLToPath(new URL(`../fixtures/activity/${name}.json`, import.meta.url)), `${JSON.stringify(fixture, null, 2)}\n`);
console.log(`${name}: ${direct ? "direct router call" : `to ${tx.to}`}, ${tx.input.length / 2 - 1} B calldata, status ${fixture.tx.status}, ${transfers.length} transfer(s) of own, ${events.length} trade event(s)${header ? `, header recipient ${header.recipient} executor ${header.executor}` : ""}`);
for (const e of events) console.log(`  trade: ${e.amountIn} ${e.tokenIn} → ${e.amountOut} ${e.tokenOut} for ${e.user} (min ${e.minAmountOut}) via ${e.executor}`);
