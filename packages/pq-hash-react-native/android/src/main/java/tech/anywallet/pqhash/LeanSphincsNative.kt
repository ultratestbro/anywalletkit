package tech.anywallet.pqhash

/**
 * The JNI entry points of `libanywalletkit_pq_hash.so` (`src/main/cpp/lean_sphincs_jni.c` over
 * `cpp/lean_sphincs.c`). Each returns the status of the C core: 0 is success.
 *
 * The functions are public members on purpose: an `internal` function gets a mangled JVM name,
 * and the native library would not find it.
 */
internal object LeanSphincsNative {
  const val SEED_BYTES = 32
  const val PUBLIC_KEY_BYTES = 36
  const val MESSAGE_BYTES = 36
  const val SIGNATURE_BYTES = 5646
  const val TOP_TREE_BYTES = 36846

  const val OK = 0
  const val ERR_ARGUMENT = -1
  const val ERR_FAULT = -3

  init {
    System.loadLibrary("anywalletkit_pq_hash")
  }

  /** The parameter set of the C core, e.g. `lean-sphincs/e03316d`. */
  @JvmStatic
  external fun version(): String

  /** `out` (36 + 36,846 bytes) receives the public key followed by the top tree. */
  @JvmStatic
  external fun keygen(secretSeed: ByteArray, out: ByteArray): Int

  /** `topTree` is null to rebuild it. `out` (5,646 bytes) receives the signature. */
  @JvmStatic
  external fun sign(secretSeed: ByteArray, message: ByteArray, topTree: ByteArray?, checked: Boolean, out: ByteArray): Int
}
