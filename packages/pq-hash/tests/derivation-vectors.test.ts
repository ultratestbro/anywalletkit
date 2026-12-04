import { describe, expect, it } from 'vitest'
import { seedFromMnemonicSync } from '@anywalletkit/core'
import { derivationVectors } from '@anywalletkit/conformance'
import { HBKD_VERSION, LEAN_SPHINCS_VERSION, PQ_CHAIN_FAMILIES, derivePqSecretSeed, leanSphincsKeyType, leanSphincsKeygen, type PqChainFamily } from '../src/index.js'

// The `pq` section of the conformance vectors (packages/conformance/vectors/derivation.json),
// held to this package: for the abandon phrase without a passphrase, the secret seed and the
// public key of accounts 0 to 4 in each of the seven chain families. The secret seeds were
// recorded from two implementations (Python's hmac and hashlib, and this package) and the public
// keys from two (the key generation here, and the C core of @anywalletkit/pq-hash-react-native,
// whose host test holds the same rows to the C code). A change here moves every key.
const { pq, seeds } = derivationVectors
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
const bytes = (h: string) => Uint8Array.from(h.match(/../g)!.map((b) => parseInt(b, 16)))
const SEED = 'bip39-abandon-12'

describe('conformance vectors: leanSPHINCS keys from the BIP-39 seed', () => {
  it('names the scheme, the derivation and the key types this package uses', () => {
    expect(pq.algorithm).toBe('lean-sphincs')
    expect(pq.version).toBe(LEAN_SPHINCS_VERSION)
    expect(pq.derivation).toBe(HBKD_VERSION)
    expect(Object.keys(pq.vectors).sort()).toEqual([...PQ_CHAIN_FAMILIES].sort())
    for (const family of PQ_CHAIN_FAMILIES) expect(pq.keyTypes[family]).toBe(leanSphincsKeyType(family))
  })

  it('derivePqSecretSeed gives the 35 pinned secret seeds', () => {
    const seed = seedFromMnemonicSync(seeds[SEED]!)
    let rows = 0
    for (const family of PQ_CHAIN_FAMILIES) {
      for (const account of pq.vectors[family][SEED]!.accounts) {
        expect(hex(derivePqSecretSeed(seed, 'lean-sphincs', account.index, family)), `${family} ${account.index}`).toBe(account.secretSeed)
        rows++
      }
    }
    expect(rows).toBe(35)
  })

  // One test per family: five key generations, 0.3–0.5 s each on V8.
  it.each(PQ_CHAIN_FAMILIES.map((family): [PqChainFamily] => [family]))('leanSphincsKeygen gives the pinned public keys of accounts 0–4 in the %s family', (family) => {
    const accounts = pq.vectors[family][SEED]!.accounts
    expect(accounts.map((a) => a.index)).toEqual([0, 1, 2, 3, 4])
    for (const account of accounts) expect(hex(leanSphincsKeygen(bytes(account.secretSeed)).publicKey), `${family} ${account.index}`).toBe(account.publicKey)
  })
})
