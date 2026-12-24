---
"@anywalletkit/keyring": minor
---

Post-quantum keys of `lean-sphincs/e03316d` (36-byte public keys, a profile), with a signing count per key (RFC 0001, experimental).

- **Counts in the keyring's state** (`KeyringState.pqCounts`, by key id): every signer `getPqSigner` and `withPqSigner` hand out counts with the keyring's counter, which saves the state before each signature. `pqKeyStatus(accountId, family)` reads a key's count against its limit without a secret. A count is kept when the key is made again or its record removed, and removed with its source.
- **Known or not**: a key of a phrase this keyring generated starts at 0, known (`SourceMeta.generated`); a key of an imported phrase starts at 0, not known. `KeyringOptions.pqSigning: { refuseAt?, onUnknown? }` sets the share of the limit at which signing is refused (`PqLimitError`, half by default) and what happens before a request of a key whose count is not known.
- `PqKeyMeta` has `profile`. The provider interface (`KeyringPqProvider`) has `profile`, `limit` and `publicKeyBytes`, and `signer()` takes `counter`. A record of 0.1.x (the old set, 32-byte keys) is kept and named in the error of `getPqSigner`; `addPqKey` makes the key of the pinned set in its place.
- The state stays version 1.
