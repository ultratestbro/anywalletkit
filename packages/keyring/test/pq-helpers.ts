// Shared by the post-quantum tests: the pinned vectors of @anywalletkit/conformance, the TypeScript
// provider of @anywalletkit/pq-hash, and providers that watch what the keyring does with them.
import { derivationVectors } from '@anywalletkit/conformance'
import { leanSphincsKeyringProvider } from '@anywalletkit/pq-hash'
import { Keyring, type ChainKey, type KeyringChain, type KeyringPqProvider, type PqKeyMeta } from '../src/index.js'
import { CHAINS, MemorySecrets, MemoryStorage } from './helpers.js'

export const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
export const bytes = (h: string): Uint8Array => Uint8Array.from((h.match(/../g) ?? []).map((b) => parseInt(b, 16)))
export const zero = (b: Uint8Array): boolean => b.every((x) => x === 0)

export const PQ = derivationVectors.pq
export const FAMILIES = Object.keys(PQ.vectors) as ChainKey[]
/** The pinned key of account `index` in `family`, for the abandon seed without a passphrase. */
export const vector = (family: ChainKey, index: number) => PQ.vectors[family]['bip39-abandon-12']!.accounts[index]!
/** The record the keyring stores for that key. */
export const record = (family: ChainKey, index: number): PqKeyMeta => ({
  algorithm: 'lean-sphincs',
  version: PQ.version,
  profile: PQ.profile,
  derivation: 'HBKD/v1',
  keyType: PQ.keyTypes[family],
  account: index,
  publicKey: vector(family, index).publicKey,
})

/**
 * The TypeScript provider. That this line compiles is the check that it has the shape the keyring
 * defines: the keyring does not import @anywalletkit/pq-hash, and pq-hash does not import the keyring.
 */
export const real = (): KeyringPqProvider => leanSphincsKeyringProvider()

/** A provider, with a count of every call and every array of secret bytes the keyring handed it. */
export interface Watched {
  provider: KeyringPqProvider
  calls: { keyType: number; publicKey: number; signer: number }
  /** The keyring's own arrays, not copies: what they hold after a call is what the keyring left in them. */
  handed: Uint8Array[]
  /** What each of those arrays held when it was handed over, as hex. */
  seen: string[]
  /** The family of every signer that was asked for, and the expected public key it was asked with, as hex. */
  asked: Array<{ family: ChainKey; expected: string }>
  total: () => number
}

export function watched(inner: KeyringPqProvider = real()): Watched {
  const calls = { keyType: 0, publicKey: 0, signer: 0 }
  const handed: Uint8Array[] = []
  const seen: string[] = []
  const asked: Watched['asked'] = []
  const provider: KeyringPqProvider = {
    algorithm: inner.algorithm,
    version: inner.version,
    profile: inner.profile,
    limit: inner.limit,
    publicKeyBytes: inner.publicKeyBytes,
    derivation: inner.derivation,
    keyType(family) {
      calls.keyType++
      return inner.keyType(family)
    },
    async publicKey(secretSeed) {
      calls.publicKey++
      handed.push(secretSeed)
      seen.push(hex(secretSeed))
      return inner.publicKey(secretSeed)
    },
    async signer(key) {
      calls.signer++
      handed.push(key.secretSeed)
      seen.push(hex(key.secretSeed))
      asked.push({ family: key.family, expected: hex(key.expectedPublicKey) })
      return inner.signer(key)
    },
  }
  return { provider, calls, handed, seen, asked, total: () => calls.keyType + calls.publicKey + calls.signer }
}

const PINNED = new Map<string, string>(FAMILIES.flatMap((family) => PQ.vectors[family]['bip39-abandon-12']!.accounts.map((a): [string, string] => [a.secretSeed, a.publicKey])))

/**
 * The TypeScript provider, except that the public key of a pinned secret seed is looked up, not
 * generated (a key generation takes about half a second). For tests that are not about key
 * generation. Signers are the real ones.
 */
export function pinned(): KeyringPqProvider {
  const inner = real()
  return {
    algorithm: inner.algorithm,
    version: inner.version,
    profile: inner.profile,
    limit: inner.limit,
    publicKeyBytes: inner.publicKeyBytes,
    derivation: inner.derivation,
    keyType: (family) => inner.keyType(family),
    publicKey: async (secretSeed) => {
      const known = PINNED.get(hex(secretSeed))
      return known ? bytes(known) : inner.publicKey(secretSeed)
    },
    signer: (key) => inner.signer(key),
  }
}

export const evmOnly: Partial<Record<ChainKey, KeyringChain>> = { evm: CHAINS.evm }

/** A new keyring with a post-quantum provider (none when `pq` is `null`), and a way to open its storage again. */
export async function freshPq(pq: KeyringPqProvider | null = real(), chains: Partial<Record<ChainKey, KeyringChain>> = evmOnly) {
  const storage = new MemoryStorage()
  const secrets = new MemorySecrets()
  const open = (provider: KeyringPqProvider | null = pq) => Keyring.load({ storage, secrets, chains, ...(provider ? { pq: provider } : {}) })
  return { keyring: await open(), storage, secrets, open }
}
