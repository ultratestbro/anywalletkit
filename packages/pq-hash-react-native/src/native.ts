/**
 * The native module surface (`AnyWalletKitPqHash`): one C file behind Swift on iOS and Kotlin over
 * JNI on Android. Byte arrays cross as `Uint8Array`. Every method runs off the JS thread and
 * rejects with an `ERR_PQ_*` code (see `fromNative` in signer.ts).
 *
 * These three methods are all of it. The module keeps no key between calls and has no method that
 * returns one: the secret seed is an argument, and what comes back is public (a public key, a top
 * tree, a signature).
 */
export interface NativePqHash {
  /** The parameter set the C core in this build implements, e.g. `lean-sphincs/v0+c4474ed`. */
  version(): Promise<string>
  /** The public key (32 bytes) followed by the top tree (32,752 bytes) of a 32-byte secret seed. */
  keygen(secretSeed: Uint8Array): Promise<Uint8Array>
  /**
   * The 7,740-byte signature of a 32-byte message.
   *
   * `topTree` is the 32,752 bytes `keygen` gave for this seed, or an empty array to rebuild it.
   * With `checked` the signature is computed twice and compared; `ERR_PQ_FAULT` when the two differ.
   */
  sign(secretSeed: Uint8Array, message: Uint8Array, topTree: Uint8Array, checked: boolean): Promise<Uint8Array>
}

let cached: NativePqHash | null = null

/** The installed native module; loaded on first use so the JS layer imports anywhere. */
export async function loadNative(): Promise<NativePqHash> {
  if (cached) return cached
  const { requireNativeModule } = await import('expo-modules-core')
  cached = requireNativeModule<NativePqHash>('AnyWalletKitPqHash')
  return cached
}
