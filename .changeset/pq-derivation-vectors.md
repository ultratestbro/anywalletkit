---
'@anywalletkit/conformance': minor
---

Add a `pq` section to the derivation vectors (`vectors/derivation.json`, `derivationVectors.pq`): the post-quantum keys of RFC 0001 for the `abandon … about` phrase, accounts 0 to 4, in each of the seven chain families. Each of the 35 rows has the secret seed (ERC-8499, `HBKD/v1`, under the family's draft key type) and the leanSPHINCS public key. The secret seeds agree between two implementations and the public keys between two. The key types are drafts, so these are testnet keys.
