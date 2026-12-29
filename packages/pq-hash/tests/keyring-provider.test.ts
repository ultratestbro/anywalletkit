import { describe, expect, it } from 'vitest'
import { SignerError, pqSignCounter, pqSignKeyId } from '@anywalletkit/core'
import { HBKD_VERSION, LEAN_SPHINCS_VERSION, LeanSphincsSigner, PQ_CHAIN_FAMILIES, leanSphincsKeyType, leanSphincsKeygen, leanSphincsKeyringProvider, leanSphincsVerifyHash, pqDigest } from '../src/index.js'

// The provider a keyring is given (`Keyring.load({ …, pq: leanSphincsKeyringProvider() })`). The
// keyring derives a key's 32-byte secret itself and hands the provider that secret only; its own
// tests run this provider end to end (packages/keyring/test/pq*.test.ts).
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
// Seeds of this file only: a public key is bound to one chain family for as long as the tests run.
const SEED = new Uint8Array(32).fill(0x71)
const OTHER = new Uint8Array(32).fill(0x72)
const TX = new Uint8Array(32).fill(0xab)
const FRAME = { context: 'evm-frame', chain: 'eip155:11155111' }
const counter = pqSignCounter()

describe('leanSphincsKeyringProvider', () => {
  const provider = leanSphincsKeyringProvider()
  const publicKey = leanSphincsKeygen(SEED).publicKey

  it('states the constants a keyring stores with every key, and cannot be changed', () => {
    expect(provider.algorithm).toBe('lean-sphincs')
    expect(provider.version).toBe(LEAN_SPHINCS_VERSION)
    expect(provider.derivation).toBe(HBKD_VERSION)
    expect(provider.profile).toBe('standard')
    expect(provider.limit).toBe(340_000)
    expect(provider.publicKeyBytes).toBe(36)
    for (const family of PQ_CHAIN_FAMILIES) expect(provider.keyType(family)).toBe(leanSphincsKeyType(family))
    expect(provider.keyType('evm')).toBe('anywallet.tech/lean-sphincs/e03316d-testnet/std/evm')
    expect(() => provider.keyType('doge' as never)).toThrow(RangeError)
    expect(Object.isFrozen(provider)).toBe(true)
    expect(() => leanSphincsKeyringProvider({ profile: 'std' as never })).toThrow(SignerError)
    const auto = leanSphincsKeyringProvider({ profile: 'automated' })
    expect([auto.profile, auto.limit, auto.keyType('evm')]).toEqual(['automated', 32_610_000, 'anywallet.tech/lean-sphincs/e03316d-testnet/auto/evm'])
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
    const signer = await provider.signer({ secretSeed: handed, family: 'evm', expectedPublicKey: publicKey, counter })
    // The keyring zeroizes its array as soon as the call has settled: the signer must not depend on it.
    handed.fill(0)
    expect(signer).toBeInstanceOf(LeanSphincsSigner)
    expect(signer.family).toBe('evm')
    expect(hex(await signer.getPublicKey())).toBe(hex(publicKey))
    expect(leanSphincsVerifyHash(publicKey, TX, await signer.sign(TX, FRAME))).toBe(true)
    // It counted with the keyring's counter.
    expect((await counter.status(pqSignKeyId(LEAN_SPHINCS_VERSION, publicKey), 340_000)).count).toBe(1)
    await expect(signer.sign(TX, { context: 'evm-frame', chain: 'eip155:1' })).rejects.toThrow(/locked to testnets/)
    const tron = pqDigest({ domain: 'vault', chain: 'tron:nile', account: 'TXYZ', nonce: 0n, payload: Uint8Array.of(1) })
    await expect(signer.sign(tron, { context: 'vault' })).rejects.toBeInstanceOf(SignerError)
    signer.dispose()
    await expect(signer.sign(TX, FRAME)).rejects.toThrow(/disposed/)
  })

  it('there is no signer for a stored public key that is not the key of the secret, and none without a stored key', async () => {
    const wrong = leanSphincsKeygen(OTHER).publicKey
    await expect(provider.signer({ secretSeed: Uint8Array.from(SEED), family: 'evm', counter, expectedPublicKey: wrong })).rejects.toThrow(/not the key of this seed/)
    await expect(provider.signer({ secretSeed: Uint8Array.from(SEED), family: 'evm', counter, expectedPublicKey: new Uint8Array(31) })).rejects.toBeInstanceOf(SignerError)
    await expect(provider.signer({ secretSeed: Uint8Array.from(SEED), family: 'evm', counter, expectedPublicKey: undefined as never })).rejects.toThrow(/needs the public key the keyring has stored/)
    await expect(provider.signer({ secretSeed: Uint8Array.from(SEED), family: 'doge' as never, counter, expectedPublicKey: publicKey })).rejects.toBeInstanceOf(SignerError)
    await expect(provider.signer({ secretSeed: new Uint8Array(16), family: 'evm', counter, expectedPublicKey: publicKey })).rejects.toBeInstanceOf(SignerError)
    await expect(provider.signer({ secretSeed: Uint8Array.from(SEED), family: 'evm', expectedPublicKey: publicKey } as never)).rejects.toThrow(/counts its signing requests/)
  })
})
