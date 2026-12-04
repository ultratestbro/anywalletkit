import { describe, expect, it } from 'vitest'
import { SignerError } from '@anywalletkit/core'
import { HBKD_VERSION, LEAN_SPHINCS_VERSION, LeanSphincsSigner, PQ_CHAIN_FAMILIES, leanSphincsKeyType, leanSphincsKeygen, leanSphincsKeyringProvider, leanSphincsVerify, pqDigest } from '../src/index.js'

// The provider a keyring is given (`Keyring.load({ …, pq: leanSphincsKeyringProvider() })`). The
// keyring derives a key's 32-byte secret itself and hands the provider that secret only; its own
// tests run this provider end to end (packages/keyring/test/pq*.test.ts).
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
// Seeds of this file only: a public key is bound to one chain family for as long as the tests run.
const SEED = new Uint8Array(32).fill(0x71)
const OTHER = new Uint8Array(32).fill(0x72)
const TX = new Uint8Array(32).fill(0xab)
const FRAME = { context: 'evm-frame', chain: 'eip155:11155111' }

describe('leanSphincsKeyringProvider', () => {
  const provider = leanSphincsKeyringProvider()
  const publicKey = leanSphincsKeygen(SEED).publicKey

  it('states the constants a keyring stores with every key, and cannot be changed', () => {
    expect(provider.algorithm).toBe('lean-sphincs')
    expect(provider.version).toBe(LEAN_SPHINCS_VERSION)
    expect(provider.derivation).toBe(HBKD_VERSION)
    for (const family of PQ_CHAIN_FAMILIES) expect(provider.keyType(family)).toBe(leanSphincsKeyType(family))
    expect(() => provider.keyType('doge' as never)).toThrow(RangeError)
    expect(Object.isFrozen(provider)).toBe(true)
  })

  it('publicKey is key generation, and leaves the caller\'s seed as it was', async () => {
    const seed = Uint8Array.from(SEED)
    expect(hex(await provider.publicKey(seed))).toBe(hex(publicKey))
    expect(hex(seed)).toBe(hex(SEED))
    await expect(provider.publicKey(new Uint8Array(31))).rejects.toBeInstanceOf(SignerError)
    await expect(provider.publicKey('seed' as never)).rejects.toBeInstanceOf(SignerError)
  })

  it('signer makes a LeanSphincsSigner of one family from the secret, with a copy of its own', async () => {
    const handed = Uint8Array.from(SEED)
    const signer = await provider.signer({ secretSeed: handed, family: 'evm', expectedPublicKey: publicKey })
    // The keyring zeroizes its array as soon as the call has settled: the signer must not depend on it.
    handed.fill(0)
    expect(signer).toBeInstanceOf(LeanSphincsSigner)
    expect(signer.family).toBe('evm')
    expect(hex(await signer.getPublicKey())).toBe(hex(publicKey))
    expect(leanSphincsVerify(publicKey, TX, await signer.sign(TX, FRAME))).toBe(true)
    await expect(signer.sign(TX, { context: 'evm-frame', chain: 'eip155:1' })).rejects.toThrow(/locked to testnets/)
    const tron = pqDigest({ domain: 'vault', chain: 'tron:nile', account: 'TXYZ', nonce: 0n, payload: Uint8Array.of(1) })
    await expect(signer.sign(tron, { context: 'vault' })).rejects.toBeInstanceOf(SignerError)
    signer.dispose()
    await expect(signer.sign(TX, FRAME)).rejects.toThrow(/disposed/)
  })

  it('there is no signer for a stored public key that is not the key of the secret, and none without a stored key', async () => {
    const wrong = leanSphincsKeygen(OTHER).publicKey
    await expect(provider.signer({ secretSeed: Uint8Array.from(SEED), family: 'evm', expectedPublicKey: wrong })).rejects.toThrow(/not the key of this seed/)
    await expect(provider.signer({ secretSeed: Uint8Array.from(SEED), family: 'evm', expectedPublicKey: new Uint8Array(31) })).rejects.toBeInstanceOf(SignerError)
    await expect(provider.signer({ secretSeed: Uint8Array.from(SEED), family: 'evm', expectedPublicKey: undefined as never })).rejects.toThrow(/needs the public key the keyring has stored/)
    await expect(provider.signer({ secretSeed: Uint8Array.from(SEED), family: 'doge' as never, expectedPublicKey: publicKey })).rejects.toBeInstanceOf(SignerError)
    await expect(provider.signer({ secretSeed: new Uint8Array(16), family: 'evm', expectedPublicKey: publicKey })).rejects.toBeInstanceOf(SignerError)
  })
})
