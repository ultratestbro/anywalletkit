import { SignerError, externalPqSigner, pqSignKeyId, type PqSignCounter, type PqSignOptions, type PqSigner } from '@anywalletkit/core'
import { HBKD_VERSION, PQ_CHAIN_FAMILIES, derivePqSecretSeed, leanSphincsKeyType, pqFamilyOf, type PqChainFamily } from './derive.js'
import { pqDigestChain, pqDigestDomain } from './digest.js'
import { assertPqTestnet } from './testnets.js'
import { plainBytes, toHex } from './keccak.js'
import { LEAN_SPHINCS_PINNED, LEAN_SPHINCS_PROFILES, LEAN_SPHINCS_VERSION, leanSphincsKeygen, leanSphincsSign, leanSphincsVerify, type LeanSphincsProfile, type LeanSphincsTopTree } from './lean-sphincs.js'

/** The bytes a signer of this package is handed: a 32-byte hash or digest. */
export const LEAN_SPHINCS_HASH_BYTES = 32

/**
 * The scheme message of a 32-byte hash in the pinned set: the hash followed by four zero bytes,
 * 36 bytes. EIP-8141's leanSPHINCS verifier extends a frame transaction's signature hash the same
 * way, so a signature of this package over a signature hash is the one the devnet verifies.
 *
 * @throws RangeError for anything that is not 32 bytes in a `Uint8Array`.
 */
export function leanSphincsHashMessage(hash: Uint8Array): Uint8Array {
  const bytes = plainBytes(hash)
  if (!bytes || bytes.length !== LEAN_SPHINCS_HASH_BYTES) throw new RangeError(`leanSPHINCS signs a 32-byte hash; got ${bytes ? `${bytes.length} bytes` : typeof hash}.`)
  const message = new Uint8Array(LEAN_SPHINCS_PINNED.messageBytes)
  message.set(bytes, 0)
  return message
}

/**
 * True when `signature` is a signature of the 32-byte `hash` under `publicKey`, as the signers of
 * this package make them and as EIP-8141's verifier checks them: the hash followed by four zero
 * bytes, in the pinned set. Never throws.
 */
export function leanSphincsVerifyHash(publicKey: Uint8Array, hash: Uint8Array, signature: Uint8Array): boolean {
  let message: Uint8Array
  try {
    message = leanSphincsHashMessage(hash)
  } catch {
    return false
  }
  return leanSphincsVerify(publicKey, message, signature)
}

function profileOrThrow(profile: unknown): LeanSphincsProfile {
  if (profile === undefined) return 'standard'
  if (!LEAN_SPHINCS_PROFILES.includes(profile as LeanSphincsProfile)) throw new SignerError(`A leanSPHINCS profile is 'standard' or 'automated'; got '${String(profile)}'.`)
  return profile as LeanSphincsProfile
}

function counterOrThrow(counter: unknown): PqSignCounter {
  if (counter === null || typeof counter !== 'object' || typeof (counter as PqSignCounter).reserve !== 'function') {
    throw new SignerError('A leanSPHINCS signer counts its signing requests: pass a counter (pqSignCounter of @anywalletkit/core) that keeps its counts in durable storage.')
  }
  return counter as PqSignCounter
}

/** The contexts leanSPHINCS signs in (the table in `@anywalletkit/core`'s `pq-signer.ts`), and the chain families each exists in. */
const CONTEXTS: ReadonlyMap<string, readonly PqChainFamily[]> = new Map([
  // Ethereum's own transactions: the EVM networks and nothing else.
  ['evm-frame', ['evm']],
  ['evm-userop', ['evm']],
  // A lean vault: the chains that get one (RFC 0001, section 7.2). The EVM networks have the standard account instead.
  ['vault', ['tron', 'solana', 'ton', 'near']],
  ['pq-message', PQ_CHAIN_FAMILIES],
])

/**
 * Contexts whose 32 bytes are not a chain's own transaction hash. For these the signer accepts
 * only a digest built by `pqDigest` for that same context, which binds the chain, the account and
 * a nonce.
 */
const DIGEST_CONTEXTS: readonly string[] = ['vault', 'pq-message']

function familyOrThrow(family: PqChainFamily): PqChainFamily {
  if (!PQ_CHAIN_FAMILIES.includes(family)) throw new SignerError(`A leanSPHINCS key belongs to one chain family (${PQ_CHAIN_FAMILIES.join(', ')}); got '${String(family)}'.`)
  return family
}

/**
 * The checks every leanSPHINCS signature passes before any secret is touched, any request is
 * counted or any backend is asked: a context this scheme signs in, 32 bytes, a digest of this
 * package where the context needs one, a chain of the key's own family, and a chain this package
 * may act for.
 *
 * In a digest context the chain is the one the digest names, so it cannot be misstated. In the
 * other contexts the 32 bytes are a chain's own transaction hash, which does not show its chain:
 * the caller states it in `options.chain`, and whoever builds the transaction passes its chain id.
 * There the family check and the lock rest on that statement: they stop a wallet's own mistakes,
 * not a caller that lies. Step 2 ends that: its EVM path takes the transaction and hashes it here.
 *
 * Returns copies of the message and the options. What was checked is what gets signed, whatever
 * the caller does with its own objects afterwards, and whatever it put on them before: the copy is
 * of the array's storage, and a digest is recognised by comparing that same storage.
 */
function checkRequest(message: Uint8Array, options: PqSignOptions, family: PqChainFamily): { message: Uint8Array; options: PqSignOptions } {
  const context: unknown = options?.context
  const stated: unknown = options?.chain
  if (typeof context !== 'string' || context === '') throw new SignerError('A post-quantum signature needs a context.')
  const families = CONTEXTS.get(context)
  if (!families) throw new SignerError(`leanSPHINCS signs in the contexts ${[...CONTEXTS.keys()].map((c) => `'${c}'`).join(', ')}; not in '${context}'.`)
  if (!families.includes(family)) throw new SignerError(`The '${context}' context exists in the chain families ${families.join(', ')}; this is the key of '${family}'.`)
  // The bytes that are signed: one copy of the array's own storage, made before any check reads it.
  // Not `Uint8Array.from`, which copies through an iterator the caller can replace.
  const bytes = plainBytes(message)
  if (!bytes || bytes.length !== 32) {
    throw new SignerError(`leanSPHINCS signs a 32-byte digest in a Uint8Array; got ${bytes ? `${bytes.length} bytes` : typeof message}.`)
  }
  if (stated !== undefined && typeof stated !== 'string') throw new SignerError('The chain of a signature is a CAIP-2 id.')
  const domain = pqDigestDomain(message)
  const named = pqDigestChain(message)
  let chain = stated
  if (DIGEST_CONTEXTS.includes(context)) {
    if (domain === undefined || named === undefined) {
      throw new SignerError(`A '${context}' signature needs a digest built by pqDigest: leanSPHINCS checks no context of its own.`)
    }
    if (domain !== context) throw new SignerError(`The digest was built by pqDigest for '${domain}', not for '${context}'.`)
    if (chain !== undefined && chain !== named) throw new SignerError(`The digest is for '${named}', not for '${chain}'.`)
    chain = named
  } else if (domain !== undefined) {
    throw new SignerError(`A digest built by pqDigest for '${domain}' is signed in the '${domain}' context, not in '${context}'.`)
  }
  assertPqTestnet(chain, `A leanSPHINCS '${context}' signature`)
  // One key per chain family: a key that signed for two would link the account's addresses across them.
  if (pqFamilyOf(chain) !== family) {
    throw new SignerError(`This is the leanSPHINCS key of the '${family}' family; '${chain}' belongs to ${pqFamilyOf(chain) ? `'${pqFamilyOf(chain)}'` : 'no family it knows'}. Each chain family has its own key.`)
  }
  return { message: bytes, options: Object.freeze({ context, chain }) }
}

/**
 * The chain family each public key was first used for, in this session. A key derived from the
 * BIP-39 seed belongs to its family by construction: the family is in the key type. A bare secret
 * seed and a key held elsewhere only come with the caller's word, so the word is held to: once a
 * public key has a family here, a signer for the same key in another family is refused. This
 * cannot see across sessions or devices; there the wallet that stores the key stores its family.
 */
const FAMILY_OF_KEY = new Map<string, PqChainFamily>()

function bindFamily(publicKey: Uint8Array, family: PqChainFamily): void {
  const id = toHex(publicKey)
  const bound = FAMILY_OF_KEY.get(id)
  if (bound !== undefined && bound !== family) {
    throw new SignerError(`This leanSPHINCS public key is already the key of the '${bound}' family in this session; it cannot also be the key of '${family}'. Each chain family has its own key.`)
  }
  FAMILY_OF_KEY.set(id, family)
}

/** Only the factories of this module can construct a signer: TypeScript's `private` is gone at run time. */
const INTERNAL = Symbol('LeanSphincsSigner')

/** The secret seed of every signer, outside the object: never an own property. */
const SECRETS = new WeakMap<LeanSphincsSigner, Uint8Array>()
/** The top tree of every signer, built from its own seed at construction: later signatures cost half. */
const TOP_TREES = new WeakMap<LeanSphincsSigner, LeanSphincsTopTree>()
/** The counter of every signer, outside the object. */
const COUNTERS = new WeakMap<LeanSphincsSigner, PqSignCounter>()
/** The public key of every signer, computed from its seed. Outside the object, so nothing can replace it. */
const PUBLIC_KEYS = new WeakMap<LeanSphincsSigner, Uint8Array>()

function seedOf(signer: LeanSphincsSigner): Uint8Array {
  const seed = SECRETS.get(signer)
  if (!seed) throw new SignerError('This signer has been disposed.')
  return seed
}

/** Options of {@link LeanSphincsSigner.fromSeed} and {@link LeanSphincsSigner.fromSecretSeed}. */
export interface LeanSphincsSignerOptions {
  /**
   * Counts every signing request before the signature is made, and refuses past its threshold.
   * Required. Use one counter, over durable storage, for every signer of the same key on a device.
   */
  counter: PqSignCounter
  /** `standard` (default; every user key) or `automated` (server signers). The profile is part of the key. */
  profile?: LeanSphincsProfile
  /**
   * The public key stored for this key, if there is one. It is compared with the key the seed
   * gives, before anything can be signed; a mismatch ends construction.
   */
  expectedPublicKey?: Uint8Array
}

/**
 * A leanSPHINCS key held locally: the key of one account in one chain family. The 32-byte secret
 * seed lives in one `Uint8Array` of the signer's own, zeroized by `dispose()`.
 *
 * The signer trusts nothing but the seed. Its public key and its top tree are computed from the
 * seed when it is built (one key generation of the pinned set, about 1.6 s on V8 for a standard
 * key), never taken from stored data: a public key from the keyring's metadata is only compared
 * with the computed one, and a mismatch ends construction. Every signature is then verified under
 * that key before it is returned, which stops a faulty computation from releasing a signature that
 * helps a forger.
 *
 * It signs only for chains of its own family, so the same public key never appears in two. It
 * counts every request with its counter before it signs, and refuses past the counter's threshold
 * (half of the profile's limit by default).
 *
 * A signature takes about 0.2 s on V8 once the signer is built. On Hermes it takes far longer:
 * phones sign through the native module and use this package to verify (RFC 0001, section 5.5).
 */
export class LeanSphincsSigner implements PqSigner {
  readonly kind = 'seed' as const
  readonly algorithm = 'lean-sphincs' as const
  readonly version = LEAN_SPHINCS_VERSION
  /** `standard` or `automated`: part of the key. */
  readonly profile: LeanSphincsProfile
  /** Signing requests the key's profile allows: 340,000 (standard) or 32,610,000 (automated) in the pinned set. */
  readonly limit: number
  /** The chain family the key belongs to. The signer signs for no chain of another. */
  readonly family: PqChainFamily
  /** How the key was derived from the BIP-39 seed: ERC-8499's version (`HBKD/v1`), or `none` for a bare secret seed. */
  readonly derivation: string
  /** The ERC-8499 key type the key was derived under; `null` for a bare secret seed. */
  readonly keyType: string | null
  /** The ERC-8499 account of the key; `null` for a bare secret seed. */
  readonly account: number | null
  /** `secretSeed` is the signer's own array from here on: the factories hand in a fresh one. */
  private constructor(token: symbol, secretSeed: Uint8Array, family: PqChainFamily, account: number | null, profile: LeanSphincsProfile, counter: PqSignCounter, expectedPublicKey?: Uint8Array) {
    if (token !== INTERNAL) throw new SignerError('Make a LeanSphincsSigner with LeanSphincsSigner.fromSeed or LeanSphincsSigner.fromSecretSeed.')
    this.family = family
    this.profile = profile
    this.limit = LEAN_SPHINCS_PINNED.profiles[profile].limit
    this.derivation = account === null ? 'none' : HBKD_VERSION
    this.keyType = account === null ? null : leanSphincsKeyType(family, profile)
    this.account = account
    let generated: ReturnType<typeof leanSphincsKeygen>
    try {
      generated = leanSphincsKeygen(secretSeed, { profile })
    } catch (error) {
      secretSeed.fill(0)
      throw error instanceof RangeError ? new SignerError(error.message) : error
    }
    const { publicKey, topTree } = generated
    if (expectedPublicKey !== undefined) {
      const expected = plainBytes(expectedPublicKey)
      let diff = expected && expected.length === publicKey.length ? 0 : 1
      if (expected && diff === 0) for (let i = 0; i < publicKey.length; i++) diff |= expected[i]! ^ publicKey[i]!
      if (diff !== 0) {
        secretSeed.fill(0)
        throw new SignerError('The stored leanSPHINCS public key is not the key of this seed: the stored data is wrong, or it is another seed, account or chain family. No signer was made; do not use the stored key or any address built from it.')
      }
    }
    try {
      bindFamily(publicKey, family)
    } catch (error) {
      secretSeed.fill(0)
      throw error
    }
    PUBLIC_KEYS.set(this, publicKey)
    TOP_TREES.set(this, topTree)
    COUNTERS.set(this, counter)
    SECRETS.set(this, secretSeed)
    // Nothing on the object can be replaced or shadowed afterwards.
    Object.freeze(this)
  }

  /** The public key, computed from the seed. Available without a call; each read is a copy. */
  get publicKey(): Uint8Array {
    const publicKey = PUBLIC_KEYS.get(this)
    if (!publicKey) throw new SignerError('Not a LeanSphincsSigner.')
    return new Uint8Array(publicKey)
  }

  /**
   * The key of `account` in `family` under the 64-byte BIP-39 seed, derived as ERC-8499 does (see
   * `derivePqSecretSeed`): a testnet key of the draft key type of that family and profile. Keeps no
   * copy of the seed.
   *
   * `options.expectedPublicKey` is the public key the keyring stored for this account and family,
   * if it has one. It is checked against the key the seed gives, before anything can be signed.
   *
   * @throws {@link SignerError} for a seed that is not 64 bytes, an account outside 0 … 2^32 − 1,
   * a family the SDK does not have, an unknown profile, no counter, and when `expectedPublicKey` is
   * not the key of this seed, account, family and profile.
   */
  static fromSeed(seed: Uint8Array, family: PqChainFamily, options: LeanSphincsSignerOptions & { account?: number }): LeanSphincsSigner {
    // Read once: what is checked is what the signer is made of.
    const { counter, profile, expectedPublicKey, account = 0 } = options ?? ({} as LeanSphincsSignerOptions)
    familyOrThrow(family)
    const own = counterOrThrow(counter)
    const chosen = profileOrThrow(profile)
    let secretSeed: Uint8Array
    try {
      secretSeed = derivePqSecretSeed(seed, 'lean-sphincs', account, family, chosen)
    } catch (error) {
      throw error instanceof RangeError ? new SignerError(error.message) : error
    }
    return new LeanSphincsSigner(INTERNAL, secretSeed, family, account, chosen, own, expectedPublicKey)
  }

  /**
   * A signer for a 32-byte secret seed, as the key of `family`. The signer keeps a copy of its
   * own: `secretSeed` stays the caller's, is not changed here, and is the caller's to zeroize.
   * Writing to it afterwards does nothing to the signer.
   *
   * Nothing in a bare seed says which family it is for: `family` is the caller's word. It is held
   * to within a session (the same key is refused for a second family), and no further. Keys for
   * real use come from {@link LeanSphincsSigner.fromSeed}, where the family is in the derivation.
   *
   * The profile is the caller's word too, and only `expectedPublicKey` checks it: the same seed
   * gives another public key under the other profile.
   *
   * @throws {@link SignerError} for a seed that is not 32 bytes in a `Uint8Array`, a family the
   * SDK does not have, an unknown profile, no counter, and a wrong `expectedPublicKey` (see
   * {@link LeanSphincsSigner.fromSeed}).
   */
  static fromSecretSeed(secretSeed: Uint8Array, family: PqChainFamily, options: LeanSphincsSignerOptions): LeanSphincsSigner {
    const { counter, profile, expectedPublicKey } = options ?? ({} as LeanSphincsSignerOptions)
    const own = plainBytes(secretSeed)
    if (!own || own.length !== 32) {
      own?.fill(0)
      throw new SignerError(`A leanSPHINCS secret seed is 32 bytes in a Uint8Array; got ${own ? `${own.length} bytes` : typeof secretSeed}.`)
    }
    let checked: { counter: PqSignCounter; profile: LeanSphincsProfile }
    try {
      familyOrThrow(family)
      checked = { counter: counterOrThrow(counter), profile: profileOrThrow(profile) }
    } catch (error) {
      own.fill(0)
      throw error
    }
    return new LeanSphincsSigner(INTERNAL, own, family, null, checked.profile, checked.counter, expectedPublicKey)
  }

  /** Public view only, for logs and serializers. */
  toJSON(): { kind: 'seed'; algorithm: 'lean-sphincs'; version: string; profile: LeanSphincsProfile; limit: number; family: PqChainFamily; derivation: string; keyType: string | null; account: number | null; publicKey: string } {
    return { kind: this.kind, algorithm: this.algorithm, version: this.version, profile: this.profile, limit: this.limit, family: this.family, derivation: this.derivation, keyType: this.keyType, account: this.account, publicKey: toHex(this.publicKey) }
  }

  async getPublicKey(): Promise<Uint8Array> {
    seedOf(this)
    return new Uint8Array(PUBLIC_KEYS.get(this)!)
  }

  /**
   * Sign a 32-byte `message` for a testnet of this key's chain family: the scheme signs it followed
   * by four zero bytes ({@link leanSphincsHashMessage}). `options.chain` is required unless the
   * message is a digest built by `pqDigest`, which names its chain.
   *
   * The request is counted and stored before the signature is made; a request the checks refuse is
   * not a signing request and is not counted.
   *
   * @throws {@link SignerError} after `dispose()`, without a context, in a context that does not
   * exist in this key's family, for a message that is not 32 bytes, in the 'vault' and
   * 'pq-message' contexts for bytes not built by `pqDigest`, for a chain that is missing, of
   * another family, or not a testnet (`PQ_TESTNET_ONLY`), and when the counter refuses
   * (`PqLimitError` past its threshold) or cannot store the count.
   */
  async sign(message: Uint8Array, options: PqSignOptions): Promise<Uint8Array> {
    seedOf(this)
    const request = checkRequest(message, options, this.family)
    // The checks read the caller's options, and a getter there may have run `dispose()`.
    seedOf(this)
    const publicKey = PUBLIC_KEYS.get(this)!
    await COUNTERS.get(this)!.reserve({ key: pqSignKeyId(this.version, publicKey), limit: this.limit, requests: 1 })
    // Read again after the count: the counter's storage is code outside this signer too.
    const seed = seedOf(this)
    const signed = leanSphincsHashMessage(request.message)
    const topTree = TOP_TREES.get(this)
    const signature = leanSphincsSign(seed, signed, { profile: this.profile, ...(topTree ? { topTree } : {}) })
    if (!leanSphincsVerify(publicKey, signed, signature)) {
      signature.fill(0)
      TOP_TREES.delete(this)
      throw new SignerError('leanSPHINCS produced a signature that does not verify; nothing was released.')
    }
    return signature
  }

  /** Zeroize the secret seed. Idempotent; signing afterwards throws. */
  dispose(): void {
    SECRETS.get(this)?.fill(0)
    SECRETS.delete(this)
    TOP_TREES.delete(this)
    COUNTERS.delete(this)
  }
}

/** Options for {@link externalLeanSphincsSigner}. */
export interface ExternalLeanSphincsSignerOptions {
  /** The public key of the pinned set: 36 bytes. */
  publicKey: Uint8Array
  /** The chain family the key belongs to. The backend is asked for no chain of another. */
  family: PqChainFamily
  /**
   * The key's profile, default `standard`. It sets the limit the counter holds the key to, and
   * nothing here can check it against the public key: name the profile the key was made with.
   */
  profile?: LeanSphincsProfile
  /**
   * Asks the backend, HSM or native module for a signature of the 32-byte message, which it signs
   * followed by four zero bytes ({@link leanSphincsHashMessage}).
   */
  sign: (message: Uint8Array, options: PqSignOptions) => Promise<Uint8Array>
  /** Counts every request before the backend is asked (see {@link LeanSphincsSignerOptions.counter}). */
  counter: PqSignCounter
  /**
   * Signatures of the key one request uses. Default 1, also for a backend that computes each
   * signature twice to catch faults: leanSPHINCS is deterministic, the second computation gives the
   * same bytes.
   */
  requestsPerSignature?: number
  dispose?: () => void
}

/**
 * A leanSPHINCS key held elsewhere: an HSM, a backend, or the React Native native module. Every
 * signature it returns is verified here, in TypeScript, before it is released, so two independent
 * implementations have to agree. Like the local signer it acts only for testnets of its own chain
 * family while the package is locked (`PQ_TESTNET_ONLY`), and the backend is asked only after
 * every check has passed, with copies of the message and the options.
 */
export function externalLeanSphincsSigner(options: ExternalLeanSphincsSignerOptions): PqSigner & { readonly family: PqChainFamily; readonly profile: LeanSphincsProfile } {
  // Every option is read once: what was checked is what the signer is made of.
  const { sign, dispose, counter, requestsPerSignature } = options
  const publicKey = plainBytes(options.publicKey)
  if (!publicKey || publicKey.length !== LEAN_SPHINCS_PINNED.publicKeyBytes) throw new SignerError(`A leanSPHINCS public key of the pinned set is ${LEAN_SPHINCS_PINNED.publicKeyBytes} bytes in a Uint8Array.`)
  const family = familyOrThrow(options.family)
  const profile = profileOrThrow(options.profile)
  counterOrThrow(counter)
  // The family of a key held elsewhere is the caller's word; it is held to within this session.
  bindFamily(publicKey, family)
  const inner = externalPqSigner({
    algorithm: 'lean-sphincs',
    version: LEAN_SPHINCS_VERSION,
    profile,
    limit: LEAN_SPHINCS_PINNED.profiles[profile].limit,
    publicKey,
    verify: leanSphincsVerifyHash,
    sign,
    counter,
    ...(requestsPerSignature !== undefined ? { requestsPerSignature } : {}),
    ...(dispose ? { dispose } : {}),
  })
  return Object.freeze({
    ...inner,
    family,
    profile,
    async sign(message: Uint8Array, signOptions: PqSignOptions) {
      // The backend is asked only for what passed the checks: copies, not the caller's objects.
      const request = checkRequest(message, signOptions, family)
      return inner.sign(request.message, request.options)
    },
  })
}

// The getters and methods every signer shares cannot be replaced either.
Object.freeze(LeanSphincsSigner.prototype)
Object.freeze(LeanSphincsSigner)
