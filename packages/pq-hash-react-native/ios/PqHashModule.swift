import ExpoModulesCore

/**
 * leanSPHINCS key generation and signing in C (`cpp/lean_sphincs.c`), off the JS thread.
 *
 * - The work runs on this module's own serial queue. A signature takes tens of milliseconds, and
 *   the default queue is shared by the async functions of every Expo module.
 * - Byte arrays cross the bridge as `Data`. The secret seed is a copy the bridge made; it is
 *   overwritten before each function returns (`LeanSphincs.wipe`), and the C core wipes its own
 *   work area.
 * - Nothing is verified here. The JS layer verifies every signature in TypeScript before it
 *   releases it (`src/signer.ts`).
 *
 * Experimental: the seed is passed from JS for every call. See "Key handling" in the README.
 */
public class PqHashModule: Module {
  private static let queue = DispatchQueue(label: "tech.anywallet.pq-hash", qos: .userInitiated)

  public func definition() -> ModuleDefinition {
    Name("AnyWalletKitPqHash")

    AsyncFunction("version") { () -> String in
      LeanSphincs.version
    }

    AsyncFunction("keygen") { (secretSeed: Data) -> Data in
      defer { LeanSphincs.wipe(secretSeed) }
      return try Self.coded { try LeanSphincs.keygen(secretSeed: secretSeed) }
    }.runOnQueue(Self.queue)

    AsyncFunction("sign") { (secretSeed: Data, message: Data, topTree: Data, checked: Bool) -> Data in
      defer { LeanSphincs.wipe(secretSeed) }
      return try Self.coded { try LeanSphincs.sign(secretSeed: secretSeed, message: message, topTree: topTree, checked: checked) }
    }.runOnQueue(Self.queue)
  }

  /// Runs `body` and turns its errors into the coded exceptions the JS layer maps.
  private static func coded<T>(_ body: () throws -> T) throws -> T {
    do {
      return try body()
    } catch LeanSphincsError.argument(let reason) {
      throw PqArgumentException(reason)
    } catch LeanSphincsError.fault {
      throw PqFaultException()
    } catch LeanSphincsError.status(let status) {
      throw PqInternalException(status)
    }
  }
}

// MARK: - Errors (codes mapped in src/signer.ts)

final class PqArgumentException: GenericException<String> {
  override var code: String { "ERR_PQ_ARGUMENT" }
  override var reason: String { param }
}

final class PqFaultException: Exception {
  override var code: String { "ERR_PQ_FAULT" }
  override var reason: String { "Two computations of one signature differ; nothing was returned." }
}

final class PqInternalException: GenericException<Int32> {
  override var code: String { "ERR_PQ_INTERNAL" }
  override var reason: String { "The leanSPHINCS core failed with status \(param)." }
}
