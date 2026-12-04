---
'@anywalletkit/keyring': minor
---

Add post-quantum keys to the keyring (RFC 0001, Step 1). Experimental and for testnets only: nothing here is audited, and the key types are drafts.

The keyring can make, store and hand out one leanSPHINCS key per account and chain family, derived from the account's BIP-39 seed as ERC-8499 does (the account's BIP-44 index is the ERC's account).

- `KeyringOptions.pq`: the post-quantum provider the app injects (`KeyringPqProvider`). The keyring imports no signature scheme. Without a provider the new methods throw `unsupported`, and nothing else changes.
- `addPqKey(accountId, family)`: makes the key and stores its public record in `AccountMeta.pq`. Nothing else makes a key: not `Keyring.load`, not `addAccount`.
- `getPqSigner(accountId, family)` and `withPqSigner(accountId, family, fn)`: a `PqSigner` made from the seed, with `dispose()`. The stored public key is only compared; when it is not the key of the seed there is no signer, and the error says to call `addPqKey` again.
- `pqBindings(sourceId, family, chains)`: the address-to-key bindings of one seed's accounts, with every address and public key computed from the seed in that call.
- `removePqKey(accountId, family)`: forgets a record.

The stored state stays `version: 1`. `AccountMeta.pq` is an optional field: a state without it is loaded without a change, and an older build keeps the field and ignores it. A record that is not well-formed is treated as absent and never stops `Keyring.load`; a field this build does not know is ignored and the record is kept without it.

The keyring derives the 32-byte secret of one key itself and hands the provider that secret only, never the mnemonic or the seed. Only a seed source has such keys: an imported private key and TON-native words are refused as `unsupported`.
