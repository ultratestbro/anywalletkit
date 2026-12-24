---
"@anywalletkit/pq-hash-react-native": minor
---

The C core implements `lean-sphincs/e03316d`, the Hegota devnet's set, standard profile; signers count their signatures. Experimental, testnets only. Keys of 0.1.x are of another set.

- `cpp/lean_sphincs.c` is rewritten from the Lean specification: 36-byte public keys, 36-byte messages, 5,646-byte signatures, a kept top tree of 36,846 bytes. It matches the specification's known answers, the upstream Python reference and `@anywalletkit/pq-hash` on random keys and messages, under the sanitizers; built with `-DLEAN_SPHINCS_SET_160_V1` it matches the 160-v1 set's known answers too. On an M2 Max: key generation 126 ms, a signature with the top tree kept 17.5 ms (35 ms computed twice), verification 0.18 ms. At most 65,896 bytes of stack. On an iPhone 16 Pro (iOS 27.2.1) every check of the self-test passes: 108 ms per signature computed twice, of which 82 ms is the TypeScript verification of the result. Android is still not built into an app.
- **Breaking**: `nativeLeanSphincsSigner` takes a required `counter` (`pqSignCounter` of `@anywalletkit/core`); `onSign` is removed. Each request is counted and stored before the seed is asked for, once, also when it is computed twice (`faultCheck`, on by default): signing is deterministic, so the second computation gives the same bytes. It signs the 32-byte hash followed by four zero bytes, as EIP-8141 verifies it.
- The keyring provider has `profile`, `limit` and `publicKeyBytes`, and passes the keyring's counter to its signers.
- `nativeLeanSphincsKeygen` confirms a new key with a signature of a fixed message that ends in four `0xff` bytes, so it is never a signature of a transaction hash. It is not counted: signing is deterministic, so the key spends one signature on it in its life.
- `NATIVE_PROFILE` (`'standard'`) is exported. The self-test runs the specification's vector of the new set.
