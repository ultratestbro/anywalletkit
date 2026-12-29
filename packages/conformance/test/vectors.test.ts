import { describe, expect, it } from 'vitest'
import { derivationVectors } from '../src/index.js'

describe('golden vectors are complete', () => {
  it('covers 5 chains × 3 seeds × 2 indexes with address, pubkey and message signature', () => {
    const chains = ['evm', 'btc', 'ton', 'tron', 'solana'] as const
    const seeds = Object.keys(derivationVectors.seeds)
    expect(seeds).toHaveLength(3)
    for (const c of chains) for (const s of seeds) {
      const set = derivationVectors.vectors[c][s]!
      expect(set.accounts.map((a) => a.index)).toEqual([0, 1])
      for (const a of set.accounts) {
        expect(a.address.length).toBeGreaterThan(20)
        expect(a.publicKey).toMatch(/^[0-9a-f]+$/)
        expect(typeof a.signMessage).toBe('string')
      }
    }
  })
  it('pubkey sizes match the curve', () => {
    for (const s of Object.keys(derivationVectors.seeds)) {
      for (const c of ['evm', 'btc', 'tron'] as const) for (const a of derivationVectors.vectors[c][s]!.accounts) expect(a.publicKey).toHaveLength(66)
      for (const c of ['ton', 'solana'] as const) for (const a of derivationVectors.vectors[c][s]!.accounts) expect(a.publicKey).toHaveLength(64)
    }
  })
  it('the pq section covers 7 chain families × indexes 0–4 for the abandon seed: 35 secret seeds and public keys, no two the same', () => {
    const { pq } = derivationVectors
    const families = ['evm', 'btc', 'ton', 'tron', 'solana', 'near', 'zcash'] as const
    expect(Object.keys(pq.vectors).sort()).toEqual([...families].sort())
    expect(Object.keys(pq.keyTypes).sort()).toEqual([...families].sort())
    expect(pq).toMatchObject({ algorithm: 'lean-sphincs', version: 'lean-sphincs/e03316d', profile: 'standard', derivation: 'HBKD/v1' })
    const seeds = new Set<string>()
    const keys = new Set<string>()
    for (const family of families) {
      // One key type per family, each naming it: that is what makes the seven keys of an account differ.
      expect(pq.keyTypes[family]).toBe(`anywallet.tech/lean-sphincs/e03316d-testnet/std/${family}`)
      expect(Object.keys(pq.vectors[family])).toEqual(['bip39-abandon-12'])
      const { accounts } = pq.vectors[family]['bip39-abandon-12']!
      expect(accounts.map((a) => a.index)).toEqual([0, 1, 2, 3, 4])
      for (const a of accounts) {
        expect(a.secretSeed).toMatch(/^[0-9a-f]{64}$/)
        expect(a.publicKey).toMatch(/^[0-9a-f]{72}$/) // 36 bytes: P ‖ root, 18 bytes each
        seeds.add(a.secretSeed)
        keys.add(a.publicKey)
      }
    }
    expect(seeds.size).toBe(35)
    expect(keys.size).toBe(35)
    expect(derivationVectors.seeds['bip39-abandon-12']).toMatch(/^(abandon ){11}about$/)
  })
  it('EVM vectors carry tx and typed-data signatures', () => {
    for (const s of Object.keys(derivationVectors.seeds)) for (const a of derivationVectors.vectors.evm[s]!.accounts) {
      expect(a.signTransaction).toMatch(/^0x02/)
      expect(a.signTypedData).toMatch(/^0x/)
    }
  })
})
