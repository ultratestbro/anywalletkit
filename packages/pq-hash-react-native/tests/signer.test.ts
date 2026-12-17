import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { PqLimitError, SignerError, pqSignCounter, pqSignKeyId, type PqSignCounter, type PqSignReservation } from '@anywalletkit/core'
import { LEAN_SPHINCS, LEAN_SPHINCS_VERSION, derivePqSecretSeed, keccak256, leanSphincsSign, leanSphincsVerify, leanSphincsVerifyHash, pqDigest, type PqChainFamily } from '@anywalletkit/pq-hash'
import { NATIVE_PROFILE, nativeLeanSphincsKeygen, nativeLeanSphincsSelfTest, nativeLeanSphincsSigner } from '../src/index.js'
import { SELF_TEST_VECTOR } from '../src/signer.js'
import { TOP_TREE_BYTES, bytes, concat, framed, hex, keyOf, memoryCounter, reference, seedSource, signatureOf, standInNative, standInTopTree, zero } from './support.js'

// The TypeScript around the native call, with @anywalletkit/pq-hash standing in for the C core
// (tests/support.ts). tests/conformance.test.ts runs the suite of every PqSigner the same way, and
// tests/host/conformance.test.ts runs it on the compiled C core.

const SEED = new Uint8Array(32).fill(0x5a)
const OTHER = new Uint8Array(32).fill(0x3c)
const txHash = new Uint8Array(32).fill(0xab)
const frame = { context: 'evm-frame', chain: 'eip155:11155111' }
/** The key of SEED is the EVM key of these tests, the key of OTHER the Tron key. */
const publicKey = keyOf(SEED).publicKey
const tronKey = keyOf(OTHER).publicKey

/** A `Uint8Array` that holds `real`, and whose own methods all answer `shown` instead. */
function twoFaced(real: Uint8Array, shown: Uint8Array): Uint8Array {
  const array = Uint8Array.from(real)
  const answer = (): Uint8Array => Uint8Array.from(shown)
  Object.defineProperties(array, {
    [Symbol.iterator]: { value: () => answer()[Symbol.iterator]() },
    values: { value: () => answer().values() },
    slice: { value: answer },
    subarray: { value: answer },
    map: { value: answer },
  })
  return array
}

/** An EVM signer for SEED over a stand-in module, with the logs of both. */
function evmSigner(over: Parameters<typeof standInNative>[0] = {}) {
  const module = standInNative(over)
  const source = seedSource(SEED)
  const counter = memoryCounter()
  const signer = nativeLeanSphincsSigner({ publicKey, family: 'evm', counter, secretSeed: source.secretSeed, native: module.native })
  return { signer, counter, handed: source.handed, ...module }
}

/** A counter that records every reservation it is handed, over a counter in memory. */
function recording(inner: PqSignCounter = pqSignCounter()): PqSignCounter & { seen: PqSignReservation[] } {
  const seen: PqSignReservation[] = []
  return { seen, reserve: (r) => (seen.push({ ...r }), inner.reserve(r)), status: (key, limit) => inner.status(key, limit) }
}

describe('nativeLeanSphincsSigner', () => {
  it('is an external leanSPHINCS PqSigner of one chain family and the standard profile, and releases the signature TypeScript would make', async () => {
    const { signer, log } = evmSigner()
    expect(signer.kind).toBe('external')
    expect(signer.algorithm).toBe('lean-sphincs')
    expect(signer.version).toBe(LEAN_SPHINCS_VERSION)
    expect(signer.profile).toBe('standard')
    expect(NATIVE_PROFILE).toBe('standard')
    expect(signer.limit).toBe(340_000)
    expect(signer.family).toBe('evm')
    expect(hex(await signer.getPublicKey())).toBe(hex(publicKey))

    const signature = await signer.sign(txHash, frame)
    expect(signature.length).toBe(LEAN_SPHINCS.signatureBytes)
    expect(leanSphincsVerifyHash(publicKey, txHash, signature)).toBe(true)
    // The native module is asked for the hash followed by four zero bytes: what EIP-8141 verifies.
    expect(hex(log.sign[0]!.message)).toBe(`${hex(txHash)}00000000`)
    expect(hex(signature)).toBe(hex(leanSphincsSign(Uint8Array.from(SEED), framed(txHash))))
  })

  it('signs with the key derivePqSecretSeed gives for the account and the family', async () => {
    const bip39Seed = bytes('5eb00bbddcf069084889a8ab9155568165f5c453ccb85e70811aaed6f6da5fc19a5ac40b389cd370d086206dec8aa6c43daea6690f20ad3d8d48b2d2ce9e38e4')
    const { native } = standInNative()
    const derived = derivePqSecretSeed(bip39Seed, 'lean-sphincs', 0, 'near')
    const nearKey = await nativeLeanSphincsKeygen(derived, { native })
    derived.fill(0)
    const signer = nativeLeanSphincsSigner({ publicKey: nearKey, family: 'near', counter: memoryCounter(), secretSeed: () => derivePqSecretSeed(bip39Seed, 'lean-sphincs', 0, 'near'), native })
    const digest = pqDigest({ domain: 'pq-message', chain: 'near:testnet', account: 'alice.testnet', nonce: 1n, payload: Uint8Array.of(1, 2, 3) })
    expect(leanSphincsVerifyHash(nearKey, digest, await signer.sign(digest, { context: 'pq-message' }))).toBe(true)
    // The seed of the same account in another family is another key: the signer refuses it.
    const wrongFamily = nativeLeanSphincsSigner({ publicKey: nearKey, family: 'near', counter: memoryCounter(), secretSeed: () => derivePqSecretSeed(bip39Seed, 'lean-sphincs', 0, 'tron'), native })
    await expect(wrongFamily.sign(digest, { context: 'pq-message' })).rejects.toThrow(/does not belong to this public key/)
  })

  it('needs a chain family and a counter, and one public key is the key of one family', () => {
    const { native } = standInNative()
    const secretSeed = seedSource(SEED).secretSeed
    const counter = memoryCounter()
    expect(() => nativeLeanSphincsSigner({ publicKey, counter, secretSeed, native } as never)).toThrow(/belongs to one chain family/)
    expect(() => nativeLeanSphincsSigner({ publicKey, family: 'cosmos' as never, counter, secretSeed, native })).toThrow(SignerError)
    for (const missing of [undefined, null, {}, { reserve: 'yes' }]) {
      expect(() => nativeLeanSphincsSigner({ publicKey, family: 'evm', counter: missing as never, secretSeed, native })).toThrow(/counts its signing requests/)
    }
    expect(nativeLeanSphincsSigner({ publicKey, family: 'evm', counter, secretSeed, native }).family).toBe('evm')
    expect(() => nativeLeanSphincsSigner({ publicKey, family: 'tron', counter, secretSeed, native })).toThrow(/already the key of the 'evm' family/)
  })

  it('keeps the rules of every leanSPHINCS signer: a context, 32 bytes, a testnet of its own family, and pqDigest for a vault', async () => {
    const { signer, log, handed } = evmSigner()
    await expect(signer.sign(txHash, { ...frame, context: '' })).rejects.toThrow(/needs a context/)
    await expect(signer.sign(new Uint8Array(33), frame)).rejects.toThrow(/32-byte/)
    await expect(signer.sign(txHash, { context: 'evm-frame' })).rejects.toThrow(/needs the CAIP-2 id/)
    await expect(signer.sign(txHash, { context: 'evm-frame', chain: 'eip155:1' })).rejects.toThrow(/locked to testnets/)
    await expect(signer.sign(txHash, { context: 'evm-frame', chain: 'tron:nile' })).rejects.toThrow(/Each chain family has its own key/)
    await expect(signer.sign(txHash, { context: 'pq-message', chain: frame.chain })).rejects.toThrow(/pqDigest/)
    const vault = pqDigest({ domain: 'vault', chain: 'tron:nile', account: 'TXYZ', nonce: 0n, payload: Uint8Array.of(1, 2, 3) })
    await expect(signer.sign(vault, { context: 'vault' })).rejects.toThrow(/this is the key of 'evm'/)
    expect(log.calls).toBe(0)
    expect(handed).toHaveLength(0)

    // The Tron key signs that vault digest, and no EVM transaction.
    const module = standInNative()
    const tron = nativeLeanSphincsSigner({ publicKey: tronKey, family: 'tron', counter: memoryCounter(), secretSeed: seedSource(OTHER).secretSeed, native: module.native })
    expect(leanSphincsVerifyHash(tronKey, vault, await tron.sign(vault, { context: 'vault' }))).toBe(true)
    await expect(tron.sign(txHash, frame)).rejects.toBeInstanceOf(SignerError)
    await expect(tron.sign(pqDigest({ domain: 'vault', chain: 'tron:0x2b6653dc', account: 'TXYZ', nonce: 0n, payload: Uint8Array.of(1) }), { context: 'vault' })).rejects.toThrow(/locked to testnets/)
    expect(module.log.sign).toHaveLength(1)
  })

  it('checks the seed once, reuses the top tree it built, and computes twice unless told otherwise', async () => {
    const { signer, log } = evmSigner()
    await signer.sign(txHash, frame)
    await signer.sign(txHash, frame)
    expect(log.version).toBe(1)
    expect(log.keygen).toBe(1)
    expect(log.sign).toHaveLength(2)
    for (const call of log.sign) {
      expect(hex(call.topTree)).toBe(hex(standInTopTree(publicKey)))
      expect(call.checked).toBe(true)
    }

    const single = standInNative()
    await nativeLeanSphincsSigner({ publicKey, family: 'evm', counter: memoryCounter(), secretSeed: seedSource(SEED).secretSeed, faultCheck: false, native: single.native }).sign(txHash, frame)
    expect(single.log.sign[0]!.checked).toBe(false)
  })

  it('reads its options once: changing the object afterwards changes nothing', async () => {
    const key = Uint8Array.from(publicKey)
    const counter = recording()
    const module = standInNative()
    const options = { publicKey: key, family: 'evm' as PqChainFamily, counter: counter as PqSignCounter, secretSeed: seedSource(SEED).secretSeed, native: module.native, faultCheck: true }
    const signer = nativeLeanSphincsSigner(options)
    key.fill(0)
    options.family = 'tron'
    options.counter = memoryCounter()
    options.secretSeed = seedSource(OTHER).secretSeed
    options.native = standInNative({ version: async () => 'lean-sphincs/v1+0000000' }).native
    options.faultCheck = false
    expect(signer.family).toBe('evm')
    expect(hex(await signer.getPublicKey())).toBe(hex(publicKey))
    expect(leanSphincsVerifyHash(publicKey, txHash, await signer.sign(txHash, frame))).toBe(true)
    expect(counter.seen).toEqual([{ key: pqSignKeyId(LEAN_SPHINCS_VERSION, publicKey), limit: 340_000, requests: 1 }])
    // faultCheck as it was when the signer was made: computed twice.
    expect(module.log.sign.map((call) => call.checked)).toEqual([true])
  })

  it('takes the bytes its arrays hold, whatever their own methods answer: the public key and the seed', async () => {
    const { native } = standInNative()
    const handed: Uint8Array[] = []
    const signer = nativeLeanSphincsSigner({
      publicKey: twoFaced(publicKey, tronKey),
      family: 'evm',
      counter: memoryCounter(),
      native,
      secretSeed: () => {
        const seed = twoFaced(SEED, OTHER)
        // And a `fill` of its own that wipes nothing.
        Object.defineProperty(seed, 'fill', { value: () => seed })
        handed.push(seed)
        return seed
      },
    })
    expect(hex(await signer.getPublicKey())).toBe(hex(publicKey))
    expect(leanSphincsVerifyHash(publicKey, txHash, await signer.sign(txHash, frame))).toBe(true)
    // The array's storage is zeroized, not what its `fill` does.
    expect(handed).toHaveLength(1)
    expect(zero(new Uint8Array(handed[0]!))).toBe(true)
  })

  it('refuses a wrong signature, zeroizes it, and builds the top tree again', async () => {
    const wrong: Record<string, () => Uint8Array> = {
      'all zeros': () => new Uint8Array(LEAN_SPHINCS.signatureBytes),
      "another key's signature": () => signatureOf(OTHER, framed(txHash)),
      'one flipped bit': () => {
        const s = signatureOf(SEED, framed(txHash))
        s[4000] = s[4000]! ^ 1
        return s
      },
    }
    for (const [name, make] of Object.entries(wrong)) {
      let lie = true
      const returned: Uint8Array[] = []
      const { signer, log, handed } = evmSigner({
        async sign(secretSeed, message) {
          const signature = lie ? make() : signatureOf(Uint8Array.from(secretSeed), message)
          returned.push(signature)
          return signature
        },
      })
      await expect(signer.sign(txHash, frame), name).rejects.toThrow(/does not verify/)
      expect(zero(returned[0]!), `${name}: the refused signature is zeroized`).toBe(true)
      expect(handed.every(zero), `${name}: the seed is zeroized`).toBe(true)

      lie = false
      expect(leanSphincsVerifyHash(publicKey, txHash, await signer.sign(txHash, frame))).toBe(true)
      expect(log.keygen, `${name}: the top tree is built again`).toBe(2)
    }
  })

  it('refuses an answer that is not a signature', async () => {
    const short = new Uint8Array(10)
    // Ten bytes that say they are a whole signature.
    Object.defineProperty(short, 'length', { value: LEAN_SPHINCS.signatureBytes })
    const answers: unknown[] = [new Uint8Array(LEAN_SPHINCS.signatureBytes - 1), short, Array.from(signatureOf(SEED, framed(txHash))), { length: LEAN_SPHINCS.signatureBytes }, 'signature', undefined]
    for (const answer of answers) {
      const { signer } = evmSigner({ sign: async () => answer as Uint8Array })
      await expect(signer.sign(txHash, frame)).rejects.toThrow(/not a signature/)
    }
    for (const answer of [new Uint8Array(36), new Uint8Array(36 + 32752), Array.from(new Uint8Array(36 + TOP_TREE_BYTES)), undefined]) {
      const { signer } = evmSigner({ keygen: async () => answer as Uint8Array })
      await expect(signer.sign(txHash, frame)).rejects.toThrow(/not a public key and a top tree/)
    }
  })

  it('refuses the seed of another key, or a wrong public key in the metadata, before anything is signed', async () => {
    const a = standInNative()
    const source = seedSource(OTHER)
    await expect(nativeLeanSphincsSigner({ publicKey, family: 'evm', counter: memoryCounter(), secretSeed: source.secretSeed, native: a.native }).sign(txHash, frame)).rejects.toThrow(/does not belong to this public key/)
    expect(a.log.sign).toHaveLength(0)
    expect(source.handed.every(zero)).toBe(true)
    expect(a.log.seeds.every(zero)).toBe(true)

    // The same root with one bit changed: what a tampered keyring entry would hold.
    const tampered = Uint8Array.from(publicKey)
    tampered[20] = tampered[20]! ^ 1
    const b = standInNative()
    await expect(nativeLeanSphincsSigner({ publicKey: tampered, family: 'evm', counter: memoryCounter(), secretSeed: seedSource(SEED).secretSeed, native: b.native }).sign(txHash, frame)).rejects.toThrow(/does not belong to this public key/)
    expect(b.log.sign).toHaveLength(0)
  })

  it('refuses a seed that is not 32 bytes in a Uint8Array, and zeroizes it', async () => {
    const { native, log } = standInNative()
    const short = new Uint8Array(31).fill(7)
    await expect(nativeLeanSphincsSigner({ publicKey, family: 'evm', counter: memoryCounter(), secretSeed: () => short, native }).sign(txHash, frame)).rejects.toThrow(/32 bytes in a Uint8Array; the secretSeed callback returned 31 bytes/)
    expect(zero(short)).toBe(true)
    for (const notBytes of ['seed', Array.from(SEED), undefined]) {
      await expect(nativeLeanSphincsSigner({ publicKey, family: 'evm', counter: memoryCounter(), secretSeed: () => notBytes as unknown as Uint8Array, native }).sign(txHash, frame)).rejects.toThrow(/32 bytes in a Uint8Array/)
    }
    expect(log.keygen).toBe(0)
    expect(log.sign).toHaveLength(0)
    const counter = memoryCounter()
    expect(() => nativeLeanSphincsSigner({ publicKey, family: 'evm', counter, secretSeed: SEED as unknown as () => Uint8Array, native })).toThrow(/needs a secretSeed callback/)
    // A key of the old parameter set (32 bytes) is refused as well as any other length.
    for (const length of [32, 35, 37]) {
      expect(() => nativeLeanSphincsSigner({ publicKey: new Uint8Array(length), family: 'evm', counter, secretSeed: seedSource(SEED).secretSeed, native })).toThrow(/36 bytes/)
    }
    expect(() => nativeLeanSphincsSigner({ publicKey: Array.from(publicKey) as unknown as Uint8Array, family: 'evm', counter, secretSeed: seedSource(SEED).secretSeed, native })).toThrow(/36 bytes/)
  })

  it('passes on what the seed source throws, and asks the module for nothing', async () => {
    class Declined extends Error {}
    const { native, log } = standInNative()
    const signer = nativeLeanSphincsSigner({ publicKey, family: 'evm', counter: memoryCounter(), native, secretSeed: () => Promise.reject(new Declined('The user did not unlock.')) })
    await expect(signer.sign(txHash, frame)).rejects.toBeInstanceOf(Declined)
    expect(log.keygen).toBe(0)
    expect(log.sign).toHaveLength(0)
  })

  it('refuses a native module built for another parameter set', async () => {
    const { signer, log, handed } = evmSigner({ version: async () => 'lean-sphincs/v1+0000000' })
    await expect(signer.sign(txHash, frame)).rejects.toThrow(/lean-sphincs\/v1\+0000000/)
    expect(log.keygen).toBe(0)
    // The seed is not asked for when the module is the wrong one.
    expect(handed).toHaveLength(0)
  })

  it('reports a native fault and any other native failure as a SignerError', async () => {
    const fault = evmSigner({ sign: async () => Promise.reject(Object.assign(new Error('native'), { code: 'ERR_PQ_FAULT' })) })
    await expect(fault.signer.sign(txHash, frame)).rejects.toThrow(/computations of this signature differ/)
    await expect(fault.signer.sign(txHash, frame)).rejects.toBeInstanceOf(SignerError)
    expect(fault.log.keygen).toBe(2)
    expect(fault.handed.every(zero)).toBe(true)

    const broken = evmSigner({ keygen: async () => Promise.reject(Object.assign(new Error('The secret seed is 32 bytes.'), { code: 'ERR_PQ_ARGUMENT' })) })
    await expect(broken.signer.sign(txHash, frame)).rejects.toThrow(/key generation failed \(ERR_PQ_ARGUMENT\)/)
  })

  it('counts every request once before the module or the seed is asked, also when it computes twice, and stops at the threshold', async () => {
    const module = standInNative()
    const source = seedSource(SEED)
    const asked: string[] = []
    // A threshold of 2: two signatures, each computed twice and counted once.
    const counter = recording(pqSignCounter({ refuseAt: 2.5 / 340_000 }))
    const signer = nativeLeanSphincsSigner({
      publicKey,
      family: 'evm',
      counter: { reserve: (r) => (asked.push(`counted with ${module.log.sign.length} signed`), counter.reserve(r)), status: counter.status },
      secretSeed: source.secretSeed,
      native: module.native,
    })
    await signer.sign(txHash, frame)
    await signer.sign(txHash, frame)
    const refused = await signer.sign(txHash, frame).catch((e: unknown) => e)
    expect(refused).toBeInstanceOf(PqLimitError)
    expect((refused as PqLimitError).status).toMatchObject({ count: 2, refuseAt: 2, remaining: 0 })
    // A request the checks refuse is not counted.
    await expect(signer.sign(txHash, { ...frame, chain: 'eip155:1' })).rejects.toThrow(/locked to testnets/)
    expect(counter.seen.map((r) => r.requests)).toEqual([1, 1, 1])
    expect(module.log.sign.every((call) => call.checked)).toBe(true)
    expect(asked).toEqual(['counted with 0 signed', 'counted with 1 signed', 'counted with 2 signed'])
    expect(module.log.sign).toHaveLength(2)
    expect(module.log.keygen).toBe(1)
    expect(source.handed).toHaveLength(2)
    expect((await counter.status(pqSignKeyId(LEAN_SPHINCS_VERSION, publicKey), 340_000)).count).toBe(2)

    // Computed once, a signature counts once too.
    const single = recording()
    await nativeLeanSphincsSigner({ publicKey, family: 'evm', counter: single, faultCheck: false, secretSeed: seedSource(SEED).secretSeed, native: standInNative().native }).sign(txHash, frame)
    expect(single.seen.map((r) => r.requests)).toEqual([1])
  })

  it('signs nothing when the count cannot be stored, and lets the next request through', async () => {
    let fail = true
    const counter = pqSignCounter({
      storage: {
        load: async () => null,
        save: async () => {
          if (fail) throw new Error('disk full')
        },
      },
    })
    const module = standInNative()
    const source = seedSource(SEED)
    const signer = nativeLeanSphincsSigner({ publicKey, family: 'evm', counter, secretSeed: source.secretSeed, native: module.native })
    await expect(signer.sign(txHash, frame)).rejects.toThrow(/could not be stored.*nothing was signed/)
    expect(module.log.calls).toBe(0)
    expect(source.handed).toHaveLength(0)
    fail = false
    expect(leanSphincsVerifyHash(publicKey, txHash, await signer.sign(txHash, frame))).toBe(true)
  })

  it('signs one at a time, in the order asked, and a refused request does not wait in line', async () => {
    const { signer, log, overlapped } = evmSigner()
    const messages = [0x01, 0x02, 0x03].map((b) => new Uint8Array(32).fill(b))
    const settled: string[] = []
    const signed = messages.map((message, i) => signer.sign(message, frame).then((signature) => (settled.push(`signed ${i}`), signature)))
    const refused = signer.sign(txHash, { ...frame, context: '' }).catch(() => settled.push('refused'))
    const signatures = await Promise.all(signed)
    await refused
    expect(settled).toEqual(['refused', 'signed 0', 'signed 1', 'signed 2'])
    expect(overlapped()).toBe(false)
    expect(log.sign.map((call) => hex(call.message))).toEqual(messages.map((m) => hex(framed(m))))
    for (const [i, signature] of signatures.entries()) expect(leanSphincsVerifyHash(publicKey, messages[i]!, signature)).toBe(true)
    // A request that failed does not block the next.
    expect(leanSphincsVerifyHash(publicKey, txHash, await signer.sign(txHash, frame))).toBe(true)
  })

  it('keeps two requests apart when a getter on the options signs again', async () => {
    const { signer, log, overlapped } = evmSigner()
    const other = new Uint8Array(32).fill(0xcd)
    let nested: Promise<Uint8Array> | undefined
    const options = {
      get context() {
        nested ??= signer.sign(other, frame)
        return 'evm-frame'
      },
      chain: frame.chain,
    }
    expect(leanSphincsVerifyHash(publicKey, txHash, await signer.sign(txHash, options))).toBe(true)
    expect(leanSphincsVerifyHash(publicKey, other, await nested!)).toBe(true)
    expect(log.sign).toHaveLength(2)
    expect(overlapped()).toBe(false)
  })

  it('dispose() ends the signer and calls the owner once', async () => {
    const module = standInNative()
    let disposed = 0
    const signer = nativeLeanSphincsSigner({ publicKey, family: 'evm', counter: memoryCounter(), secretSeed: seedSource(SEED).secretSeed, native: module.native, dispose: () => void disposed++ })
    await signer.sign(txHash, frame)
    signer.dispose()
    signer.dispose()
    expect(disposed).toBe(1)
    await expect(signer.sign(txHash, frame)).rejects.toThrow(/disposed/)
    await expect(signer.getPublicKey()).rejects.toThrow(/disposed/)
    expect(module.log.sign).toHaveLength(1)
  })
})

describe('nativeLeanSphincsKeygen', () => {
  it('returns the public key TypeScript derives, confirmed by a signature that is not released', async () => {
    const { native, log } = standInNative()
    const seed = Uint8Array.from(SEED)
    expect(hex(await nativeLeanSphincsKeygen(seed, { native }))).toBe(hex(publicKey))
    // The seed stays the caller's.
    expect(hex(seed)).toBe(hex(SEED))
    // The confirming signature: the top tree rebuilt by the native module, over a message that names
    // the key and ends in four 0xff bytes, so that it is no signature of a transaction hash.
    expect(log.sign).toHaveLength(1)
    expect(log.sign[0]!.topTree.length).toBe(0)
    expect(log.sign[0]!.message).toHaveLength(36)
    expect(hex(log.sign[0]!.message.subarray(0, 32))).toBe(hex(keccak256('anywalletkit/pq-hash-react-native/keygen-check/v2', publicKey)))
    expect(hex(log.sign[0]!.message.subarray(32))).toBe('ffffffff')
    expect(log.sign[0]!.checked).toBe(false)
    expect(zero(log.returned[0]!)).toBe(true)
    // The module was handed the seed twice, each time in an array of its own that is zeroized.
    expect(log.seeds).toHaveLength(2)
    expect(log.seeds.every(zero)).toBe(true)
    expect(log.seeds).not.toContain(seed)
  })

  it('copies the seed when it is called: the caller may zeroize its array at once', async () => {
    const { native } = standInNative()
    const seed = Uint8Array.from(SEED)
    const pending = nativeLeanSphincsKeygen(seed, { native })
    seed.fill(0)
    expect(hex(await pending)).toBe(hex(publicKey))
  })

  it('releases no public key the native signature does not confirm', async () => {
    const { native } = standInNative({
      async keygen(secretSeed) {
        const out = concat(keyOf(secretSeed).publicKey, standInTopTree(keyOf(secretSeed).publicKey))
        out[31] = out[31]! ^ 1 // a fault in the root
        return out
      },
    })
    await expect(nativeLeanSphincsKeygen(Uint8Array.from(SEED), { native })).rejects.toThrow(/disagree about this key/)
  })

  it('refuses a seed that is not 32 bytes in a Uint8Array', async () => {
    const { native, log } = standInNative()
    await expect(nativeLeanSphincsKeygen(new Uint8Array(33), { native })).rejects.toThrow(/32 bytes in a Uint8Array; got 33 bytes/)
    await expect(nativeLeanSphincsKeygen(Array.from(SEED) as unknown as Uint8Array, { native })).rejects.toThrow(/32 bytes in a Uint8Array; got object/)
    expect(log.calls).toBe(0)
  })
})

describe('nativeLeanSphincsSelfTest', () => {
  it('carries the signing vector of pq-hash', () => {
    const v = reference.sign[0]!
    expect(reference.scheme).toBe(LEAN_SPHINCS_VERSION)
    expect(reference.sign).toHaveLength(1)
    expect(`0x${SELF_TEST_VECTOR.secretSeed}`).toBe(v.seed)
    expect(`0x${SELF_TEST_VECTOR.message}`).toBe(v.message)
    expect(`0x${SELF_TEST_VECTOR.publicKey}`).toBe(reference.keygen.find((k) => k.seed === v.seed)!.publicKey)
    expect(SELF_TEST_VECTOR.signatureDigest).toBe(hex(keccak256(bytes(v.signature))))
  })

  it('passes on a faithful module: the reference bytes, three ways', async () => {
    const { native, log } = standInNative()
    await expect(nativeLeanSphincsSelfTest({ native })).resolves.toBeUndefined()
    expect(log.sign.map((call) => [call.topTree.length, call.checked])).toEqual([[0, false], [TOP_TREE_BYTES, false], [TOP_TREE_BYTES, true]])
  })

  it('names the step that fails', async () => {
    const wrongKey = standInNative({ keygen: async () => concat(keyOf(OTHER).publicKey, standInTopTree(keyOf(OTHER).publicKey)) })
    await expect(nativeLeanSphincsSelfTest({ native: wrongKey.native })).rejects.toThrow(/reference public key/)
    // A valid signature of the right key that is not the reference bytes: another message.
    const wrongBytes = standInNative({ sign: async (secretSeed) => signatureOf(Uint8Array.from(secretSeed), framed(txHash)) })
    await expect(nativeLeanSphincsSelfTest({ native: wrongBytes.native })).rejects.toThrow(/reference signature/)
  })
})

describe('the native module', () => {
  it('has three functions on each platform, and none that returns a key', () => {
    const functions = (path: string): string[] => [...readFileSync(new URL(path, import.meta.url), 'utf8').matchAll(/Function\("(\w+)"\)/g)].map((m) => m[1]!).sort()
    // `keygen` and `sign` take the seed as an argument; what they return is public. Nothing is kept, so nothing can be read back.
    expect(functions('../ios/PqHashModule.swift')).toEqual(['keygen', 'sign', 'version'])
    expect(functions('../android/src/main/java/tech/anywallet/pqhash/PqHashModule.kt')).toEqual(['keygen', 'sign', 'version'])
  })
})
