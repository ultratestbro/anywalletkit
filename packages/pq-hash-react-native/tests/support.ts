// Shared by the tests of this package: the reference vectors, a log every stand-in for the native
// module keeps, and the TypeScript stand-in itself. tests/host/module.ts is the other one: the C core.
import { readFileSync } from 'node:fs'
import { pqSignCounter, type PqSignCounter } from '@anywalletkit/core'
import { LEAN_SPHINCS_VERSION, keccak256, leanSphincsHashMessage, leanSphincsKeygen, leanSphincsSign, type LeanSphincsTopTree } from '@anywalletkit/pq-hash'
import type { NativePqHash } from '../src/index.js'
import { TOP_TREE_BYTES } from '../src/signer.js'

export { TOP_TREE_BYTES }

export const bytes = (hex: string): Uint8Array => Uint8Array.from((hex.replace(/^0x/, '').match(/../g) ?? []).map((b) => parseInt(b, 16)))
export const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
export const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}
export const zero = (b: Uint8Array): boolean => b.every((x) => x === 0)

/** The known answers of the Lean specification (ethereum/lean-sphincs at e03316d), as `@anywalletkit/pq-hash` pins them. */
export const reference = JSON.parse(readFileSync(new URL('../../pq-hash/vectors/lean-sphincs.json', import.meta.url), 'utf8')) as {
  scheme: string
  keygen: Array<{ name: string; seed: string; publicKey: string }>
  sign: Array<{ name: string; seed: string; message: string; signature: string }>
  parts: { P: string; prf: string; firstWotsSecretTopLeaf0: string }
}

/** Signatures of 32-byte hashes as the signers make them (the hash and four zero bytes), from the upstream reference. */
export const hashSigner = JSON.parse(readFileSync(new URL('../../pq-hash/vectors/lean-sphincs-hash-signer.json', import.meta.url), 'utf8')) as {
  scheme: string
  signatures: Array<{ name: string; seed: string; publicKey: string; hash: string; message: string; signature: string }>
}

/** The scheme message the signers sign for a 32-byte hash. */
export const framed = (hash: Uint8Array): Uint8Array => leanSphincsHashMessage(hash)

/** A counter in memory, for a test: every key starts at 0, not known. */
export const memoryCounter = (): PqSignCounter => pqSignCounter()

/** What a stand-in for the native module saw, and what it gave back. */
export interface NativeLog {
  version: number
  keygen: number
  sign: Array<{ message: Uint8Array; topTree: Uint8Array; checked: boolean }>
  /** Every array a secret seed arrived in, as the signer handed it over: not a copy. */
  seeds: Uint8Array[]
  /** Every array `sign` returned, as it was returned: not a copy. */
  returned: Uint8Array[]
  /** Calls of any kind: 0 means the module was never reached. */
  calls: number
}

export const newLog = (): NativeLog => ({ version: 0, keygen: 0, sign: [], seeds: [], returned: [], calls: 0 })

/** A native module for a test, with its log. */
export interface NativeUnderTest {
  native: NativePqHash
  log: NativeLog
}

/** A seed source that remembers every array it handed over. */
export function seedSource(seed: Uint8Array): { handed: Uint8Array[]; secretSeed: () => Uint8Array } {
  const handed: Uint8Array[] = []
  return {
    handed,
    secretSeed: () => {
      const copy = Uint8Array.from(seed)
      handed.push(copy)
      return copy
    },
  }
}

// -- The TypeScript stand-in ---------------------------------------------------------------------
// @anywalletkit/pq-hash computes what the C core would. Keys and signatures are computed once.

const KEYS = new Map<string, { publicKey: Uint8Array; topTree: LeanSphincsTopTree }>()
export const keyOf = (seed: Uint8Array): { publicKey: Uint8Array; topTree: LeanSphincsTopTree } => {
  const id = hex(seed)
  if (!KEYS.has(id)) KEYS.set(id, leanSphincsKeygen(Uint8Array.from(seed)))
  return KEYS.get(id)!
}
const SIGNATURES = new Map<string, Uint8Array>()
export const signatureOf = (seed: Uint8Array, message: Uint8Array): Uint8Array => {
  const id = `${hex(seed)}/${hex(message)}`
  if (!SIGNATURES.has(id)) SIGNATURES.set(id, leanSphincsSign(Uint8Array.from(seed), message, { topTree: keyOf(seed).topTree }))
  return Uint8Array.from(SIGNATURES.get(id)!)
}

/**
 * What the stand-in returns as the top tree of a public key. `@anywalletkit/pq-hash` keeps its own
 * top tree behind a handle with no data in it, so these are not the nodes: 36,846 bytes that
 * depend on the public key and on nothing else, which is all the signer may assume about them.
 */
export const standInTopTree = (publicKey: Uint8Array): Uint8Array => {
  const out = new Uint8Array(TOP_TREE_BYTES)
  for (let at = 0, block = 0; at < out.length; at += 32, block++) out.set(keccak256('stand-in top tree', publicKey, Uint8Array.of(block >> 8, block & 255)).subarray(0, Math.min(32, out.length - at)), at)
  return out
}

/**
 * In-memory stand-in for the Expo module. Like the bridge it reads its arguments when it is
 * called and answers with a new array every time; it keeps a log, and waits a moment in `sign` so
 * that two signatures at once would show.
 */
export function standInNative(over: Partial<NativePqHash> = {}): NativeUnderTest & { overlapped: () => boolean } {
  const log = newLog()
  let running = 0
  let overlapped = false
  const native: NativePqHash = {
    async version() {
      log.version++
      log.calls++
      return LEAN_SPHINCS_VERSION
    },
    async keygen(secretSeed) {
      log.keygen++
      log.calls++
      log.seeds.push(secretSeed)
      const { publicKey } = keyOf(secretSeed)
      return concat(publicKey, standInTopTree(publicKey))
    },
    async sign(secretSeed, message, topTree, checked) {
      log.calls++
      log.seeds.push(secretSeed)
      const seed = Uint8Array.from(secretSeed)
      const digest = Uint8Array.from(message)
      log.sign.push({ message: digest, topTree: Uint8Array.from(topTree), checked })
      if (running++ > 0) overlapped = true
      await new Promise((done) => setTimeout(done, 5))
      running--
      const signature = signatureOf(seed, digest)
      log.returned.push(signature)
      return signature
    },
    ...over,
  }
  return { native, log, overlapped: () => overlapped }
}
