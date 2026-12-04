// Host check of ios/LeanSphincs.swift, the Swift half of the iOS module that does not need Expo.
// Built and run by ../run.mjs:  glue-swift <seed hex> <message hex>
import Foundation

func bytes(_ hex: String) -> Data {
  var data = Data()
  var index = hex.startIndex
  while index < hex.endIndex {
    let next = hex.index(index, offsetBy: 2)
    data.append(UInt8(hex[index..<next], radix: 16)!)
    index = next
  }
  return data
}

func hex(_ data: Data) -> String {
  data.map { String(format: "%02x", $0) }.joined()
}

func refuses(_ body: () throws -> Data) -> Bool {
  do {
    _ = try body()
    return false
  } catch LeanSphincsError.argument {
    return true
  } catch {
    return false
  }
}

let arguments = CommandLine.arguments
guard arguments.count == 3 else {
  FileHandle.standardError.write("usage: glue-swift <seed hex> <message hex>\n".data(using: .utf8)!)
  exit(2)
}
let seed = bytes(arguments[1])
let message = bytes(arguments[2])

let made = try LeanSphincs.keygen(secretSeed: seed)
let publicKey = made.prefix(LeanSphincs.publicKeyBytes)
let topTree = Data(made.suffix(LeanSphincs.topTreeBytes))
let rebuilt = try LeanSphincs.sign(secretSeed: seed, message: message, topTree: Data(), checked: false)
let reused = try LeanSphincs.sign(secretSeed: seed, message: message, topTree: topTree, checked: false)
let checked = try LeanSphincs.sign(secretSeed: seed, message: message, topTree: topTree, checked: true)

let refusals =
  refuses { try LeanSphincs.keygen(secretSeed: seed.prefix(31)) }
  && refuses { try LeanSphincs.sign(secretSeed: seed.prefix(31), message: message, topTree: Data(), checked: false) }
  && refuses { try LeanSphincs.sign(secretSeed: seed, message: message.prefix(31), topTree: Data(), checked: false) }
  && refuses { try LeanSphincs.sign(secretSeed: seed, message: message, topTree: topTree.prefix(16), checked: false) }

// What the bridge hands over: one buffer, more than one `Data` pointing at it. Wiping one clears all.
let handed = Data(seed)
let alsoHeld = handed
LeanSphincs.wipe(handed)
let wiped = alsoHeld.count == LeanSphincs.seedBytes && alsoHeld.allSatisfy { $0 == 0 } && handed.allSatisfy { $0 == 0 }

print("""
  {
    "version": "\(LeanSphincs.version)",
    "publicKey": "\(hex(publicKey))",
    "topTreeBytes": \(topTree.count),
    "rebuilt": "\(hex(rebuilt))",
    "reused": "\(hex(reused))",
    "checked": "\(hex(checked))",
    "refusesWrongLengths": \(refusals),
    "wipeClearsEveryCopy": \(wiped)
  }
  """)
