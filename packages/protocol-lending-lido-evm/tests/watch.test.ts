// Every address the module pins has a watch source, and the state it gates on is read by an evm-call.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { LIDO_DAO_AGENT, LIDO_LEND_BUNDLER3, LIDO_LEND_GENERAL_ADAPTER, LIDO_LEND_VAULT_ADAPTER, LIDO_LEND_WETH_WSTETH as D, MULTICALL3, proxiesOf } from '../src/index.js'

interface Source { id: string; type: string; chainId?: number; address?: string; to?: string; signature?: string; args?: unknown[]; decode?: string; severity?: string; url?: string; path?: string; itemKey?: string; repo?: string }
const manifest = JSON.parse(readFileSync(fileURLToPath(new URL('../watch.json', import.meta.url)), 'utf8')) as { module: string; sources: Source[] }
const lc = (a: string) => a.toLowerCase()
const of = (type: string) => manifest.sources.filter((s) => s.type === type)

describe('watch.json coverage', () => {
  it('names this module', () => expect(manifest.module).toBe('@anywalletkit/protocol-lending-lido-evm'))

  it('the six proxies are evm-proxy sources with high severity; their implementations evm-code', () => {
    const proxies = new Map(of('evm-proxy').map((s) => [lc(s.address!), s]))
    const code = new Set(of('evm-code').map((s) => lc(s.address!)))
    for (const [role, p] of proxiesOf(D)) {
      expect(proxies.get(lc(p.address))?.severity, role).toBe('high')
      expect(code.has(lc(p.implementation)), `${role} implementation`).toBe(true)
    }
    expect(proxies.has(lc(LIDO_DAO_AGENT))).toBe(true)
  })

  it('every other pinned address has an evm-code source', () => {
    const code = new Set(of('evm-code').map((s) => lc(s.address!)))
    for (const a of [D.rateModel.address, D.loan.address, D.collateral.address, MULTICALL3, LIDO_LEND_BUNDLER3, LIDO_LEND_GENERAL_ADAPTER, LIDO_LEND_VAULT_ADAPTER]) expect(code.has(lc(a)), a).toBe(true)
  })

  it('reads the wiring the module compares and the state it gates on', () => {
    const calls = Object.fromEntries(of('evm-call').map((s) => [`${lc(s.to!)} ${s.signature}`, s]))
    const want: Array<[string, string, string]> = [
      [D.core.address, 'idToMarketParams(bytes32)', '(address,address,address,address,uint256)'], [D.core.address, 'marketController(bytes32)', 'address'], [D.core.address, 'isSettlementEnabled(bytes32)', 'bool'],
      [D.vault.address, 'LIDO_LEND()', 'address'], [D.vault.address, 'marketId()', 'bytes32'], [D.vault.address, 'controller()', 'address'], [D.vault.address, 'asset()', 'address'],
      [D.controller.address, 'LIDO_LEND()', 'address'], [D.controller.address, 'marketId()', 'bytes32'], [D.controller.address, 'guardianSignals()', 'address'],
      [D.controller.address, 'isPaused()', 'bool'], [D.controller.address, 'isFrozen()', 'bool'], [D.controller.address, 'hasBadDebt()', 'bool'], [D.controller.address, 'supplyCap()', 'uint256'],
      [D.controller.address, 'collateralActivationConfig()', '(uint40,uint40,uint128,uint128,uint40,uint128,uint40,uint40,uint40)'], [D.controller.address, 'settlementConfig()', '(uint16,uint96,uint96,uint16)'],
      [D.irmRouter.address, 'MORPHO()', 'address'], [D.irmRouter.address, 'marketIrm(bytes32)', 'address'], [D.oracle.address, 'WSTETH()', 'address'],
      [D.guardianSignals.address, 'getQuorum()', 'uint256'],
    ]
    for (const [to, signature, decode] of want) expect(calls[`${lc(to)} ${signature}`]?.decode, `${to} ${signature}`).toBe(decode)
    for (const s of of('evm-call')) if (s.signature!.endsWith('(bytes32)')) expect(s.args, s.id).toEqual([D.marketId])
    for (const sig of ['isPaused()', 'isFrozen()', 'hasBadDebt()']) expect(calls[`${lc(D.controller.address)} ${sig}`]!.severity).toBe('high')
    expect(calls[`${lc(D.irmRouter.address)} marketIrm(bytes32)`]!.severity).toBe('high')
  })

  it('every on-chain source is on Ethereum; Lido\'s repositories, docs and market list are watched', () => {
    for (const s of manifest.sources) if (s.chainId !== undefined) expect(s.chainId, s.id).toBe(1)
    expect(of('github-releases').map((s) => s.repo).sort()).toEqual(['lidofinance/lend', 'lidofinance/lend-irm', 'lidofinance/lend-markets'])
    expect(of('http-text').map((s) => s.url)).toContain('https://docs.lido.fi/lend/deployed-contracts')
    expect(of('http-json')).toEqual([expect.objectContaining({ url: 'https://lend-indexer.lido.fi/api/markets', path: 'items', itemKey: 'id' })])
  })

  it('ids are unique', () => {
    const ids = manifest.sources.map((s) => s.id)
    expect(new Set(ids).size).toBe(ids.length)
  })
})
