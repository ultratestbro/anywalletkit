# @anywalletkit/pq-hash-react-native

> **Experimental and unaudited.** Published so that wallets can try it on testnets; the API can change in any release. Part of [RFC 0001](https://github.com/ultratestbro/anywalletkit/blob/main/rfcs/0001-pqai-hash-signatures.md) (sections 5.4 and 5.5). Testnets only. The leanSPHINCS parameter set is not final; it is pinned as `lean-sphincs/v0+c4474ed`, and the native module refuses to work with a `@anywalletkit/pq-hash` that pins another one.
>
> **Where it has run.** The C core is proven on a desktop against the reference vectors and the TypeScript implementation. The Expo module has been built into an app and run on an iPhone (Release build, 2026-12-04): the self-test and every refusal passed; key generation with its check signature took 190 ms, a signature 125 ms (91 ms with `faultCheck: false`), and the TypeScript verification on Hermes 49 ms. **Android is not verified yet:** the Kotlin and JNI code compiles for four ABIs but has not been built into an app or run on a device.

Native leanSPHINCS key generation and signing for React Native wallets.

`@anywalletkit/pq-hash` signs in about half a second on V8, and in 17–33 s on Hermes. So on a phone this package signs in C, and `@anywalletkit/pq-hash` verifies every signature in TypeScript before it is released: two independent implementations have to agree.

- **One portable C99 file**, `cpp/lean_sphincs.c`: Keccak-f[1600] and the scheme. No heap, no dependencies beyond `memcpy` and `memset`.
- **An Expo module** (Swift on iOS, Kotlin over JNI on Android), built like `secure-storage-react-native`. It works in Expo apps (prebuild / dev client, not Expo Go) and in bare React Native apps that have `expo-modules-core`.
- **`nativeLeanSphincsSigner`**: a `PqSigner` from `@anywalletkit/core`, built on `externalLeanSphincsSigner`: the key of one account in one chain family, with every rule of the TypeScript signers (contexts, `pqDigest`, one family per key, the testnet lock) checked before the native module is asked.
- **`nativeLeanSphincsKeyringProvider`**: what `Keyring` of `@anywalletkit/keyring` is given as `pq` on a phone, so that the keyring makes, stores and hands out these keys (see [With the keyring](#with-the-keyring)).

```ts
import { derivePqSecretSeed, pqDigest } from '@anywalletkit/pq-hash'
import { nativeLeanSphincsKeygen, nativeLeanSphincsSigner } from '@anywalletkit/pq-hash-react-native'

// Once per account and chain family: the public key, computed in native code.
// The seed is derived as ERC-8499 does (account 0, the draft key type of the EVM family): a testnet key.
const secretSeed = derivePqSecretSeed(bip39Seed, 'lean-sphincs', 0, 'evm')
const publicKey = await nativeLeanSphincsKeygen(secretSeed)      // 32 bytes: store it with the family; both are public
secretSeed.fill(0)

// A signer for that key. It asks for the seed once per signature and zeroizes what it is handed.
const signer = nativeLeanSphincsSigner({
  publicKey,
  family: 'evm',
  secretSeed: async () => derivePqSecretSeed(await unlockBip39Seed(), 'lean-sphincs', 0, 'evm'),
})

// A transaction hash does not show its chain: name it. 7,740 bytes, verified in TypeScript.
const signature = await signer.sign(txHash, { context: 'evm-frame', chain: 'eip155:11155111' })

await signer.sign(txHash, { context: 'evm-frame', chain: 'eip155:1' })    // throws: locked to testnets
await signer.sign(txHash, { context: 'evm-frame', chain: 'tron:nile' })   // throws: the EVM key signs for no Tron chain
signer.dispose()

// Another family is another key, from the same phrase. Anything that is not a transaction hash goes through pqDigest.
const tronSeed = derivePqSecretSeed(bip39Seed, 'lean-sphincs', 0, 'tron')
const tronKey = await nativeLeanSphincsKeygen(tronSeed)
tronSeed.fill(0)
const tron = nativeLeanSphincsSigner({ publicKey: tronKey, family: 'tron', secretSeed: async () => derivePqSecretSeed(await unlockBip39Seed(), 'lean-sphincs', 0, 'tron') })
await tron.sign(pqDigest({ domain: 'vault', chain: 'tron:nile', account: vault, nonce: 4n, payload }), { context: 'vault' })
```

## API

| | |
|---|---|
| `nativeLeanSphincsSigner({ publicKey, family, secretSeed, faultCheck?, onSign?, dispose? })` | A `PqSigner` with a `family`. `family` is the chain family the key was derived for (`'evm'`, `'solana'`, `'ton'`, `'tron'`, `'btc'`, `'near'`, `'zcash'`); the signer signs for no chain of another. `secretSeed` is a callback that returns the 32-byte seed for one signature. |
| `nativeLeanSphincsKeygen(secretSeed)` | The 32-byte public key of a seed. The seed is copied when the call is made; the caller keeps its array and zeroizes it. |
| `nativeLeanSphincsSelfTest()` | Runs the reference vector through the native module on this device and compares the bytes. |
| `nativeLeanSphincsKeyringProvider({ faultCheck? })` | The post-quantum provider of a keyring: `Keyring.load({ …, pq: nativeLeanSphincsKeyringProvider() })`. |

Every refusal is a `SignerError` from `@anywalletkit/core`. What the `secretSeed` callback throws (the user did not unlock) is passed on as it is.

A key belongs to one chain family, as in `@anywalletkit/pq-hash` (see "One key per chain family" there). Nothing in the 32 secret bytes or in the public key says which family that is: the wallet stores the family next to the public key and hands both to the signer. Within a session the same public key is refused for a second family.

## With the keyring

`@anywalletkit/keyring` keeps one leanSPHINCS key per account and chain family, and imports neither this package nor `@anywalletkit/pq-hash`: the app hands it a provider. With it the app does not derive seeds or store public keys itself.

```ts
import { Keyring } from '@anywalletkit/keyring'
import { nativeLeanSphincsKeyringProvider } from '@anywalletkit/pq-hash-react-native'

const keyring = await Keyring.load({ storage, secrets, chains, pq: nativeLeanSphincsKeyringProvider() })
await keyring.addPqKey(account.id, 'evm')                                    // key generation in C; the public record is stored
const handle = await keyring.getPqSigner(account.id, 'evm')                  // one read of the secret: one prompt
const signature = await handle.signer.sign(txHash, { context: 'evm-frame', chain: 'eip155:11155111' })
handle.dispose()
```

- **What the provider is handed.** The keyring derives each key's 32-byte secret from the BIP-39 seed in TypeScript (the bytes `derivePqSecretSeed` gives) and hands the provider that secret only. Neither this package nor the native module sees the mnemonic or the 64-byte seed.
- **`publicKey`** is `nativeLeanSphincsKeygen`: key generation in C, confirmed by a C signature that TypeScript verifies.
- **`signer`** asks the native module for the public key of the secret first. There is no signer unless it is the key the keyring has stored, so a public key changed in storage is found when the handle is made, not at the first signature. The signer is then `nativeLeanSphincsSigner`, with every check in the table below.
- **One prompt per handle.** The signer keeps one copy of the 32-byte secret in JS for as long as the handle lives, hands the native module a copy of that for each call, and zeroizes it on `dispose()`. This is the "now" of [Key handling](#key-handling): a secret that stays native (`keyRef`) changes the provider, not the keyring.
- `tests/keyring-provider.test.ts` runs a keyring over the TypeScript stand-in; `tests/host/keyring.test.ts` runs one over the compiled C core, and holds the `pq` section of the conformance vectors (35 keys) to the C code.

## What is checked, and where

| Check | Catches |
|---|---|
| **Every rule of a leanSPHINCS signer is checked before the native module or the seed is touched** (`externalLeanSphincsSigner`): a context the scheme signs in, exactly 32 bytes, a digest built by `pqDigest` in the `vault` and `pq-message` contexts, a chain of the key's own family, and a listed testnet while `PQ_TESTNET_ONLY` holds. A refused request reaches neither the module nor `secretSeed`. | A signature for a mainnet, for another chain family, or over bytes that bind no chain. A prompt for the seed that nothing needed. |
| **What is checked is what is signed.** The checks run inside the `sign` call, on copies of the message and the options made there, so nothing the caller writes afterwards changes them, also for a request that waits behind another. Every byte array this package reads (the public key, the seed, what the module returns) is copied from the array's own storage first, never through `slice`, `subarray`, `length` or an iterator, and anything that is not a `Uint8Array` is refused. | An array that shows one thing to a check and hands another to the signer. A module answer that is a view into the module's memory. |
| **TypeScript verifies every native signature** against the public key before it is released (`externalLeanSphincsSigner`). | A native build that computes the scheme wrongly; a signature of another key. |
| **The seed is checked against the public key** in native code before the first signature. A seed of another key is refused and nothing is signed. | A wrong or tampered public key in the keyring's metadata. |
| **The top tree is never taken from the caller.** The native module builds it from the seed; the signer keeps it in memory for later signatures (they cost half). | See below. |
| **Every signature is computed twice and compared** in C (`faultCheck`, on by default). | A computation that went wrong below the top layer. |
| **A signature that does not verify is zeroized** in every array this package holds (the one the module returned, and its own copy), and the top tree is built again. The copy `externalPqSigner` in `core` verified is dropped unreferenced and is the garbage collector's. | A faulted signature staying reachable. |
| **`nativeLeanSphincsKeygen` confirms the key** before it returns it: the native module signs a fixed digest with the same seed, building the top tree a second time, and TypeScript must accept that signature under the new public key. | A wrong public key reaching a chain, where it could never sign. Costs one of the key's 2^30 signatures; that signature is zeroized, never released. |

Two of these go beyond "verify before release", and both were found while building this package:

- **A cached top tree is trusted input.** Given a top tree with another root and the matching wrong public key (same `PK.seed`, the other root), the signer produces a signature that verifies under the wrong key, has the randomizer of the real one, and opens other FORS leaves. Building such a tree needs public values only. So this package takes no top tree from outside and checks the public key against the seed. `lean_sphincs_sign` in C does take one: its caller must have built it from the same seed.
- **Verification does not catch every fault.** If a bit flips while a tree below the top layer is built, the signature is different and still verifies: the one-time key of the layer above has then signed two different roots, which a one-time key must never do. `tests/host` shows it with fault injection, in C and in TypeScript. A second computation catches it, so signing is done twice by default. It costs one more signature each time; `faultCheck: false` turns it off.

## Key handling

**Now (milestone 1):** the 32-byte secret seed is passed from JS for every call.

- JS: `secretSeed()` is called after every check has passed, never for a refused request. The signer copies the bytes out of the array it returns and fills that array with zeros at once, so return an array the signer may destroy. Each native call is handed a copy of its own, filled with zeros when the call settles.
- Bridge: it copies the array once (`Data` on iOS, `ByteArray` on Android).
- iOS: the C core reads the seed in that `Data`; the `Data` is then overwritten in place, which clears every copy that shares its buffer.
- Android: JNI copies the seed to its stack and wipes that copy; Kotlin fills the `ByteArray` with zeros.
- C: every secret lives in one work area per call, wiped before return, and the stack below it is overwritten.

What nobody wipes: whatever the JS engine or the Android garbage collector copied while moving objects, and CPU registers.

`dispose()` ends the signer. It drops the top tree and the seed source; a request in flight goes no further than the step it is at, what a running native call returns is zeroized and not released, and the requests behind it reach neither the module nor the seed. There is no key in native memory to wipe: the module has three functions (`version`, `keygen`, `sign`), keeps nothing between two calls and has no function that returns a key.

**Planned: the seed stays native.** `nativeLeanSphincsSigner({ publicKey, family, keyRef })`, where `keyRef` names an entry of `secure-storage-react-native`. The native module reads it behind Face ID or a fingerprint, signs, and wipes; JS never holds secret bytes. Not built. Open questions:

1. **What the entry holds.** The mnemonic: then BIP-39 and the derivation of `derivePqSecretSeed` (HMAC-SHA512) must exist in native code too, which is more code to audit. Or the derived 32-byte seed as its own entry: a second secret, though one the mnemonic can always rebuild.
2. **Who reads the store.** `secure-storage-react-native` keeps its slots and ids in JS. Reading an entry from this module needs either a native interface that package exposes, or this module reading its Keychain items and Keystore files directly and being tied to their format.
3. **Prompts.** One Face ID or fingerprint prompt per signature, shown by which package, with whose text? On Android a Keystore key that needs the user decrypts once per prompt.
4. **`seed-vault`.** If the seed is inside a password-encrypted envelope, the key to open it comes from JS.
5. **Android.** The Keystore API is Java only, so the decrypted seed passes through a `ByteArray` on a managed heap in any design.

## Speed

Desktop only, measured by `pnpm test:host` on an Apple M2 Max, single thread, clang `-O2` (2026-12-04):

| | C (this package) |
|---|---|
| Key generation | 61 ms |
| Sign | 119 ms |
| Sign, top tree kept | 57 ms |
| Sign, top tree kept, computed twice (the default) | 114 ms |
| Verify | 0.12 ms |

**On a phone** (an iPhone, Release build, Hermes, 2026-12-04; medians of five):

| | |
|---|---|
| Self-test, the reference vector three ways | 428 ms |
| Key generation with its check signature (`nativeLeanSphincsKeygen`) | 190 ms |
| First signature of a signer (builds the top tree) | 193 ms |
| Next signatures, computed twice (the default) | 125 ms |
| Next signatures, `faultCheck: false` | 91 ms |
| The TypeScript verification of one signature, on Hermes | 49 ms |

The gate of RFC 5.5 (sign in at most 1 s, p95, on the reference Android device) is still open: no Android phone has been measured.

## The C core

`cpp/lean_sphincs.h` is the whole interface: `lean_sphincs_keygen`, `lean_sphincs_sign`, `lean_sphincs_sign_checked`, `lean_sphincs_verify`, `lean_sphincs_wipe`.

- **C99**, with `stdint.h`, `stddef.h` and `string.h` only. Bytes are read and written one at a time, so it does not depend on byte order (only little-endian machines have run it).
- **No heap.** Every buffer is on the stack and has a fixed size. A call uses at most 66,440 bytes (measured on arm64; `LEAN_SPHINCS_STACK_BYTES`, 81,920, is the bound the host test enforces).
- **Deterministic**, like the TypeScript implementation: the same seed and message give the same 7,740 bytes.
- **No branch and no memory index depends on a secret.** The FORS indexes, the hypertree index, the WOTS+C digits and the counter all follow from the signature and the public key. The values a signature reveals are still picked with masks.
- **Wiping** goes through a volatile function pointer, so the compiler keeps it. Registers and compiler spill slots are outside what C can promise; the stack below each call is overwritten once on the way out, and the host test checks that neither the seed nor `SK.prf` is left on it.
- The Keccak-f[1600] round is written out from FIPS 202. No third-party code is included.

## Checks

```sh
pnpm --filter @anywalletkit/pq-hash-react-native test        # the JS layer, with TypeScript standing in for the native module
pnpm --filter @anywalletkit/pq-hash-react-native test:host   # the C core; needs a C compiler
```

`pnpm test` does not need a C compiler and does not run the host proof. It runs `describePqSigner` from `@anywalletkit/conformance` (the suite every `PqSigner` runs, with the EthLib signing vectors as known answers) against `nativeLeanSphincsSigner` with `@anywalletkit/pq-hash` standing in for the native module (`tests/conformance.test.ts`), the checks of this package that the suite cannot make (`tests/native-signer.ts`), and the rest of the JS layer (`tests/signer.test.ts`).

What the suite cannot see, and this package tests itself, over the stand-in and over the C core:

- a refused request reaches neither the native module nor the seed: every refusal the suite is given, wrong contexts, wrong lengths, values that are not bytes, and every call after `dispose()`;
- the seed is asked for once per signature, and the array it came in, every copy handed to the module and every array the module returned are filled with zeros afterwards;
- `dispose()`: nothing is asked for again; a request that waits is refused without reaching the module; a request whose native call is running is refused when the call returns, and what it returned is zeroized;
- no array handed on is a view of the module's memory: a signature has a buffer of exactly 7,740 bytes of its own, a public key one of 32;
- the message and the options are the ones `sign` was called with, whatever is written to them afterwards;
- the signer has no method that returns a key, and neither has the native module.

`pnpm test:host` (after `pnpm build`) compiles `cpp/lean_sphincs.c` with `clang` (or `$CC`) and:

1. reproduces every vector of `packages/pq-hash/vectors/lean-sphincs.json` byte for byte;
2. compares C and TypeScript on random seeds and messages (`--count`, 200 by default): the same public key and signature, each side's signature accepted by the other's verifier, a flipped bit refused by both. `@anywalletkit/pq-hash` keeps its top tree behind a handle with no data in it, so the C top tree is checked on its own: every node is the hash of the two below it, up to the root in that public key;
3. runs all of that under `-fsanitize=address,undefined`;
4. injects a fault and shows that the faulted signature verifies, and that the checked signer refuses it;
5. measures the stack and looks for the seed on it afterwards;
6. runs `ios/LeanSphincs.swift` (needs `swiftc`) and the JNI layer on a desktop JVM (needs a JDK, `JAVA_HOME`) against the signing vectors;
7. prints timings;
8. runs the same conformance suite and the same checks beside it against `nativeLeanSphincsSigner` with the compiled C core making every key and every signature (`tests/host/conformance.test.ts`; `pnpm test:host:conformance` runs this step alone). The native module is a child process there (`harness module`: the three functions of the Expo module over stdin and stdout). The suite's verifier asks the TypeScript verifier and the C verifier, and the two have to agree on every answer. After a signature and after `dispose()`, the stack of that process is searched for the seed and for `SK.prf`.

Cross-compiling, as done for this milestone (no app, no device):

```sh
# iOS
xcrun --sdk iphoneos clang -arch arm64 -miphoneos-version-min=16.4 -std=c99 -O2 -Wall -Wextra -Wpedantic -Werror -c cpp/lean_sphincs.c -o /tmp/lean_sphincs.o

# Android, the module's own CMakeLists.txt with the NDK toolchain
cmake -S android -B /tmp/pq-android -G Ninja -DCMAKE_TOOLCHAIN_FILE=$ANDROID_NDK_HOME/build/cmake/android.toolchain.cmake \
  -DANDROID_ABI=arm64-v8a -DANDROID_PLATFORM=android-24 -DANDROID_STL=none && cmake --build /tmp/pq-android
```

## Not here yet

- Android. `ios/PqHashModule.swift` and the podspec have been built into an app and run on an iPhone; the Kotlin module, the JNI glue and `build.gradle` have not been compiled against Expo or run on a device.
- The seed kept native (`keyRef`), see above. The checks of `dispose()` then change: a key that stays in native memory has to be wiped there, and a test has to show it.
- The conformance suite on a device: it runs on the host only, over the C core and not over the Swift and Kotlin modules.
