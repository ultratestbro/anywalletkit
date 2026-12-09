# @anywalletkit/pq-hash

## 0.1.1

### Patch Changes

- Updated dependencies [9f4c120]
  - @anywalletkit/core@0.12.0

## 0.1.0

### Minor Changes

- c7c7bd0: First release, experimental: hash-based post-quantum signatures (RFC 0001, Step 1).
  
  - leanSPHINCS in TypeScript (`leanSphincsKeygen`, `leanSphincsSign`, `leanSphincsVerify`), checked against the EthLib reference vectors at the pinned commit (`lean-sphincs/v0+c4474ed`).
  - `LeanSphincsSigner` and `externalLeanSphincsSigner`: a `PqSigner` that belongs to one chain family, runs every check before a secret or a backend is touched, and verifies every signature before it is released.
  - Key derivation from the BIP-39 seed the wallet already has, as ERC-8499 does it (`derivePqSecretSeed`), with one draft key type per chain family (`leanSphincsKeyType`).
  - `leanSphincsKeyringProvider()`: the provider `@anywalletkit/keyring` takes as `pq`, for Node and browser extensions.
  - `pqDigest` for the 32 bytes a key signs outside a transaction, and `commitBindings` / `verifyBinding` for a commitment of old addresses to their post-quantum keys.
  
  **Testnets only.** The signers and the commitment refuse every chain that is not a listed testnet (`PQ_TESTNET_ONLY`); there is no option to turn that off. The key types say `draft`: a key derived today is not a key of the final scheme. The package is unaudited. On Hermes, verify with this package and sign with `@anywalletkit/pq-hash-react-native`: a signature in TypeScript takes tens of seconds there.
  
  Proposed and written by lalilulel0x (pull request 82).

### Patch Changes

- Updated dependencies [4f81475]
  - @anywalletkit/core@0.11.0
