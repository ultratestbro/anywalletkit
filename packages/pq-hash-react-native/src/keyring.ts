/**
 * leanSPHINCS for the keyring of `@anywalletkit/keyring` on a phone: key generation and signing in
 * native code, verification in TypeScript.
 *
 * The keyring keeps one leanSPHINCS key per account and chain family, and it imports neither this
 * package nor `@anywalletkit/pq-hash`: the app hands it a provider
 * (`Keyring.load({ …, pq: nativeLeanSphincsKeyringProvider() })`). The keyring derives each key's
 * 32-byte secret from the BIP-39 seed in TypeScript, under the key type this provider names (the
 * bytes `derivePqSecretSeed` gives). The provider, and the native module behind it, are handed
 * that secret and nothing else of the wallet.
 */
import { SignerError, type PqSignCounter, type PqSigner } from '@anywalletkit/core'
import { HBKD_VERSION, LEAN_SPHINCS_PINNED, LEAN_SPHINCS_VERSION, PQ_CHAIN_FAMILIES, leanSphincsKeyType, type LeanSphincsProfile, type PqChainFamily } from '@anywalletkit/pq-hash'
import { equalBytes, plainBytes } from './bytes.js'
import { NATIVE_PROFILE, keygen, nativeLeanSphincsKeygen, nativeLeanSphincsSigner, ready, type NativeLeanSphincsOptions } from './signer.js'

/** Options for {@link nativeLeanSphincsKeyringProvider}. */
export interface NativeLeanSphincsKeyringOptions extends NativeLeanSphincsOptions {
  /** Compute every signature twice in native code and compare (see `nativeLeanSphincsSigner`). On by default. */
  faultCheck?: boolean
}

/**
 * What {@link nativeLeanSphincsKeyringProvider} returns. It has the shape of `KeyringPqProvider`
 * in `@anywalletkit/keyring`, which is where the interface is defined.
 */
export interface NativeLeanSphincsKeyringProvider {
  /** The scheme. */
  readonly algorithm: 'lean-sphincs'
  /** The pinned parameter set of `@anywalletkit/pq-hash`. The native module must implement the same one. */
  readonly version: string
  /** The profile of every key: `standard`, the one the native module signs with. The keyring stores it with every key. */
  readonly profile: LeanSphincsProfile
  /** Signing requests a standard key allows: 340,000 in the pinned set. */
  readonly limit: number
  /** The size of a public key: 36 bytes in the pinned set. */
  readonly publicKeyBytes: number
  /** How a key's secret comes from the BIP-39 seed: ERC-8499's version (`HBKD/v1`). */
  readonly derivation: string
  /** The draft key type of one chain family, standard profile (`leanSphincsKeyType`): a testnet key. */
  keyType(family: PqChainFamily): string
  /**
   * The public key of a 32-byte secret seed, computed in native code and confirmed before it is
   * returned ({@link nativeLeanSphincsKeygen}). The seed stays the caller's and is not changed.
   * The confirmation signs one fixed message, which is not counted: every check of a key makes the
   * same signature, so the key spends one of its signatures on it, once in its life.
   */
  publicKey(secretSeed: Uint8Array): Promise<Uint8Array>
  /**
   * A native signer for the key of `secretSeed`, as the key of `family`. The native module
   * computes the public key of the seed first, and there is no signer unless it is
   * `expectedPublicKey`, the one the keyring has stored.
   *
   * The signer keeps one copy of the seed for as long as it lives, hands the native module a copy
   * of that for each call, and zeroizes it on `dispose()`. It counts every request with `counter`,
   * which keeps the key's count in the keyring's storage: once per signature, also with `faultCheck`.
   *
   * @throws `SignerError` for a seed that is not 32 bytes or an expected public key that is not 36
   * bytes in a `Uint8Array`, without a counter, when the expected key is not the key of the seed,
   * for a native module built for another parameter set, and for a native failure.
   */
  signer(key: { secretSeed: Uint8Array; family: PqChainFamily; expectedPublicKey: Uint8Array; counter: PqSignCounter }): Promise<PqSigner & { readonly family: PqChainFamily; readonly profile: LeanSphincsProfile }>
}

/**
 * The post-quantum provider of a keyring that runs on Hermes: the pure-TypeScript one takes tens
 * of seconds per key there. Keys are of the standard profile. Every native signature is verified
 * in TypeScript before it is released, and the signers act only for testnets of their chain family
 * (`PQ_TESTNET_ONLY`).
 */
export function nativeLeanSphincsKeyringProvider(options: NativeLeanSphincsKeyringOptions = {}): NativeLeanSphincsKeyringProvider {
  // Read once: what the provider was made with is what every key and signer of it uses.
  const { native, faultCheck } = options
  const injected: NativeLeanSphincsOptions = native ? { native } : {}
  return Object.freeze({
    algorithm: 'lean-sphincs' as const,
    version: LEAN_SPHINCS_VERSION,
    profile: NATIVE_PROFILE,
    limit: LEAN_SPHINCS_PINNED.profiles[NATIVE_PROFILE].limit,
    publicKeyBytes: LEAN_SPHINCS_PINNED.publicKeyBytes,
    derivation: HBKD_VERSION,
    keyType: (family: PqChainFamily) => leanSphincsKeyType(family, NATIVE_PROFILE),
    publicKey: (secretSeed: Uint8Array) => nativeLeanSphincsKeygen(secretSeed, injected),
    async signer(key: { secretSeed: Uint8Array; family: PqChainFamily; expectedPublicKey: Uint8Array; counter: PqSignCounter }) {
      const { family, counter } = key
      const expected = plainBytes(key.expectedPublicKey)
      // The signer's own copy of the seed, from here until `dispose()`. The caller's array stays the caller's.
      const held = plainBytes(key.secretSeed)
      try {
        if (!held || held.length !== LEAN_SPHINCS_PINNED.secretSeedBytes) {
          throw new SignerError(`A leanSPHINCS secret seed is 32 bytes in a Uint8Array; got ${held ? `${held.length} bytes` : typeof key.secretSeed}.`)
        }
        // A signer of the keyring is always checked against the stored key: without one there is nothing to check.
        if (!expected || expected.length !== LEAN_SPHINCS_PINNED.publicKeyBytes) {
          throw new SignerError(`A signer for the keyring needs the public key the keyring has stored, ${LEAN_SPHINCS_PINNED.publicKeyBytes} bytes in a Uint8Array: it is compared with the key the secret seed gives.`)
        }
        if (counter === null || typeof counter !== 'object' || typeof counter.reserve !== 'function') {
          throw new SignerError('A signer for the keyring counts its signing requests: the keyring passes its counter.')
        }
        // Refused here, before the native module is asked for anything.
        if (!PQ_CHAIN_FAMILIES.includes(family)) {
          throw new SignerError(`A leanSPHINCS key belongs to one chain family (${PQ_CHAIN_FAMILIES.join(', ')}); got '${String(family)}'.`)
        }
        const made = await keygen(await ready(native), held)
        if (!equalBytes(made.publicKey, expected)) {
          throw new SignerError('The stored leanSPHINCS public key is not the key of this seed: the stored data is wrong, or it is another seed, account or chain family. No signer was made; do not use the stored key or any address built from it.')
        }
        let disposed = false
        return nativeLeanSphincsSigner({
          publicKey: made.publicKey,
          family,
          counter,
          // The signer zeroizes what it is handed, so each signature gets a copy. Never a copy of the zeros `dispose()` leaves.
          secretSeed: () => {
            if (disposed) throw new SignerError('This signer has been disposed.')
            return new Uint8Array(held)
          },
          dispose: () => {
            disposed = true
            held.fill(0)
          },
          ...(faultCheck === undefined ? {} : { faultCheck }),
          ...injected,
        })
      } catch (err) {
        held?.fill(0)
        throw err
      }
    },
  })
}
