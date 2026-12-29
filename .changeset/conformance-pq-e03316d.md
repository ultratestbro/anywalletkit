---
"@anywalletkit/conformance": minor
---

`describePqSigner` and the `pq` derivation vectors follow `lean-sphincs/e03316d` (RFC 0001, experimental).

- `expected` takes `profile` and `limit` (a number) in place of `lifetime`, and the new option `counted` (a function that reads the key's count) adds a test that every signature was counted before it was returned. A hash-based public key is 32 to 64 bytes.
- `derivationVectors.pq` is regenerated for the set `lean-sphincs/e03316d`, standard profile: key types `anywallet.tech/lean-sphincs/e03316d-testnet/std/<family>`, 36-byte public keys, `profile` on the section. The secrets were checked with an independent HKDF in Python, and every public key against the upstream Python reference.
