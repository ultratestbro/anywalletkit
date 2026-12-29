import Foundation

/// Why the C core gave no result.
enum LeanSphincsError: Error, Equatable {
  /// A buffer has the wrong length.
  case argument(String)
  /// Two computations of one signature differ.
  case fault
  /// Any other status of the C core.
  case status(Int32)
}

/**
 * Swift over `cpp/lean_sphincs.c`. Nothing here depends on Expo, so the same file is compiled and
 * run against the vectors on the host (`pnpm test:host`).
 *
 * The secret seed is never copied on this side: the C core reads it from the `Data` it arrived in
 * and wipes its own work area. `wipe` then overwrites that `Data` in place.
 */
enum LeanSphincs {
  static let seedBytes = Int(LEAN_SPHINCS_SEED_BYTES)
  static let publicKeyBytes = Int(LEAN_SPHINCS_PUBLIC_KEY_BYTES)
  static let messageBytes = Int(LEAN_SPHINCS_MESSAGE_BYTES)
  static let signatureBytes = Int(LEAN_SPHINCS_SIGNATURE_BYTES)
  static let topTreeBytes = Int(LEAN_SPHINCS_TOP_TREE_BYTES)

  /// The parameter set of the C core, e.g. `lean-sphincs/e03316d`.
  static var version: String {
    String(cString: lean_sphincs_version())
  }

  /// The public key (36 bytes) followed by the kept top tree (36,846 bytes) of a 32-byte secret seed.
  static func keygen(secretSeed: Data) throws -> Data {
    guard secretSeed.count == seedBytes else { throw LeanSphincsError.argument("The secret seed is 32 bytes.") }
    var out = Data(count: publicKeyBytes + topTreeBytes)
    let status: Int32 = out.withUnsafeMutableBytes { outBuffer in
      secretSeed.withUnsafeBytes { seedBuffer in
        guard let result = outBuffer.bindMemory(to: UInt8.self).baseAddress,
          let seed = seedBuffer.bindMemory(to: UInt8.self).baseAddress
        else { return LEAN_SPHINCS_ERR_ARGUMENT }
        return lean_sphincs_keygen(seed, result, result + publicKeyBytes)
      }
    }
    try check(status)
    return out
  }

  /**
   The 5,646-byte signature of a 36-byte scheme message. `topTree` is what `keygen` gave for this
   seed (36,846 bytes), or empty to rebuild it. With `checked` the signature is computed twice and
   compared.
   */
  static func sign(secretSeed: Data, message: Data, topTree: Data, checked: Bool) throws -> Data {
    guard secretSeed.count == seedBytes else { throw LeanSphincsError.argument("The secret seed is 32 bytes.") }
    guard message.count == messageBytes else { throw LeanSphincsError.argument("The message is \(messageBytes) bytes.") }
    guard topTree.isEmpty || topTree.count == topTreeBytes else { throw LeanSphincsError.argument("The top tree is \(topTreeBytes) bytes, or empty.") }
    var out = Data(count: signatureBytes)
    let status: Int32 = out.withUnsafeMutableBytes { outBuffer in
      secretSeed.withUnsafeBytes { seedBuffer in
        message.withUnsafeBytes { messageBuffer in
          topTree.withUnsafeBytes { topBuffer in
            guard let signature = outBuffer.bindMemory(to: UInt8.self).baseAddress,
              let seed = seedBuffer.bindMemory(to: UInt8.self).baseAddress,
              let digest = messageBuffer.bindMemory(to: UInt8.self).baseAddress
            else { return LEAN_SPHINCS_ERR_ARGUMENT }
            // An empty Data has no base address: the C core takes NULL as "rebuild the top tree".
            let top = topTree.isEmpty ? nil : topBuffer.bindMemory(to: UInt8.self).baseAddress
            return checked
              ? lean_sphincs_sign_checked(seed, digest, top, signature)
              : lean_sphincs_sign(seed, digest, top, signature)
          }
        }
      }
    }
    try check(status)
    return out
  }

  /**
   Overwrite the bytes of `data` where they are. `Data` is a value type whose copies share one
   buffer until one of them is written to, so this writes through the read-only pointer on purpose:
   every copy the bridge still holds is cleared with it. Only for a `Data` this module was handed.
   */
  static func wipe(_ data: Data) {
    data.withUnsafeBytes { buffer in
      guard let base = buffer.baseAddress, buffer.count > 0 else { return }
      lean_sphincs_wipe(UnsafeMutableRawPointer(mutating: base), buffer.count)
    }
  }

  private static func check(_ status: Int32) throws {
    switch status {
    case LEAN_SPHINCS_OK: return
    case LEAN_SPHINCS_ERR_ARGUMENT: throw LeanSphincsError.argument("The C core refused its arguments.")
    case LEAN_SPHINCS_ERR_FAULT: throw LeanSphincsError.fault
    default: throw LeanSphincsError.status(status)
    }
  }
}
