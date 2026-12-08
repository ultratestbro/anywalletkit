#!/usr/bin/env node
// Captures activity fixtures from Ethereum, read-only: each hash's transaction, receipt and block,
// mapped to ChainTx exactly as history-evm's RPC path does (Transfer logs from the receipt; the
// top-level value as a native transfer; internal native transfers are not in a receipt), with the
// market's token symbols filled in. The expectation is what the module answers, printed for review.
//
//   node scripts/capture-fixtures.mjs <rpcUrl> <outDir> [--negative] <name>=<hash>[@<ownAddress>] …
//
// `@<ownAddress>` names the wallet when it is not the sender (a Safe executing through an owner).
// With --negative the module must answer null, and the fixture records that it is not Lido Lend's.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildTx, parseReceiptTransfers, txRowFromRpc } from '@anywalletkit/history-evm'
import { createPublicClient, http } from 'viem'
import { LIDO_LEND_WETH_WSTETH as D, describeLidoLendActivity } from '../dist/index.js'

const args = process.argv.slice(2)
const negative = args.includes('--negative')
const [rpc, out, ...pairs] = args.filter((a) => a !== '--negative')
if (!rpc || !out || pairs.length === 0) throw new Error('usage: capture-fixtures.mjs <rpcUrl> <outDir> [--negative] <name>=<hash>[@<own>] …')
const client = createPublicClient({ transport: http(rpc, { timeout: 30_000, retryCount: 3 }) })
const raw = (method, params) => client.request({ method, params })
const STETH = '0xae7ab96520de3a18e5e111b5eaab095312d7fe84' // Lido's stETH: only named here, for the symbol in a recorded transfer
const META = {
  [D.loan.address.toLowerCase()]: { symbol: D.loan.symbol, decimals: D.loan.decimals },
  [D.collateral.address.toLowerCase()]: { symbol: D.collateral.symbol, decimals: D.collateral.decimals },
  [D.vault.address.toLowerCase()]: { symbol: D.share.symbol, decimals: D.share.decimals },
  [STETH]: { symbol: 'stETH', decimals: 18 },
}

for (const pair of pairs) {
  const [name, rest] = pair.split('=')
  const [hash, ownOverride] = rest.split('@')
  const tx = await raw('eth_getTransactionByHash', [hash])
  const receipt = await raw('eth_getTransactionReceipt', [hash])
  const block = await raw('eth_getBlockByNumber', [tx.blockNumber, false])
  const wallet = (ownOverride ?? tx.from).toLowerCase()
  const row = txRowFromRpc(tx, receipt, Number(BigInt(block.timestamp)))
  const tokens = parseReceiptTransfers(receipt, row).map((t) => ({ ...t, ...(META[t.token.toLowerCase()] ?? {}) }))
  const item = buildTx({ chain: 'eip155:1', chainId: 1, address: wallet, source: 'etherscan' }, tx.hash, row, tokens, [])
  const json = JSON.parse(JSON.stringify(item, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)))
  delete json.raw
  const described = describeLidoLendActivity({ ...item }, { own: new Set([wallet]) })
  if (negative && described) throw new Error(`${name}: the module describes ${hash} as "${described.title}", it cannot be a negative`)
  if (!negative && !described) throw new Error(`${name}: the module does not recognise ${hash}`)
  const assets = (list) => list.map((a) => ({ token: a.token, amount: String(a.amount) }))
  const expect = described
    ? { kind: described.kind, title: described.title, ...(described.assetsIn.length ? { assetsIn: assets(described.assetsIn) } : {}), ...(described.assetsOut.length ? { assetsOut: assets(described.assetsOut) } : {}), counterparty: described.counterparty }
    : { kind: 'contract', title: 'not a Lido Lend transaction' }
  const fixture = { note: `${name}: Ethereum block ${BigInt(tx.blockNumber)}, etherscan.io/tx/${hash.slice(0, 10)}…${ownOverride ? ` (the wallet is ${wallet}, sent by its owner ${tx.from.toLowerCase()})` : ''}`, own: [wallet], tx: json, expect }
  writeFileSync(join(out, `${name}.json`), JSON.stringify(fixture, null, 2) + '\n')
  console.log(name, hash.slice(0, 12), 'to', tx.to, 'selector', tx.input.slice(0, 10), 'transfers', tokens.length, '→', described ? `${described.kind} · ${described.title}` : 'null (negative)')
}
