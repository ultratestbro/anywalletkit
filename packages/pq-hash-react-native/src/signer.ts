import { SignerError, type PqSignCounter, type PqSignOptions, type PqSignReservation, type PqSignStatus, type PqSigner } from '@anywalletkit/core'
import { LEAN_SPHINCS_PINNED, LEAN_SPHINCS_VERSION, externalLeanSphincsSigner, keccak256, leanSphincsHashMessage, leanSphincsVerify, type LeanSphincsProfile, type PqChainFamily } from '@anywalletkit/pq-hash'
import { equalBytes, plainBytes, wipe } from './bytes.js'
import { loadNative, type NativePqHash } from './native.js'

/**
 * The profile the native module signs with. The C core keeps 2^b leaves of the top tree on the
 * stack: the standard profile fits on a phone, the automated one (the whole tree, 9.4 MB) is for
 * servers and is not built into the module.
 */
export const NATIVE_PROFILE: LeanSphincsProfile = 'standard'

const SET = LEAN_SPHINCS_PINNED
/** The kept top tree the native `keygen` returns after the public key: 2^(b+1) - 1 nodes of n bytes (36,846 bytes). */
export const TOP_TREE_BYTES = ((2 << SET.profiles[NATIVE_PROFILE].b) - 1) * SET.n
const EMPTY = new Uint8Array(0)

/** Options every entry point takes. */
export interface NativeLeanSphincsOptions {
  /** The native module. Injected by tests; the installed Expo module otherwise. */
  native?: NativePqHash
}

/** Options for {@link nativeLeanSphincsSigner}. */
export interface NativeLeanSphincsSignerOptions extends NativeLeanSphincsOptions {
  /**
   * The key's public key (36 bytes), from the keyring's metadata. Before the first signature the
   * native module derives the public key of the seed it is handed, and the signer refuses when the
   * two differ.
   */
  publicKey: Uint8Array
  /**
   * The chain family the key belongs to: the one it was derived for
   * (`derivePqSecretSeed(seed, 'lean-sphincs', account, family)`), stored next to the public key.
   * The native module is asked for no chain of another family.
   */
  family: PqChainFamily
  /**
   * Hands over the 32-byte secret seed for one signature. Called once per signature, after every
   * check has passed and the request is counted, and never for a refused request. The signer
   * copies the bytes and zeroizes the array it was handed at once: return an array the signer may
   * destroy. An error it throws (the user declined to unlock) is passed on as it is.
   */
  secretSeed: () => Uint8Array | Promise<Uint8Array>
  /**
   * Counts every request before the native module is asked, and refuses past its threshold
   * (`pqSignCounter` of `@anywalletkit/core`, over durable storage). Share it with every other
   * signer of the same key on this device: a keyring passes its own.
   */
  counter: PqSignCounter
  /**
   * Compute every signature twice in native code and release it only when both agree. On by
   * default. A computation that goes wrong below the top layer gives a signature that still
   * verifies, and it makes a one-time key sign a second value: verification cannot catch that, a
   * second computation can. Costs one more signature each time, and the counter counts both.
   */
  faultCheck?: boolean
  /** Called once by the signer's `dispose()`. */
  dispose?: () => void
}

/** Native errors carry `code`; everything becomes a `SignerError` that names it. */
function fromNative(what: string, err: unknown): SignerError {
  if (err instanceof SignerError) return err
  const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : ''
  if (code === 'ERR_PQ_FAULT') return new SignerError('Two native computations of this signature differ; nothing was released.')
  const message = err instanceof Error ? err.message : String(err)
  return new SignerError(`Native leanSPHINCS ${what} failed${code ? ` (${code})` : ''}: ${message}`)
}

const READY = new WeakMap<NativePqHash, Promise<void>>()

/**
 * The native module, once it has said it implements the parameter set `@anywalletkit/pq-hash` pins.
 * Exported for `keyring.ts` of this package; not part of the package's interface.
 */
export async function ready(injected: NativePqHash | undefined): Promise<NativePqHash> {
  let native: NativePqHash
  try {
    native = injected ?? (await loadNative())
  } catch (err) {
    throw fromNative('module load', err)
  }
  let check = READY.get(native)
  if (!check) {
    check = (async () => {
      let version: string
      try {
        version = await native.version()
      } catch (err) {
        throw fromNative('version check', err)
      }
      if (version !== LEAN_SPHINCS_VERSION) {
        throw new SignerError(`The native module implements '${String(version)}', and @anywalletkit/pq-hash verifies '${LEAN_SPHINCS_VERSION}'. Build the app with matching versions of both packages.`)
      }
    })()
    READY.set(native, check)
    check.catch(() => READY.delete(native))
  }
  await check
  return native
}

/**
 * `publicKey` and `topTree` out of what the native `keygen` returns for `secretSeed`.
 *
 * `secretSeed` is this package's own copy. The module is handed a copy of that, zeroized when the
 * call settles. The answer is copied out of the module's array before anything reads it, and each
 * of the two results has a buffer of its own.
 *
 * Exported for `keyring.ts` of this package; not part of the package's interface.
 */
export async function keygen(native: NativePqHash, secretSeed: Uint8Array): Promise<{ publicKey: Uint8Array; topTree: Uint8Array }> {
  const handed = new Uint8Array(secretSeed)
  let answer: unknown
  try {
    answer = await native.keygen(handed)
  } catch (err) {
    throw fromNative('key generation', err)
  } finally {
    handed.fill(0)
  }
  const out = plainBytes(answer)
  if (!out || out.length !== SET.publicKeyBytes + TOP_TREE_BYTES) {
    throw new SignerError('Native leanSPHINCS key generation returned something that is not a public key and a top tree.')
  }
  return { publicKey: out.slice(0, SET.publicKeyBytes), topTree: out.slice(SET.publicKeyBytes) }
}

/**
 * The signature the native module gives for `message` (a scheme message: 36 bytes), as a copy of
 * this package's own. The module's array is not kept: it is zeroized as soon as it has been copied,
 * and the copy is what is checked and handed on. `secretSeed` is handled as in {@link keygen}.
 */
async function sign(native: NativePqHash, secretSeed: Uint8Array, message: Uint8Array, topTree: Uint8Array, checked: boolean): Promise<Uint8Array> {
  const handed = new Uint8Array(secretSeed)
  let answer: unknown
  try {
    answer = await native.sign(handed, message, topTree, checked)
  } catch (err) {
    throw fromNative('signing', err)
  } finally {
    handed.fill(0)
  }
  const signature = plainBytes(answer)
  wipe(answer)
  if (!signature || signature.length !== SET.signatureBytes) {
    signature?.fill(0)
    throw new SignerError('Native leanSPHINCS signing returned something that is not a signature.')
  }
  return signature
}

/**
 * What the key generation check signs for `publicKey`: a hash that names the key, followed by four
 * 0xff bytes. The signers of `@anywalletkit/pq-hash` sign a hash followed by four zero bytes, and
 * EIP-8141 verifies nothing else, so this signature can never pass for one of a transaction.
 */
function checkMessage(publicKey: Uint8Array): Uint8Array {
  const message = new Uint8Array(SET.messageBytes)
  message.set(keccak256('anywalletkit/pq-hash-react-native/keygen-check/v2', publicKey), 0)
  message.fill(0xff, 32)
  return message
}

/**
 * The public key of `secretSeed`, computed in native code (pure TypeScript takes tens of seconds
 * on Hermes). The seed is copied when the call is made: `secretSeed` stays the caller's, is not
 * changed here, and is the caller's to zeroize. Keys are of the standard profile ({@link NATIVE_PROFILE}).
 *
 * The seed is the one `derivePqSecretSeed(seed, 'lean-sphincs', account, family)` gives for the
 * account and the chain family the key is for. Nothing in the 32 bytes says which family that is:
 * store the family next to the public key, and hand both to {@link nativeLeanSphincsSigner}.
 *
 * A wrong public key would be registered on a chain and could never sign, so the result is checked
 * before it is returned: the native module signs a fixed message with the same seed, rebuilding
 * the top tree on its own, and the TypeScript verifier must accept that signature under this public
 * key. The message names the key and ends in four 0xff bytes, so the signature is of no use for a
 * transaction; it is zeroized, never released. Signing is deterministic, so every check of one key
 * makes the same signature: the key spends one of its signatures on the check, once in its life,
 * however often it is checked. No counter is asked for it.
 *
 * @throws {@link SignerError} for a seed that is not 32 bytes in a `Uint8Array`, a native module
 * built for another parameter set, a native failure, or a public key the check does not confirm.
 */
export async function nativeLeanSphincsKeygen(secretSeed: Uint8Array, options?: NativeLeanSphincsOptions): Promise<Uint8Array> {
  const injected = options?.native
  const seed = plainBytes(secretSeed)
  if (!seed || seed.length !== SET.secretSeedBytes) {
    seed?.fill(0)
    throw new SignerError(`A leanSPHINCS secret seed is 32 bytes in a Uint8Array; got ${seed ? `${seed.length} bytes` : typeof secretSeed}.`)
  }
  try {
    const native = await ready(injected)
    const { publicKey } = await keygen(native, seed)
    const message = checkMessage(publicKey)
    const signature = await sign(native, seed, message, EMPTY, false)
    const confirmed = leanSphincsVerify(publicKey, message, signature)
    signature.fill(0)
    if (!confirmed) throw new SignerError('Native key generation and native signing disagree about this key; no public key was released.')
    return publicKey
  } finally {
    seed.fill(0)
  }
}

/** One request that passed the checks, from there until it settles. */
interface Request {
  /** Lets the next request in line start. Set when the request has passed every check. */
  release?: () => void
  /** This package's copy of the signature the native module returned for this request. */
  answer?: Uint8Array
}

const MISMATCH = 'Use matching versions of @anywalletkit/core, @anywalletkit/pq-hash and @anywalletkit/pq-hash-react-native.'
const disposed = (): SignerError => new SignerError('This signer has been disposed.')

/**
 * A leanSPHINCS key of the standard profile that signs in native code: the key of one chain
 * family. It is `externalLeanSphincsSigner` over the native call, so every signature is verified
 * in TypeScript against `publicKey` before it is released: two independent implementations have
 * to agree. The checks of every leanSPHINCS signer run before the native module or the seed is
 * touched: a context this scheme signs in, 32 bytes, a digest built by `pqDigest` in the 'vault'
 * and 'pq-message' contexts, a chain of the key's own family, and a testnet while
 * `PQ_TESTNET_ONLY` holds. They run in the `sign` call itself, on copies made there: what the
 * caller does with its message or its options afterwards changes nothing.
 *
 * The 32 bytes are signed followed by four zero bytes (`leanSphincsHashMessage`), as EIP-8141's
 * verifier checks them.
 *
 * On top of that:
 * - every request that passed the checks is counted by `counter` and stored before the seed is
 *   asked for; once, also when it is computed twice (`faultCheck`): both computations sign the
 *   same message and give the same bytes. Past the counter's threshold
 *   the request is refused (`PqLimitError`) and nothing is signed;
 * - a refused request reaches neither the native module nor `secretSeed`;
 * - before the first signature the seed is checked against `publicKey` in native code, and the
 *   signer refuses a seed of another key without signing anything;
 * - the top tree is built by the native module from the seed and kept in this signer only. It is
 *   never taken from the caller: a top tree with another root, together with the matching wrong
 *   public key, would get signatures released that open FORS leaves the real key never would;
 * - every signature is computed twice and compared (`faultCheck`);
 * - the seed is in this signer for the length of one request: every copy it makes, and the array
 *   `secretSeed` handed over, is zeroized before the request settles;
 * - what the native module returns is copied out of the module's array before it is read, and the
 *   module's array is zeroized. A signature that does not verify is zeroized here, and the top
 *   tree is rebuilt for the next one;
 * - signatures are made one at a time, in the order they were asked for.
 *
 * `dispose()` ends the signer for good. It drops the top tree and the seed source. A request in
 * flight goes no further than the step it is at: it asks for no seed and starts no native call
 * after that, and what a native call that was running returns is zeroized, not released. The
 * requests waiting behind it reach neither the native module nor the seed. No key stays in native
 * memory to be wiped: the module is handed the seed for one call, and the C core wipes its work
 * area before that call returns.
 *
 * @throws {@link SignerError} without a `secretSeed` callback or a counter, for a public key that
 * is not 36 bytes in a `Uint8Array`, a family the SDK does not have, and a public key that is
 * already the key of another family in this session.
 */
export function nativeLeanSphincsSigner(options: NativeLeanSphincsSignerOptions): PqSigner & { readonly family: PqChainFamily; readonly profile: LeanSphincsProfile } {
  // Every option is read once: what was checked is what the signer is made of.
  const { family, counter, dispose, native: injected } = options
  let seedSource: NativeLeanSphincsSignerOptions['secretSeed'] | undefined = options.secretSeed
  if (typeof seedSource !== 'function') throw new SignerError('nativeLeanSphincsSigner needs a secretSeed callback: a function that returns the 32-byte secret seed for one signature.')
  if (counter === null || typeof counter !== 'object' || typeof counter.reserve !== 'function') {
    throw new SignerError('nativeLeanSphincsSigner counts its signing requests: pass a counter (pqSignCounter of @anywalletkit/core) that keeps its counts in durable storage.')
  }
  const publicKey = plainBytes(options.publicKey)
  if (!publicKey || publicKey.length !== SET.publicKeyBytes) throw new SignerError(`A leanSPHINCS public key is ${SET.publicKeyBytes} bytes in a Uint8Array.`)
  const checked = options.faultCheck !== false

  /** The top tree of this key, as the native module built it from the seed. Public values. */
  let topTree: Uint8Array | undefined
  /** Settles when every request that has passed the checks so far has settled. */
  let line: Promise<void> = Promise.resolve()
  /** The request whose `sign` call is running the checks right now. */
  let entering: Request | undefined
  /** The request whose turn it is: the only one that may reach the native module. */
  let current: Request | undefined

  // `externalLeanSphincsSigner` reserves once a request has passed every check, inside the `sign`
  // call below and before it asks for the signature. The request is counted, then takes its place
  // in line and waits for its turn.
  const lined: PqSignCounter = Object.freeze({
    reserve(reservation: PqSignReservation): Promise<PqSignStatus> {
      const request = entering
      if (!request) return Promise.reject(new SignerError(`The native signer could not tell which request passed the checks; nothing was signed. ${MISMATCH}`))
      const before = line
      const settled = new Promise<void>((done) => {
        request.release = done
      })
      line = before.then(() => settled)
      return (async () => {
        const status = await counter.reserve(reservation)
        await before
        current = request
        return status
      })()
    },
    status: (key: string, limit: number) => counter.status(key, limit),
  })

  const inner = externalLeanSphincsSigner({
    publicKey,
    family,
    profile: NATIVE_PROFILE,
    counter: lined,
    // Only the request whose turn it is gets here. `dispose()` drops the seed source, and a request
    // in flight then goes no further: it asks for no seed and starts no native call.
    async sign(hash) {
      const request = current
      if (!request) throw new SignerError(`The native signer was asked outside a request's turn; nothing was signed. ${MISMATCH}`)
      const message = leanSphincsHashMessage(hash)
      const native = await ready(injected)
      const source = seedSource
      if (!source) throw disposed()
      const handed: unknown = await source()
      const seed = plainBytes(handed)
      wipe(handed)
      try {
        if (!seedSource) throw disposed()
        if (!seed || seed.length !== SET.secretSeedBytes) {
          throw new SignerError(`A leanSPHINCS secret seed is 32 bytes in a Uint8Array; the secretSeed callback returned ${seed ? `${seed.length} bytes` : typeof handed}.`)
        }
        if (!topTree) {
          const made = await keygen(native, seed)
          if (!seedSource) throw disposed()
          if (!equalBytes(made.publicKey, publicKey)) {
            throw new SignerError('The secret seed does not belong to this public key: it is another seed, account or chain family, or the stored public key is wrong. Nothing was signed.')
          }
          topTree = made.topTree
        }
        request.answer = await sign(native, seed, message, topTree, checked)
        return request.answer
      } catch (err) {
        topTree = undefined
        throw err
      } finally {
        seed?.fill(0)
      }
    },
    dispose() {
      topTree = undefined
      seedSource = undefined
      dispose?.()
    },
  })

  return Object.freeze({
    ...inner,
    sign(message: Uint8Array, signOptions: PqSignOptions): Promise<Uint8Array> {
      const request: Request = {}
      // A getter on the caller's options may call `sign` again while the checks run.
      const outer = entering
      entering = request
      let released: Promise<Uint8Array>
      try {
        released = inner.sign(message, signOptions)
      } finally {
        entering = outer
      }
      const { release } = request
      // Refused by the checks: nothing was counted or asked of the module or of the seed, and nothing waits.
      if (!release) return released
      const settle = (refused: boolean): void => {
        if (request.answer) {
          // What is released is the copy `externalPqSigner` verified. This one is not needed again.
          request.answer.fill(0)
          // The native module answered and the answer was not released: the next signature starts
          // from a top tree built again.
          if (refused) topTree = undefined
        }
        if (current === request) current = undefined
        release()
      }
      return released.then(
        (signature) => {
          settle(false)
          return signature
        },
        (err: unknown) => {
          settle(true)
          throw err
        },
      )
    },
  })
}

/**
 * The signing vector of `@anywalletkit/pq-hash` (`vectors/lean-sphincs.json`, from the Lean
 * specification's tests); tests check it against the file. The message is a scheme message (36
 * bytes), signed as it is.
 */
export const SELF_TEST_VECTOR = Object.freeze({
  secretSeed: '808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f',
  publicKey: '44912ee3d24337b15f6a4a72f5a7660a52498f47d487be44cb276ae40de787f98b48a2d3',
  message: 'a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0c1c2c3',
  /** Keccak-256 of the 5,646-byte signature. */
  signatureDigest: '019dc710359151e63233a782b4de7afc368345ebcbb716226de87b7c52628d2c',
})

const fromHex = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g) ?? [], (byte) => parseInt(byte, 16))
const toHex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')

/**
 * Run the reference vector through the native module on this device: the public key, and the
 * signature three ways (top tree rebuilt, top tree reused, computed twice). Each must be the
 * reference bytes, and the TypeScript verifier must accept them. Resolves when all of it holds.
 *
 * Signing is deterministic, so this proves the build on the device byte for byte. It costs about
 * as much as four signatures; call it once after an install or update, or from a diagnostics
 * screen. The key is the reference key, not one of the wallet: nothing is counted.
 *
 * @throws {@link SignerError} naming the first step that failed.
 */
export async function nativeLeanSphincsSelfTest(options?: NativeLeanSphincsOptions): Promise<void> {
  const native = await ready(options?.native)
  const secretSeed = fromHex(SELF_TEST_VECTOR.secretSeed)
  const message = fromHex(SELF_TEST_VECTOR.message)
  const made = await keygen(native, secretSeed)
  if (toHex(made.publicKey) !== SELF_TEST_VECTOR.publicKey) throw new SignerError('Native leanSPHINCS self-test: key generation does not give the reference public key.')
  for (const [name, topTree, checked] of [['with the top tree rebuilt', EMPTY, false], ['with the top tree reused', made.topTree, false], ['computed twice', made.topTree, true]] as const) {
    const signature = await sign(native, secretSeed, message, topTree, checked)
    if (toHex(keccak256(signature)) !== SELF_TEST_VECTOR.signatureDigest) throw new SignerError(`Native leanSPHINCS self-test: signing ${name} does not give the reference signature.`)
    if (!leanSphincsVerify(made.publicKey, message, signature)) throw new SignerError(`Native leanSPHINCS self-test: the reference signature ${name} does not verify.`)
  }
}
