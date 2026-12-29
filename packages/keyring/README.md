# @anywalletkit/keyring

[![npm](https://img.shields.io/npm/v/@anywalletkit/keyring?label=npm)](https://www.npmjs.com/package/@anywalletkit/keyring)

Many accounts from many key sources, the way MetaMask, Phantom or Tonkeeper do it:

## Install

```sh
npm install @anywalletkit/keyring
# or: pnpm add @anywalletkit/keyring  ·  yarn add @anywalletkit/keyring
```

On npm: [@anywalletkit/keyring](https://www.npmjs.com/package/@anywalletkit/keyring), published from the [release workflow](https://github.com/ultratestbro/anywalletkit/blob/main/RELEASING.md) with provenance.

- **a BIP-39 seed** (created or imported, optional passphrase) → accounts 0, 1, 2… on every registered chain;
- **an imported private key** → exactly one account on one chain;
- **a TON-native 24-word mnemonic** (Tonkeeper, Tonhub, MyTonWallet) → one TON account.

```ts
import { Keyring } from '@anywalletkit/keyring'
import { WalletManagerEvm } from '@anywalletkit/wallet-evm'
import { WalletManagerSolana } from '@anywalletkit/wallet-solana'

const keyring = await Keyring.load({
  storage,  // KeyringStorage: names, addresses, flags — no secrets
  secrets,  // SecretStorage: one secure-storage entry per source
  chains: { evm: { Manager: WalletManagerEvm, config: { provider } }, solana: { Manager: WalletManagerSolana, config: { rpcUrl } } },
})

const { mnemonic } = await keyring.createMnemonic()             // show the backup screen once
const next = await keyring.addAccount(keyring.listSources()[0]!.id)
await keyring.importMnemonic(words, { discover: { isUsed } })   // restore: adds used accounts 1, 2, …
await keyring.previewPrivateKey('solana', key)                  // show the address first
await keyring.importPrivateKey('solana', key)

await keyring.withAccount(next.id, 'evm', (account) => account.sendTransaction(tx))

// A chain registered after an account was created: derive what it lacks (one secret read per source).
keyring.missingChains(next.id)                                   // ['zcash'] — no secret read
await keyring.completeAddresses(next.sourceId)

// Metadata storage that is not authenticated: re-derive every stored address from its key (after
// unlock) and overwrite what does not match, before showing a Receive address or exposing it to a dApp.
const mismatches = await keyring.verifyAddresses({ repair: true })
```

## Derivation (what changes per account)

| chain  | account `i`               | same accounts as                    |
|--------|---------------------------|-------------------------------------|
| EVM    | `m/44'/60'/0'/0/i`        | MetaMask, Rabby, Trust, Rainbow     |
| Solana | `m/44'/501'/i'/0'`        | Phantom, Solflare, Backpack         |
| TON    | `m/44'/607'/i'` (V5R1)    | Trust (BIP-39); Tonkeeper words → `importTonMnemonic` |
| Tron   | `m/44'/195'/0'/0/i`       | TronLink, Trust                     |
| BTC    | `m/84'/0'/0'/0/i` (P2WPKH)| BIP-84 wallets, address index `i`   |
| NEAR   | `m/44'/397'/i'`           | MyNearWallet, Meteor (implicit)     |
| Zcash  | `m/44'/133'/0'/0/i`       | Zashi, YWallet, Ledger, Trezor (transparent t1… receivers) |

Golden vectors for i = 0..4 are in `test/vectors.test.ts`; account 0 matches the public
reference vectors and the chain managers' own derivation (no existing address moves).

## Private-key formats

EVM / Tron: hex · BTC: compressed WIF or hex · Solana: base58 64-byte secret, the JSON byte
array, or a base58 32-byte seed · TON: hex seed or 64-byte secret · NEAR: `ed25519:<base58>` · Zcash: WIF or 32-byte hex (like BTC).
A 64-byte ed25519 secret must match its embedded public key.

Not yet: TON V4R2/V3R2 wallet versions for an imported key (V5R1 only), BTC P2TR/P2PKH
scanning for an imported WIF (the BTC manager's configured address type is used), non-English
BIP-39 wordlists.

## Post-quantum keys: experimental, testnets only

Part of [RFC 0001](https://github.com/ultratestbro/anywalletkit/blob/main/rfcs/0001-pqai-hash-signatures.md), Step 1. The keyring can make, store and hand out one **leanSPHINCS** key per account and chain family (`evm`, `solana`, `ton`, `tron`, `btc`, `near`, `zcash`). Each key is derived from the BIP-39 seed the account already has, as [ERC-8499](https://eips.ethereum.org/EIPS/eip-8499) did in its text of 2026-11-27 (`HBKD/v1`; the ERC has since moved to SLIP-0028 paths, and these draft testnet keys stay on `HBKD/v1`), with the account's BIP-44 index as the ERC's account: there is nothing new to back up.

Nothing here is audited, the key types are drafts, and the signers act for testnets only. Do not put value behind these keys.

The keyring holds no signature scheme and imports none. The app passes a provider to `Keyring.load` as `pq`. Without one, the methods below throw `unsupported` and everything else works as before. The providers are in `@anywalletkit/pq-hash` (TypeScript) and `@anywalletkit/pq-hash-react-native` (native code), both experimental.

The parameter set is `lean-sphincs/e03316d`, the one the Hegota devnet verifies, and a key is of one profile (`standard`: 340,000 signatures). A key keeps its security level only up to its limit, so the keyring **counts every signature of every key** in its own state (see [Signing counts](#signing-counts)).

TypeScript, where JavaScript runs on V8 (Node, a browser extension):

```ts
import { Keyring } from '@anywalletkit/keyring'
import { commitBindings, leanSphincsKeyringProvider } from '@anywalletkit/pq-hash'

const keyring = await Keyring.load({ storage, secrets, chains, pq: leanSphincsKeyringProvider() })

// A key is made by this call and by nothing else: one read of the secret, one key generation (about 1.6 s).
const key = await keyring.addPqKey(account.id, 'evm')   // { algorithm, version, profile, derivation, keyType, account, publicKey }
keyring.getAccountMeta(account.id).pq                   // { evm: key }: public, listed while the wallet is locked

// A signer is made from the seed; the stored key is only compared. Disposed when the callback returns.
const signature = await keyring.withPqSigner(account.id, 'evm', (signer) =>
  signer.sign(txHash, { context: 'evm-frame', chain: 'eip155:11155111' }))   // 5,646 bytes, counted first; a mainnet throws
await keyring.pqKeyStatus(account.id, 'evm')            // { key, count: 1, known, limit: 340000, refuseAt: 170000, remaining }

// A commitment over one seed's accounts in one family (RFC 0001, section 9.3). The addresses and the
// public keys are computed from the seed in this call; commitBindings refuses a mainnet.
const bindings = await keyring.pqBindings(source.id, 'evm', ['eip155:11155111', 'eip155:84532'])
const { root, proofs } = commitBindings(bindings, salt)
```

React Native, where the same key generation takes tens of seconds in TypeScript: the same calls, with keys made and signatures computed in native code, and every signature verified in TypeScript before it is released.

```ts
import { Keyring } from '@anywalletkit/keyring'
import { pqDigest } from '@anywalletkit/pq-hash'
import { nativeLeanSphincsKeyringProvider } from '@anywalletkit/pq-hash-react-native'

const keyring = await Keyring.load({ storage, secrets, chains, pq: nativeLeanSphincsKeyringProvider() })

await keyring.addPqKey(account.id, 'ton')                       // one prompt; key generation in C
const handle = await keyring.getPqSigner(account.id, 'ton')     // one prompt for as long as the handle lives
try {
  // Anything that is not a transaction hash goes through pqDigest, which names the chain.
  const digest = pqDigest({ domain: 'pq-message', chain: 'ton:-3', account: account.addresses.ton!, nonce: 1n, payload })
  const signature = await handle.signer.sign(digest, { context: 'pq-message' })
} finally {
  handle.dispose()                                              // zeroizes the key's secret
}
```

| | |
|---|---|
| `addPqKey(accountId, family)` | Makes the key of the seed and stores its public record. Calling it again computes the key again and replaces the record. |
| `getPqSigner(accountId, family)` / `withPqSigner(accountId, family, fn)` | A `PqSigner` of `@anywalletkit/core` for a key that was made before, with `dispose()`. One read of the secret per handle. |
| `pqBindings(sourceId, family, chains)` | One `{ chain, address, version, publicKey }` per account that has a key of `family` and per chain: what `commitBindings` takes. |
| `removePqKey(accountId, family)` | Forgets a record. No secret is read; `addPqKey` derives the same key again. The key's signing count stays. |
| `pqKeyStatus(accountId, family)` | The key's signing count against its limit, without reading a secret: `{ key, count, known, limit, refuseAt, remaining }`. |

What the keyring promises about them:

- **Nothing is made until you ask.** `Keyring.load`, `addAccount`, listing and every method that was there before derive and generate nothing post-quantum. A key exists after `addPqKey`, a signer after `getPqSigner`.
- **The state stays version 1.** A record lives in `AccountMeta.pq`, an optional field. `Keyring.load` refuses a version it does not know, so a new version would have locked every user out of an older build of the app, for a feature that is testnets only. An older build keeps the field as it found it and ignores it. Losing a record costs one key generation: it is public, and the seed gives it again.
- **Stored records are untrusted.** They are public, so whoever can write the keyring's storage can change them without the seed. A record of the wrong shape, for an unknown family or with a bad public key is treated as absent. A field this build does not know is ignored and the record is kept without it. Neither stops the wallet from opening.
- **A stored public key is never the source of anything.** A signer is made from the seed and the stored key is compared with the seed's. When they differ there is no signer, and the error says what to do: `addPqKey` again. `pqBindings` computes each legacy address and each public key from the seed in that call, and one stored value that differs ends the call with no bindings. Use `getAccountMeta(id).pq` to show that a key exists; build an address or a commitment only from what `addPqKey`, a signer or `pqBindings` returned.
- **Seed sources only.** A key is derived from a BIP-39 seed (and its passphrase, when it has one). An imported private key and TON-native 24 words have none: `unsupported`, with the reason.
- **The seed stays in the keyring.** The keyring derives the 32-byte secret of one key itself (HKDF-SHA512, the bytes `derivePqSecretSeed` of `@anywalletkit/pq-hash` gives) and hands the provider that secret only, never the mnemonic or the 64-byte seed. The seed and the secret are zeroized when the call settles, also when it fails; the signer's own copy is zeroized by `dispose()`.
- **Removing a source removes its records** with its accounts, and its keys' signing counts.

A stored record:

```json
{ "algorithm": "lean-sphincs", "version": "lean-sphincs/e03316d", "profile": "standard", "derivation": "HBKD/v1",
  "keyType": "anywallet.tech/lean-sphincs/e03316d-testnet/std/evm", "account": 0,
  "publicKey": "c6b8793844bc809ebdff87e49f67b24d63c83d34b72b8928d641666c9e0dfa4ff9adf043" }
```

The key type names the set and the profile and says `testnet`: a final key type is another string, so no key made here is ever a key of the final scheme. A record of 0.1.x (the old set, `lean-sphincs/v0+c4474ed`, 32-byte keys) is kept as it is and named in the error of `getPqSigner`: it is another key, and `addPqKey` makes the key of the pinned set in its place.

### Signing counts

The scheme keeps no state, so the keyring counts. Every key has a count in the keyring's state (`KeyringState.pqCounts`, by `<version>:<public key>`), and every signer the keyring hands out counts with it (`PqSignCounter` of `@anywalletkit/core`):

- **Written before the signature.** Each request is counted and the state is saved before the provider signs; when the save fails, nothing is signed. A request that fails afterwards still counts. The native provider computes each signature twice by default, and that counts as two.
- **Refused at half the limit** by default (`pqSigning: { refuseAt }` of `Keyring.load`, more than 0 and at most 1), with `PqLimitError`: move the account to a new key.
- **Known or not.** A key of a phrase this keyring generated (`createMnemonic`) starts at 0, known. A key of an imported phrase starts at 0, **not known**: it may have signed on another device. `pqSigning.onUnknown` is called before each request of such a key; throw there to refuse (ERC-8499 asks a wallet that may reach the limit to sign only what replaces the key), or warn and let it go on.
- **Kept, not reset.** `addPqKey` again, or `removePqKey` and `addPqKey`, keeps the count; only `removeSource` removes it. A lost count is never known again: a stored count that is not well-formed is kept as not known (at the number it says, when that is a count); a key that was stored before and has no count is made again as not known; and a broken count whose key no account names takes the `generated` mark off every phrase, so no key made after it counts as new. Keep `pqCounts` when the app migrates its stored state. A handle that signs after its wallet was removed is refused, and leaves no count. The `pq` section of the conformance vectors (`@anywalletkit/conformance`, `vectors/derivation.json`) pins the secret seed and the public key of accounts 0–4 in every family for the `abandon … about` phrase.

## Security model

- The SDK holds no secret between calls. Each call that signs reads the source's secret from
  `SecretStorage`, builds the chain manager, and the returned handle zeroizes the key on `dispose()`
  (`withAccount` disposes for you).
- `KeyringStorage` only ever sees public data: labels, addresses, indexes, flags and a
  fingerprint (a hash of the master *public* key, or of the imported key's public key), and the
  public records of the post-quantum keys the app asked for (see above).
- Duplicates are caught by that fingerprint — the same seed, the same seed + passphrase, or the
  same key in another format — without keeping anything secret around.
- Error messages never echo words, keys or passphrases.
- `removeSource` saves the metadata (with the id as a pending delete) before it deletes the secret,
  so a failed save never strands a source without its key; a failed delete is retried on the next
  `Keyring.load`. `SecretStorage.delete` must resolve for an id that is not there.
- Parallel imports are serialized: the duplicate check and the secret write run in one queued
  change, so the same phrase imported twice at once lands once.
- `exportSecret()` returns the secret for a backup screen: gate it behind biometrics in the app.
