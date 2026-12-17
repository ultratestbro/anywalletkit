# RFC 0001: implementation brief

What this pull request already contains, and what each later step needs: the files to add or change, with the shape of the code. The design and its sources are in [`../0001-pqai-hash-signatures.md`](../0001-pqai-hash-signatures.md).

## 0. The rebase on `ethereum/lean-sphincs@e03316d` (2026-12-15, branch `feat/pq-lean-sphincs-devnet`)

The set the Hegota devnet verifies, with signing counts (RFC, status note of 2026-12-15). Section 1 below describes the 0.1.x code; these files replace or extend it.

| Path | What changed | Tests |
|---|---|---|
| `packages/pq-hash/src/lean-sphincs.ts` | Rewritten from `formal/Scheme/Spec.lean`; parameter sets as data (`LEAN_SPHINCS_SETS`: `e03316d` pinned, `160-v1` to verify); profiles `standard` / `automated`; SHAKE256 for keys and secrets, FIPS 205 framing with the set's context, surrogates for the pruned top tree | `tests/lean-sphincs.test.ts`: the specification's known answers of both sets, 38 verification cases (35 upstream EVM cases), 829 permutations; the automated profile behind `PQ_SLOW=1` |
| `packages/pq-hash/vectors/lean-sphincs.json`, `lean-sphincs-160-v1.json`, `lean-sphincs-hash-signer.json` | Known answers of both sets (extracted by our own parsers, no upstream code run), and two signatures of hashes by the upstream Python reference (`hash ‖ 00000000`) | |
| `packages/core/src/pq-counter.ts` (new) | `pqSignCounter`, `PqSignCounter`, `PqSignCounterStorage`, `PqLimitError`, `pqSignKeyId`: write-ahead counts, refusal at a share of the limit (0.5 by default), counts known or not, `onUnknown`, `fresh`, `restore` | `packages/core/test/pq-counter.test.ts` |
| `packages/core/src/pq-signer.ts` | `PqSigner.limit` and `profile` (was `lifetime`); `externalPqSigner` takes `counter` and `requestsPerSignature`, `onSign` removed | `packages/core/test/pq-signer.test.ts` |
| `packages/pq-hash/src/signer.ts`, `derive.ts`, `keyring.ts`, `commitment.ts`, `testnets.ts` | Signers take a counter and a profile and sign `hash ‖ 00000000` (`leanSphincsHashMessage`, `leanSphincsVerifyHash`); key types `…/e03316d-testnet/<std|auto>/<family>`; the provider states profile, limit and key size; commitment leaf v2 binds `keccak256(pk)`; `hegota-devnet-0` listed | the ported pq-hash suites (165) |
| `packages/keyring/src/keyring.ts`, `pq.ts` | Counts in `KeyringState.pqCounts`, `SourceMeta.generated`, `pqKeyStatus`, `KeyringOptions.pqSigning`; records carry the profile; a record of the old set is kept and named | `packages/keyring/test/pq-counter.test.ts` (10) and the ported suites (163 in all) |
| `packages/conformance` | `describePqSigner`: `profile`, `limit`, `counted`; the `pq` vectors regenerated (secrets checked with Python's `hmac`, public keys with the upstream Python reference) | 103 |
| `packages/networks/src/catalog.ts` | `Hegota devnet 0` in `DEFAULT_TESTNETS` | 62 |
| `packages/pq-hash-react-native/cpp/lean_sphincs.c`, `.h` | Rewritten for `e03316d`, standard profile; `-DLEAN_SPHINCS_SET_160_V1` builds the other set for tests | `node tests/host/run.mjs`: both sets' known answers, 200 random cross-checks with TypeScript under ASan/UBSan, fault injection, stack use and residue, 829 permutations, the Swift glue, conformance over the C core (41) |
| `packages/pq-hash-react-native/src/*`, `ios/*`, Kotlin/JNI constants | Counter required (once per signature, also when computed twice), `hash ‖ 00000000`, 36-byte keys, `NATIVE_PROFILE`; Android constants updated only (Android stays deferred) | 67 |
| `examples/pqai`, `examples/hermes-smoke` | The example takes a counter; the Hermes check verifies the new vectors and the keyring's count | 11; `pnpm test:hermes` |

## 1. What is in this pull request

Everything here is Step 1 of the roadmap. Nothing touches mainnet funds, and the new package, `pq-hash`, is `private` (not published).

After the maintainers' two reviews ([issue 83](https://github.com/ultratestbro/anywalletkit/issues/83), [pull request 82](https://github.com/ultratestbro/anywalletkit/pull/82)): `packages/bunker` is on `main`, released as `@anywalletkit/bunker` 0.1.0, and no longer here; the native signer is theirs to build; a leanSPHINCS key belongs to one chain family; `PqSigner` and `pq-hash` are reviewed here and merge into `feat/pqai`.

| Path | What it is | Tests |
|---|---|---|
| `packages/core/src/pq-signer.ts` | `PqSigner`, `PqAlgorithm`, `pqAssumption`, `externalPqSigner` (the backend gets copies of the message and the options; what is released is the wrapper's own copy of the bytes it verified; nothing is released after `dispose()`; the options are read once and the signer is frozen). The only change to `core`: one new file and one export line. | `packages/core/test/pq-signer.test.ts` (15) |
| `packages/pq-hash/src/lean-sphincs.ts` | leanSPHINCS key generation, signing and verification in TypeScript. The top tree is an opaque handle: signing takes it only from key generation of the same seed, in the same session | `tests/lean-sphincs.test.ts` (14): the 5 EthLib vectors byte for byte, 515 permutations per verification, a flipped bit in each of the 7,740 signature bytes refused, keys and messages outside the vectors, anything that is not bytes answered `false` without a throw, foreign and restored top trees refused |
| `packages/pq-hash/src/signer.ts` | `LeanSphincsSigner` (secret outside the object; public key and top tree always computed from the seed, a stored public key only compared; verify before release; zeroize; frozen, with the public key handed out as a copy) and `externalLeanSphincsSigner` (for a native module, HSM or backend; asked only after every check has passed). Both sign only in leanSPHINCS's four contexts | `tests/signer.test.ts` (25); `tests/conformance.test.ts` (46): `describePqSigner` for both signers |
| `packages/pq-hash/src/derive.ts` | `hbkdRoot`, `hbkdStatelessSeed`, `derivePqSecretSeed`, `leanSphincsKeyType`, `pqFamilyOf`, `canonicalAccount`: keys from the existing BIP-39 seed as ERC-8499 derives them (HKDF-SHA512, no BIP-32, no purpose number). leanSPHINCS under one draft key type per chain family, each saying `draft` and `testnet` | `tests/signer.test.ts`: the ERC's own vectors (roots, stateless seeds, SLH-DSA seeds, rejected inputs); the leanSPHINCS values of all seven families computed independently with Python's `hmac` |
| `packages/pq-hash/src/testnets.ts` | The testnet lock: `PQ_TESTNET_ONLY`, `PQ_TESTNET_CHAINS`, `assertPqTestnet`. Both signers and `commitBindings` call it | `tests/testnets.test.ts` (9): every catalog mainnet refused, the list equal to the SDK's default testnets, a digest's chain read from the digest |
| `packages/pq-hash/src/digest.ts` | `pqDigest`: 32 bytes bound to a domain, a chain, an account and a nonce. The signer accepts a digest only as the same array with the bytes it was built with, in the context of its domain | `tests/digest-commitment.test.ts` (8) |
| `packages/pq-hash/src/commitment.ts` | `commitBindings`, `verifyBinding`: one root for the address-to-key bindings of one chain family; the family is part of every leaf salt | same file, and `tests/review-2026-12-04.test.ts` |
| `packages/conformance/src/pq-signer-suite.ts` | `describePqSigner`: what every `PqSigner` promises, with known answers and required refusals passed in. Its doc comment lists what it cannot see | `packages/conformance/test/pq-signer-suite.test.ts` (60): core's `externalPqSigner` passes; 46 signers that break one promise each fail, 26 of them by keeping the secret readable in a different way |
| `packages/pq-hash/vectors/lean-sphincs.json` | The reference vectors, with their source commit and file hashes | |
| `packages/pq-hash/tests/review-2026-12-04.test.ts` | The second review as tests: one key per chain family (seven keys, 78 cross-family refusals, contexts by family), one spelling of an EVM account, one family per commitment with the tree rebuilt from the documented layout, and the limit that stays open until Step 2, pinned by a test that has to fail when it is closed | 18 |
| `packages/pq-hash/tests/audit-2026-12-04.test.ts` | The second independent review pass as tests (automated; not the audit of Section 6), each failing without its fix: a message whose own iterator answers other bytes (the one finding rated high), a public key claimed for two families, hostile objects handed to the verifier and to `verifyBinding`, an external backend that keeps or rewrites what it returned, the constructor called from outside, the prototype replaced | 20 |
| `examples/pqai/` | Each step as running code, with `#region` blocks for the docs. Uses the released `@anywalletkit/bunker` | `test/pqai.test.ts` (10), five of them on the seam between the two packages: every chain Bunker mode knows has a chain family; both read one EVM key under either spelling; a plan per scanned account; a sweep target that is not guessed; a leanSPHINCS signature that leaves the old key sealed |
| `examples/hermes-smoke/pq-hash.ts` | leanSPHINCS verification, derivation and the digest inside the Hermes VM | part of `pnpm test:hermes` |
| `scripts/check-pack.mjs`, `package.json` | `pq-hash` listed as unreleased; the example added to `test:examples` | |
| `.changeset/pq-signer-interface.md`, `.changeset/pq-signer-conformance.md` | Minor bumps of `@anywalletkit/core` and `@anywalletkit/conformance` | |

Run it:

```bash
pnpm install && pnpm build
```

```bash
pnpm --filter @anywalletkit/core --filter @anywalletkit/conformance --filter @anywalletkit/pq-hash --filter @anywalletkit/example-pqai test
```

```bash
pnpm test:hermes
```

## 2. Step 1, what is left

### 1a. Bunker mode

Released: `@anywalletkit/bunker` 0.1.0 is on `main`, with `judgeBunker` / `bunkerGate` for wallets that do not sign through the kit's policies, scan codes, and `@anywalletkit/extension-kit/bunker` for extensions. The rows below are pull requests against `main`. One row of the first plan is done there already and is struck from the table: for an extension, `@anywalletkit/extension-kit/bunker` takes a protected account out of everything a site can reach and records a connection that hands out the public key (`dapp-request`, `dapp-session`).

| File | Change |
|---|---|
| `packages/kit/src/policies.ts` | Add `'bunker'` to `PolicyViolationError['policy']`, so the kit's own error type carries bunker refusals (today `bunkerPolicies` throws its own `BunkerViolationError` from `confirm`). Add `bunker?: { rule, message }` to `WriteIntent`, so a `warn`-mode confirm screen gets the warning with the intent instead of through `onWarning`. |
| `packages/kit/src/wallet.ts` | Optional sugar: `new Wallet(signer, { bunker: { ledger, protect, … } })`. |
| `packages/bunker/src/probes/btc.ts`, `zcash.ts`, `tron.ts`, `ton.ts` (new) | One `ExposureProbe` per family: any spent output from the address (Bitcoin, Zcash), any outgoing transaction (Tron), a deployed wallet contract (TON). Each takes the chain package's own provider, as `evmNonceProbe` takes a JSON-RPC function. |
| `packages/walletconnect-ton/src/*` | Outside an extension: record a `dapp-session` entry when a TON Connect session hands out the public key, and refuse the session for a protected account (`gate.admit({ kind: 'session', … })`). |
| `packages/conformance/src/bunker-suite.ts` (new) | `describeBunker`: the refusal matrix and the write-ahead rule, as a suite any chain package can run. |
| `apps/docs` | A "Bunker mode" guide rendering the `#region` blocks of `examples/pqai`. |

### 1b. The leanSPHINCS signer

Done here: the scheme, the signer, the derivation with one key per chain family, the testnet lock, and `describePqSigner`.

| File | Change |
|---|---|
| `packages/pq-hash-react-native/` (new, **the maintainers'**) | The native signer: one C file (Keccak-f and the scheme) behind an Expo module. Its first milestone matches this package's vectors byte for byte and cross-checks with it in both directions ([issue 83](https://github.com/ultratestbro/anywalletkit/issues/83)); they open it against `feat/pqai`. It plugs in as `externalLeanSphincsSigner({ publicKey, family, sign })` over the native call, so TypeScript verifies every native signature, and the testnet lock and the family check apply before the module is asked. It runs `describePqSigner` too. Not built here. |
| `packages/pq-hash/src/lean-sphincs.ts` | `leanSphincsSignAsync(seed, message, { topTree, yieldEvery })` for the extension's service worker: the same loop, yielding to the event loop every N permutations. |
| `packages/pq-hash/src/slh-dsa.ts` (new) | SLH-DSA-SHA2-128s through `@noble/post-quantum`, pinned exactly: the second lock on Solana (RFC 8.2). |
| `packages/keyring/src/pq.ts`, `packages/keyring/src/keyring.ts` | **Built** (below). `AccountMeta.pq`, an optional field: `KeyringState` stays `version: 1`, with no migration. `KeyringOptions.pq` takes the provider the app injects; the keyring imports neither `pq-hash` nor a scheme. `addPqKey`, `getPqSigner` / `withPqSigner`, `removePqKey`. Tests: `packages/keyring/test/pq.test.ts` (21), `pq-state.test.ts` (54), `pq-wipe.test.ts` (2), `pq-conformance.test.ts` (`describePqSigner` on a signer the keyring made, 18). |
| `packages/pq-hash/src/keyring.ts`, `packages/pq-hash-react-native/src/keyring.ts` | **Built.** The two providers: `leanSphincsKeyringProvider()` (TypeScript) and `nativeLeanSphincsKeyringProvider()` (native key generation and signing). Tests: `packages/pq-hash/tests/keyring-provider.test.ts` (4), `packages/pq-hash-react-native/tests/keyring-provider.test.ts` (7, with a keyring over the TypeScript stand-in), `tests/host/keyring.test.ts` (3, with a keyring over the C core). |
| `packages/conformance/vectors/derivation.json` | **Built.** A `pq` section: seed → secret seed → public key for `abandon … about`, indexes 0–4, every chain family (35 rows). The secret seeds agree between Python's `hmac`/`hashlib` and `pq-hash`; the public keys between the TypeScript key generation and the C core. Held to the code by `packages/pq-hash/tests/derivation-vectors.test.ts` (TypeScript), `packages/pq-hash-react-native/tests/host/keyring.test.ts` (C), and `packages/keyring/test/pq.test.ts` (the keyring's own derivation). |
| `examples/hermes-smoke/keyring.ts` | **Built.** In the Hermes VM: a state with `pq` records loads and lists, a record that is not well-formed is left out, and the keyring derives the pinned secrets. No key generation and no signature there. |
| `packages/conformance/src/pq-signer-suite.ts` | Add SLH-DSA known answers (NIST ACVP) when `slh-dsa.ts` exists. |
| `packages/pq-hash-react-native/` tests (**the maintainers'**) | What `describePqSigner` cannot see, a native signer tests itself: that `dispose()` wiped the key in native memory, that no method hands the key out, that a refused request never reached the module, and that a returned array is not a view into the module's memory (the suite searches the buffer behind every array it gets, so a view that holds the key fails it). |
| CI | Cross-check against the Rust reference (`@kevaundray/lean-pq`) on random messages. |

The keyring, as built (public values only in what is stored):

```ts
// packages/keyring/src/pq.ts
export interface PqKeyMeta {
  algorithm: PqAlgorithm            // 'lean-sphincs'
  version: string                   // 'lean-sphincs/v0+c4474ed'
  derivation: 'HBKD/v1'             // ERC-8499's version
  keyType: string                   // 'anywallet.tech/lean-sphincs/draft-0-testnet/<family>' until a proposal defines the final ones
  account: number                   // the ERC-8499 account of the key: the account's BIP-44 index
  publicKey: string                 // hex, 32 bytes: for listing a key while locked. Never the source of a signer or a binding
}
export interface KeyringPqProvider {
  readonly algorithm: PqAlgorithm
  readonly version: string
  readonly derivation: string       // 'HBKD/v1': the keyring runs this derivation itself
  keyType(family: ChainKey): string
  publicKey(secretSeed: Uint8Array): Promise<Uint8Array>   // key generation
  signer(key: { secretSeed: Uint8Array; family: ChainKey; expectedPublicKey: Uint8Array }): Promise<PqSigner>
}
// packages/keyring/src/keyring.ts
export interface AccountMeta {
  // …existing fields
  /** One key per chain family, each made by an explicit addPqKey. Optional. */
  pq?: Partial<Record<ChainKey, PqKeyMeta>>
}
export interface KeyringState { version: 1 /* unchanged */ }
export interface KeyringOptions { /* …existing fields */ pq?: KeyringPqProvider }

keyring.addPqKey(accountId, family): Promise<PqKeyMeta>
keyring.getPqSigner(accountId, family): Promise<{ signer: PqSigner; key: PqKeyMeta; dispose(): void }>
keyring.withPqSigner(accountId, family, (signer, key) => …)
keyring.pqBindings(sourceId, family, chains): Promise<{ chain; address; version; publicKey }[]>
keyring.removePqKey(accountId, family): Promise<void>
```

- **The state stays `version: 1`.** An earlier revision of this brief planned `version: 2` with a migration. `Keyring.load` refuses any version it does not know, so a new version would stop every user from going back to an older build of the app, for a feature that is testnets only. `AccountMeta.pq` is an optional, additive field instead. A build that does not know it keeps it as it found it and ignores it (checked by running the keyring as it was before this change on a state the new one wrote). A state without the field is loaded without a change and without a write. Losing a record costs one key generation: it is public, and the seed gives it again.
- **Stored records are untrusted.** The metadata is public, so it is also writable without the seed. `Keyring.load` keeps only well-formed records: one of the wrong shape, for an unknown family, with a bad or short public key, or naming another account than the one it is stored on, is treated as absent, and never makes the load throw. The storage is not rewritten by the load; the next write of the state leaves such a record out. A field this build does not know is ignored and the record is kept without it, so a later build that adds a field (`addresses`, below) loses only that field on the way back to this build, never the key.
- **The keyring imports no scheme.** The app injects a provider (`KeyringOptions.pq`): `leanSphincsKeyringProvider()` of `pq-hash`, or `nativeLeanSphincsKeyringProvider()` of `pq-hash-react-native`. Without one the post-quantum methods throw `unsupported` and nothing else changes. `packages/keyring/package.json` has no new run-time dependency.
- **The seed stays in the keyring.** The keyring derives the 32-byte secret of one key itself (`pqSecretSeed` in `pq.ts`: the HKDF of ERC-8499 over `@noble/hashes`, which it already had) and hands the provider that secret only. The provider, and the native module behind it, never see the mnemonic or the 64-byte seed, which control every other key of the wallet. The vectors hold the keyring's derivation and `derivePqSecretSeed` to the same 35 values. The price: a signer made from the secret alone (`LeanSphincsSigner.fromSecretSeed`) states `derivation: 'none'` and no account of its own; the keyring's record names them.
- **Lazy.** Nothing post-quantum is derived or generated in `load`, in `addAccount`, in listing or in any method that existed before. A key is made by `addPqKey`, a signer by `getPqSigner`: one read of the secret each (one prompt), the seed and the secret zeroized when the call settles and on every error path, the signer's own copy on `dispose()`.
- **Seed sources only.** A `mnemonic` source has a BIP-39 seed (with its passphrase). `privateKey` and `tonMnemonic` sources are refused as `unsupported`, with the reason. The ERC-8499 account of a key is the account's BIP-44 index.
- **The stored public key is only compared.** `getPqSigner` hands the provider the secret and the stored key as the expected one; the provider computes the key from the secret and makes no signer for another. When the stored key is not the seed's, the keyring's error says so and says what to do (`addPqKey` again computes the key from the seed and replaces the record). The top tree is never part of the metadata: a signer keeps the one it built itself.
- **Not stored yet: `addresses`.** The account or vault a key controls on each chain of its family exists from Steps 2 and 3. The field comes with them, with its own check against the seed before an address is shown.

### 1c. One key per account and chain family, and the commitment

Done here: `commitBindings` / `verifyBinding` (one chain family per commitment), and `commitAccounts` in the example, which returns one commitment per family.

| File | Change |
|---|---|
| `packages/keyring/src/keyring.ts` | **Built.** `pqBindings(sourceId, family, chains)`: for every account of one seed that has a key of `family`, and every chain given, `{ chain, address, version, publicKey }`, the shape `commitBindings` takes. `AccountMeta.pq` only says which accounts have a key. In that call the legacy address is derived again by the chain's manager and the public key is generated again from the seed; a stored value that differs ends the call with no bindings, so a public key or an address swapped in storage cannot reach a commitment. One seed per call: a root over two seeds would link them the day two leaves are opened. |
| `packages/wallet-evm/src/account.ts` | No change. Publishing a root is an ordinary transaction with 32 bytes of calldata, sent from an account that is already exposed. The docs show it, and say that roots of several families sent from one address are linked by that address. |

## 3. Step 2: Ethereum's leanSPHINCS account

**Starts when** the standard leanSPHINCS account is published (RFC 6.1). The signing side is ready: `signForLeanAccount` in the example is the whole call.

| File | Change |
|---|---|
| `packages/wallet-evm/src/pq-account.ts` (new) | `PqEvmAccount implements IWalletAccount`. Address = the account contract's address. `sendTransaction` hands the signer the transaction, not its hash (the row below), and hands the signature back. The address builder calls `assertPqTestnet(chain)` first, so no mainnet address is ever computed from a draft key. |
| `packages/pq-hash/src/signer.ts`, `packages/core/src/pq-signer.ts` | **The signer hashes the transaction itself** (the maintainers' note on pull request 82; RFC Section 11, item 13). In `evm-frame` and `evm-userop` the signer takes the bytes that are hashed, computes the 32 bytes, and reads the chain id from what it hashes; the `sign(hash, { chain })` form of these two contexts is removed. The check that a digest of `pqDigest` is not signed as a transaction then holds for copies too, because nothing is taken as a hash. The test `KNOWN LIMIT` in `pq-hash/tests/review-2026-12-04.test.ts` fails on that day and is replaced by the refusal. |
| `packages/wallet-evm/src/pq-transport.ts` (new) | The interface below, and one implementation per way of getting a transaction on-chain. |
| `packages/wallet-evm/src/frame-tx.ts` (new) | EIP-8141 frame-transaction encoding, byte-checked against execution-specs fixtures. Only once the format is final. |
| `packages/wallet-evm/src/manager.ts` | `getPqAccount(index, pqSigner)`. |
| `packages/kit/src/policies.ts` | `WriteIntent.pq?: { algorithm, version, assumption }`; `Policies.requireHashBased` (default true); a new `WriteKind` `'setCode'` for the irreversible `SETCODEFROM` migration, which always needs `confirm`. |
| `packages/tx-preview-evm/src/*` | Decode frames: which frame calls what, and who pays. |
| `packages/networks/src/types.ts` | `features?: { leanSphincsAccount?: boolean; frameTx?: boolean; setCodeFrom?: boolean }` per network, off by default. |
| `packages/extension-kit/src/signing.ts` | Keep refusing code-setting requests that come from sites. |

```ts
// packages/wallet-evm/src/pq-transport.ts
export interface PqEvmTransport {
  /** The 32 bytes the leanSPHINCS key signs for `calls`, plus whatever the transport needs to finish. */
  prepare(account: string, calls: EvmCall[], options: { maxFee?: bigint }): Promise<{ hash: Uint8Array; fee: bigint; draft: unknown }>
  /** Attach the 7,740-byte signature and submit. */
  submit(draft: unknown, signature: Uint8Array): Promise<{ hash: string }>
}
// Implementations, each behind a network feature flag:
//   beforeHegota  : what the standard account specifies (not public yet)
//   frameTx       : EIP-8141, with the account's VERIFY code or the native scheme
//   aggregated    : EIP-8288, no wallet-side difference
```

```ts
// packages/wallet-evm/src/pq-account.ts
async sendTransaction(tx: unknown, options?: WriteOptions): Promise<TransferResult> {
  const { hash, fee, draft } = await this.transport.prepare(this.address, toCalls(tx), options ?? {})
  const signature = await this.signer.sign(hash, { context: 'evm-frame', chain: this.chain })   // verified before release
  return { hash: (await this.transport.submit(draft, signature)).hash, fee }
}
```

Migration flows, each one function in `packages/wallet-evm/src/pq-migrate.ts` (new):

| Flow | Trigger (RFC 13) | What it sends |
|---|---|---|
| `deployLeanAccount(pqSigner)` | 2a | Deploys the standard account with public key `Q`. |
| `sweepToLeanAccount(account, leanAddress)` | 2a | With Bunker mode: the one transaction a sealed address ever signs. `leanAddress` is added to `isSealedDestination`. |
| `replaceMultisigOwner(safe, owner, leanAddress)` | 2a | Swaps an ECDSA owner for that owner's leanSPHINCS account. |
| `migrateInPlace(account, pqSigner)` | 2c | One ECDSA transaction that stores `Q` and calls `SETCODEFROM`. Irreversible: write kind `'setCode'`. |
| `rotateKey(leanAccount, nextSigner)` | any | Replaces `Q` with the key of the next unused ERC-8499 `account`. |

## 4. Step 3: leanSPHINCS on Tron, Solana, TON and NEAR

**Starts when** a reference vault for a chain passes the EthLib vectors on that chain's testnet (RFC 7.3). The SDK holds no contract code; it pins the vault by code hash. The maintainers take the SDK side up after Step 2 ([issue 83](https://github.com/ultratestbro/anywalletkit/issues/83)); the vaults themselves do not wait for the SDK.

The signing side is ready: `signVaultCall` in the example builds the digest and the signature, and `vaultWouldAccept` is the check a vault performs.

| File | Change |
|---|---|
| `packages/wallet-tron/src/pq-vault.ts`, `wallet-solana/…`, `wallet-ton/…`, `wallet-near/…` (new) | `PqVaultAccount implements IWalletAccount` per chain: reads the vault's nonce and key, builds the payload in the chain's own encoding, signs `pqDigest(...)`, submits through a relayer. The vault address builder calls `assertPqTestnet(chain)` first. |
| `packages/pq-hash/src/digest.ts` | Freeze the digest layout once the vault specification exists (it is marked provisional). |
| `packages/wallet-solana/src/chunked-writer.ts` (new) | Writes 7,740 bytes to a buffer account in several transactions, then calls the vault. Also used for SLH-DSA recovery-key registration. |
| `packages/tx-preview-solana/src/*` | Decoders for the vault program and the recovery-key program. |
| `packages/conformance/src/pq-vault-suite.ts` (new) | `describePqVault`: vectors accepted, bit flips and replays refused, rotation, pinned code hash. |
| `packages/networks/src/types.ts` | `features.leanVault?: { codeHash: string }` per network. |
| Separate repository | The reference vaults: EVM/Tron bytecode, a Solana program, a TON contract, a NEAR contract. |

```ts
// The same shape on every chain; only `encode` and `relay` differ.
export interface PqVault {
  chain: string                      // CAIP-2
  address: string                    // the vault account
  codeHash: string                   // must equal the pinned one, or the account refuses to sign
  publicKey(): Promise<Uint8Array>   // Q, read from the chain
  nonce(): Promise<bigint>
}

async function execute(vault: PqVault, signer: PqSigner, payload: Uint8Array, relay: (payload: Uint8Array, signature: Uint8Array) => Promise<string>): Promise<string> {
  const digest = pqDigest({ domain: 'vault', chain: vault.chain, account: vault.address, nonce: await vault.nonce(), payload })
  return relay(payload, await signer.sign(digest, { context: 'vault' }))
}
```

What the vault itself checks, in every language it is written in:

```text
digest = keccak256( keccak256("anywalletkit/pq-digest/v1/vault")
                  ‖ keccak256(chainId) ‖ keccak256(ownAddress) ‖ uint256(nonce) ‖ keccak256(payload) )
require leanSphincsVerify(Q, digest, signature)      // at most 515 Keccak-f permutations
nonce += 1
execute(payload)
```

Second locks (RFC 8), one function each, in the chain's wallet package:

| Function | Chain | Depends on |
|---|---|---|
| `registerRecoveryKey(account, slhDsaSigner)` | Solana | The recovery-key program's specification (RFC Q6) |
| `vault.requireCosigner(nativeAccount)` | Solana, NEAR | The vault supporting a native cosigner |

## 5. What cannot move: seed proofs

Research track (RFC 9). `packages/seed-proof/` (new) would hold the certificate type, the statement per chain family, and a verifier. No code here: the prover is an open question (RFC Q9), and Solana has announced its own proof for its chain.

## 6. Checks before any mainnet flag

- [ ] An audit plan (who, when, what scope), then the independent audit. No auditor is chosen yet (2026-12-04), and the testnet lock stays until there is one. Scope: the scheme in `pq-hash` against the specification and the Lean 4 reference; the native signer and its agreement with it; the derivation and the seven key types; every rule around signing (contexts, families, digests, the lock, what a stored value may change); `describePqSigner` (can a wrong signer pass it?); and the transaction signing of Step 2. Nothing goes to `main` before the plan and the final key types exist.
- [ ] The leanSPHINCS parameter set is final upstream, and `LEAN_SPHINCS_VERSION` names it.
- [x] One key for every chain, or one per chain family: **one key type string per chain family** (RFC Q2, decided by the maintainers on 2026-12-04).
- [ ] In the EVM contexts the signer takes the transaction and computes the hash inside (Step 2; RFC Section 11, item 13).
- [ ] One spelling per chain for the account in a digest and a commitment leaf (TON raw or friendly, Tron base58 or hex), fixed by each vault's specification (Step 3). Only the EVM spelling is fixed today.
- [ ] Published proposals define the leanSPHINCS key types of ERC-8499, for the EVM family and for the other six (RFC 5.3.1, Q2), `leanSphincsKeyType` returns those strings, and their vectors are in `conformance`.
- [ ] Only then, and in that same release: `PQ_TESTNET_ONLY` becomes `false` (`packages/pq-hash/src/testnets.ts`). Draft keys are not migrated: they were testnet keys.
- [ ] Native signer measured on the reference phone (RFC 5.5 gates).
- [ ] Per chain: the account or vault is published, audited, and pinned by code hash.
