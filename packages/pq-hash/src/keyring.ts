/**
 * leanSPHINCS for the keyring of `@anywalletkit/keyring`, in TypeScript: for Node and for a browser
 * extension. On a phone use `nativeLeanSphincsKeyringProvider` of
 * `@anywalletkit/pq-hash-react-native`: key generation here is far too slow on Hermes.
 *
 * The keyring keeps one leanSPHINCS key per account and chain family, and it does not import this
 * package: the app hands it a provider (`Keyring.load({ …, pq: leanSphincsKeyringProvider() })`).
 * The keyring derives each key's 32-byte secret from the BIP-39 seed itself, under the key type
 * this provider names: the bytes {@link derivePqSecretSeed} gives, and the conformance vectors hold
 * the two to each other. The provider is handed that secret, and nothing else of the wallet.
 */
import { SignerError, type PqSignCounter } from '@anywalletkit/core'
import { HBKD_VERSION, leanSphincsKeyType, type PqChainFamily } from './derive.js'
import { LEAN_SPHINCS_PINNED, LEAN_SPHINCS_PROFILES, LEAN_SPHINCS_VERSION, leanSphincsKeygen, type LeanSphincsProfile } from './lean-sphincs.js'
import { LeanSphincsSigner } from './signer.js'

/**
 * What {@link leanSphincsKeyringProvider} returns. It has the shape of `KeyringPqProvider` in
 * `@anywalletkit/keyring`, which is where the interface is defined.
 */
export interface LeanSphincsKeyringProvider {
  /** The scheme. */
  readonly algorithm: 'lean-sphincs'
  /** The pinned parameter set ({@link LEAN_SPHINCS_VERSION}). The keyring stores it with every key. */
  readonly version: string
  /** The profile of every key this provider makes: `standard` for the keys of people. The keyring stores it with every key. */
  readonly profile: LeanSphincsProfile
  /** Signing requests a key of this profile allows (340,000 for `standard` in the pinned set). */
  readonly limit: number
  /** The size of a public key: 36 bytes in the pinned set. */
  readonly publicKeyBytes: number
  /** How a key's secret comes from the BIP-39 seed: ERC-8499's version ({@link HBKD_VERSION}). */
  readonly derivation: string
  /** The draft key type of one chain family, in this provider's profile ({@link leanSphincsKeyType}): a testnet key. */
  keyType(family: PqChainFamily): string
  /** The public key of a 32-byte secret seed: one key generation, about 1.6 s on V8 for a standard key. The seed stays the caller's and is not changed. */
  publicKey(secretSeed: Uint8Array): Promise<Uint8Array>
  /**
   * A {@link LeanSphincsSigner} for the key of `secretSeed`, as the key of `family`. The public
   * key is computed from the seed and compared with `expectedPublicKey`, the one the keyring has
   * stored. The signer keeps a copy of the seed of its own and zeroizes it on `dispose()`, and
   * counts every request with `counter`, which keeps the key's count in the keyring's storage.
   *
   * The signer is made from the secret alone, so its own `derivation`, `keyType` and `account`
   * say `none` and `null`: the keyring's record of the key names them.
   *
   * @throws `SignerError` without an expected public key or a counter, when the key is not the key
   * of `secretSeed`, and as {@link LeanSphincsSigner.fromSecretSeed} does.
   */
  signer(key: { secretSeed: Uint8Array; family: PqChainFamily; expectedPublicKey: Uint8Array; counter: PqSignCounter }): Promise<LeanSphincsSigner>
}

/** Options of {@link leanSphincsKeyringProvider}. */
export interface LeanSphincsKeyringProviderOptions {
  /**
   * The profile of the keys: `standard` (default) for the keys of people. `automated` keys allow
   * about a hundred times more signatures, but generating one takes minutes in TypeScript: they
   * are for server signers.
   */
  profile?: LeanSphincsProfile
}

/**
 * The post-quantum provider of a keyring that runs on V8: leanSPHINCS key generation and signing
 * in TypeScript. The signers it makes act only for testnets of their chain family
 * (`PQ_TESTNET_ONLY`).
 */
export function leanSphincsKeyringProvider(options: LeanSphincsKeyringProviderOptions = {}): LeanSphincsKeyringProvider {
  const profile = options.profile ?? 'standard'
  if (!LEAN_SPHINCS_PROFILES.includes(profile)) throw new SignerError(`A leanSPHINCS profile is 'standard' or 'automated'; got '${String(profile)}'.`)
  return Object.freeze({
    algorithm: 'lean-sphincs' as const,
    version: LEAN_SPHINCS_VERSION,
    profile,
    limit: LEAN_SPHINCS_PINNED.profiles[profile].limit,
    publicKeyBytes: LEAN_SPHINCS_PINNED.publicKeyBytes,
    derivation: HBKD_VERSION,
    keyType: (family: PqChainFamily) => leanSphincsKeyType(family, profile),
    async publicKey(secretSeed: Uint8Array) {
      try {
        return leanSphincsKeygen(secretSeed, { profile }).publicKey
      } catch (error) {
        throw error instanceof RangeError ? new SignerError(error.message) : error
      }
    },
    async signer(key: { secretSeed: Uint8Array; family: PqChainFamily; expectedPublicKey: Uint8Array; counter: PqSignCounter }) {
      // Read once: what was checked is what the signer is made of.
      const { secretSeed, family, expectedPublicKey, counter } = key
      // A signer of the keyring is always checked against the stored key: without one there is nothing to check.
      if (expectedPublicKey === undefined) throw new SignerError('A signer for the keyring needs the public key the keyring has stored: it is compared with the key the secret seed gives.')
      return LeanSphincsSigner.fromSecretSeed(secretSeed, family, { counter, profile, expectedPublicKey })
    },
  })
}
