---
title: Introduction
description: What Any Wallet Kit is, who it is for and the principles it is built on.
---

Any Wallet Kit is an open-source SDK for building self-custodial multichain wallets.
One seed phrase gives you accounts on EVM networks, Bitcoin, Solana, TON, Tron, NEAR and Zcash
behind a single account interface. Protocol modules — swaps, cross-chain swaps, staking,
lending, prediction markets, token approvals — are written against that interface, so a wallet
picks the blocks it needs and nothing else.

:::note[Pre-1.0]
The packages are on npm under [`@anywalletkit`](https://www.npmjs.com/org/anywalletkit). Versions are `0.x`:
APIs may still change before `1.0`. The source is on [GitHub](https://github.com/ultratestbro/anywalletkit),
under the [Apache-2.0](https://github.com/ultratestbro/anywalletkit/blob/main/LICENSE) license.
:::

## Who it is for

- **Wallet developers** — ship a multichain wallet (mobile app, extension) without writing
  chain plumbing, derivation, fee models or swap integrations yourself.
- **dApp and Mini App developers** — embed wallet features next to your product
  (an embedded, semi-custodial kit is planned).

## Principles

- **Signer is separate from the account.** The private key lives in a `Signer`. The local
  seed signer is one implementation; a Safe, a hardware wallet, MPC or a backend signer are
  others. The SDK never *requires* a seed.
- **Built for mobile apps.** React Native / Hermes is the primary target and the release
  gate: every chain is tested in the real Hermes VM. Chain and protocol packages are pure
  TypeScript, with no native modules and no polyfill magic; one runtime package installs what
  Hermes is missing. Native code lives only in the optional storage packages
  (`secure-storage-react-native`, `backup-cloud`), which need a development build.
- **Refusals are named, never silent.** When a quote, transaction or route cannot be used,
  you get an error that says why, not a `null`.
- **Zeroize by design.** Everything that holds a key has `dispose()`.
- **One bar for every module.** Each chain and protocol module passes the same conformance
  suite before it ships. Pull requests from outside the core team are not accepted yet; when
  contributions open, a module will get in the same way, with a named maintainer.

## How it fits together

| Layer | Packages | Role |
|---|---|---|
| Core | `core`, `conformance` | Signer and account interfaces, protocol base classes, errors, key derivation, test suites every module must pass |
| Chains | `wallet-evm`, `wallet-btc`, `wallet-solana`, `wallet-ton`, `wallet-tron`, `wallet-near`, `wallet-zcash` | Accounts, balances, transfers, signing and fees per chain family |
| Protocols | `protocol-swap2-*`, `protocol-staking-*`, `protocol-lending-*`, `protocol-prediction-*`, `protocol-approvals-evm` | Swaps and bridges, staking, lending, prediction markets, approvals |
| Orchestration | `kit`, `keyring` | Register chains and modules, look accounts up by chain, enforce policies before every broadcast; many accounts and imported keys |
| Data & safety | `tx-preview-evm`, `history-evm`, `names-ens`, `networks` | Pre-sign transaction review, activity history, ENS names, networks and custom RPCs |
| Runtime | `runtime-hermes` | React Native / Hermes polyfills |

See [Packages](/getting-started/packages/) for the full list.

## For AI agents

The docs are also plain Markdown: [`/llms.txt`](/llms.txt) is the index,
[`/llms-full.txt`](/llms-full.txt) is every page with its code samples in one file, and
[`/llms-small.txt`](/llms-small.txt) is a shorter version.
