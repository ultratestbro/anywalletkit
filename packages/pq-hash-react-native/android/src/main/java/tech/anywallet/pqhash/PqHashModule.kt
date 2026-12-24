package tech.anywallet.pqhash

import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * leanSPHINCS key generation and signing in C (`cpp/lean_sphincs.c`, through JNI), off the JS thread.
 *
 * - The work runs on `Dispatchers.Default`. A signature takes tens of milliseconds, and the default
 *   queue is one thread shared by the async functions of every Expo module.
 * - Byte arrays cross the bridge as `ByteArray`. The secret seed is a copy the bridge made; it is
 *   filled with zeros before each function returns, and the native side wipes its own copy. The
 *   garbage collector may have moved the array before that: a managed heap gives no better.
 * - Nothing is verified here. The JS layer verifies every signature in TypeScript before it
 *   releases it (`src/signer.ts`).
 *
 * Experimental: the seed is passed from JS for every call. See "Key handling" in the README.
 */
class PqHashModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("AnyWalletKitPqHash")

    AsyncFunction("version") {
      LeanSphincsNative.version()
    }

    AsyncFunction("keygen") Coroutine { secretSeed: ByteArray ->
      return@Coroutine withContext(Dispatchers.Default) { keygen(secretSeed) }
    }

    AsyncFunction("sign") Coroutine { secretSeed: ByteArray, message: ByteArray, topTree: ByteArray, checked: Boolean ->
      return@Coroutine withContext(Dispatchers.Default) { sign(secretSeed, message, topTree, checked) }
    }
  }

  private fun keygen(secretSeed: ByteArray): ByteArray {
    try {
      if (secretSeed.size != LeanSphincsNative.SEED_BYTES) throw PqArgumentException("The secret seed is 32 bytes.")
      val out = ByteArray(LeanSphincsNative.PUBLIC_KEY_BYTES + LeanSphincsNative.TOP_TREE_BYTES)
      requireOk(LeanSphincsNative.keygen(secretSeed, out))
      return out
    } finally {
      secretSeed.fill(0)
    }
  }

  /** `topTree` empty: the native side rebuilds it. */
  private fun sign(secretSeed: ByteArray, message: ByteArray, topTree: ByteArray, checked: Boolean): ByteArray {
    try {
      if (secretSeed.size != LeanSphincsNative.SEED_BYTES) throw PqArgumentException("The secret seed is 32 bytes.")
      if (message.size != LeanSphincsNative.MESSAGE_BYTES) throw PqArgumentException("The message is ${LeanSphincsNative.MESSAGE_BYTES} bytes.")
      if (topTree.isNotEmpty() && topTree.size != LeanSphincsNative.TOP_TREE_BYTES) throw PqArgumentException("The top tree is ${LeanSphincsNative.TOP_TREE_BYTES} bytes, or empty.")
      val out = ByteArray(LeanSphincsNative.SIGNATURE_BYTES)
      requireOk(LeanSphincsNative.sign(secretSeed, message, topTree.takeIf { it.isNotEmpty() }, checked, out))
      return out
    } finally {
      secretSeed.fill(0)
    }
  }

  private fun requireOk(status: Int) {
    when (status) {
      LeanSphincsNative.OK -> return
      LeanSphincsNative.ERR_ARGUMENT -> throw PqArgumentException("The C core refused its arguments.")
      LeanSphincsNative.ERR_FAULT -> throw PqFaultException()
      else -> throw PqInternalException(status)
    }
  }
}

// Codes mapped in src/signer.ts.
internal class PqArgumentException(message: String) : CodedException("ERR_PQ_ARGUMENT", message, null)
internal class PqFaultException : CodedException("ERR_PQ_FAULT", "Two computations of one signature differ; nothing was returned.", null)
internal class PqInternalException(status: Int) : CodedException("ERR_PQ_INTERNAL", "The leanSPHINCS core failed with status $status.", null)
