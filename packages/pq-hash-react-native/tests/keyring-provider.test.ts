import { describe, expect, it } from 'vitest'
import { SignerError } from '@anywalletkit/core'
import { KeyringError, type KeyringPqProvider } from '@anywalletkit/keyring'
import { HBKD_VERSION, LEAN_SPHINCS_VERSION, PQ_CHAIN_FAMILIES, commitBindings, leanSphincsKeyType, leanSphincsVerifyHash, pqDigest, verifyBinding } from '@anywalletkit/pq-hash'
import { nativeLeanSphincsKeyringProvider } from '../src/index.js'
import { PQ, keyringWith, record, vector } from './keyring-support.js'
import { bytes, hex, keyOf, memoryCounter, standInNative, zero } from './support.js'

// The provider a keyring on a phone is given (`Keyring.load({ …, pq: nativeLeanSphincsKeyringProvider() })`),
// with @anywalletkit/pq-hash standing in for the native module (tests/support.ts): this proves the
// TypeScript around the native call. tests/host/keyring.test.ts runs the keyring over the compiled C core.

// Seeds of this file only: a public key is bound to one chain family for as long as the tests run.
const SEED = new Uint8Array(32).fill(0x61)
const OTHER = new Uint8Array(32).fill(0x62)
const TX = new Uint8Array(32).fill(0xab)
const FRAME = { context: 'evm-frame', chain: 'eip155:11155111' }
const publicKey = keyOf(SEED).publicKey

describe('nativeLeanSphincsKeyringProvider', () => {
  it('has the shape the keyring defines, states the constants of @anywalletkit/pq-hash, and cannot be changed', () => {
    // That this line compiles is the check of the shape: neither package imports the other at run time.
    const provider: KeyringPqProvider = nativeLeanSphincsKeyringProvider({ native: standInNative().native })
    expect(provider.algorithm).toBe('lean-sphincs')
    expect(provider.version).toBe(LEAN_SPHINCS_VERSION)
    expect(provider.profile).toBe('standard')
    expect(provider.limit).toBe(340_000)
    expect(provider.publicKeyBytes).toBe(36)
    expect(provider.derivation).toBe(HBKD_VERSION)
    for (const family of PQ_CHAIN_FAMILIES) expect(provider.keyType(family)).toBe(leanSphincsKeyType(family, 'standard'))
    expect(provider.keyType('evm')).toBe('anywallet.tech/lean-sphincs/e03316d-testnet/std/evm')
    expect(Object.isFrozen(provider)).toBe(true)
  })

  it('publicKey is native key generation, confirmed by a native signature before it is returned', async () => {
    const { native, log } = standInNative()
    const provider = nativeLeanSphincsKeyringProvider({ native })
    const seed = Uint8Array.from(SEED)
    expect(hex(await provider.publicKey(seed))).toBe(hex(publicKey))
    expect(hex(seed), "the caller's seed is left as it was").toBe(hex(SEED))
    expect(log.keygen).toBe(1)
    expect(log.sign).toHaveLength(1)
    expect(log.seeds.every(zero), 'the arrays the module was handed').toBe(true)
    await expect(provider.publicKey(new Uint8Array(31))).rejects.toBeInstanceOf(SignerError)
    expect(log.calls).toBe(3) // the version, the key and the confirming signature: the refusal reached nothing
  })

  it('signer checks the stored key against the seed in native code first, then signs with a copy of its own', async () => {
    const { native, log } = standInNative()
    const provider = nativeLeanSphincsKeyringProvider({ native })
    const handed = Uint8Array.from(SEED)
    const signer = await provider.signer({ secretSeed: handed, family: 'evm', expectedPublicKey: publicKey, counter: memoryCounter() })
    expect(log.keygen, 'one native key generation to check the stored key').toBe(1)
    expect(log.sign, 'and no signature').toHaveLength(0)
    // The keyring zeroizes its array as soon as the call has settled: the signer must not depend on it.
    expect(hex(handed)).toBe(hex(SEED))
    handed.fill(0)

    expect(signer.kind).toBe('external')
    expect(signer.family).toBe('evm')
    expect(signer.profile).toBe('standard')
    expect(hex(await signer.getPublicKey())).toBe(hex(publicKey))
    for (let n = 1; n <= 2; n++) expect(leanSphincsVerifyHash(publicKey, TX, await signer.sign(TX, FRAME)), `signature ${n}`).toBe(true)
    expect(log.sign.every((call) => call.checked), 'computed twice by default').toBe(true)
    await expect(signer.sign(TX, { context: 'evm-frame', chain: 'eip155:1' })).rejects.toThrow(/locked to testnets/)
    await expect(signer.sign(TX, { context: 'evm-frame', chain: 'tron:nile' })).rejects.toThrow(/Each chain family has its own key/)
    // Every array the module was handed is wiped: the check, the signer's own check, and the two signatures.
    expect(log.seeds).toHaveLength(4)
    expect(log.seeds.every(zero)).toBe(true)

    const calls = log.calls
    signer.dispose()
    signer.dispose()
    await expect(signer.sign(TX, FRAME)).rejects.toThrow(/disposed/)
    await expect(signer.getPublicKey()).rejects.toThrow(/disposed/)
    expect(log.calls, 'nothing reaches the module after dispose()').toBe(calls)
  })

  it('there is no signer for a stored public key that is not the key of the seed, and nothing is signed', async () => {
    const { native, log } = standInNative()
    const provider = nativeLeanSphincsKeyringProvider({ native })
    await expect(provider.signer({ secretSeed: Uint8Array.from(SEED), family: 'evm', expectedPublicKey: keyOf(OTHER).publicKey, counter: memoryCounter() })).rejects.toThrow(/not the key of this seed/)
    expect(log.keygen).toBe(1)
    expect(log.sign).toHaveLength(0)
    expect(log.seeds.every(zero)).toBe(true)
    // Wrong shapes are refused before the module is reached.
    const calls = log.calls
    const counter = memoryCounter()
    for (const [what, key] of [
      ['a stored key of 32 bytes (the old parameter set)', { secretSeed: Uint8Array.from(SEED), family: 'evm', expectedPublicKey: new Uint8Array(32), counter }],
      ['no stored key', { secretSeed: Uint8Array.from(SEED), family: 'evm', expectedPublicKey: undefined, counter }],
      ['no counter', { secretSeed: Uint8Array.from(SEED), family: 'evm', expectedPublicKey: publicKey, counter: undefined }],
      ['a seed of 16 bytes', { secretSeed: new Uint8Array(16), family: 'evm', expectedPublicKey: publicKey, counter }],
      ['a seed that is not bytes', { secretSeed: Array.from(SEED), family: 'evm', expectedPublicKey: publicKey, counter }],
      ['a chain family the SDK does not have', { secretSeed: Uint8Array.from(SEED), family: 'cosmos', expectedPublicKey: publicKey, counter }],
    ] as const) {
      await expect(provider.signer(key as never), what).rejects.toBeInstanceOf(SignerError)
      expect(log.calls, what).toBe(calls)
    }
  })

  it('passes faultCheck on, and refuses a native module built for another parameter set', async () => {
    const single = standInNative()
    const signer = await nativeLeanSphincsKeyringProvider({ native: single.native, faultCheck: false }).signer({ secretSeed: Uint8Array.from(SEED), family: 'evm', expectedPublicKey: publicKey, counter: memoryCounter() })
    await signer.sign(TX, FRAME)
    expect(single.log.sign[0]!.checked).toBe(false)

    const other = standInNative({ version: async () => 'lean-sphincs/v1+0000000' })
    const provider = nativeLeanSphincsKeyringProvider({ native: other.native })
    await expect(provider.publicKey(Uint8Array.from(SEED))).rejects.toThrow(/matching versions/)
    await expect(provider.signer({ secretSeed: Uint8Array.from(SEED), family: 'evm', expectedPublicKey: publicKey, counter: memoryCounter() })).rejects.toThrow(/matching versions/)
    expect(other.log.keygen).toBe(0)
  })
})

describe('a keyring with the native provider', () => {
  it('makes the pinned keys, hands out a native signer checked against the seed, and builds bindings from the seed', async () => {
    const { native, log } = standInNative()
    const w = await keyringWith(nativeLeanSphincsKeyringProvider({ native }))
    expect(log.calls, 'nothing is asked of the module before a key is asked for').toBe(0)
    expect(await w.keyring.addPqKey(w.first.id, 'evm')).toEqual(record('evm', 0))
    expect(await w.keyring.addPqKey(w.second.id, 'evm')).toEqual(record('evm', 1))
    expect(await w.keyring.addPqKey(w.first.id, 'tron')).toEqual(record('tron', 0))

    const key = bytes(vector('evm', 0).publicKey)
    const signature = await w.keyring.withPqSigner(w.first.id, 'evm', async (signer, stored) => {
      expect(stored).toEqual(record('evm', 0))
      expect(signer.kind).toBe('external')
      expect(signer.version).toBe(PQ.version)
      await expect(signer.sign(TX, { context: 'evm-frame', chain: 'eip155:1' })).rejects.toThrow(/locked to testnets/)
      return signer.sign(TX, FRAME)
    })
    expect(leanSphincsVerifyHash(key, TX, signature)).toBe(true)
    // Counted in the keyring's state once, though the native module computed it twice.
    expect(await w.keyring.pqKeyStatus(w.first.id, 'evm')).toMatchObject({ count: 1, known: false, limit: 340_000 })
    const vault = pqDigest({ domain: 'vault', chain: 'tron:nile', account: 'TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH', nonce: 1n, payload: Uint8Array.of(1) })
    expect(leanSphincsVerifyHash(bytes(vector('tron', 0).publicKey), vault, await w.keyring.withPqSigner(w.first.id, 'tron', (signer) => signer.sign(vault, { context: 'vault' })))).toBe(true)
    // The module was only ever handed 32-byte secrets of single keys, and each array is wiped.
    expect(log.seeds.every((seed) => seed.length === 32 && zero(seed))).toBe(true)

    const bindings = await w.keyring.pqBindings(w.source.id, 'evm', ['eip155:11155111'])
    expect(bindings.map((b) => hex(b.publicKey))).toEqual([vector('evm', 0).publicKey, vector('evm', 1).publicKey])
    const { root, proofs } = commitBindings(bindings, new Uint8Array(32).fill(9))
    bindings.forEach((binding, i) => expect(verifyBinding(root, binding, proofs[i]!)).toBe(true))
  })

  it('a stored public key swapped for another gives no signer and no binding', async () => {
    const { native, log } = standInNative()
    const w = await keyringWith(nativeLeanSphincsKeyringProvider({ native }))
    const keyring = await w.reopen((stored) => {
      // Written by hand, as someone with access to the storage could: account 0 carries the key of account 1.
      stored.accounts[0]!.pq = { evm: { ...record('evm', 0), publicKey: vector('evm', 1).publicKey } }
    })
    const refused = await keyring.getPqSigner(w.first.id, 'evm').catch((e: unknown) => e)
    expect(refused).toBeInstanceOf(KeyringError)
    expect((refused as Error).message).toMatch(/not the key of its seed/)
    expect((refused as Error).message).toContain(`addPqKey('${w.first.id}', 'evm')`)
    await expect(keyring.pqBindings(w.source.id, 'evm', ['eip155:11155111'])).rejects.toThrow(/not the key of its seed/)
    expect(log.seeds.every(zero)).toBe(true)
    // Put right from the seed.
    expect(await keyring.addPqKey(w.first.id, 'evm')).toEqual(record('evm', 0))
    await expect(keyring.withPqSigner(w.first.id, 'evm', (signer) => signer.getPublicKey())).resolves.toEqual(bytes(vector('evm', 0).publicKey))
  })
})
