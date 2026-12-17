/**
 * leanSPHINCS: Ethereum's stateless hash-based signature scheme (a variant of SLH-DSA, FIPS 205), on
 * Keccak-f[1600] only: Keccak-256 for every hash, SHAKE256 for keys and secrets.
 *
 * Written from the normative Lean 4 specification, `ethereum/lean-sphincs` `formal/Scheme/Spec.lean`,
 * and checked byte for byte against the known answers of `formal/Tests/Spec.lean`
 * (`vectors/lean-sphincs-<set>.json`).
 *
 * The parameter sets are data ({@link LEAN_SPHINCS_SETS}): every size, the digest layout, the key
 * derivation prefix and the surrogates follow from N, the layer heights, K, A, V, W, T, the message
 * length, the context string and the two profiles. The pinned set is {@link LEAN_SPHINCS_PINNED}, the
 * one the Hegotá devnet verifies (`hegota-devnet-0`, `ethereum/lean-sphincs@e03316d`):
 *
 *   hash               Keccak-256 truncated to N = 18 bytes; secrets from SHAKE256
 *   one-time signature WOTS+C: 36 chains of 4 bits, digit sum fixed at 340, a 4-byte counter
 *   hypertree          3 layers of heights 5, 5, 18 (bottom first); the top one pruned per profile
 *   few-time signature FORS, 16 trees of height 10
 *   sizes              secret seed 32 B, public key 36 B (P ‖ root), signature 5,646 B
 *   message            exactly 36 bytes, framed with the set's context string (FIPS 205)
 *   profiles           standard: 2^10 top leaves kept, 340,000 signatures per key;
 *                      automated: 2^18 kept, 32,610,000 signatures per key
 *
 * The profile changes the public key: a key of one profile does not verify signatures of the other.
 * The limits are per key and stateless signing does not enforce them: whoever signs counts (the
 * signers of this package do, see `PqSignCounter`).
 *
 * Signing is deterministic and keeps no state.
 */
import { keccakP } from '@noble/hashes/sha3.js'
import { plainBytes } from './keccak.js'

/** A pruning profile: how many leaves of the top tree the signer keeps, and the signature limit. */
export type LeanSphincsProfile = 'standard' | 'automated'

export const LEAN_SPHINCS_PROFILES: readonly LeanSphincsProfile[] = Object.freeze(['standard', 'automated'])

/** The data of one leanSPHINCS parameter set, as the Lean specification states it. */
export interface LeanSphincsParameters {
  /** Short id: the upstream commit or the set's own name. */
  readonly id: string
  /** `ethereum/lean-sphincs@<commit>`: where the specification and the vectors are. */
  readonly source: string
  /** The bytes of a hash value. */
  readonly n: number
  /** Layer heights, the bottom layer first. */
  readonly layers: readonly number[]
  /** FORS: `k` trees of height `a`. */
  readonly k: number
  readonly a: number
  /** WOTS+C: `v` chains of `w` positions, digits of sum `t`. */
  readonly v: number
  readonly w: number
  readonly t: number
  /** The bytes of a message. */
  readonly messageBytes: number
  /** The context string of a message (FIPS 205 framing: `0x00 ‖ len ‖ context`). */
  readonly context: string
  /** `b`: the signer keeps the first 2^b leaves of the top tree; `limit`: signatures per key. */
  readonly profiles: Readonly<Record<LeanSphincsProfile, { readonly b: number; readonly limit: number }>>
}

/** A parameter set with the sizes that follow from it. */
export interface LeanSphincsParameterSet extends LeanSphincsParameters {
  /** `lean-sphincs/<id>`: the scheme version a key, a signer or a signature names. */
  readonly version: string
  /** True for the set the SDK's signers use; the others are for verification and evaluation. */
  readonly pinned: boolean
  readonly secretSeedBytes: 32
  /** 2n: P ‖ root. */
  readonly publicKeyBytes: number
  readonly signatureBytes: number
}

function defineSet(p: LeanSphincsParameters, pinned: boolean): LeanSphincsParameterSet {
  const lg = Math.log2(p.w)
  const height = p.layers.reduce((s, h) => s + h, 0)
  const top = p.layers[p.layers.length - 1]!
  const fail = (why: string): never => {
    throw new Error(`leanSPHINCS: parameter set ${p.id}: ${why}.`)
  }
  if (!Number.isInteger(lg) || ![1, 2, 4, 8].includes(lg)) fail('w must be 2, 4, 16 or 256')
  if (p.v * lg > 256) fail('the digits of v chains exceed one Keccak-256 output')
  if (p.n < 12 || p.n > 32) fail('n must be 12 to 32 bytes (the key derivation prefix is n bytes)')
  if (p.layers.length < 2) fail('a hypertree has at least two layers')
  if (height > 48) fail('the hypertree index must fit in 48 bits')
  const forsBytes = Math.ceil((p.k * p.a) / 8)
  const highBytes = Math.ceil((height - p.layers[0]!) / 8)
  if (forsBytes + highBytes + 1 > 32) fail('the digest layout exceeds one Keccak-256 output')
  if (p.context.length > 255 || /[^\x20-\x7e]/.test(p.context)) fail('the context must be at most 255 printable ASCII bytes')
  for (const profile of LEAN_SPHINCS_PROFILES) {
    const { b, limit } = p.profiles[profile]
    if (!Number.isInteger(b) || b < 0 || b > top) fail(`profile ${profile}: b must be 0 to ${top}`)
    if (!Number.isSafeInteger(limit) || limit <= 0) fail(`profile ${profile}: the limit must be a positive integer`)
  }
  const signatureBytes = p.n + p.k * (p.a + 1) * p.n + p.layers.reduce((s, h) => s + 4 + p.v * p.n + h * p.n, 0)
  return Object.freeze({
    ...p,
    layers: Object.freeze([...p.layers]),
    profiles: Object.freeze({ standard: Object.freeze({ ...p.profiles.standard }), automated: Object.freeze({ ...p.profiles.automated }) }),
    version: `lean-sphincs/${p.id}`,
    pinned,
    secretSeedBytes: 32 as const,
    publicKeyBytes: 2 * p.n,
    signatureBytes,
  })
}

/**
 * The parameter sets this package knows.
 * - `e03316d` (pinned): `ethereum/lean-sphincs@e03316d`, the set of `hegota-devnet-0`.
 * - `160-v1`: `ethereum/lean-sphincs@b8baf1b` (`main` on 2026-12-14), 20-byte hashes. Upstream has not
 *   announced it as frozen; it is here to verify and evaluate, and no signer of this package uses it.
 */
export const LEAN_SPHINCS_SETS: Readonly<Record<string, LeanSphincsParameterSet>> = Object.freeze({
  e03316d: defineSet({
    id: 'e03316d',
    source: 'ethereum/lean-sphincs@e03316dff007',
    n: 18,
    layers: [5, 5, 18],
    k: 16,
    a: 10,
    v: 36,
    w: 16,
    t: 340,
    messageBytes: 36,
    context: 'leanSPHINCS:n18:h5.5.18:k16a10w16v36T340',
    profiles: { standard: { b: 10, limit: 340_000 }, automated: { b: 18, limit: 32_610_000 } },
  }, true),
  '160-v1': defineSet({
    id: '160-v1',
    source: 'ethereum/lean-sphincs@b8baf1bfaf50',
    n: 20,
    layers: [5, 5, 20],
    k: 17,
    a: 10,
    v: 40,
    w: 16,
    t: 375,
    messageBytes: 40,
    context: 'leanSPHINCS:160-v1',
    profiles: { standard: { b: 10, limit: 130_687 }, automated: { b: 20, limit: 33_981_680 } },
  }, false),
})

/** The set the SDK signs with. */
export const LEAN_SPHINCS_PINNED: LeanSphincsParameterSet = LEAN_SPHINCS_SETS.e03316d!

/** The pinned set's scheme version: `lean-sphincs/e03316d`. */
export const LEAN_SPHINCS_VERSION = LEAN_SPHINCS_PINNED.version

/** The sizes of the pinned set (a shorthand for {@link LEAN_SPHINCS_PINNED}). */
export const LEAN_SPHINCS = Object.freeze({
  n: LEAN_SPHINCS_PINNED.n,
  secretSeedBytes: LEAN_SPHINCS_PINNED.secretSeedBytes,
  publicKeyBytes: LEAN_SPHINCS_PINNED.publicKeyBytes,
  signatureBytes: LEAN_SPHINCS_PINNED.signatureBytes,
  messageBytes: LEAN_SPHINCS_PINNED.messageBytes,
  /** Signatures per key, per profile. Signing does not count them: the caller does. */
  limits: Object.freeze({ standard: LEAN_SPHINCS_PINNED.profiles.standard.limit, automated: LEAN_SPHINCS_PINNED.profiles.automated.limit }),
} as const)

/** The set of `id` (or the pinned set when `id` is undefined); throws on an unknown id. */
export function leanSphincsSet(id?: string): LeanSphincsParameterSet {
  if (id === undefined) return LEAN_SPHINCS_PINNED
  const set = typeof id === 'string' && Object.prototype.hasOwnProperty.call(LEAN_SPHINCS_SETS, id) ? LEAN_SPHINCS_SETS[id] : undefined
  if (!set) throw new RangeError(`leanSPHINCS: unknown parameter set ${typeof id === 'string' ? JSON.stringify(id.slice(0, 40)) : typeof id}.`)
  return set
}

/**
 * A handle to the kept part of the top tree of one key, as {@link leanSphincsKeygen} built it. Key
 * generation builds the 2^b kept leaves of the top tree, most of the work of a key, so a signer may
 * keep it between signatures.
 *
 * The handle is opaque on purpose. It carries no data, so a caller cannot store it, restore it or
 * build one: the tree stays inside this module, tied to the seed, the set and the profile it was
 * built for, and {@link leanSphincsSign} refuses a handle that is not of its key.
 *
 * A top tree that does not belong to the seed is not harmless: the message digest depends on the
 * tree's root, so signing over a foreign tree opens FORS leaves of the real key for a digest the real
 * key never produced. A top tree is therefore never taken from stored data.
 */
export interface LeanSphincsTopTree {
  readonly kind: 'lean-sphincs-top-tree'
}

interface TopTree {
  set: LeanSphincsParameterSet
  b: number
  P: Uint8Array
  root: Uint8Array
  /** levels[z]: the row at height z of the kept part (levels[b] is its root). */
  levels: Uint8Array[]
  surrogates: Uint8Array
}

const TOP_TREES = new WeakMap<LeanSphincsTopTree, TopTree>()

const RATE = 136
const ADRS = 22
const ATTEMPTS = 2 ** 32
const TAG = new TextEncoder().encode('leanSPHINCS')

// Address types: 0 to 6 are FIPS 205's.
const CHAIN = 0
const WOTS_PK = 1
const TREE = 2
const FORS_TREE = 3
const FORS_ROOTS = 4
const WOTS_PRF = 5
const FORS_PRF = 6
const ENCODING = 7
const SURROGATE = 8
const KEYS = 9

if (new Uint8Array(new Uint32Array([1]).buffer)[0] !== 1) throw new Error('@anywalletkit/pq-hash needs a little-endian platform.')

/**
 * One Keccak state and one input buffer, reused for every hash of an operation. Secret values pass
 * through both, so each operation makes its own and wipes it when done.
 */
class Hasher {
  private readonly state8 = new Uint8Array(200)
  private readonly state32 = new Uint32Array(this.state8.buffer)
  /** P (n) ‖ address (22) ‖ payload. */
  readonly buf: Uint8Array
  readonly n: number
  permutations = 0

  constructor(readonly set: LeanSphincsParameterSet) {
    this.n = set.n
    const payload = Math.max(set.v * set.n, set.k * set.n, 2 * set.n, set.n + 4, 32)
    this.buf = new Uint8Array(set.n + ADRS + payload)
  }

  private permute(): void {
    keccakP(this.state32, 24)
    this.permutations++
  }

  private absorb(input: Uint8Array, len: number, domain: number): void {
    const s = this.state8
    s.fill(0)
    let off = 0
    while (len - off >= RATE) {
      for (let i = 0; i < RATE; i++) s[i] = s[i]! ^ input[off + i]!
      this.permute()
      off += RATE
    }
    for (let i = 0; off + i < len; i++) s[i] = s[i]! ^ input[off + i]!
    s[len - off] = s[len - off]! ^ domain
    s[RATE - 1] = s[RATE - 1]! ^ 0x80
    this.permute()
  }

  /** Keccak-256 of `input[0..len)`, its first `outLen` bytes written at `out[outOff]`. */
  keccak(input: Uint8Array, len: number, out: Uint8Array, outOff: number, outLen: number): void {
    this.absorb(input, len, 0x01)
    out.set(this.state8.subarray(0, outLen), outOff)
  }

  /** SHAKE256 of `input[0..len)`, read to `outLen` bytes at `out[outOff]`. */
  shake(input: Uint8Array, len: number, out: Uint8Array, outOff: number, outLen: number): void {
    this.absorb(input, len, 0x1f)
    let done = 0
    for (;;) {
      const take = Math.min(RATE, outLen - done)
      out.set(this.state8.subarray(0, take), outOff + done)
      done += take
      if (done === outLen) return
      this.permute()
    }
  }

  setP(P: Uint8Array): void {
    this.buf.set(P, 0)
  }

  /** FIPS 205's 22-byte compressed address: layer (1), tree (8), type (1), key pair, word 2, word 3 (4 each). */
  address(layer: number, tree: number, type: number, keypair = 0, word2 = 0, word3 = 0): void {
    const b = this.buf
    let o = this.n
    b[o++] = layer
    const hi = Math.floor(tree / 2 ** 32)
    const lo = tree >>> 0
    b[o++] = hi >>> 24; b[o++] = (hi >>> 16) & 255; b[o++] = (hi >>> 8) & 255; b[o++] = hi & 255
    b[o++] = lo >>> 24; b[o++] = (lo >>> 16) & 255; b[o++] = (lo >>> 8) & 255; b[o++] = lo & 255
    b[o++] = type
    for (const x of [keypair, word2, word3]) {
      b[o++] = x >>> 24; b[o++] = (x >>> 16) & 255; b[o++] = (x >>> 8) & 255; b[o++] = x & 255
    }
  }

  payload(bytes: Uint8Array, at = 0): void {
    this.buf.set(bytes, this.n + ADRS + at)
  }

  /** The tweakable hash: n bytes of Keccak-256(P ‖ address ‖ payload). */
  th(payloadLen: number, out: Uint8Array, outOff: number): void {
    this.keccak(this.buf, this.n + ADRS + payloadLen, out, outOff, this.n)
  }

  /** `count` secrets of n bytes from one SHAKE256 call over P ‖ address ‖ S (the address set before). */
  secrets(S: Uint8Array, count: number, out: Uint8Array, outOff = 0): void {
    this.payload(S)
    this.shake(this.buf, this.n + ADRS + 32, out, outOff, count * this.n)
  }

  wipe(): void {
    this.state8.fill(0)
    this.buf.fill(0)
  }
}

/** The FIPS 205 framing of the set's context: 0x00 ‖ len(context) ‖ context. */
function frameOf(set: LeanSphincsParameterSet): Uint8Array {
  const ctx = new TextEncoder().encode(set.context)
  const out = new Uint8Array(2 + ctx.length)
  out[1] = ctx.length
  out.set(ctx, 2)
  return out
}

/** `(tree, leaf)` of the hypertree index at `layer`. */
function position(set: LeanSphincsParameterSet, index: number, layer: number): [tree: number, leaf: number] {
  let below = 0
  for (let i = 0; i < layer; i++) below += set.layers[i]!
  const e = Math.floor(index / 2 ** below)
  const h = set.layers[layer]!
  return [Math.floor(e / 2 ** h), e % 2 ** h]
}

/** `width` bits of `bytes` starting at bit `offset`, most significant first. */
function bitsAt(bytes: Uint8Array, offset: number, width: number): number {
  let v = 0
  for (let i = 0; i < width; i++) {
    const bit = offset + i
    v = v * 2 + ((bytes[bit >> 3]! >> (7 - (bit & 7))) & 1)
  }
  return v
}

/** FIPS 205's H_msg: the hypertree leaf index (bottom layer lowest) and the K FORS indices. */
function digest(h: Hasher, frame: Uint8Array, R: Uint8Array, P: Uint8Array, root: Uint8Array, m: Uint8Array): { index: number; indices: number[] } {
  const set = h.set
  const n = set.n
  const input = new Uint8Array(3 * n + frame.length + m.length)
  input.set(R, 0)
  input.set(P, n)
  input.set(root, 2 * n)
  input.set(frame, 3 * n)
  input.set(m, 3 * n + frame.length)
  const d = new Uint8Array(32)
  h.keccak(input, input.length, d, 0, 32)
  const forsBytes = Math.ceil((set.k * set.a) / 8)
  const indices: number[] = []
  // The first forsBytes bytes as one number, read A bits at a time from the top (unused low bits ignored).
  for (let c = 0; c < set.k; c++) indices.push(bitsAt(d, set.a * c, set.a))
  const height = set.layers.reduce((s, x) => s + x, 0)
  const l0 = set.layers[0]!
  const highBytes = Math.ceil((height - l0) / 8)
  let high = 0
  for (let i = 0; i < highBytes; i++) high = high * 256 + d[forsBytes + i]!
  high %= 2 ** (height - l0)
  const index = high * 2 ** l0 + (d[forsBytes + highBytes]! % 2 ** l0)
  return { index, indices }
}

/** The V digits of what a one-time key signs (log2 W bits each, most significant first); true when they sum to T. */
function digits(h: Hasher, layer: number, tree: number, leaf: number, M: Uint8Array, counter: Uint8Array, out: Uint8Array): boolean {
  const set = h.set
  h.address(layer, tree, ENCODING, leaf)
  h.payload(M)
  h.payload(counter, set.n)
  const d = new Uint8Array(32)
  h.keccak(h.buf, set.n + ADRS + set.n + 4, d, 0, 32)
  const lg = Math.log2(set.w)
  let sum = 0
  for (let i = 0; i < set.v; i++) {
    const x = bitsAt(d, lg * i, lg)
    out[i] = x
    sum += x
  }
  return sum === set.t
}

/** Chain `i` of the one-time key at (layer, tree, leaf): `value` hashed from position `start` to `stop`. */
function chain(h: Hasher, layer: number, tree: number, leaf: number, i: number, value: Uint8Array, start: number, stop: number): void {
  for (let j = start; j < stop; j++) {
    h.address(layer, tree, CHAIN, leaf, i, j)
    h.payload(value)
    h.th(h.n, value, 0)
  }
}

/** The one-time public key (a tree leaf) at (layer, tree, leaf). */
function wotsPk(h: Hasher, S: Uint8Array, layer: number, tree: number, leaf: number, out: Uint8Array, outOff: number): void {
  const { n, v, w } = h.set
  const ends = new Uint8Array(v * n)
  h.address(layer, tree, WOTS_PRF, leaf)
  h.secrets(S, v, ends)
  const value = new Uint8Array(n)
  for (let i = 0; i < v; i++) {
    value.set(ends.subarray(i * n, i * n + n))
    chain(h, layer, tree, leaf, i, value, 0, w - 1)
    ends.set(value, i * n)
  }
  h.address(layer, tree, WOTS_PK, leaf)
  h.payload(ends)
  h.th(v * n, out, outOff)
  value.fill(0)
}

/** The levels of a Merkle tree of `height` over `leaves` (n bytes each), leaves first; `node(z, i)` sets the address of node i at height z. */
function merkle(h: Hasher, height: number, leaves: Uint8Array, node: (z: number, i: number) => void): Uint8Array[] {
  const n = h.n
  const levels = [leaves]
  for (let z = 1; z <= height; z++) {
    const below = levels[z - 1]!
    const width = below.length / n / 2
    const row = new Uint8Array(width * n)
    for (let i = 0; i < width; i++) {
      node(z, i)
      h.payload(below.subarray(2 * i * n, (2 * i + 2) * n))
      h.th(2 * n, row, i * n)
    }
    levels.push(row)
  }
  return levels
}

/** Every one-time public key of tree (layer, tree), and the tree's levels. */
function buildTree(h: Hasher, S: Uint8Array, layer: number, tree: number, height: number): Uint8Array[] {
  const n = h.n
  const leaves = new Uint8Array(2 ** height * n)
  for (let j = 0; j < 2 ** height; j++) wotsPk(h, S, layer, tree, j, leaves, j * n)
  return merkle(h, height, leaves, (z, i) => h.address(layer, tree, TREE, 0, z, i))
}

/** A copy of `bytes` to work on: the caller's object is read once and cannot change under the computation. */
function bytesOf(what: string, bytes: Uint8Array, length: number): Uint8Array {
  const copy = plainBytes(bytes)
  if (!copy || copy.length !== length) throw new RangeError(`leanSPHINCS: ${what} must be ${length} bytes in a Uint8Array.`)
  return copy
}

function profileOf(profile: unknown): LeanSphincsProfile {
  if (profile === undefined) return 'standard'
  if (profile !== 'standard' && profile !== 'automated') throw new RangeError('leanSPHINCS: the profile must be "standard" or "automated".')
  return profile
}

/** `P` and `SK.prf` of the seed `S` under the set and profile `b`: the first SHAKE256 call of key generation. */
function expand(h: Hasher, S: Uint8Array, b: number): { P: Uint8Array; prf: Uint8Array } {
  const n = h.n
  const input = new Uint8Array(n + ADRS + 32)
  input.set(TAG, 0)
  input[n - 1] = b
  // TAG ‖ zeros ‖ b: n bytes; then the address (0, 0, KEYS) and the seed.
  input[n + 9] = KEYS
  input.set(S, n + ADRS)
  const o = new Uint8Array(n + 32)
  h.shake(input, input.length, o, 0, n + 32)
  input.fill(0)
  const P = o.slice(0, n)
  const prf = o.slice(n)
  o.fill(0)
  h.setP(P)
  return { P, prf }
}

/** Options of {@link leanSphincsKeygen} and {@link leanSphincsSign}. */
export interface LeanSphincsKeyOptions {
  /** Default `standard`. The profile is part of the key: the public key differs between profiles. */
  profile?: LeanSphincsProfile
  /** A parameter set id from {@link LEAN_SPHINCS_SETS}; default the pinned set. */
  set?: string
}

/** Result of {@link leanSphincsKeygen}. */
export interface LeanSphincsPublic {
  /** P ‖ root, 2n bytes. Public: store it, show it, build addresses from it. */
  publicKey: Uint8Array
  /** A handle to the kept top tree, for {@link leanSphincsSign} with the same seed, set and profile, in this session. */
  topTree: LeanSphincsTopTree
  profile: LeanSphincsProfile
  /** The scheme version of the set: `lean-sphincs/<id>`. */
  version: string
}

/**
 * The public key of `secretSeed` under a set and a profile. The standard profile builds 2^10 one-time
 * keys of the top tree; the automated one builds all 2^18 (2^20 in `160-v1`), which takes minutes. A
 * stored public key is not proof of what the seed's key is: whoever signs computes it again from the
 * seed (see `LeanSphincsSigner`).
 */
export function leanSphincsKeygen(secretSeed: Uint8Array, options: LeanSphincsKeyOptions = {}): LeanSphincsPublic {
  const set = leanSphincsSet(options.set)
  const profile = profileOf(options.profile)
  const seed = bytesOf('the secret seed', secretSeed, 32)
  const h = new Hasher(set)
  const { b } = set.profiles[profile]
  const { P, prf } = expand(h, seed, b)
  try {
    const top = set.layers.length - 1
    const height = set.layers[top]!
    const levels = buildTree(h, seed, top, 0, b)
    const surrogates = new Uint8Array((height - b) * set.n)
    if (b < height) {
      h.address(top, 0, SURROGATE)
      h.secrets(seed, height - b, surrogates)
    }
    const root = levels[b]!.slice()
    for (let j = 0; j < height - b; j++) {
      h.address(top, 0, TREE, 0, b + j + 1, 0)
      h.payload(root)
      h.payload(surrogates.subarray(j * set.n, (j + 1) * set.n), set.n)
      h.th(2 * set.n, root, 0)
    }
    const publicKey = new Uint8Array(2 * set.n)
    publicKey.set(P, 0)
    publicKey.set(root, set.n)
    const topTree: LeanSphincsTopTree = Object.freeze({ kind: 'lean-sphincs-top-tree' })
    TOP_TREES.set(topTree, { set, b, P: P.slice(), root: root.slice(), levels, surrogates })
    return { publicKey, topTree, profile, version: set.version }
  } finally {
    seed.fill(0)
    prf.fill(0)
    h.wipe()
  }
}

/**
 * Sign a message of the set's length (36 bytes in the pinned set) under a set and a profile.
 * Deterministic: the same seed, profile and message give the same signature. `topTree` (the handle
 * {@link leanSphincsKeygen} returned for the same seed, set and profile, in this session) skips
 * rebuilding the kept top tree.
 *
 * The message is framed with the set's context string, which binds the parameter set and nothing
 * else: the message itself must bind the chain, the account and a nonce (an EIP-8141 signature hash
 * does; `pqDigest` does for everything else).
 *
 * The signature limit of the profile is not checked here (signing keeps no state): the caller counts.
 *
 * @throws RangeError for a seed or message of the wrong length, an unknown set or profile, and for a
 * `topTree` that `leanSphincsKeygen` did not return for this key in this session. Nothing is signed then.
 */
export function leanSphincsSign(secretSeed: Uint8Array, message: Uint8Array, options: LeanSphincsKeyOptions & { topTree?: LeanSphincsTopTree } = {}): Uint8Array {
  const set = leanSphincsSet(options.set)
  const profile = profileOf(options.profile)
  const seed = bytesOf('the secret seed', secretSeed, 32)
  const m = bytesOf('the message', message, set.messageBytes)
  const { n, k, a, layers } = set
  const { b } = set.profiles[profile]
  const h = new Hasher(set)
  const { P, prf } = expand(h, seed, b)
  const secrets: Uint8Array[] = [seed, prf]
  const topLayer = layers.length - 1
  const topHeight = layers[topLayer]!
  try {
    let top: TopTree
    if (options.topTree === undefined) {
      const levels = buildTree(h, seed, topLayer, 0, b)
      const surrogates = new Uint8Array((topHeight - b) * n)
      if (b < topHeight) {
        h.address(topLayer, 0, SURROGATE)
        h.secrets(seed, topHeight - b, surrogates)
      }
      const root = levels[b]!.slice()
      for (let j = 0; j < topHeight - b; j++) {
        h.address(topLayer, 0, TREE, 0, b + j + 1, 0)
        h.payload(root)
        h.payload(surrogates.subarray(j * n, (j + 1) * n), n)
        h.th(2 * n, root, 0)
      }
      top = { set, b, P, root, levels, surrogates }
    } else {
      const kept = TOP_TREES.get(options.topTree)
      let diff = kept && kept.set === set && kept.b === b ? 0 : 1
      if (kept && diff === 0) for (let i = 0; i < n; i++) diff |= kept.P[i]! ^ P[i]!
      if (!kept || diff !== 0) throw new RangeError('leanSPHINCS: not a top tree of this key. A top tree is the handle leanSphincsKeygen returned for the same seed, set and profile, in this session.')
      top = kept
    }
    const frame = frameOf(set)
    const sig = new Uint8Array(set.signatureBytes)
    let p = 0

    // The randomizer: from keccak256(prf ‖ P ‖ frame ‖ m), the first R on (mod 2^(8n)) whose index lands in the kept leaves.
    const base = new Uint8Array(n + 32 + frame.length + m.length)
    secrets.push(base)
    base.set(prf, 0)
    base.set(P, 32)
    base.set(frame, 32 + n)
    base.set(m, 32 + n + frame.length)
    const R = new Uint8Array(n)
    h.keccak(base, 32 + n + frame.length + m.length, R, 0, n)
    let found: { index: number; indices: number[] } | undefined
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const d = digest(h, frame, R, P, top.root, m)
      if (position(set, d.index, topLayer)[1] < 2 ** b) {
        found = d
        break
      }
      for (let i = n - 1; i >= 0; i--) {
        R[i] = (R[i]! + 1) & 255
        if (R[i] !== 0) break
      }
    }
    if (!found) throw new Error('leanSPHINCS: no randomizer found.')
    const { index, indices } = found
    sig.set(R, p)
    p += n

    // FORS: one revealed secret and its authentication path per tree.
    const [forsTree, forsLeaf] = position(set, index, 0)
    const roots = new Uint8Array(k * n)
    const sk = new Uint8Array(2 ** a * n)
    secrets.push(sk)
    for (let c = 0; c < k; c++) {
      const s = indices[c]!
      h.address(0, forsTree, FORS_PRF, forsLeaf, 0, c * 2 ** a)
      h.secrets(seed, 2 ** a, sk)
      const leaves = new Uint8Array(2 ** a * n)
      for (let j = 0; j < 2 ** a; j++) {
        h.address(0, forsTree, FORS_TREE, forsLeaf, 0, c * 2 ** a + j)
        h.payload(sk.subarray(j * n, j * n + n))
        h.th(n, leaves, j * n)
      }
      const levels = merkle(h, a, leaves, (z, i) => h.address(0, forsTree, FORS_TREE, forsLeaf, z, c * 2 ** (a - z) + i))
      sig.set(sk.subarray(s * n, s * n + n), p)
      p += n
      for (let z = 0; z < a; z++) {
        const sibling = Math.floor(s / 2 ** z) ^ 1
        sig.set(levels[z]!.subarray(sibling * n, sibling * n + n), p)
        p += n
      }
      roots.set(levels[a]!, c * n)
    }
    let M = new Uint8Array(n)
    h.address(0, forsTree, FORS_ROOTS, forsLeaf)
    h.payload(roots)
    h.th(k * n, M, 0)

    // Hypertree: each layer's one-time key signs the root below it.
    const x = new Uint8Array(set.v)
    const counter = new Uint8Array(4)
    const starts = new Uint8Array(set.v * n)
    secrets.push(starts)
    for (let layer = 0; layer <= topLayer; layer++) {
      const [tree, leaf] = position(set, index, layer)
      let c = 0
      for (;;) {
        counter[0] = c >>> 24; counter[1] = (c >>> 16) & 255; counter[2] = (c >>> 8) & 255; counter[3] = c & 255
        if (digits(h, layer, tree, leaf, M, counter, x)) break
        if (++c >= ATTEMPTS) throw new Error('leanSPHINCS: no WOTS+C counter found.')
      }
      sig.set(counter, p)
      p += 4
      h.address(layer, tree, WOTS_PRF, leaf)
      h.secrets(seed, set.v, starts)
      const value = new Uint8Array(n)
      for (let i = 0; i < set.v; i++) {
        value.set(starts.subarray(i * n, i * n + n))
        chain(h, layer, tree, leaf, i, value, 0, x[i]!)
        sig.set(value, p)
        p += n
      }
      value.fill(0)
      if (layer < topLayer) {
        const height = layers[layer]!
        const levels = buildTree(h, seed, layer, tree, height)
        for (let z = 0; z < height; z++) {
          const sibling = Math.floor(leaf / 2 ** z) ^ 1
          sig.set(levels[z]!.subarray(sibling * n, sibling * n + n), p)
          p += n
        }
        M = levels[height]!.slice()
      } else {
        for (let z = 0; z < top.b; z++) {
          const sibling = Math.floor(leaf / 2 ** z) ^ 1
          sig.set(top.levels[z]!.subarray(sibling * n, sibling * n + n), p)
          p += n
        }
        sig.set(top.surrogates, p)
        p += top.surrogates.length
      }
    }
    if (p !== set.signatureBytes) throw new Error('leanSPHINCS: internal error: signature length.')
    return sig
  } finally {
    for (const s of secrets) s.fill(0)
    h.wipe()
  }
}

/**
 * True when `signature` is a leanSPHINCS signature of `message` under `publicKey`, in the pinned set
 * or the set `setId`. Never throws: a malformed input is `false`. It verifies its own copies of the
 * three arrays, read from their storage: a `length`, a `subarray` or a `buffer` put on an object
 * changes nothing. `stats.permutations` reports the Keccak-f count (0 for input that is not bytes of
 * the right length). All inputs are public. Either profile verifies: the profile is in the key.
 */
export function leanSphincsVerify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array, stats?: { permutations: number }, setId?: string): boolean {
  let permutations = 0
  let ok = false
  try {
    const set = leanSphincsSet(setId)
    const key = plainBytes(publicKey)
    const signed = plainBytes(message)
    const proof = plainBytes(signature)
    if (key && signed && proof && key.length === set.publicKeyBytes && signed.length === set.messageBytes && proof.length === set.signatureBytes) {
      const h = new Hasher(set)
      try {
        ok = verify(h, key, signed, proof)
      } finally {
        permutations = h.permutations
      }
    }
  } catch {
    ok = false
  }
  if (stats) {
    try {
      stats.permutations = permutations
    } catch {
      // A caller's read-only object: the count is lost, the answer is not.
    }
  }
  return ok
}

function verify(h: Hasher, publicKey: Uint8Array, m: Uint8Array, sig: Uint8Array): boolean {
  const set = h.set
  const { n, k, a, v, w, layers } = set
  const P = publicKey.subarray(0, n)
  const root = publicKey.subarray(n)
  h.setP(P)
  const frame = frameOf(set)
  const { index, indices } = digest(h, frame, sig.subarray(0, n), P, root, m)
  let p = n
  const node = new Uint8Array(n)
  /** The parent of `node` and the sibling at sig[p]: the node goes right when `bit` is 1. */
  const climbOne = (bit: number): void => {
    if (bit) {
      h.payload(sig.subarray(p, p + n))
      h.payload(node, n)
    } else {
      h.payload(node)
      h.payload(sig.subarray(p, p + n), n)
    }
    h.th(2 * n, node, 0)
    p += n
  }

  const [forsTree, forsLeaf] = position(set, index, 0)
  const roots = new Uint8Array(k * n)
  for (let c = 0; c < k; c++) {
    const s = indices[c]!
    h.address(0, forsTree, FORS_TREE, forsLeaf, 0, c * 2 ** a + s)
    h.payload(sig.subarray(p, p + n))
    h.th(n, node, 0)
    p += n
    for (let z = 0; z < a; z++) {
      h.address(0, forsTree, FORS_TREE, forsLeaf, z + 1, c * 2 ** (a - z - 1) + Math.floor(s / 2 ** (z + 1)))
      climbOne(Math.floor(s / 2 ** z) % 2)
    }
    roots.set(node, c * n)
  }
  let M = new Uint8Array(n)
  h.address(0, forsTree, FORS_ROOTS, forsLeaf)
  h.payload(roots)
  h.th(k * n, M, 0)

  const x = new Uint8Array(v)
  const ends = new Uint8Array(v * n)
  const value = new Uint8Array(n)
  for (let layer = 0; layer < layers.length; layer++) {
    const [tree, leaf] = position(set, index, layer)
    const counter = sig.slice(p, p + 4)
    p += 4
    if (!digits(h, layer, tree, leaf, M, counter, x)) return false
    for (let i = 0; i < v; i++) {
      value.set(sig.subarray(p, p + n))
      p += n
      chain(h, layer, tree, leaf, i, value, x[i]!, w - 1)
      ends.set(value, i * n)
    }
    h.address(layer, tree, WOTS_PK, leaf)
    h.payload(ends)
    h.th(v * n, node, 0)
    for (let z = 0; z < layers[layer]!; z++) {
      h.address(layer, tree, TREE, 0, z + 1, Math.floor(leaf / 2 ** (z + 1)))
      climbOne(Math.floor(leaf / 2 ** z) % 2)
    }
    M = node.slice()
  }
  let diff = 0
  for (let i = 0; i < n; i++) diff |= M[i]! ^ root[i]!
  return diff === 0
}
