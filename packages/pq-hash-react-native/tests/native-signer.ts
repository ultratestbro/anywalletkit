// What `nativeLeanSphincsSigner` must hold over any native module: the suite every PqSigner runs,
// and what that suite cannot see (its doc comment lists it; RFC 0001, IMPLEMENTATION.md, 1b).
// tests/conformance.test.ts runs this over the TypeScript stand-in, tests/host/conformance.test.ts
// over the compiled C core.
import { describe, expect, it } from 'vitest'
import { SignerError, pqSignCounter, pqSignKeyId, type PqSigner, type PqVerify } from '@anywalletkit/core'
import { describePqSigner, type PqSignerRefusal } from '@anywalletkit/conformance'
import { LEAN_SPHINCS, LEAN_SPHINCS_VERSION, pqDigest } from '@anywalletkit/pq-hash'
import { nativeLeanSphincsKeygen, nativeLeanSphincsSigner, type NativePqHash } from '../src/index.js'
import { bytes, hashSigner, hex, memoryCounter, reference, seedSource, zero, type NativeUnderTest } from './support.js'

const known = reference.keygen[0]!
/** The first reference key: the key of every signer made here, as the key of the EVM family. */
export const secretSeed = bytes(known.seed)
export const publicKey = bytes(known.publicKey)
export const frame = { context: 'evm-frame', chain: 'eip155:11155111' }
export const txHash = new Uint8Array(32).fill(0xab)
// Signatures of 32-byte hashes by this key, as the upstream reference makes them (the hash and four zero bytes).
const vectors = hashSigner.signatures.filter((v) => v.seed === known.seed.slice(2)).map((v) => ({ name: v.name, message: bytes(v.hash), signature: bytes(v.signature) }))

const ACCOUNT = '0x9858effd232b4033e47d90003d41ec34ecaeda94'
// The same requests the signers of @anywalletkit/pq-hash must refuse (its tests/conformance.test.ts).
const refuses: PqSignerRefusal[] = [
  { name: 'a mainnet', message: txHash, options: { context: 'evm-frame', chain: 'eip155:1' } },
  { name: 'a network this package does not list', message: txHash, options: { context: 'evm-frame', chain: 'eip155:999999' } },
  { name: 'a transaction hash that does not say its chain', message: txHash, options: { context: 'evm-frame' } },
  { name: 'a testnet of another chain family', message: txHash, options: { context: 'evm-frame', chain: 'tron:nile' } },
  { name: 'a context its chain family does not have', message: pqDigest({ domain: 'vault', chain: 'tron:nile', account: 'TXYZ', nonce: 0n, payload: Uint8Array.of(1) }), options: { context: 'vault' } },
  { name: "a 'pq-message' signature over bytes pqDigest did not build", message: txHash, options: { context: 'pq-message', chain: 'eip155:11155111' } },
  { name: 'a digest for a mainnet', message: pqDigest({ domain: 'pq-message', chain: 'eip155:1', account: ACCOUNT, nonce: 0n, payload: Uint8Array.of(1) }), options: { context: 'pq-message' } },
  { name: 'a digest stated for another chain than it names', message: pqDigest({ domain: 'pq-message', chain: 'eip155:11155111', account: ACCOUNT, nonce: 0n, payload: Uint8Array.of(1) }), options: { context: 'pq-message', chain: 'eip155:84532' } },
  { name: 'a digest for a testnet of another chain family', message: pqDigest({ domain: 'pq-message', chain: 'near:testnet', account: 'alice.testnet', nonce: 0n, payload: Uint8Array.of(1) }), options: { context: 'pq-message' } },
  { name: 'a digest in a transaction context', message: pqDigest({ domain: 'pq-message', chain: 'eip155:11155111', account: ACCOUNT, nonce: 0n, payload: Uint8Array.of(1) }), options: frame },
]

export interface NativeSignerSuiteOptions {
  /** A native module with an empty log, on every call. The modules may share one implementation underneath. */
  module: () => NativeUnderTest
  /** The verifier the checks use, of a 32-byte hash. Where the module is another implementation, one that asks it too. */
  verify: PqVerify
}

export function describeNativeLeanSphincsSigner(name: string, o: NativeSignerSuiteOptions): void {
  // One module for the whole conformance suite, as an app has one. Made on first use: the module
  // may not exist yet while the tests are collected.
  let shared: NativeUnderTest | undefined
  // One counter for every signer of the suite, as a keyring has one per key.
  const counter = pqSignCounter()
  const limit = LEAN_SPHINCS.limits.standard

  describePqSigner(name, {
    create: () => nativeLeanSphincsSigner({ publicKey, family: 'evm', counter, secretSeed: () => Uint8Array.from(secretSeed), native: (shared ??= o.module()).native }),
    verify: o.verify,
    signOptions: frame,
    expected: { kind: 'external', algorithm: 'lean-sphincs', version: LEAN_SPHINCS_VERSION, profile: 'standard', limit, publicKey, signatureBytes: LEAN_SPHINCS.signatureBytes },
    counted: async () => (await counter.status(pqSignKeyId(LEAN_SPHINCS_VERSION, publicKey), limit)).count,
    deterministic: true,
    vectors,
    refuses,
    secrets: [secretSeed],
  })

  describe(`${name}: what the conformance suite cannot see`, () => {
    /** A signer over a module of its own, with the log of that module and of its seed source. */
    const make = (): { signer: PqSigner; handed: Uint8Array[]; module: NativeUnderTest } => {
      const module = o.module()
      const source = seedSource(secretSeed)
      return { signer: nativeLeanSphincsSigner({ publicKey, family: 'evm', counter: memoryCounter(), secretSeed: source.secretSeed, native: module.native }), handed: source.handed, module }
    }

    it('a refused request reaches neither the native module nor the seed', async () => {
      const { signer, handed, module } = make()
      const requests: Array<[what: string, message: unknown, options: unknown]> = [
        ...refuses.map((r): [string, unknown, unknown] => [r.name, r.message, r.options]),
        ['options without a context', txHash, { chain: frame.chain }],
        ['an empty context', txHash, { ...frame, context: '' }],
        ['a context leanSPHINCS does not sign in', txHash, { ...frame, context: 'solana-recovery-sign' }],
        ['no options at all', txHash, undefined],
        ['a chain that is not a string', txHash, { context: 'evm-frame', chain: 11155111 }],
        ['31 bytes', new Uint8Array(31), frame],
        ['33 bytes', new Uint8Array(33), frame],
        ['an array of numbers', Array.from(txHash), frame],
        ['a Uint16Array', new Uint16Array(32), frame],
      ]
      for (const [what, message, options] of requests) {
        await expect(signer.sign(message as never, options as never), what).rejects.toBeInstanceOf(SignerError)
        expect(module.log.calls, `${what}: the native module was called`).toBe(0)
        expect(handed, `${what}: the seed was asked for`).toHaveLength(0)
      }

      // The refusals cost the signer nothing: a right request is signed, with one seed.
      expect(o.verify(publicKey, txHash, await signer.sign(txHash, { ...frame }))).toBe(true)
      expect(handed).toHaveLength(1)

      // And once it is disposed, nothing reaches the module or the seed again.
      const calls = module.log.calls
      signer.dispose()
      await expect(signer.sign(txHash, { ...frame })).rejects.toBeInstanceOf(SignerError)
      expect(module.log.calls).toBe(calls)
      expect(handed).toHaveLength(1)
    })

    it('asks for the seed once per signature, and zeroizes what it was handed, every copy it gave the module and what the module returned', async () => {
      const { signer, handed, module } = make()
      try {
        for (let n = 1; n <= 2; n++) expect(o.verify(publicKey, txHash, await signer.sign(txHash, { ...frame })), `signature ${n}`).toBe(true)
        expect(handed).toHaveLength(2)
        expect(handed.every(zero), 'the arrays the seed source handed over').toBe(true)
        // The module got the seed three times: to check it against the public key, and for each signature.
        expect(module.log.seeds).toHaveLength(3)
        expect(module.log.seeds.every(zero), 'the arrays the module was handed').toBe(true)
        // Each time in an array of its own, and never in the caller's.
        expect(new Set(module.log.seeds).size).toBe(3)
        for (const seed of module.log.seeds) expect(handed).not.toContain(seed)
        expect(module.log.returned).toHaveLength(2)
        expect(module.log.returned.every(zero), 'the arrays the module returned').toBe(true)
      } finally {
        signer.dispose()
      }
    })

    it('dispose() leaves nothing of the key in the signer, and it asks for nothing more', async () => {
      const { signer, handed, module } = make()
      await signer.sign(txHash, { ...frame })
      signer.dispose()
      signer.dispose()
      const calls = module.log.calls
      expect(handed.every(zero)).toBe(true)
      expect(module.log.seeds.every(zero)).toBe(true)
      for (const attempt of [1, 2]) {
        await expect(signer.sign(txHash, { ...frame }), `sign, attempt ${attempt}`).rejects.toThrow(/disposed/)
        await expect(signer.getPublicKey(), `getPublicKey, attempt ${attempt}`).rejects.toThrow(/disposed/)
      }
      expect(module.log.calls).toBe(calls)
      expect(handed).toHaveLength(1)
    })

    it('dispose() while a request waits: it is refused, and neither the module nor the seed is reached', async () => {
      const { signer, handed, module } = make()
      const waiting = [signer.sign(txHash, { ...frame }), signer.sign(txHash, { ...frame })]
      signer.dispose()
      for (const request of waiting) await expect(request).rejects.toThrow(/disposed/)
      expect(module.log.calls).toBe(0)
      expect(handed).toHaveLength(0)
    })

    it('dispose() while the seed is fetched: the seed is zeroized, and the module is asked for no key and no signature', async () => {
      const module = o.module()
      const handed: Uint8Array[] = []
      const signer: PqSigner = nativeLeanSphincsSigner({
        publicKey,
        family: 'evm',
        counter: memoryCounter(),
        native: module.native,
        secretSeed: () => {
          signer.dispose()
          const copy = Uint8Array.from(secretSeed)
          handed.push(copy)
          return copy
        },
      })
      await expect(signer.sign(txHash, { ...frame })).rejects.toThrow(/disposed/)
      expect(handed).toHaveLength(1)
      expect(handed.every(zero)).toBe(true)
      expect([module.log.keygen, module.log.sign.length, module.log.seeds.length]).toEqual([0, 0, 0])
    })

    it('dispose() during a native call: what the call returns is zeroized, not released, and no further call is made', async () => {
      for (const during of ['keygen', 'sign'] as const) {
        const module = o.module()
        const source = seedSource(secretSeed)
        // Disposed at the moment the module is asked: every check has passed, and the native call runs to its end.
        const native: NativePqHash = {
          version: () => module.native.version(),
          keygen(seed) {
            if (during === 'keygen') signer.dispose()
            return module.native.keygen(seed)
          },
          sign(seed, message, topTree, checked) {
            if (during === 'sign') signer.dispose()
            return module.native.sign(seed, message, topTree, checked)
          },
        }
        const signer: PqSigner = nativeLeanSphincsSigner({ publicKey, family: 'evm', counter: memoryCounter(), native, secretSeed: source.secretSeed })
        const first = signer.sign(txHash, { ...frame })
        const behind = signer.sign(txHash, { ...frame })
        await expect(first, during).rejects.toThrow(/disposed/)
        await expect(behind, during).rejects.toThrow(/disposed/)
        // The first request reached the module, and stopped there; the one behind it reached nothing.
        expect(source.handed, during).toHaveLength(1)
        expect([module.log.keygen, module.log.sign.length], during).toEqual(during === 'keygen' ? [1, 0] : [1, 1])
        expect(source.handed.every(zero), during).toBe(true)
        expect(module.log.seeds.every(zero), during).toBe(true)
        expect(module.log.returned.every(zero), `${during}: the signature that was not released`).toBe(true)
      }
    })

    it("hands on no view of the module's memory: what it returns has a buffer of its own, with nothing else in it", async () => {
      const module = o.module()
      // A module that answers with views into a block of its own memory, the seed on both sides of the answer.
      const view = (answer: Uint8Array, seed: Uint8Array): Uint8Array => {
        const memory = new Uint8Array(64 + answer.length + 64)
        memory.set(seed, 16)
        memory.set(answer, 64)
        memory.set(seed, 64 + answer.length + 16)
        return memory.subarray(64, 64 + answer.length)
      }
      const blocks: Uint8Array[] = []
      const native: NativePqHash = {
        version: () => module.native.version(),
        async keygen(seed) {
          const held = Uint8Array.from(seed)
          return view(await module.native.keygen(seed), held)
        },
        async sign(seed, message, topTree, checked) {
          const held = Uint8Array.from(seed)
          const answer = view(await module.native.sign(seed, message, topTree, checked), held)
          blocks.push(answer)
          return answer
        },
      }
      const signer = nativeLeanSphincsSigner({ publicKey, family: 'evm', counter: memoryCounter(), secretSeed: () => Uint8Array.from(secretSeed), native })
      try {
        const signature = await signer.sign(txHash, { ...frame })
        expect([signature.byteOffset, signature.buffer.byteLength]).toEqual([0, LEAN_SPHINCS.signatureBytes])
        expect(o.verify(publicKey, txHash, signature)).toBe(true)
        const key = await signer.getPublicKey()
        expect([key.byteOffset, key.buffer.byteLength]).toEqual([0, LEAN_SPHINCS.publicKeyBytes])
        // The module's view is zeroized where the answer was, and the signer wrote nowhere else in that memory.
        const memory = new Uint8Array(blocks[0]!.buffer)
        expect(zero(blocks[0]!)).toBe(true)
        expect(hex(memory.subarray(16, 48))).toBe(hex(secretSeed))
        expect(hex(memory.subarray(memory.length - 48, memory.length - 16))).toBe(hex(secretSeed))
      } finally {
        signer.dispose()
      }
      const generated = await nativeLeanSphincsKeygen(secretSeed, { native })
      expect(hex(generated)).toBe(hex(publicKey))
      expect([generated.byteOffset, generated.buffer.byteLength]).toEqual([0, LEAN_SPHINCS.publicKeyBytes])
    })

    it('signs what it was handed when sign was called, whatever is written to the message or the options afterwards', async () => {
      const { signer } = make()
      try {
        const messages = [Uint8Array.from(txHash), Uint8Array.from(txHash)]
        const options = [{ ...frame }, { ...frame }]
        // The second request waits for the first: its message and options are read now all the same.
        const requests = messages.map((message, i) => signer.sign(message, options[i]!))
        messages[0]!.fill(0x11)
        messages[1]!.fill(0x22)
        options[0]!.chain = 'eip155:1'
        options[1]!.context = 'pq-message'
        for (const [i, request] of requests.entries()) expect(o.verify(publicKey, txHash, await request), `request ${i + 1}`).toBe(true)
      } finally {
        signer.dispose()
      }
    })

    it('has no method that hands the key out, and cannot be given one', () => {
      const { signer } = make()
      try {
        expect(Reflect.ownKeys(signer).map(String).sort()).toEqual(['algorithm', 'dispose', 'family', 'getPublicKey', 'kind', 'limit', 'profile', 'sign', 'version'])
        expect(Object.isFrozen(signer)).toBe(true)
        expect((signer as PqSigner & { family: string }).family).toBe('evm')
      } finally {
        signer.dispose()
      }
    })
  })
}
