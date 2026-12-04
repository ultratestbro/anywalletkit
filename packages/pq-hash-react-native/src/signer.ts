import { SignerError, type PqSignOptions, type PqSigner } from '@anywalletkit/core'
import { LEAN_SPHINCS, LEAN_SPHINCS_VERSION, externalLeanSphincsSigner, keccak256, leanSphincsVerify, type PqChainFamily } from '@anywalletkit/pq-hash'
import { equalBytes, plainBytes, wipe } from './bytes.js'
import { loadNative, type NativePqHash } from './native.js'

const TOP_TREE_BYTES = 32752
const EMPTY = new Uint8Array(0)

/** Options every entry point takes. */
export interface NativeLeanSphincsOptions {
  /** The native module. Injected by tests; the installed Expo module otherwise. */
  native?: NativePqHash
}

/** Options for {@link nativeLeanSphincsSigner}. */
export interface NativeLeanSphincsSignerOptions extends NativeLeanSphincsOptions {
  /**
   * The key's public key (32 bytes), from the keyring's metadata. Before the first signature the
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
   * check has passed, and never for a refused request. The signer copies the bytes and zeroizes
   * the array it was handed at once: return an array the signer may destroy. An error it throws
   * (the user declined to unlock) is passed on as it is.
   */
  secretSeed: () => Uint8Array | Promise<Uint8Array>
  /**
   * Compute every signature twice in native code and release it only when both agree. On by
   * default. A computation that goes wrong below the top layer gives a signature that still
   * verifies, and it makes a one-time key sign a second value: verification cannot catch that, a
   * second computation can. Costs one more signature each time.
   */
  faultCheck?: boolean
  /** Called before every signature with the running count: enforce a budget well below 2^30 here. */
  onSign?: (count: bigint) => void | Promise<void>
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
  if (!out || out.length !== LEAN_SPHINCS.publicKeyBytes + TOP_TREE_BYTES) {
    throw new SignerError('Native leanSPHINCS key generation returned something that is not a public key and a top tree.')
  }
  return { publicKey: out.slice(0, LEAN_SPHINCS.publicKeyBytes), topTree: out.slice(LEAN_SPHINCS.publicKeyBytes) }
}

/**
 * The signature the native module gives for `message`, as a copy of this package's own. The
 * module's array is not kept: it is zeroized as soon as it has been copied, and the copy is what
 * is checked and handed on. `secretSeed` is handled as in {@link keygen}.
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
  if (!signature || signature.length !== LEAN_SPHINCS.signatureBytes) {
    signature?.fill(0)
    throw new SignerError('Native leanSPHINCS signing returned something that is not a signature.')
  }
  return signature
}

/**
 * The public key of `secretSeed`, computed in native code (pure TypeScript takes about 18 s on
 * Hermes). The seed is copied when the call is made: `secretSeed` stays the caller's, is not
 * changed here, and is the caller's to zeroize.
 *
 * The seed is the one `derivePqSecretSeed(seed, 'lean-sphincs', account, family)` gives for the
 * account and the chain family the key is for. Nothing in the 32 bytes says which family that is:
 * store the family next to the public key, and hand both to {@link nativeLeanSphincsSigner}.
 *
 * A wrong public key would be registered on a chain and could never sign, so the result is checked
 * before it is returned: the native module signs a fixed digest with the same seed, rebuilding the
 * top tree on its own, and the TypeScript verifier must accept that signature under this public
 * key. The check uses one of the key's 2^30 signatures; the signature is zeroized, never released.
 *
 * @throws {@link SignerError} for a seed that is not 32 bytes in a `Uint8Array`, a native module
 * built for another parameter set, a native failure, or a public key the check does not confirm.
 */
export async function nativeLeanSphincsKeygen(secretSeed: Uint8Array, options?: NativeLeanSphincsOptions): Promise<Uint8Array> {
  const injected = options?.native
  const seed = plainBytes(secretSeed)
  if (!seed || seed.length !== LEAN_SPHINCS.secretSeedBytes) {
    seed?.fill(0)
    throw new SignerError(`A leanSPHINCS secret seed is 32 bytes in a Uint8Array; got ${seed ? `${seed.length} bytes` : typeof secretSeed}.`)
  }
  try {
    const native = await ready(injected)
    const { publicKey } = await keygen(native, seed)
    const digest = keccak256('anywalletkit/pq-hash-react-native/keygen-check/v1', publicKey)
    const signature = await sign(native, seed, digest, EMPTY, false)
    const confirmed = leanSphincsVerify(publicKey, digest, signature)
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
 * A leanSPHINCS key that signs in native code: the key of one chain family. It is
 * `externalLeanSphincsSigner` over the native call, so every signature is verified in TypeScript
 * against `publicKey` before it is released: two independent implementations have to agree. The
 * checks of every leanSPHINCS signer run before the native module or the seed is touched: a
 * context this scheme signs in, 32 bytes, a digest built by `pqDigest` in the 'vault' and
 * 'pq-message' contexts, a chain of the key's own family, and a testnet while `PQ_TESTNET_ONLY`
 * holds. They run in the `sign` call itself, on copies made there: what the caller does with its
 * message or its options afterwards changes nothing.
 *
 * On top of that:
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
 * @throws {@link SignerError} without a `secretSeed` callback, for a public key that is not 32
 * bytes in a `Uint8Array`, a family the SDK does not have, and a public key that is already the
 * key of another family in this session.
 */
export function nativeLeanSphincsSigner(options: NativeLeanSphincsSignerOptions): PqSigner & { readonly family: PqChainFamily } {
  // Every option is read once: what was checked is what the signer is made of.
  const { family, onSign, dispose, native: injected } = options
  let seedSource: NativeLeanSphincsSignerOptions['secretSeed'] | undefined = options.secretSeed
  if (typeof seedSource !== 'function') throw new SignerError('nativeLeanSphincsSigner needs a secretSeed callback: a function that returns the 32-byte secret seed for one signature.')
  const publicKey = plainBytes(options.publicKey)
  if (!publicKey || publicKey.length !== LEAN_SPHINCS.publicKeyBytes) throw new SignerError('A leanSPHINCS public key is 32 bytes in a Uint8Array.')
  const checked = options.faultCheck !== false

  /** The top tree of this key, as the native module built it from the seed. Public values. */
  let topTree: Uint8Array | undefined
  /** Settles when every request that has passed the checks so far has settled. */
  let line: Promise<void> = Promise.resolve()
  /** The request whose `sign` call is running the checks right now. */
  let entering: Request | undefined
  /** The request whose turn it is: the only one that may reach the native module. */
  let current: Request | undefined

  const inner = externalLeanSphincsSigner({
    publicKey,
    family,
    // `externalLeanSphincsSigner` calls this once a request has passed every check, inside the
    // `sign` call below. The request takes its place in line here and waits for its turn.
    async onSign(count) {
      const request = entering
      if (!request) throw new SignerError(`The native signer could not tell which request passed the checks; nothing was signed. ${MISMATCH}`)
      const before = line
      const settled = new Promise<void>((done) => {
        request.release = done
      })
      line = before.then(() => settled)
      await onSign?.(count)
      await before
      current = request
    },
    // Only the request whose turn it is gets here. `dispose()` drops the seed source, and a request
    // in flight then goes no further: it asks for no seed and starts no native call.
    async sign(message) {
      const request = current
      if (!request) throw new SignerError(`The native signer was asked outside a request's turn; nothing was signed. ${MISMATCH}`)
      const native = await ready(injected)
      const source = seedSource
      if (!source) throw disposed()
      const handed: unknown = await source()
      const seed = plainBytes(handed)
      wipe(handed)
      try {
        if (!seedSource) throw disposed()
        if (!seed || seed.length !== LEAN_SPHINCS.secretSeedBytes) {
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
      // Refused by the checks: nothing was asked of the module or of the seed, and nothing waits.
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

/** The first signing vector of `@anywalletkit/pq-hash` (`sign_known_answer`); tests check it against the file. */
export const SELF_TEST_VECTOR = Object.freeze({
  secretSeed: '0b30557a9fc4e90e33587da2c7ec11365b80a5caef14395e83a8cdf2173c6186',
  publicKey: 'e316da87de2d05b3ccd0a39c30bfda68303b3741edeb4da5f028855bcd31b9ee',
  message: '030a11181f262d343b424950575e656c737a81888f969da4abb2b9c0c7ced5dc',
  /** Keccak-256 of the 7,740-byte signature. */
  signatureDigest: '676ecd15e87b08a88d73dfe8c73387f060cc8239c25afbceb5aa0c9142898ff1',
})

const fromHex = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g) ?? [], (byte) => parseInt(byte, 16))
const toHex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')

/**
 * Run the reference vector through the native module on this device: the public key, and the
 * signature three ways (top tree rebuilt, top tree reused, computed twice). Each must be the
 * reference bytes, and the TypeScript verifier must accept them. Resolves when all of it holds.
 *
 * Signing is deterministic, so this proves the build on the device byte for byte. It costs about
 * as much as three signatures; call it once after an install or update, or from a diagnostics screen.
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
