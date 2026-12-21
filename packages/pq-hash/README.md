# @anywalletkit/pq-hash

> **Experimental and unaudited.** Published so that wallets can try it on testnets; the API can change in any release. Part of [RFC 0001](https://github.com/ultratestbro/anywalletkit/blob/main/rfcs/0001-pqai-hash-signatures.md). **Locked to testnets in code**: the signers and the commitment refuse any chain that is not a listed testnet (see [The testnet lock](#the-testnet-lock)). The leanSPHINCS parameter set is the one the Hegota devnet verifies (`hegota-devnet-0`); upstream calls it not final and is under audit. The set and the ERC-8499 key type are each named by a string, so a change is never silent.

Hash-based post-quantum signatures for Any Wallet Kit.

- **leanSPHINCS** in TypeScript: Ethereum's stateless hash-based signature scheme ([`ethereum/lean-sphincs`](https://github.com/ethereum/lean-sphincs)), a variant of SLH-DSA on Keccak-f[1600] only (Keccak-256 and SHAKE256). Written from the normative Lean 4 specification (`formal/Scheme/Spec.lean`), with the parameter sets as data (`LEAN_SPHINCS_SETS`), and checked byte for byte against the specification's known answers, the upstream EVM test cases and signatures by the upstream Python reference (`vectors/`), against the known answer and the 21 refused signatures of leanVM, a Rust implementation (`leanEthereum/leanVM` at `bindings-v0.23.0`, `vectors/leanvm/`), and against an independent implementation, ox (`wevm/ox` 1.10.3, a test dependency only, `tests/ox-oracle.test.ts`): the same public keys and signatures byte for byte, and the same refusals of changed signatures.
- **`LeanSphincsSigner`**: a `PqSigner` (from `@anywalletkit/core`) for the key of one account in one chain family. It keeps its own copy of the 32-byte secret outside the object, computes its public key from the seed and only compares a stored one, signs only for chains of its family, **counts every request before it signs** (see [Counting](#counting)), verifies every signature before releasing it, and zeroizes on `dispose()`.
- **Keys from the seed you already have**: `derivePqSecretSeed`, derived as ERC-8499 did in its text of 2026-11-27 (`HBKD/v1`: HKDF-SHA512, no BIP-32; see [What is pinned](#what-is-pinned)). Nothing new to back up. leanSPHINCS uses one draft key type per chain family, for testnet keys.
- **`pqDigest`**: the 32 bytes to sign when they are not a transaction hash, bound to a chain, an account and a nonce.
- **`commitBindings`**: one Merkle root per chain family that binds every legacy address of that family to its leanSPHINCS key.
- **`leanSphincsKeyringProvider`**: what `Keyring` of `@anywalletkit/keyring` is given as `pq`, so that the keyring makes, stores and hands out these keys (see [With the keyring](#with-the-keyring)).

The pinned set, `lean-sphincs/e03316d` ([`ethereum/lean-sphincs@e03316d`](https://github.com/ethereum/lean-sphincs/tree/e03316dff007)):

| | |
|---|---|
| Secret key | 32 bytes (the seed) |
| Public key | 36 bytes (`P ‖ root`); the profile is part of it |
| Signature | 5,646 bytes |
| What is signed | a 32-byte hash, followed by four zero bytes: the 36-byte scheme message EIP-8141's verifier checks |
| Limit | 340,000 signatures per key (`standard` profile); 32,610,000 (`automated`, for servers) |
| Verification | 829 Keccak-f permutations |
| State | none in the scheme; the signing count is kept by the signer's counter, and a restored key's count is not known |

```ts
import { pqSignCounter } from '@anywalletkit/core'
import { LeanSphincsSigner, leanSphincsVerifyHash, pqDigest } from '@anywalletkit/pq-hash'

// Signing counts, in durable storage: one counter for every signer of the app.
const counter = pqSignCounter({ storage: countStorage })

// One key per account and chain family, from the wallet's BIP-39 seed (ERC-8499, account 0, standard profile).
const signer = LeanSphincsSigner.fromSeed(seed, 'evm', { counter })         // draft key type: a testnet key
const publicKey = await signer.getPublicKey()                               // 36 bytes: store it with signer.family, signer.profile and signer.keyType

// Later, with the stored key: it is checked against the seed, and a mismatch throws.
LeanSphincsSigner.fromSeed(seed, 'evm', { counter, expectedPublicKey: storedPublicKey })

// A transaction hash binds its chain, account and nonce, but does not show them: name the chain.
// Counted and stored first, then signed followed by four zero bytes, as EIP-8141 verifies it.
const signature = await signer.sign(txHash, { context: 'evm-frame', chain: 'eip155:705632405' })  // 5,646 bytes
leanSphincsVerifyHash(publicKey, txHash, signature)                         // true

// Anything else goes through pqDigest, which adds them. The signer reads the chain from the digest.
const tron = LeanSphincsSigner.fromSeed(seed, 'tron', { counter })          // another family, another key
const digest = pqDigest({ domain: 'vault', chain: 'tron:nile', account: vault, nonce: 4n, payload })
await tron.sign(digest, { context: 'vault' })

await signer.sign(txHash, { context: 'evm-frame', chain: 'eip155:1' })      // throws: locked to testnets
await signer.sign(digest, { context: 'vault' })                             // throws: the EVM key signs for no Tron vault

signer.dispose()
```

## With the keyring

`@anywalletkit/keyring` keeps one leanSPHINCS key per account and chain family, and does not import this package: the app hands it a provider.

```ts
import { Keyring } from '@anywalletkit/keyring'
import { leanSphincsKeyringProvider } from '@anywalletkit/pq-hash'

const keyring = await Keyring.load({ storage, secrets, chains, pq: leanSphincsKeyringProvider() })
const key = await keyring.addPqKey(account.id, 'evm')                       // the key of the seed; its public record is stored
await keyring.withPqSigner(account.id, 'evm', (signer) => signer.sign(txHash, { context: 'evm-frame', chain: 'eip155:11155111' }))
```

- The keyring derives each key's 32-byte secret from the BIP-39 seed itself, under the key type the provider names (`leanSphincsKeyType(family, profile)`), and hands the provider that secret only: the bytes `derivePqSecretSeed(seed, 'lean-sphincs', account, family, profile)` gives. The `pq` section of the conformance vectors (`packages/conformance/vectors/derivation.json`, 35 keys) holds both derivations, the key generation here and the C core of `pq-hash-react-native` to the same values; its public keys were also computed by the upstream Python reference.
- `leanSphincsKeyringProvider({ profile? })` makes keys of one profile, `standard` by default. `provider.publicKey(secretSeed)` is `leanSphincsKeygen`. `provider.signer({ secretSeed, family, expectedPublicKey, counter })` is `LeanSphincsSigner.fromSecretSeed`, with the key the keyring has stored as the expected one and the keyring's own counter: a stored key that is not the key of the secret gives no signer.
- The keyring keeps every key's signing count in its state; `keyring.pqKeyStatus(accountId, family)` reads it.
- A signer made this way is made from the secret alone, so its own `derivation`, `keyType` and `account` say `none` and `null`. The keyring's record of the key names them.
- On a phone use `nativeLeanSphincsKeyringProvider()` of `@anywalletkit/pq-hash-react-native`: key generation here takes tens of seconds on Hermes.

## Counting

A leanSPHINCS key keeps its security level for a fixed number of signatures (340,000 for a standard key), and the scheme keeps no state: whoever signs counts. Every signer of this package takes a `PqSignCounter` (`pqSignCounter` of `@anywalletkit/core`) and cannot be made without one.

- Every request that passed the checks is counted, and the count is stored, **before** the signature exists. A request that fails afterwards, or repeats an earlier message, still counts.
- Past a share of the limit (half by default, `refuseAt`) the signer refuses with `PqLimitError`: move the account to a new key. The other half is left for the requests this device cannot see.
- A count that is not known (a phrase restored on this device, a lost count) does not stop the signer by itself; `onUnknown` of the counter is where the app warns, or refuses as ERC-8499 recommends.
- `externalLeanSphincsSigner` counts too, once per request (`requestsPerSignature`, default 1). A backend that computes each signature twice to catch faults still counts once: the scheme is deterministic, so the second computation gives the same bytes.

## Speed

Standard profile, Apple M2 Max, single thread (2026-12-15):

| | Node 24 (V8) | Hermes CLI (React Native 0.81.5) |
|---|---|---|
| Key generation (1,024 one-time keys of the top tree) | 1.6 s | not measured: tens of seconds |
| Sign | 1.9 s; 0.22 s with the top tree the signer keeps | not measured |
| Verify | 2.3 ms | 218 ms (`pnpm test:hermes`) |

So this package **signs** on V8 (Node, the browser extension) and **verifies** everywhere. On a phone a native module signs and this package checks the result before release: `externalLeanSphincsSigner({ publicKey, family, counter, sign })`, or `nativeLeanSphincsSigner` of `pq-hash-react-native`. The automated profile builds all 2^18 one-time keys of the top tree: minutes in TypeScript, for a server that signs a lot.

## What is pinned

`LEAN_SPHINCS_VERSION` is `lean-sphincs/e03316d`: the scheme and the upstream commit of the parameter set, the one `hegota-devnet-0` verifies (n = 18, layers 5/5/18, FORS 16×10, WOTS+C v = 36, w = 16, T = 340). The set is data (`LEAN_SPHINCS_SETS`): `160-v1`, the 20-byte set upstream `main` has moved to, is there to verify and evaluate, and no signer uses it. When the pinned set changes, the version changes, the vectors change, and accounts rotate to a key of the new set.

The profile is part of a key: `standard` keeps 2^10 of the top tree's 2^18 leaves and allows 340,000 signatures; `automated` keeps all of them and allows 32,610,000. The two give different public keys from one seed.

The derivation is [ERC-8499](https://eips.ethereum.org/EIPS/eip-8499) (Draft) as of its text of 2026-11-27 ([`e4f5340`](https://github.com/ethereum/ERCs/blob/e4f5340ea1/ERCS/erc-8499.md); the same up to the revision of 2026-12-11): `R = HKDF-Extract("HBKD/v1", bip39Seed)`, then `seed = HKDF-Expand(R, 0x01 ‖ be32(account) ‖ be16(L) ‖ len8(keyType) ‖ keyType, L)` with SHA-512. No BIP-32, no path, no purpose number. `hbkdRoot` and `hbkdStatelessSeed` reproduce the test vectors of that text.

The ERC has changed since: a sub-root per chain (2026-12-15), then the path of the SLIP-0028 draft instead of `HBKD/v1` (2026-12-18), with keys of the `HBKD/v1` drafts recovered under their original label. `ethereum/lean-sphincs` has its own path for leanSPHINCS (`wallet/key-derivation.md`, 2026-12-18). Neither names a leanSPHINCS parameter set yet. These keys are draft testnet keys, so they stay on `HBKD/v1` and move once, when a final derivation exists: a new key type and a new `derivation`, never an edit of these (RFC 0001, 5.3).

The ERC asks a leanSPHINCS key type to name the parameter set, the signature limit and the pruning, and defines none yet. So this package uses its own, named by their definer as the ERC asks (the project's root domain): `leanSphincsKeyType(family, profile)` = `anywallet.tech/lean-sphincs/e03316d-testnet/<std|auto>/<family>`.

- They name the set and the profile, and say `testnet`. The ERC requires another string for another procedure, so a final key type is a different string, and a key derived here can never be a key of the final scheme.
- Keys of 0.1.x (`…/draft-0-testnet/<family>`, the old set) are other keys: nothing of them carries over.
- The key type is stored with every key (`signer.keyType`, with `signer.family`, `signer.derivation` and `signer.account`). A change to the draft is a new string, never an edit.

## One key per chain family

An account has seven leanSPHINCS keys, one for each chain family of the SDK: `evm`, `solana`, `ton`, `tron`, `btc`, `near`, `zcash` (`PQ_CHAIN_FAMILIES`; `pqFamilyOf(chain)` reads the family from a CAIP-2 id).

| Family | Key type | Chains |
|---|---|---|
| `evm` | `…/e03316d-testnet/std/evm` | every `eip155:` network: one key, one address on all of them |
| `tron`, `solana`, `ton`, `near` | `…/e03316d-testnet/std/tron`, … | the chain's lean vault (Step 3) |
| `btc`, `zcash` | `…/e03316d-testnet/std/btc`, `…/zcash` | no account yet: the key an address is committed to |

- **Why.** ERC-8499 of 2026-11-27 has no chain in a key's name (its later revisions do), so one key type gives an account one key for every chain, and that key would appear in every chain's account or vault: anyone could link a user's Tron vault to their Ethereum account. A key type may not name two procedures, but two key types may name one. Seven strings give seven keys, the ERC stays as it is, and every one is still restored from the same phrase.
- **A signer signs for its own family only.** `LeanSphincsSigner` and `externalLeanSphincsSigner` take the family when they are made, and refuse a chain of another family, and a context that family does not have (`evm-frame` and `evm-userop` exist for `evm`; `vault` for `tron`, `solana`, `ton`, `near`; `pq-message` for all).
- **How far that goes.** A key derived from the wallet seed (`fromSeed`) belongs to its family by construction: the family is in the key type, so another family is another key. A bare secret seed (`fromSecretSeed`) and a key held elsewhere (`externalLeanSphincsSigner`) come with the caller's word only. The package holds the caller to it for as long as it runs: once a public key has a family, a signer for the same key in another family is refused. It cannot see another session or another device, so the wallet stores the family next to the key (`signer.family`) and restores it from there.
- **What a signature of one family is worth in another: nothing.** A vault checks its own family's key.
- **A commitment covers one family.** A leaf binds the chain, the address, the set's version and `keccak256(publicKey)`, the key's identity under EIP-8141 (leaf format v2; the version must be a set this package knows, and the key must have that set's size). `commitBindings` refuses bindings of two families: a root over both would link their keys the day two leaves are opened. The family is part of every leaf salt, so the seven commitments of a wallet share no value even when one `salt` is used for all. Publishing them from one address links them all the same; that is the publisher's to avoid.
- **One spelling of an EVM account.** A digest and a commitment leaf hash an EVM address in lowercase (`canonicalAccount`), so its checksum spelling gives the same bytes. Any other account is hashed as it is written; Step 3 fixes one spelling per chain.

## What the signer trusts

Only the seed.

- **The public key is computed, not read.** `LeanSphincsSigner` runs key generation when it is built (about 1.6 s on V8). A public key from stored metadata can be passed as `expectedPublicKey` to `fromSeed` and `fromSecretSeed`: it is compared with the computed key, and a mismatch throws before anything can be signed. Stored metadata can be changed without the seed, so it is never the signer's source.
- **The secret is the signer's own copy.** `fromSecretSeed` copies the 32 bytes it is given. The caller's array is not changed and is the caller's to zeroize; writing to it afterwards does nothing to the signer.
- **The top tree never comes from outside.** A signer keeps the top tree it built from its own seed, so later signatures cost about an eighth. `leanSphincsKeygen` returns it as an opaque handle with no data in it, and `leanSphincsSign` refuses a handle that key generation did not return for the same seed in the same session. A tree of another key is not harmless: its root goes into the message digest, so signing over it opens FORS leaves of the real key for a digest that key never produced.
- **Every signature is verified under the computed key before it is released**, for the local signer and for an external one.
- **What is checked is what is signed.** The signer works on its own copy of the message and the options. The copy is of the bytes the array holds (`plainBytes`), not of what its methods answer: `Uint8Array.from`, a spread and `slice()` all go through properties that whoever made the array can replace, and a signer that copied that way could be shown one message while it signed another. The same holds for every key, signature, payload and proof this package reads, and anything that is not a `Uint8Array` is refused. An external backend is asked only after every check has passed, with copies, and nothing is released after `dispose()`, even for a call in flight.
- **A digest is a digest only while it holds its bytes.** `pqDigest` remembers the array it returned, with its domain, its chain and its bytes. The signer signs it only as that array, unchanged, in the context of its domain (`vault` or `pq-message`). leanSPHINCS signs in four contexts (`evm-frame`, `evm-userop`, `vault`, `pq-message`) and in no other.
- **The signer object is frozen**, and so are its class and its prototype: no method can be replaced for every signer at once. A signer is built by `fromSeed` and `fromSecretSeed` only; the constructor refuses any other caller. `signer.publicKey` is a copy on every read.

`describePqSigner` from `@anywalletkit/conformance` runs against both signers, with signatures of hashes by the upstream Python reference as known answers, and checks that every signature was counted before it was returned (`tests/conformance.test.ts`). The findings of the two reviews of 2026-12-04 each have a test that fails without the fix: `tests/review-2026-12-04.test.ts` and `tests/audit-2026-12-04.test.ts`.

## The testnet lock

`PQ_TESTNET_ONLY` is `true`. While it is, every place that ties a key to a chain calls `assertPqTestnet(chain)`:

| Where | What is refused |
|---|---|
| `LeanSphincsSigner.sign`, `externalLeanSphincsSigner(...).sign` | A signature without a chain, or for a chain that is not in `PQ_TESTNET_CHAINS`. For a `pqDigest` the chain is read from the digest, so it cannot be misstated. An external signer is not even asked. |
| `commitBindings` | A binding for a mainnet address. |
| Later: the account and vault address builders of Steps 2 and 3 | An address on a mainnet. |

`PQ_TESTNET_CHAINS` is an allowlist: the SDK's default testnets (`DEFAULT_TESTNETS` of `@anywalletkit/networks`; a test keeps the two equal), `hegota-devnet-0` (`eip155:705632405`) among them. A chain that is not listed is refused, so an unknown network is locked by default. There is no option that opens the lock. It opens in one place, in the release that takes the leanSPHINCS key type a published proposal defines, pins its vectors in `conformance`, and follows an independent audit.

What the lock cannot do: stop someone who copies a public key into other code, or who edits this file. The scheme functions (`leanSphincsKeygen`, `leanSphincsSign`, `leanSphincsVerify`) and the derivation take no chain and are not behind it. It stops accidents, and it keeps the SDK from ever producing or using a mainnet key of a draft key type.

## Open until Step 2

A transaction hash does not show its chain. In `evm-frame` and `evm-userop` the signer therefore goes by the chain the caller states, and signs any 32 bytes for a stated EVM testnet: a copy of a `pq-message` digest for an EVM mainnet passes there, because a digest is recognised as the array `pqDigest` returned, not by its bytes. Per-family keys already make such a signature worthless outside the EVM family. The rest closes in Step 2: the EVM path takes the transaction and computes the hash inside the signer, so the chain comes from what is signed. `tests/review-2026-12-04.test.ts` pins this limit with a test that has to fail on the day it is closed.

## Not here yet

SLH-DSA (FIPS 205) and a chunked `signAsync` for service workers. The frame transaction of EIP-8141 itself (Step 2): this package signs its hash, and does not build it yet. The React Native native module is `pq-hash-react-native`, over `externalLeanSphincsSigner`. See `rfcs/0001/IMPLEMENTATION.md`.
