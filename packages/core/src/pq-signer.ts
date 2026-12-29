/**
 * Post-quantum signers (RFC 0001). A separate interface from {@link Signer} on purpose: a chain
 * manager calls `requireCurve` on what it is handed, so a post-quantum key behind `Signer` would
 * reach code that expects an ECDSA or EdDSA signature. Nothing takes a `PqSigner` unless it was
 * written for one.
 *
 * Core holds the interface and the wrapper for keys kept elsewhere. The schemes themselves live in
 * `@anywalletkit/pq-hash`.
 *
 * | context                    | scheme         | message                                              |
 * |----------------------------|----------------|------------------------------------------------------|
 * | `evm-frame`                | `lean-sphincs` | EIP-8141 signature hash (32 bytes)                   |
 * | `evm-userop`               | `lean-sphincs` | the account's operation hash (32 bytes)              |
 * | `vault`                    | `lean-sphincs` | a vault digest built by `pq-hash` (32 bytes)         |
 * | `pq-message`               | `lean-sphincs` | a message digest built by `pq-hash` (32 bytes)       |
 * | `solana-recovery-register` | `slh-dsa-*`    | what the recovery-key program specifies              |
 * | `solana-recovery-sign`     | `slh-dsa-*`    | what the recovery-key program specifies              |
 *
 * A leanSPHINCS signer is handed 32 bytes and signs them followed by four zero bytes: the scheme's
 * message is 36 bytes, and EIP-8141's verifier extends the signature hash the same way.
 *
 * Every signer counts its signing requests with a {@link PqSignCounter} before it signs: a
 * leanSPHINCS key has a limit (see `pq-counter.ts`).
 */
import { SignerError } from './errors.js'
import { pqSignKeyId, type PqSignCounter } from './pq-counter.js'

/**
 * Signature schemes a {@link PqSigner} can carry. The first four are hash-based. `ml-dsa-*` and
 * `falcon-512` are lattice schemes: they exist because some chains verify them, and a signer for
 * one is built only with an explicit opt-in.
 */
export type PqAlgorithm =
  | 'lean-sphincs'
  | 'slh-dsa-sha2-128s'
  | 'slh-dsa-sha2-128f'
  | 'slh-dsa-shake-128s'
  | 'ml-dsa-44'
  | 'ml-dsa-65'
  | 'falcon-512'

/** What a scheme's security rests on: hash functions only, or a structured lattice problem. */
export type PqAssumption = 'hash' | 'lattice'

/** The assumption behind `algorithm`. Policies use it to refuse lattice signatures by default. */
export function pqAssumption(algorithm: PqAlgorithm): PqAssumption {
  return algorithm === 'ml-dsa-44' || algorithm === 'ml-dsa-65' || algorithm === 'falcon-512' ? 'lattice' : 'hash'
}

/** Per-call options for {@link PqSigner.sign}. */
export interface PqSignOptions {
  /** What is being signed (see the table in this module's summary). Required: there is no default. */
  context: string
  /**
   * CAIP-2 id of the chain the signature is for. A signer may require it: a 32-byte hash does not
   * say which network it belongs to, and a signer that is limited to some networks has to be told.
   */
  chain?: string
}

/**
 * Turns bytes into post-quantum signatures; the only object that may hold a post-quantum secret
 * key. Same rules as {@link Signer}: the secret is never an own property, `dispose()` zeroizes.
 */
export interface PqSigner {
  /** Where the key lives: derived from a seed, or outside the SDK. */
  readonly kind: 'seed' | 'external'
  /** The signature scheme. */
  readonly algorithm: PqAlgorithm
  /**
   * The pinned parameter set, e.g. `lean-sphincs/e03316d`. A changed specification is a new
   * version: keys and signatures of two versions are not interchangeable.
   */
  readonly version: string
  /**
   * The key's profile, where the scheme has one: leanSPHINCS keys are `standard` or `automated`.
   * The profile is part of the key: the same secret gives another public key under another profile.
   */
  readonly profile?: string
  /**
   * Signing requests one key may make under its key type (340,000 for a standard leanSPHINCS key
   * of the pinned set). Every signer counts them ({@link PqSignCounter}) and refuses well before.
   */
  readonly limit: number
  /** The public key (36 bytes for leanSPHINCS of the pinned set, 32 for SLH-DSA-128). */
  getPublicKey(): Promise<Uint8Array>
  /** Sign `message`. `lean-sphincs` signs exactly 32 bytes (see the module summary). */
  sign(message: Uint8Array, options: PqSignOptions): Promise<Uint8Array>
  /** Zeroize key material. Idempotent; the signer is unusable afterwards. */
  dispose(): void
}

/** Checks a signature. Supplied by the package that implements the scheme. */
export type PqVerify = (publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array) => boolean

/** Options for {@link externalPqSigner}. */
export interface ExternalPqSignerOptions {
  algorithm: PqAlgorithm
  version: string
  profile?: string
  /** Signing requests the key's type allows. */
  limit: number
  publicKey: Uint8Array
  /** The scheme's verifier. Every signature the backend returns is checked with it before release. */
  verify: PqVerify
  /** Asks the backend, HSM or device for a signature. Throw `UserRejectedError` when it declines. */
  sign: (message: Uint8Array, options: PqSignOptions) => Promise<Uint8Array>
  /**
   * Counts every request before the backend is asked, and refuses past its threshold. Share it
   * with every other signer of the same key on this device.
   */
  counter: PqSignCounter
  /**
   * Signatures of the key one request uses. Default 1. A backend that computes the same signature
   * twice to catch faults still uses 1: a deterministic scheme gives the same bytes again.
   */
  requestsPerSignature?: number
  /** Called once by the signer's `dispose()`. */
  dispose?: () => void
}

type TagGetter = (this: unknown) => string | undefined
let tagGetter: TagGetter | null | undefined

/**
 * The `%TypedArray%` tag of `value`: `'Uint8Array'` for a `Uint8Array`, `undefined` for anything
 * that is not a typed array. The getter is looked up on first use, not when the module loads: a
 * runtime without it refuses every byte array here, and importing the package still works.
 */
function tagOf(value: unknown): string | undefined {
  if (tagGetter === undefined) {
    const typedArray = Object.getPrototypeOf(Uint8Array.prototype) as object
    tagGetter = (Object.getOwnPropertyDescriptor(typedArray, Symbol.toStringTag)?.get as TagGetter | undefined) ?? null
  }
  return tagGetter ? tagGetter.call(value) : undefined
}

/**
 * A plain copy of a `Uint8Array`'s own bytes, or `undefined` for anything else. It reads the
 * array's storage: `Uint8Array.from` would copy through an iterator, and `instanceof`, `length`
 * and `subarray` are properties, all of which a caller or a backend can replace on its object.
 */
function plainBytes(value: unknown): Uint8Array | undefined {
  try {
    if (tagOf(value) !== 'Uint8Array') return undefined
    return new Uint8Array(value as Uint8Array)
  } catch {
    return undefined
  }
}

/**
 * Wrap a signing callback (HSM, MPC, backend) as a {@link PqSigner}. The signature that comes back
 * is verified against `publicKey` before it is returned: a backend that answers with another key's
 * signature, or with a faulty one, does not get through. The backend gets copies of the message and
 * the options, and nothing is released once `dispose()` has been called, even for a call in flight.
 *
 * The options are read once, here: changing the object afterwards changes nothing. What is
 * released is the signer's own copy of the bytes that were verified, not the backend's array.
 */
export function externalPqSigner(options: ExternalPqSignerOptions): PqSigner {
  const { algorithm, version, profile, limit, verify, sign, counter, dispose } = options
  const requests = options.requestsPerSignature ?? 1
  // A real copy: `slice()` of a Node Buffer is a view of the caller's memory.
  const publicKey = plainBytes(options.publicKey)
  if (!publicKey) throw new SignerError('A public key is a Uint8Array.')
  if (typeof verify !== 'function' || typeof sign !== 'function') throw new SignerError('An external signer needs a verifier and a signing callback.')
  if (!counter || typeof counter.reserve !== 'function') throw new SignerError('A post-quantum signer counts its signing requests: pass a counter (pqSignCounter).')
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1) throw new SignerError('A signature limit is a positive safe integer.')
  if (!Number.isSafeInteger(requests) || requests < 1 || requests > 16) throw new SignerError('requestsPerSignature is 1 to 16.')
  const keyId = pqSignKeyId(version, publicKey)
  let disposed = false
  const alive = (): void => {
    if (disposed) throw new SignerError('This signer has been disposed.')
  }
  return Object.freeze({
    kind: 'external' as const,
    algorithm,
    version,
    ...(profile !== undefined ? { profile } : {}),
    limit,
    async getPublicKey() {
      alive()
      return new Uint8Array(publicKey)
    },
    async sign(message: Uint8Array, signOptions: PqSignOptions) {
      alive()
      const context: unknown = signOptions?.context
      if (typeof context !== 'string' || context === '') throw new SignerError('A post-quantum signature needs a context.')
      // Copies: the caller keeps running while the backend is asked, and what is released has to be
      // a signature of what was asked for, under the options that were given.
      const asked = plainBytes(message)
      if (!asked) throw new SignerError('A message to sign is a Uint8Array.')
      const askedOptions: PqSignOptions = Object.freeze({ ...signOptions, context })
      // Counted and stored before the backend is asked: a request that fails still counts.
      await counter.reserve({ key: keyId, limit, requests })
      alive()
      // The backend's answer is copied once. The copy is what is verified and what is released.
      const signature = plainBytes(await sign(new Uint8Array(asked), askedOptions))
      alive()
      let ok = false
      try {
        ok = signature !== undefined && verify(new Uint8Array(publicKey), new Uint8Array(asked), new Uint8Array(signature)) === true
      } catch {
        ok = false
      }
      if (!ok || !signature) throw new SignerError(`External signer returned a signature that does not verify against its public key ('${algorithm}').`)
      return signature
    },
    dispose() {
      if (disposed) return
      disposed = true
      dispose?.()
    },
  })
}
