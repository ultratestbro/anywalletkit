/**
 * Post-quantum keys in the keyring (RFC 0001, Step 1): one leanSPHINCS key per account and chain
 * family, from the BIP-39 seed the account already has. Experimental; the signers a provider makes
 * act only for testnets.
 *
 * The keyring holds no signature scheme. The app hands it a {@link KeyringPqProvider}, which
 * generates keys and makes signers. What the keyring does itself is the step before that: it
 * derives the 32-byte secret of one key from the seed, as ERC-8499 does ({@link pqSecretSeed}).
 * So a provider is handed the secret of one testnet key and never the mnemonic or the BIP-39 seed,
 * which control every other key of the wallet.
 *
 * What is stored ({@link PqKeyMeta}) is public and can be changed without the seed. It is never
 * the source of a signer, a binding or an address: those are computed from the seed in the call
 * that needs them, and the stored key is only compared.
 */
import { expand, extract } from '@noble/hashes/hkdf.js'
import { sha512 } from '@noble/hashes/sha2.js'
import type { PqAlgorithm, PqSignCounter, PqSigner } from '@anywalletkit/core'
import { CHAIN_KEYS, type ChainKey } from './chains.js'
import { KeyringError } from './errors.js'

/** The one derivation the keyring runs for a post-quantum key: ERC-8499's version, which is also its HKDF salt. */
export const PQ_DERIVATION = 'HBKD/v1'
/** The one scheme whose keys the keyring stores. */
const PQ_ALGORITHM: PqAlgorithm = 'lean-sphincs'
/** A key's secret (leanSPHINCS's `SK.seed`) is 32 bytes. */
const PQ_SECRET_BYTES = 32
/** A pinned version: printable ASCII without a space, as `lean-sphincs/e03316d`. */
const VERSION = /^[\x21-\x7e]{1,64}$/
/** A profile: lowercase letters, as `standard`. */
const PROFILE = /^[a-z]{1,32}$/
/** A stored public key: lowercase hex, 32 to 64 bytes (36 in `lean-sphincs/e03316d`, 32 in the old set). */
const PUBLIC_KEY_HEX = /^(?:[0-9a-f]{2}){32,64}$/

/**
 * True for an ERC-8499 key type the keyring derives a 32-byte secret under: 1 to 255 printable
 * ASCII characters without a space, starting with the name of its definer and `/`. The key types
 * without a definer are the ERC's own (SLH-DSA), whose seeds are longer: the keyring derives none.
 */
function isKeyType(value: unknown): value is string {
  return typeof value === 'string' && /^[\x21-\x7e]{1,255}$/.test(value) && !value.startsWith('/') && value.includes('/')
}

/**
 * The public record of one post-quantum key: what the keyring stores so that it can list a key
 * while it is locked. Whoever can write the keyring's storage can change it without the seed, so
 * nothing is built from it: use it to show that a key exists, never to derive an address, to fill
 * a commitment or to check a signature.
 */
export interface PqKeyMeta {
  /** The signature scheme: `lean-sphincs`. */
  algorithm: PqAlgorithm
  /** The pinned parameter set the key was generated under, e.g. `lean-sphincs/e03316d`. */
  version: string
  /**
   * The key's profile, e.g. `standard`: part of the key and of its key type. Absent only on a
   * record of the old parameter set (`lean-sphincs/v0+c4474ed`), whose keys no provider makes.
   */
  profile?: string
  /** How the key's secret comes from the BIP-39 seed: ERC-8499's version. */
  derivation: 'HBKD/v1'
  /** The ERC-8499 key type the key was derived under. It names the set, the profile and the chain family, and says `testnet` until a proposal defines the final one. */
  keyType: string
  /** The ERC-8499 account of the key: the account's BIP-44 index. */
  account: number
  /** The public key: lowercase hex, of the provider's size (36 bytes in `lean-sphincs/e03316d`). */
  publicKey: string
}

/**
 * What the keyring stores of one key's signing count (see `PqSignCounter` in
 * `@anywalletkit/core`), under the key's id (`<version>:<public key in hex>`). Public data.
 */
export interface PqCountRecord {
  /** The source whose seed the key comes from: its counts go when the source goes, and not before. */
  sourceId: string
  /** Signing requests counted on this device. */
  count: number
  /** False when the key may have signed where this keyring did not count (an imported phrase). */
  known: boolean
}

/**
 * What the keyring needs from a post-quantum implementation. The app passes one to `Keyring.load`
 * as `pq`: `leanSphincsKeyringProvider()` of `@anywalletkit/pq-hash` (TypeScript: Node, a browser
 * extension), or `nativeLeanSphincsKeyringProvider()` of `@anywalletkit/pq-hash-react-native`
 * (native code, on a phone).
 *
 * A provider is handed the 32-byte secret of one key, derived by the keyring. The array stays the
 * keyring's and is zeroized when the call settles: a provider copies what it keeps, and zeroizes
 * its copy when its signer is disposed.
 */
export interface KeyringPqProvider {
  /** The signature scheme. The keyring stores keys of `lean-sphincs` and refuses a provider of another. */
  readonly algorithm: PqAlgorithm
  /** The pinned parameter set, e.g. `lean-sphincs/e03316d`. Stored with every key. */
  readonly version: string
  /** The profile of the keys it makes, e.g. `standard`. Stored with every key. */
  readonly profile: string
  /** Signing requests a key of this profile allows (340,000 for a standard key of `lean-sphincs/e03316d`). */
  readonly limit: number
  /** The size of a public key: 36 bytes in `lean-sphincs/e03316d`. */
  readonly publicKeyBytes: number
  /** How a key's secret comes from the BIP-39 seed. The keyring derives `HBKD/v1` (ERC-8499) and refuses a provider that names another. */
  readonly derivation: string
  /** The ERC-8499 key type of the key of one chain family. Each family has its own, so each has its own key. */
  keyType(family: ChainKey): string
  /** Key generation: the public key of a 32-byte secret seed. */
  publicKey(secretSeed: Uint8Array): Promise<Uint8Array>
  /**
   * A signer for the key of `secretSeed`, as the key of `family`. `expectedPublicKey` is the key
   * the keyring has stored. The provider computes the public key from `secretSeed` and must throw
   * when it is not `expectedPublicKey`: it never makes a signer for a key it was only told about.
   * The signer counts every request with `counter`, which keeps the count in the keyring's state.
   */
  signer(key: { secretSeed: Uint8Array; family: ChainKey; expectedPublicKey: Uint8Array; counter: PqSignCounter }): Promise<PqSigner>
}

/**
 * A post-quantum signer of one account in one chain family, live until `dispose()`, which
 * zeroizes the key material behind it.
 */
export interface PqSignerHandle {
  /** The live signer. It signs for testnets of its chain family only. Do not use it after `dispose()`. */
  signer: PqSigner
  /** The key's public record. It was checked against the seed when this handle was made. */
  key: PqKeyMeta
  /** Zeroize the key material behind the signer. Idempotent. */
  dispose(): void
}

/**
 * One legacy address and the post-quantum key that takes it over: an entry of a commitment
 * (`commitBindings` of `@anywalletkit/pq-hash` takes these as they are). Both the address and the
 * public key were computed from the seed in the call that returned the binding.
 */
export interface KeyringPqBinding {
  /** CAIP-2 id of the chain the legacy address is on. */
  chain: string
  /** The account's legacy address in that chain family. */
  address: string
  /** The pinned parameter set of the key, e.g. `lean-sphincs/e03316d`. */
  version: string
  /** The post-quantum public key: 36 bytes in `lean-sphincs/e03316d`. */
  publicKey: Uint8Array
}

/** True when `a` and `b` hold the same bytes. */
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!
  return diff === 0
}

/**
 * A copy of a public key a provider or a signer returned, of the provider's size.
 *
 * @throws {@link KeyringError} `unsupported` for anything that is not `size` bytes in a `Uint8Array`.
 */
export function pqPublicKeyBytes(value: unknown, size: number): Uint8Array {
  if (!(value instanceof Uint8Array) || value.length !== size) {
    throw new KeyringError(`The post-quantum provider returned something that is not a ${size}-byte public key; nothing was stored or signed. Use matching versions of the keyring and the provider.`, 'unsupported')
  }
  return new Uint8Array(value)
}

/**
 * The provider the app passed, checked: it is there, it is complete, and it is one the keyring
 * can work with.
 *
 * @throws {@link KeyringError} `unsupported` without a provider, for a provider of another scheme
 * than leanSPHINCS, and for one that names another derivation than `HBKD/v1`.
 */
export function requirePqProvider(provider: KeyringPqProvider | undefined): KeyringPqProvider {
  if (provider === undefined || provider === null) {
    throw new KeyringError(
      'This keyring was loaded without a post-quantum provider. Pass `pq` to Keyring.load: leanSphincsKeyringProvider() from @anywalletkit/pq-hash, or nativeLeanSphincsKeyringProvider() from @anywalletkit/pq-hash-react-native on a phone.',
      'unsupported',
    )
  }
  if (typeof provider.keyType !== 'function' || typeof provider.publicKey !== 'function' || typeof provider.signer !== 'function') {
    throw new KeyringError('The post-quantum provider passed to Keyring.load is not complete: it needs keyType, publicKey and signer. Use matching versions of the keyring and the provider.', 'unsupported')
  }
  if (provider.algorithm !== PQ_ALGORITHM) {
    throw new KeyringError(`The keyring stores leanSPHINCS keys ('${PQ_ALGORITHM}'); the post-quantum provider is for '${String(provider.algorithm)}'.`, 'unsupported')
  }
  if (provider.derivation !== PQ_DERIVATION) {
    throw new KeyringError(`The keyring derives post-quantum keys as ${PQ_DERIVATION} (ERC-8499); the provider names '${String(provider.derivation)}'. Use matching versions of the keyring and the provider.`, 'unsupported')
  }
  const { limit, publicKeyBytes } = provider
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || typeof publicKeyBytes !== 'number' || !Number.isInteger(publicKeyBytes) || publicKeyBytes < 32 || publicKeyBytes > 64) {
    throw new KeyringError('The post-quantum provider states no signature limit or public key size the keyring can use. Use matching versions of the keyring and the provider.', 'unsupported')
  }
  return provider
}

/**
 * Everything of a key's record but the public key, for the key of `account` in `family`, as
 * `provider` states it. Each value is read once and checked, so what is stored is what a later
 * `Keyring.load` accepts.
 *
 * @throws {@link KeyringError} `unsupported` for a version or a key type that cannot be stored,
 * `invalid-input` for an account outside 0 … 2^32 − 1.
 */
export function pqKeyFacts(provider: KeyringPqProvider, family: ChainKey, account: number): Omit<PqKeyMeta, 'publicKey'> & { profile: string } {
  if (!Number.isInteger(account) || account < 0 || account > 0xffffffff) throw new KeyringError(`A post-quantum key is derived for an account index of 0 to 4294967295; got ${String(account)}.`)
  const version: unknown = provider.version
  const profile: unknown = provider.profile
  const keyType: unknown = provider.keyType(family)
  if (typeof version !== 'string' || !VERSION.test(version)) throw new KeyringError('The post-quantum provider states no usable version: it is 1 to 64 printable ASCII characters without a space.', 'unsupported')
  if (typeof profile !== 'string' || !PROFILE.test(profile)) throw new KeyringError('The post-quantum provider states no usable profile: it is 1 to 32 lowercase letters.', 'unsupported')
  if (!isKeyType(keyType)) throw new KeyringError(`The post-quantum provider states no usable key type for the ${family} family: it is 1 to 255 printable ASCII characters without a space, starting with the name of its definer and '/'.`, 'unsupported')
  return { algorithm: PQ_ALGORITHM, version, profile, derivation: PQ_DERIVATION, keyType, account }
}

/**
 * The 32-byte secret of one post-quantum key, from the 64-byte BIP-39 seed, as ERC-8499 ("Hash-Based
 * Key Derivation from BIP-39") derives a stateless key:
 *
 *   R      = HKDF-Extract(salt = "HBKD/v1", IKM = seed)                                SHA-512
 *   secret = HKDF-Expand(R, 0x01 ‖ be32(account) ‖ be16(32) ‖ len8(keyType) ‖ keyType, 32)
 *
 * The same bytes as `derivePqSecretSeed` of `@anywalletkit/pq-hash`; the conformance vectors hold
 * the two to each other. It lives here so that the seed stays in the keyring: a provider is handed
 * this secret, never the seed. The caller owns the result and zeroizes it; the root is wiped here.
 *
 * @throws {@link KeyringError} `invalid-input` for a seed that is not 64 bytes, an account outside
 * 0 … 2^32 − 1, and a key type that is not 1 to 255 printable ASCII characters with a definer.
 */
export function pqSecretSeed(seed: Uint8Array, account: number, keyType: string): Uint8Array {
  if (!(seed instanceof Uint8Array) || seed.length !== 64) throw new KeyringError('A BIP-39 seed is 64 bytes.')
  if (!Number.isInteger(account) || account < 0 || account > 0xffffffff) throw new KeyringError(`A post-quantum key is derived for an account index of 0 to 4294967295; got ${String(account)}.`)
  if (!isKeyType(keyType)) throw new KeyringError("A key type is 1 to 255 printable ASCII characters without a space, starting with the name of its definer and '/'.")
  const info = new Uint8Array(8 + keyType.length)
  const view = new DataView(info.buffer)
  info[0] = 0x01 // a stateless key
  view.setUint32(1, account, false)
  view.setUint16(5, PQ_SECRET_BYTES, false)
  info[7] = keyType.length
  for (let i = 0; i < keyType.length; i++) info[8 + i] = keyType.charCodeAt(i)
  const root = extract(sha512, seed, new TextEncoder().encode(PQ_DERIVATION))
  try {
    return expand(sha512, root, info, PQ_SECRET_BYTES)
  } finally {
    root.fill(0)
  }
}

const KEY_FIELDS = ['algorithm', 'version', 'derivation', 'keyType', 'account', 'publicKey'] as const

/** One stored record as a checked {@link PqKeyMeta}, or `undefined` for anything else. */
function readPqKey(raw: unknown, index: number): PqKeyMeta | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  // Every field of a record must be there. A field this build does not know (one a later build
  // added) is not read and not kept, and the record stays: going back to an older build must not
  // lose the key. Nothing is trusted in either case; every value below is only ever compared.
  if (!KEY_FIELDS.every((field) => Object.prototype.hasOwnProperty.call(record, field))) return undefined
  const { algorithm, version, derivation, keyType, account, publicKey } = record
  // Optional: a record of the old parameter set has none, and is kept so the keyring can say what it is.
  const profile: unknown = Object.prototype.hasOwnProperty.call(record, 'profile') ? record.profile : undefined
  if (algorithm !== PQ_ALGORITHM || derivation !== PQ_DERIVATION) return undefined
  if (typeof version !== 'string' || !VERSION.test(version)) return undefined
  if (profile !== undefined && (typeof profile !== 'string' || !PROFILE.test(profile))) return undefined
  if (!isKeyType(keyType)) return undefined
  // The ERC-8499 account of a key is its account's BIP-44 index: a record that names another is not this account's.
  if (account !== index) return undefined
  if (typeof publicKey !== 'string' || !PUBLIC_KEY_HEX.test(publicKey)) return undefined
  return { algorithm: PQ_ALGORITHM, version, ...(profile !== undefined ? { profile } : {}), derivation: PQ_DERIVATION, keyType, account: index, publicKey }
}

/**
 * The well-formed signing counts of a stored state; anything else is left out. A count that is
 * left out is a count that is not known: the key may have signed, and the signer says so.
 */
export function validPqCounts(raw: unknown): Record<string, PqCountRecord> | undefined {
  try {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
    const out: Record<string, PqCountRecord> = {}
    let found = false
    for (const key of Object.keys(raw)) {
      if (key.length > 512 || !/^[\x21-\x7e]+:(?:[0-9a-f]{2})+$/.test(key)) continue
      const entry: unknown = (raw as Record<string, unknown>)[key]
      if (entry === null || typeof entry !== 'object') continue
      const { sourceId, count, known } = entry as Record<string, unknown>
      if (typeof sourceId !== 'string' || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || typeof known !== 'boolean') continue
      out[key] = { sourceId, count, known }
      found = true
    }
    return found ? out : undefined
  } catch {
    return undefined
  }
}

/**
 * The well-formed post-quantum records of one stored account, or `undefined` when it has none.
 *
 * Stored metadata is untrusted and optional: a record of the wrong shape, for a chain family the
 * keyring does not have, with a bad or short public key, or on an account that has no seed index,
 * is left out as if it were not there. A field this build does not know is ignored and the record
 * is kept without it. Never throws: a broken record costs one key generation to make again, and
 * may not cost the user the wallet.
 */
export function validPqKeys(account: { index?: unknown; pq?: unknown }, seedAccount: boolean): Partial<Record<ChainKey, PqKeyMeta>> | undefined {
  try {
    const { index, pq } = account
    if (!seedAccount || typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > 0xffffffff) return undefined
    if (pq === null || typeof pq !== 'object' || Array.isArray(pq)) return undefined
    const out: Partial<Record<ChainKey, PqKeyMeta>> = {}
    let found = false
    for (const family of CHAIN_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(pq, family)) continue
      const key = readPqKey((pq as Record<string, unknown>)[family], index)
      if (!key) continue
      out[family] = key
      found = true
    }
    return found ? out : undefined
  } catch {
    return undefined
  }
}
