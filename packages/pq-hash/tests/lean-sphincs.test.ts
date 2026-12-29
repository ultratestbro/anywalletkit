import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  LEAN_SPHINCS,
  LEAN_SPHINCS_PINNED,
  LEAN_SPHINCS_SETS,
  LEAN_SPHINCS_VERSION,
  leanSphincsKeygen,
  leanSphincsSet,
  leanSphincsSign,
  leanSphincsVerify,
} from '../src/lean-sphincs.js'

interface Vectors {
  scheme: string
  keygen: Array<{ name: string; profile: 'standard'; seed: string; publicKey: string }>
  sign: Array<{ name: string; profile: 'standard'; seed: string; message: string; signature: string }>
  verify: Array<{ name: string; valid: boolean; publicKey: string; message: string; signature: string }>
  parts: { P: string; root: string; R: string; surrogates: string[]; randomizerAttempts: number }
}
// Known answers of ethereum/lean-sphincs (the Lean specification's tests and the reference verifier's cases).
const load = (file: string) => JSON.parse(readFileSync(new URL(`../vectors/${file}`, import.meta.url), 'utf8')) as Vectors
const pinned = load('lean-sphincs.json')
const v1 = load('lean-sphincs-160-v1.json')
const bytes = (hex: string) => Uint8Array.from(hex.replace(/^0x/, '').match(/../g)!.map((b) => parseInt(b, 16)))
const hex = (b: Uint8Array) => '0x' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')

// One key generation per seed for the whole file (1–2 s each in TypeScript).
const keys = new Map<string, ReturnType<typeof leanSphincsKeygen>>()
const keyOf = (seed: Uint8Array, set?: string) => {
  const id = `${set ?? 'pinned'}/${hex(seed)}`
  if (!keys.has(id)) keys.set(id, leanSphincsKeygen(seed, set ? { set } : {}))
  return keys.get(id)!
}

describe('the parameter sets', () => {
  it('pins the set of hegota-devnet-0: ethereum/lean-sphincs@e03316d', () => {
    expect(LEAN_SPHINCS_VERSION).toBe('lean-sphincs/e03316d')
    expect(LEAN_SPHINCS_PINNED).toBe(LEAN_SPHINCS_SETS.e03316d)
    expect(LEAN_SPHINCS_PINNED).toMatchObject({
      n: 18, layers: [5, 5, 18], k: 16, a: 10, v: 36, w: 16, t: 340, messageBytes: 36,
      context: 'leanSPHINCS:n18:h5.5.18:k16a10w16v36T340',
      profiles: { standard: { b: 10, limit: 340_000 }, automated: { b: 18, limit: 32_610_000 } },
      publicKeyBytes: 36, signatureBytes: 5646, secretSeedBytes: 32, pinned: true,
    })
    expect(LEAN_SPHINCS).toMatchObject({ n: 18, publicKeyBytes: 36, signatureBytes: 5646, messageBytes: 36, limits: { standard: 340_000, automated: 32_610_000 } })
  })

  it('knows 160-v1 (upstream main, not frozen) for verification only: no signer pins it', () => {
    expect(LEAN_SPHINCS_SETS['160-v1']).toMatchObject({ n: 20, publicKeyBytes: 40, signatureBytes: 6772, messageBytes: 40, pinned: false })
  })

  it('every size follows from the data, and the sets cannot be changed', () => {
    for (const set of Object.values(LEAN_SPHINCS_SETS)) {
      expect(set.signatureBytes).toBe(set.n + set.k * (set.a + 1) * set.n + set.layers.reduce((s, h) => s + 4 + set.v * set.n + h * set.n, 0))
      expect(Object.isFrozen(set) && Object.isFrozen(set.layers) && Object.isFrozen(set.profiles)).toBe(true)
    }
    expect(Object.isFrozen(LEAN_SPHINCS_SETS)).toBe(true)
    expect(() => leanSphincsSet('c4474ed')).toThrow(/unknown parameter set/)
    expect(() => leanSphincsSet('__proto__')).toThrow(/unknown parameter set/)
    expect(leanSphincsSet()).toBe(LEAN_SPHINCS_PINNED)
  })
})

for (const [label, vectors, set] of [['e03316d (pinned)', pinned, undefined], ['160-v1', v1, '160-v1']] as const) {
  describe(`leanSPHINCS ${label} against the upstream known answers`, () => {
    it('the vectors are the ones this set names', () => {
      expect(vectors.scheme).toBe(leanSphincsSet(set).version)
    })

    for (const v of vectors.keygen) {
      it(`key generation: ${v.name}`, () => {
        const key = keyOf(bytes(v.seed), set)
        expect(hex(key.publicKey)).toBe(v.publicKey)
        expect(key).toMatchObject({ profile: 'standard', version: leanSphincsSet(set).version })
        // P ‖ root, as the specification's parts give them.
        expect(v.publicKey).toBe(vectors.parts.P + vectors.parts.root.slice(2))
      })
    }

    for (const v of vectors.sign) {
      it(`signing: ${v.name}`, () => {
        const seed = bytes(v.seed)
        const message = bytes(v.message)
        const { publicKey, topTree } = keyOf(seed, set)
        const signature = leanSphincsSign(seed, message, { ...(set ? { set } : {}), topTree })
        expect(hex(signature)).toBe(v.signature)
        // Without the kept top tree: the same bytes (signing is deterministic).
        expect(hex(leanSphincsSign(seed, message, set ? { set } : {}))).toBe(v.signature)
        expect(leanSphincsVerify(publicKey, message, signature, undefined, set)).toBe(true)
        // The randomizer, and the surrogates that end the signature, are the specification's.
        const n = leanSphincsSet(set).n
        expect(hex(signature.subarray(0, n))).toBe(vectors.parts.R)
        expect(hex(signature.subarray(signature.length - vectors.parts.surrogates.length * n))).toBe('0x' + vectors.parts.surrogates.map((s) => s.slice(2)).join(''))
      })
    }

    it(`verification: ${vectors.verify.length} cases, valid and invalid`, () => {
      for (const c of vectors.verify) expect(leanSphincsVerify(bytes(c.publicKey), bytes(c.message), bytes(c.signature), undefined, set), c.name).toBe(c.valid)
    })

    it('a signature of one set does not verify under the other', () => {
      const s = vectors.sign[0]!
      const other = set ? undefined : '160-v1'
      expect(leanSphincsVerify(bytes(vectors.keygen[0]!.publicKey), bytes(s.message), bytes(s.signature), undefined, other)).toBe(false)
    })
  })
}

describe('leanSPHINCS verification refuses everything else', () => {
  const v = pinned.sign[0]!
  const seed = bytes(v.seed)
  const message = bytes(v.message)
  const signature = bytes(v.signature)

  it('no byte of a signature is ignored: a flipped bit in each of the 5,646 fails', () => {
    const { publicKey } = keyOf(seed)
    const accepted: number[] = []
    const sig = signature.slice()
    for (let at = 0; at < sig.length; at++) {
      sig[at] = sig[at]! ^ (1 << (at % 8))
      if (leanSphincsVerify(publicKey, message, sig)) accepted.push(at)
      sig[at] = sig[at]! ^ (1 << (at % 8))
    }
    expect(accepted).toEqual([])
    expect(leanSphincsVerify(publicKey, message, sig)).toBe(true)
  })

  it('a flipped bit in the message or the public key', () => {
    const { publicKey } = keyOf(seed)
    for (const at of [0, 35]) {
      const m = message.slice()
      m[at] = m[at]! ^ 0x80
      expect(leanSphincsVerify(publicKey, m, signature)).toBe(false)
    }
    for (const at of [0, 17, 18, 35]) {
      const pk = publicKey.slice()
      pk[at] = pk[at]! ^ 1
      expect(leanSphincsVerify(pk, message, signature)).toBe(false)
    }
  })

  it('costs the same 829 permutations for every valid signature, and nothing for malformed input', () => {
    const stats = { permutations: 0 }
    expect(leanSphincsVerify(keyOf(seed).publicKey, message, signature, stats)).toBe(true)
    expect(stats.permutations).toBe(829)
    for (const c of pinned.verify.filter((x) => x.valid)) {
      const s = { permutations: 0 }
      expect(leanSphincsVerify(bytes(c.publicKey), bytes(c.message), bytes(c.signature), s)).toBe(true)
      expect(s.permutations, c.name).toBe(829)
    }
    const s = { permutations: 7 }
    expect(leanSphincsVerify(keyOf(seed).publicKey, message, signature.subarray(1), s)).toBe(false)
    expect(s.permutations).toBe(0)
    expect(leanSphincsVerify(keyOf(seed).publicKey, message, signature, Object.freeze({ permutations: 0 }))).toBe(true)
  })

  it('answers false, and never throws, for anything that is not bytes of the right length', () => {
    const { publicKey } = keyOf(seed)
    const junk: unknown[] = [undefined, null, 0, 'x', {}, [], Array.from(message), new Uint8Array(0), new Uint16Array(18), new ArrayBuffer(36), { length: 36 }]
    for (const bad of junk) {
      expect(leanSphincsVerify(bad as never, message, signature)).toBe(false)
      expect(leanSphincsVerify(publicKey, bad as never, signature)).toBe(false)
      expect(leanSphincsVerify(publicKey, message, bad as never)).toBe(false)
    }
    // The old 32-byte message and 32-byte key of the earlier set.
    expect(leanSphincsVerify(publicKey, message.subarray(0, 32), signature)).toBe(false)
    expect(leanSphincsVerify(publicKey.subarray(0, 32), message, signature)).toBe(false)
    const longer = new Uint8Array(signature.length + 1)
    longer.set(signature)
    expect(leanSphincsVerify(publicKey, message, longer)).toBe(false)
    expect(leanSphincsVerify(publicKey, message, signature, undefined, 'no-such-set')).toBe(false)
    // A view into a larger buffer is read as its own bytes; a Node Buffer is a Uint8Array.
    const padded = new Uint8Array(signature.length + 64)
    padded.set(signature, 32)
    expect(leanSphincsVerify(publicKey, message, padded.subarray(32, 32 + signature.length))).toBe(true)
    expect(leanSphincsVerify(Buffer.from(publicKey), Buffer.from(message), Buffer.from(signature))).toBe(true)
  })
})

describe('leanSPHINCS signing', () => {
  const v = pinned.sign[0]!
  const seed = bytes(v.seed)
  const message = bytes(v.message)

  it('refuses a message that is not 36 bytes, a short seed, an unknown set or profile', () => {
    expect(() => leanSphincsSign(seed, new Uint8Array(32))).toThrow(/must be 36 bytes/)
    expect(() => leanSphincsSign(new Uint8Array(31), message)).toThrow(RangeError)
    expect(() => leanSphincsSign(seed, message, { set: 'c4474ed' })).toThrow(/unknown parameter set/)
    expect(() => leanSphincsSign(seed, message, { profile: 'fast' as never })).toThrow(/profile/)
    expect(() => leanSphincsKeygen(seed, { profile: 'Standard' as never })).toThrow(/profile/)
  })

  // A foreign top tree is not harmless: its root goes into the message digest, so signing over it
  // opens FORS leaves of the real key for a digest the real key never produced.
  it('signs over a top tree only when key generation built it for the same seed, set and profile', () => {
    const own = keyOf(seed)
    const other = keyOf(new Uint8Array(32).fill(7))
    expect(hex(leanSphincsSign(seed, message, { topTree: own.topTree }))).toBe(v.signature)
    expect(Object.keys(own.topTree)).toEqual(['kind'])
    expect(JSON.stringify(own.topTree)).toBe('{"kind":"lean-sphincs-top-tree"}')
    for (const foreign of [other.topTree, { ...own.topTree }, JSON.parse(JSON.stringify(own.topTree)), structuredClone(own.topTree), [], {}, 'lean-sphincs-top-tree', null]) {
      expect(() => leanSphincsSign(seed, message, { topTree: foreign as never })).toThrow(/not a top tree of this key/)
    }
    // The tree of the same seed under another set, or for the other profile, is not this key's.
    const v1Seed = bytes(v1.sign[0]!.seed)
    expect(() => leanSphincsSign(v1Seed, bytes(v1.sign[0]!.message), { set: '160-v1', topTree: keyOf(v1Seed).topTree })).toThrow(/not a top tree of this key/)
    expect(() => leanSphincsSign(seed, message, { profile: 'automated', topTree: own.topTree })).toThrow(/not a top tree of this key/)
  })

  it('keys it never saw: generate, sign, verify, for seeds and messages outside the vectors', () => {
    // Seeds and messages are fixed (a counter through SHA-256), so a failure can be repeated.
    const pick = (label: string, i: number, length: number) => bytes(createHash('sha256').update(`${label}/${i}`).digest('hex').padEnd(2 * length, '0').slice(0, 2 * length))
    const fresh = [0, 1].map((i) => ({ seed: pick('seed', i, 32), ...keyOf(pick('seed', i, 32)) }))
    expect(new Set(fresh.map((k) => hex(k.publicKey))).size).toBe(2)
    for (const [i, key] of fresh.entries()) {
      for (const j of [0, 1]) {
        const m = pick(`message/${i}`, j, 36)
        const signature = leanSphincsSign(key.seed, m, { topTree: key.topTree })
        expect(signature).toHaveLength(5646)
        expect(leanSphincsVerify(key.publicKey, m, signature)).toBe(true)
        expect(leanSphincsVerify(key.publicKey, pick(`message/${i}`, j + 2, 36), signature)).toBe(false)
        for (const other of fresh) if (other !== key) expect(leanSphincsVerify(other.publicKey, m, signature)).toBe(false)
      }
    }
  })

  // The automated profile builds all 2^18 top leaves: minutes in TypeScript. The native signer's
  // tests cover it; here it runs only when asked for.
  it.runIf(process.env.PQ_SLOW === '1')('automated profile: another key of the same seed, and its signatures verify', () => {
    const auto = leanSphincsKeygen(seed, { profile: 'automated' })
    expect(hex(auto.publicKey)).not.toBe(pinned.keygen[0]!.publicKey)
    const signature = leanSphincsSign(seed, message, { profile: 'automated', topTree: auto.topTree })
    expect(leanSphincsVerify(auto.publicKey, message, signature)).toBe(true)
    expect(leanSphincsVerify(keyOf(seed).publicKey, message, signature)).toBe(false)
  }, 3_600_000)
})
