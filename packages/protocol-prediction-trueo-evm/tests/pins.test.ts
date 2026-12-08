// The pins: every address a checksummed constant, the Uniswap ones equal to what
// protocol-swap2-uniswap pins for Base, the Yearn implementation's hash equal to the real code's.
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { getAddress, keccak256, type Hex } from 'viem'
import { PERMIT2_ADDRESS, UNISWAP_V4, UR_COMMANDS as UNISWAP_UR_COMMANDS, UR_EXECUTE_SELECTOR as UNISWAP_UR_EXECUTE, V4_ACTIONS as UNISWAP_V4_ACTIONS } from '@anywalletkit/protocol-swap2-uniswap/v4'
import * as trueo from '../src/index.js'
import { VAULT_V3_RUNTIME } from './fake-trueo.js'

const { TRUEO_UNISWAP, TRUEO_MASTERCOPIES, TRUEO_HOOKS, TRUEO_COLLATERALS, TRUEO_ACTIVITY_ROUTERS } = trueo

describe('Uniswap', () => {
  it('the router, quoter, StateView, PoolManager, Permit2 and the router code hash are protocol-swap2-uniswap\'s for Base', () => {
    const theirs = UNISWAP_V4[8453]!
    expect(TRUEO_UNISWAP).toEqual({
      poolManager: theirs.poolManager, quoter: theirs.quoter, stateView: theirs.stateView, universalRouter: theirs.universalRouter,
      routerCodehash: theirs.routerCodehash, permit2: theirs.permit2,
    })
    expect(TRUEO_UNISWAP.permit2).toBe(PERMIT2_ADDRESS)
    expect(theirs.routerBuild).toBe('2.1.2') // the build whose struct layout this module encodes by default
  })

  it('the command, action and selector bytes are the same', () => {
    expect(trueo.UR_COMMANDS.PERMIT2_PERMIT).toBe(UNISWAP_UR_COMMANDS.PERMIT2_PERMIT)
    expect(trueo.UR_COMMANDS.V4_SWAP).toBe(UNISWAP_UR_COMMANDS.V4_SWAP)
    expect(trueo.V4_ACTIONS.SWAP_EXACT_IN_SINGLE).toBe(UNISWAP_V4_ACTIONS.SWAP_EXACT_IN_SINGLE)
    expect(trueo.V4_ACTIONS.SWAP_EXACT_OUT_SINGLE).toBe(UNISWAP_V4_ACTIONS.SWAP_EXACT_OUT_SINGLE)
    expect(trueo.V4_ACTIONS.SETTLE_ALL).toBe(UNISWAP_V4_ACTIONS.SETTLE_ALL)
    expect(trueo.V4_ACTIONS.TAKE_ALL).toBe(UNISWAP_V4_ACTIONS.TAKE_ALL)
    expect(trueo.UR_EXECUTE_SELECTOR).toBe(UNISWAP_UR_EXECUTE)
  })

  it('the router trueo.com calls is pinned for activity only: it is not the router a trade is sent to', () => {
    expect(TRUEO_ACTIVITY_ROUTERS).toEqual([TRUEO_UNISWAP.universalRouter, trueo.TRUEO_LEGACY_ROUTER])
    expect(trueo.TRUEO_LEGACY_ROUTER).not.toBe(TRUEO_UNISWAP.universalRouter)
  })
})

describe('Trueo and TYD', () => {
  it('every pinned address is checksummed, and none appears twice', () => {
    const all: string[] = [
      trueo.TRUEO_MANAGER, trueo.TRUEO_MANAGER_IMPLEMENTATION, trueo.TRUEO_OWNER_SAFE, trueo.TYD, trueo.USDC, trueo.YEARN_VAULT_V3, trueo.TRUEO_LEGACY_ROUTER, trueo.MULTICALL3,
      ...TRUEO_MASTERCOPIES.map((m) => m.address), ...TRUEO_HOOKS.map((h) => h.address), ...Object.values(TRUEO_UNISWAP).filter((v) => v.length === 42),
    ]
    for (const a of all) expect(getAddress(a), a).toBe(a)
    expect(new Set(all.map((a) => a.toLowerCase())).size).toBe(all.length)
    expect(TRUEO_COLLATERALS.map((c) => [c.token, c.symbol, c.decimals])).toEqual([[trueo.TYD, 'TYD', 6], [trueo.USDC, 'USDC', 6]])
    expect([trueo.TRUEO_CHAIN_ID, trueo.TRUEO_CHAIN, trueo.OUTCOME_DECIMALS]).toEqual([8453, 'eip155:8453', 18])
  })

  it('the three market implementations and the two hooks, by version', () => {
    expect(TRUEO_MASTERCOPIES.map((m) => [m.version, m.kind])).toEqual([['2.0.0', 'v2'], ['1.2.0', 'v1'], ['1.1.0', 'v1']])
    expect(TRUEO_HOOKS.map((h) => [h.version, h.feeBpsAtPin])).toEqual([['2.0.0', 80], ['1.1.0', 20]])
    for (const h of [...TRUEO_MASTERCOPIES, ...TRUEO_HOOKS]) expect(h.codeHash).toMatch(/^0x[0-9a-f]{64}$/)
  })

  it('a clone is recognised by its exact 45 bytes', () => {
    const v2 = TRUEO_MASTERCOPIES[0]!
    const code = trueo.eip1167Code(v2.address)
    expect((code.length - 2) / 2).toBe(45)
    expect(code).toBe(`0x363d3d373d3d3d363d73${v2.address.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`)
    expect(trueo.mastercopyOfCode(code)).toBe(v2)
    expect(trueo.mastercopyOfCode(code.toUpperCase().replace('0X', '0x'))).toBe(v2)
    expect(trueo.mastercopyOfCode(`${code}00`)).toBeUndefined()
    expect(trueo.mastercopyOfCode(trueo.eip1167Code(trueo.TYD))).toBeUndefined()
    expect(trueo.mastercopyOfCode('0x')).toBeUndefined()
    expect(trueo.mastercopyOfCode(undefined)).toBeUndefined()
    expect(trueo.hookAt(TRUEO_HOOKS[1]!.address.toLowerCase())?.version).toBe('1.1.0')
    expect(trueo.hookAt(trueo.TYD)).toBeUndefined()
    expect(trueo.collateralAt(trueo.USDC.toLowerCase())?.symbol).toBe('USDC')
  })

  it('the Yearn VaultV3 3.0.4 hash is the hash of the deployed code, and the one the Curve module pins on Ethereum', () => {
    expect((VAULT_V3_RUNTIME.length - 2) / 2).toBe(23_754)
    expect(keccak256(VAULT_V3_RUNTIME)).toBe(trueo.YEARN_VAULT_V3_CODEHASH)
    const curve = readFileSync(fileURLToPath(new URL('../../protocol-lending-curve-evm/src/chains.ts', import.meta.url)), 'utf8')
    expect(curve).toContain(trueo.YEARN_VAULT_V3)
    expect(curve).toContain(trueo.YEARN_VAULT_V3_CODEHASH)
    expect(trueo.TYD_API_VERSION).toBe('3.0.4')
  })
})

describe('the package ships no address of the people who built it', () => {
  it('fixtures name only contracts and the accounts of the recorded transactions', () => {
    // Every `own` address of an activity fixture is the sender of its transaction.
    const dir = fileURLToPath(new URL('../fixtures/activity/', import.meta.url))
    const files = [...readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => `${dir}${f}`), ...readdirSync(`${dir}negatives`).filter((f) => f.endsWith('.json')).map((f) => `${dir}negatives/${f}`)]
    expect(files.length).toBeGreaterThan(0)
    for (const f of files) {
      const j = JSON.parse(readFileSync(f, 'utf8')) as { own: string[]; tx: { from: string; hash: Hex } }
      expect(j.own.map((a) => a.toLowerCase()), f).toEqual([j.tx.from.toLowerCase()])
      expect(j.tx.hash).toMatch(/^0x[0-9a-f]{64}$/)
    }
  })
})
