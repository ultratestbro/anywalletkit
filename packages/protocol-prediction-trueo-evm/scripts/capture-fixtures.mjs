#!/usr/bin/env node
// Captures activity fixtures from Base, read-only: each hash's transaction, receipt and block,
// mapped to ChainTx exactly as history-evm's RPC path does (Transfer logs from the receipt), with
// each token's own symbol and decimals read from the chain. The expectation written is what the
// module answers, printed for review; `--negative` writes `expect: { kind }` only, for a
// transaction the module must not claim.
//
//   node scripts/capture-fixtures.mjs <rpcUrl> <outDir> [--negative] <name>=<hash>[:<note>] …
//
// The `own` address of every fixture is the sender of the recorded transaction, never a key of
// the people who work on this package.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildTx, parseReceiptTransfers, txRowFromRpc } from '@anywalletkit/history-evm'
import { createPublicClient, http, parseAbi } from 'viem'
import { describeTrueoActivity } from '../dist/index.js'

const args = process.argv.slice(2)
const negative = args.includes('--negative')
const [rpc, out, ...pairs] = args.filter((a) => a !== '--negative')
if (!rpc || !out || pairs.length === 0) throw new Error('usage: capture-fixtures.mjs <rpcUrl> <outDir> [--negative] <name>=<hash>[:<note>] …')
const client = createPublicClient({ transport: http(rpc, { timeout: 30_000, retryCount: 3 }) })
const raw = (method, params) => client.request({ method, params })
const ERC20 = parseAbi(['function symbol() view returns (string)', 'function decimals() view returns (uint8)'])
const meta = new Map()
async function metaOf(token) {
  const k = token.toLowerCase()
  if (!meta.has(k)) {
    const [symbol, decimals] = await Promise.all([
      client.readContract({ address: token, abi: ERC20, functionName: 'symbol' }).catch(() => undefined),
      client.readContract({ address: token, abi: ERC20, functionName: 'decimals' }).catch(() => undefined),
    ])
    meta.set(k, { ...(symbol !== undefined ? { symbol } : {}), ...(decimals !== undefined ? { decimals: Number(decimals) } : {}) })
  }
  return meta.get(k)
}

for (const pair of pairs) {
  const eq = pair.indexOf('=')
  const name = pair.slice(0, eq)
  const [hash, ...noteParts] = pair.slice(eq + 1).split(':')
  const tx = await raw('eth_getTransactionByHash', [hash])
  const receipt = await raw('eth_getTransactionReceipt', [hash])
  const block = await raw('eth_getBlockByNumber', [tx.blockNumber, false])
  const row = txRowFromRpc(tx, receipt, Number(BigInt(block.timestamp)))
  const tokens = []
  for (const t of parseReceiptTransfers(receipt, row)) tokens.push({ ...t, ...(await metaOf(t.token)) })
  const item = buildTx({ chain: 'eip155:8453', chainId: 8453, address: tx.from, source: 'etherscan' }, tx.hash, row, tokens, [])
  const json = JSON.parse(JSON.stringify(item, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)))
  delete json.raw
  const own = [tx.from]
  const described = describeTrueoActivity({ ...item }, { own: new Set([tx.from, tx.from.toLowerCase()]) })
  const amounts = (list) => list.map((a) => ({ token: a.token, amount: String(a.amount) }))
  let expect
  if (negative) {
    if (described) throw new Error(`${name}: the module claims ${hash} (${described.title}); it is not a negative`)
    expect = { kind: 'contract' }
  } else {
    if (!described) throw new Error(`${name}: the module does not recognise ${hash}`)
    expect = { kind: described.kind, title: described.title, ...(described.assetsIn.length ? { assetsIn: amounts(described.assetsIn) } : {}), ...(described.assetsOut.length ? { assetsOut: amounts(described.assetsOut) } : {}), counterparty: described.counterparty }
  }
  const note = `${noteParts.join(':') || name}: Base block ${BigInt(tx.blockNumber)}, basescan.org/tx/${hash.slice(0, 10)}…`
  writeFileSync(join(out, `${name}.json`), JSON.stringify({ note, own, tx: json, expect }, null, 2) + '\n')
  console.log(name, hash, 'selector', tx.input.slice(0, 10), 'transfers', tokens.length, '→', described ? `${described.kind} · ${described.title}` : 'null')
}
