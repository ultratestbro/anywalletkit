// The counter of nativeLeanSphincsSigner under load: hundreds of requests at once through three
// signers of one key that share one counter, a storage that is slow and sometimes fails, a native
// module that is slow and sometimes reports a fault, requests the checks refuse, and one signer
// disposed while requests wait. Whatever happens, the module is never asked for a signature the
// stored count does not cover, nothing is released past the threshold, and everything handed to
// or returned by the module ends zeroized.
import { describe, expect, it } from 'vitest'
import { PqLimitError, SignerError, pqSignCounter, pqSignKeyId, type PqSignCount } from '@anywalletkit/core'
import { LEAN_SPHINCS_VERSION, leanSphincsVerifyHash } from '@anywalletkit/pq-hash'
import { nativeLeanSphincsSigner, type NativePqHash } from '../src/index.js'
import { concat, framed, hex, keyOf, signatureOf, standInTopTree, zero } from './support.js'

const SEED = new Uint8Array(32).fill(0x3c)
const REQUESTS = 300
const THRESHOLD = 120
const POOL = 16

/** mulberry32: the same run every time. */
function random(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms))

describe('the counter of the native signer under load', () => {
  it('never lets the module sign past the stored count, and releases nothing past the threshold', async () => {
    const next = random(0x5eed)
    const { publicKey } = keyOf(SEED)
    const key = pqSignKeyId(LEAN_SPHINCS_VERSION, publicKey)
    // A pool of hashes, signed once up front: the stand-in module answers from it.
    const hashes = Array.from({ length: POOL }, (_, i) => new Uint8Array(32).fill(i + 1))
    for (const hash of hashes) signatureOf(SEED, framed(hash))

    type Event = { type: 'saved'; count: number } | { type: 'native'; signer: number; persisted: number } | { type: 'dispose'; signer: number }
    const events: Event[] = []
    let persisted: PqSignCount | null = null
    let saves = 0

    // Slow storage that sometimes fails to read or to write; a failed write stores nothing.
    const counter = pqSignCounter({
      refuseAt: (THRESHOLD + 0.5) / 340_000,
      storage: {
        load: async () => {
          await pause(next() * 3)
          if (next() < 0.03) throw new Error('read failed')
          return persisted ? { ...persisted } : null
        },
        save: async (_, value) => {
          await pause(next() * 3)
          if (next() < 0.07) throw new Error('disk full')
          persisted = { ...value }
          saves++
          events.push({ type: 'saved', count: value.count })
        },
      },
    })

    const handed: Uint8Array[] = []
    const returned: Uint8Array[] = []
    /** A slow stand-in module per signer, that sometimes reports a fault. */
    const module = (signer: number): NativePqHash => ({
      version: async () => LEAN_SPHINCS_VERSION,
      async keygen(secretSeed) {
        handed.push(secretSeed)
        await pause(next() * 2)
        return concat(keyOf(secretSeed).publicKey, standInTopTree(publicKey))
      },
      async sign(secretSeed, message) {
        handed.push(secretSeed)
        events.push({ type: 'native', signer, persisted: persisted?.count ?? 0 })
        await pause(next() * 4)
        if (next() < 0.05) throw Object.assign(new Error('The two computations of the signature differ.'), { code: 'ERR_PQ_FAULT' })
        const signature = signatureOf(secretSeed, Uint8Array.from(message))
        returned.push(signature)
        return signature
      },
    })

    const signers = [0, 1, 2].map((i) =>
      nativeLeanSphincsSigner({ publicKey, family: 'evm', counter, native: module(i), secretSeed: () => Uint8Array.from(SEED) }),
    )

    // Every request at once, in a random order over the three signers; about one in ten for a
    // mainnet, which the checks refuse before anything is counted.
    const requests: { signer: number; hash: Uint8Array; refusedByChecks: boolean; outcome: Promise<Uint8Array> }[] = []
    let disposedAfter = -1
    for (let i = 0; i < REQUESTS; i++) {
      const signer = Math.floor(next() * 3)
      const hash = hashes[Math.floor(next() * POOL)]!
      const refusedByChecks = next() < 0.1
      const chain = refusedByChecks ? 'eip155:1' : 'eip155:11155111'
      requests.push({ signer, hash, refusedByChecks, outcome: signers[signer]!.sign(hash, { context: 'evm-frame', chain }) })
      // Signer 2 is disposed while a good part of its requests still wait.
      if (i === Math.floor(REQUESTS * 0.4)) {
        disposedAfter = i
        setTimeout(() => {
          events.push({ type: 'dispose', signer: 2 })
          signers[2]!.dispose()
        }, 30)
      }
    }
    expect(disposedAfter).toBeGreaterThan(0)
    const results = await Promise.allSettled(requests.map((r) => r.outcome))

    // 1. The module was asked for its k-th signature only once the stored count covered k.
    let asked = 0
    for (const event of events) {
      if (event.type !== 'native') continue
      asked++
      expect(event.persisted, `native call ${asked}`).toBeGreaterThanOrEqual(asked)
    }

    // 2. What was released verifies, and never more than was counted or than the threshold.
    const released = results.flatMap((r, i) => (r.status === 'fulfilled' ? [{ signature: r.value, hash: requests[i]!.hash }] : []))
    for (const { signature, hash } of released) expect(leanSphincsVerifyHash(publicKey, hash, signature)).toBe(true)
    const final = persisted as PqSignCount | null
    expect(final).not.toBeNull()
    expect(released.length).toBeLessThanOrEqual(final!.count)
    expect(final!.count).toBeLessThanOrEqual(THRESHOLD)
    // Every stored write added one to the count: each request counted once, also when computed twice.
    expect(final!.count).toBe(saves)
    expect(asked).toBeLessThanOrEqual(final!.count)

    // 3. Nothing of signer 2 reached the module once it was disposed.
    const disposedAt = events.findIndex((e) => e.type === 'dispose')
    expect(disposedAt).toBeGreaterThanOrEqual(0)
    expect(events.slice(disposedAt).some((e) => e.type === 'native' && e.signer === 2)).toBe(false)

    // 4. Every refusal is one the signer names, and a request the checks refuse is never counted.
    const reasons = new Map<string, number>()
    for (const [i, r] of results.entries()) {
      if (r.status === 'fulfilled') {
        expect(requests[i]!.refusedByChecks).toBe(false)
        continue
      }
      const error: unknown = r.reason
      expect(error, String(error)).toBeInstanceOf(SignerError)
      const message = (error as Error).message
      const reason = requests[i]!.refusedByChecks
        ? (expect(message).toMatch(/locked to testnets/), 'mainnet')
        : error instanceof PqLimitError
          ? 'limit'
          : /could not be (stored|read)/.test(message)
            ? 'storage'
            : /differ/.test(message)
              ? 'fault'
              : /dispose/i.test(message)
                ? 'disposed'
                : `other: ${message}`
      reasons.set(reason, (reasons.get(reason) ?? 0) + 1)
    }
    expect([...reasons.keys()].filter((k) => k.startsWith('other')), JSON.stringify(Object.fromEntries(reasons))).toEqual([])
    const checksRefused = requests.filter((r) => r.refusedByChecks).length
    expect(final!.count).toBeLessThanOrEqual(REQUESTS - checksRefused)
    // The run reached every kind of refusal, or it proves less than it says.
    for (const kind of ['mainnet', 'limit', 'storage', 'fault', 'disposed']) expect(reasons.get(kind) ?? 0, `${kind}: ${JSON.stringify(Object.fromEntries(reasons))}`).toBeGreaterThan(0)

    // 5. Every seed handed to the module and every array it returned ends zeroized.
    expect(handed.length).toBeGreaterThan(0)
    expect(handed.every(zero)).toBe(true)
    expect(returned.every(zero)).toBe(true)

    // 6. A signer made afterwards over the same storage sees the stored count.
    expect((await counter.status(key, 340_000)).count).toBe(final!.count)
    expect(hex(publicKey)).toBe(hex(keyOf(SEED).publicKey))
  }, 120_000)
})
