// The pins as data: they are consistent with each other, frozen, and a market can only be chosen
// by a shipped key (or, off mainnet, by a complete test deployment).
import { describe, expect, it } from 'vitest'
import { encodeAbiParameters, getAddress, hexToBigInt, isAddress, keccak256, stringToHex, toHex } from 'viem'
import {
  DEFAULT_LIDO_LEND_MARKET, LIDO_DAO_AGENT, LIDO_LEND_BUNDLER3, LIDO_LEND_CHAIN_ID, LIDO_LEND_CONTROLLER_ACTIVATION_SLOT, LIDO_LEND_GENERAL_ADAPTER, LIDO_LEND_MARKETS,
  LIDO_LEND_PROXY_CODEHASH, LIDO_LEND_VAULT_ADAPTER, LIDO_LEND_WETH_WSTETH, LidoLendProtocolEvm, LidoLendRefusalError, MULTICALL3, WETH, WSTETH, marketIdOf, proxiesOf, resolveDeployment,
  type LidoLendDeployment,
} from '../src/index.js'
import { FAKE_DEPLOYMENT } from './fake-chain.js'
import { createMockAccount } from '@anywalletkit/conformance'

const D = LIDO_LEND_WETH_WSTETH

describe('the mainnet preset', () => {
  it('is the only shipped market and the default', () => {
    expect(Object.keys(LIDO_LEND_MARKETS)).toEqual(['weth-wsteth'])
    expect(DEFAULT_LIDO_LEND_MARKET).toBe('weth-wsteth')
    expect(LIDO_LEND_MARKETS['weth-wsteth']).toBe(D)
    expect(D).toMatchObject({ key: 'weth-wsteth', chainId: 1, chainName: 'Ethereum' })
    expect(LIDO_LEND_CHAIN_ID).toBe(1)
  })

  it('its market parameters hash to its market id, and name its own tokens, oracle and rate router', () => {
    expect(marketIdOf(D.marketParams)).toBe(D.marketId)
    expect(D.marketParams).toEqual({ loanToken: WETH, collateralToken: WSTETH, oracle: D.oracle.address, irm: D.irmRouter.address, lltv: 980_000_000_000_000_000n })
    expect(D.loan).toEqual({ address: WETH, symbol: 'WETH', decimals: 18 })
    expect(D.collateral).toEqual({ address: WSTETH, symbol: 'wstETH', decimals: 18 })
    expect(D.multicall3).toBe(MULTICALL3)
  })

  it('pins six proxies, each with the shared proxy code hash, an implementation and its code hash', () => {
    const proxies = proxiesOf(D)
    expect(proxies.map(([role]) => role)).toEqual(['core', 'vault', 'controller', 'oracle', 'irmRouter', 'guardianSignals'])
    for (const [, p] of proxies) {
      expect(p.proxyCodehash).toBe(LIDO_LEND_PROXY_CODEHASH)
      expect(p.implementationCodehash).toMatch(/^0x[0-9a-f]{64}$/)
      expect(p.implementation).not.toBe(p.address)
    }
    expect(new Set(proxies.map(([, p]) => p.implementationCodehash)).size).toBe(6)
  })

  it('every address is checksummed and distinct', () => {
    const all = [...proxiesOf(D).flatMap(([, p]) => [p.address, p.implementation]), D.rateModel.address, WETH, WSTETH, MULTICALL3, LIDO_DAO_AGENT, LIDO_LEND_BUNDLER3, LIDO_LEND_GENERAL_ADAPTER, LIDO_LEND_VAULT_ADAPTER]
    for (const a of all) {
      expect(isAddress(a), a).toBe(true)
      expect(getAddress(a), a).toBe(a)
    }
    expect(new Set(all.map((a) => a.toLowerCase())).size).toBe(all.length)
    expect(D.bundler).toEqual({ bundler3: LIDO_LEND_BUNDLER3, generalAdapter: LIDO_LEND_GENERAL_ADAPTER, vaultAdapter: LIDO_LEND_VAULT_ADAPTER })
  })

  it('cannot be edited at runtime', () => {
    expect(Object.isFrozen(LIDO_LEND_MARKETS)).toBe(true)
    expect(Object.isFrozen(D)).toBe(true)
    for (const part of [D.core, D.vault, D.controller, D.oracle, D.irmRouter, D.guardianSignals, D.rateModel, D.marketParams, D.loan, D.collateral, D.bundler]) expect(Object.isFrozen(part)).toBe(true)
  })

  it('the activation slot is the controller\'s ERC-7201 namespace plus the offset of its position records', () => {
    // keccak256(abi.encode(uint256(keccak256("lido.lend.storage.LidoLendMarketController")) - 1)) & ~0xff, then
    // seven slots of state before the mapping (market id, cap, flags and registry, inflow, three config words).
    const namespace = hexToBigInt(keccak256(encodeAbiParameters([{ type: 'uint256' }], [hexToBigInt(keccak256(stringToHex('lido.lend.storage.LidoLendMarketController'))) - 1n]))) & ~0xffn
    expect(LIDO_LEND_CONTROLLER_ACTIVATION_SLOT).toBe(toHex(namespace + 7n, { size: 32 }))
    expect(D.activationSlot).toBe(LIDO_LEND_CONTROLLER_ACTIVATION_SLOT)
  })
})

describe('choosing a market', () => {
  const refusal = (config: unknown): LidoLendRefusalError => {
    try {
      resolveDeployment(config as never)
    } catch (e) {
      return e as LidoLendRefusalError
    }
    throw new Error('expected a refusal')
  }

  it('no option, or the key, gives the mainnet preset', () => {
    expect(resolveDeployment({})).toBe(D)
    expect(resolveDeployment({ market: 'weth-wsteth' })).toBe(D)
    expect(new LidoLendProtocolEvm(createMockAccount()).deployment).toBe(D)
  })

  it('UnknownMarket: a key that is not shipped, an address, or a property of every object', () => {
    for (const market of ['usdt-usdy', D.vault.address, 'constructor', '__proto__', 'toString', 7, null]) {
      const e = refusal({ market })
      expect(e).toBeInstanceOf(LidoLendRefusalError)
      expect(e.code).toBe('UnknownMarket')
    }
    expect(() => new LidoLendProtocolEvm(createMockAccount(), { market: 'nope' as never })).toThrow(/Unknown Lido Lend market 'nope'/)
  })

  it('a test deployment is accepted off mainnet, whole', () => {
    expect(resolveDeployment({ deployment: FAKE_DEPLOYMENT })).toBe(FAKE_DEPLOYMENT)
  })

  it('UnknownMarket: a custom deployment on Ethereum mainnet', () => {
    const e = refusal({ deployment: { ...FAKE_DEPLOYMENT, chainId: 1 } })
    expect(e.code).toBe('UnknownMarket')
    expect(e.message).toMatch(/not accepted on Ethereum mainnet/)
    // Not even a copy of the preset itself: on mainnet the market comes from the key.
    expect(refusal({ deployment: { ...D } }).code).toBe('UnknownMarket')
  })

  it('UnknownMarket: a key and a deployment together', () => {
    expect(refusal({ market: 'weth-wsteth', deployment: FAKE_DEPLOYMENT }).code).toBe('UnknownMarket')
  })

  it('UnknownMarket: a deployment whose parameters do not hash to its id, or do not name its own contracts', () => {
    const wrongId: LidoLendDeployment = { ...FAKE_DEPLOYMENT, marketId: D.marketId }
    expect(refusal({ deployment: wrongId })).toMatchObject({ code: 'UnknownMarket', expected: D.marketId })
    for (const [field, patch] of [
      ['loanToken', { loan: { ...FAKE_DEPLOYMENT.loan, address: WETH } }], ['collateralToken', { collateral: { ...FAKE_DEPLOYMENT.collateral, address: WSTETH } }],
      ['oracle', { oracle: { ...FAKE_DEPLOYMENT.oracle, address: D.oracle.address } }], ['irm', { irmRouter: { ...FAKE_DEPLOYMENT.irmRouter, address: D.irmRouter.address } }],
    ] as const) {
      const e = refusal({ deployment: { ...FAKE_DEPLOYMENT, ...patch } })
      expect(e.code, field).toBe('UnknownMarket')
      expect(e.message).toMatch(/do not name its own/)
    }
  })
})
