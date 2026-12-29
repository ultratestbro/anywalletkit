---
"@anywalletkit/pq-hash": minor
---

leanSPHINCS rebased on `ethereum/lean-sphincs` at `e03316d`, the parameter set the Hegota devnet verifies (`hegota-devnet-0`), with signing counts. Experimental, testnets only. **Every key changes**: keys and signatures of 0.1.x (`lean-sphincs/v0+c4474ed`, the EthLib set) are of another set and are not accepted.

- **The scheme** is rewritten from the normative Lean specification (`formal/Scheme/Spec.lean`) with the parameter sets as data (`LEAN_SPHINCS_SETS`): `e03316d` pinned (n = 18, 36-byte public keys, 5,646-byte signatures, 36-byte messages framed with the set's context string, 829 Keccak-f per verification), and `160-v1` (20-byte hashes, upstream `main`) for verification only. Byte for byte against the specification's known answers, the upstream EVM test cases, the upstream Python reference, leanVM's known answer and 21 refused signatures (`bindings-v0.23.0`), and ox (`wevm/ox` 1.10.3, an independent implementation, as a test dependency).
- **Profiles**: `standard` (340,000 signatures per key) and `automated` (32,610,000; the whole top tree, for servers). The profile is part of the key. `leanSphincsKeygen`, `leanSphincsSign` and the signers take `{ profile }`.
- **What the signers sign**: a 32-byte hash followed by four zero bytes (`leanSphincsHashMessage`), as EIP-8141's verifier checks `leansphincs_verify(pk, hash ‖ 00000000, sig)`. `leanSphincsVerifyHash` verifies such a signature.
- **Counting**: `LeanSphincsSigner.fromSeed(seed, family, { counter, profile?, account?, expectedPublicKey? })` and `fromSecretSeed(secret, family, { counter, … })` take a `PqSignCounter` of `@anywalletkit/core` and cannot be made without one; every request is counted and stored before it is signed. `externalLeanSphincsSigner` takes `counter`, `profile` and `requestsPerSignature`.
- **Key types** name the set and the profile: `anywallet.tech/lean-sphincs/e03316d-testnet/<std|auto>/<family>`; `derivePqSecretSeed` and `pqKeyType` take the profile.
- **Derivation** unchanged: `HBKD/v1`, ERC-8499 as of its text of 2026-11-27. The ERC has since moved to the SLIP-0028 path; these draft testnet keys stay on `HBKD/v1` until a final derivation exists (README, "What is pinned").
- **Commitments**: the leaf (format v2) binds `keccak256(publicKey)`, the key's identity under EIP-8141, and refuses a version this package does not know or a key of the wrong size.
- `hegota-devnet-0` (`eip155:705632405`) is a listed testnet (`PQ_TESTNET_CHAINS`).
- `leanSphincsKeyringProvider({ profile? })` has `profile`, `limit` and `publicKeyBytes`, and its `signer()` takes the keyring's `counter`.
