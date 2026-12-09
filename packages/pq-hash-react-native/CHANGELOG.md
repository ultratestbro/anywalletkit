# @anywalletkit/pq-hash-react-native

## 0.1.1

### Patch Changes

- Updated dependencies [9f4c120]
  - @anywalletkit/core@0.12.0
  - @anywalletkit/pq-hash@0.1.1

## 0.1.0

### Minor Changes

- c7c7bd0: First release, experimental: the native leanSPHINCS signer for React Native (RFC 0001, Step 1). One C file (Keccak-f and the scheme) behind an Expo module, and `nativeLeanSphincsSigner({ publicKey, family, secretSeed })`, a `PqSigner` built on `externalLeanSphincsSigner`: every native signature is verified in TypeScript before it is released, and computed twice in native code by default. Also `nativeLeanSphincsKeygen`, `nativeLeanSphincsSelfTest` (the reference vector on the device, byte for byte), and `nativeLeanSphincsKeyringProvider()`, the provider `@anywalletkit/keyring` takes as `pq` on a phone.
  
  Measured on an iPhone in a Release build (2026-12-04): key generation with its check signature 190 ms, a signature 125 ms (91 ms with `faultCheck: false`), the TypeScript verification on Hermes 49 ms. The self-test and every refusal passed there.
  
  **Testnets only**, like `@anywalletkit/pq-hash`, and unaudited. **Android is not verified yet:** the Kotlin and JNI code has been compiled for four ABIs but has not been built into an app or run on a device.

### Patch Changes

- Updated dependencies [c7c7bd0]
- Updated dependencies [4f81475]
  - @anywalletkit/pq-hash@0.1.0
  - @anywalletkit/core@0.11.0
