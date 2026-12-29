---
title: Upgrading
description: What to change in your app when you move to a new Any Wallet Kit release — the latest security releases first.
sidebar:
  order: 5
---

Versions are `0.x`, so a minor release may change the API. A `^0.y` range never picks up the next minor
release by itself: you take these changes when you bump. Each package's CHANGELOG lists its changes;
the lines marked **Breaking** are the ones that need something from you. This page groups them by what
your app does.

## Next release: post-quantum keys of the Hegota devnet's set, with signing counts

Experimental and testnets only, as before. **Only an app that uses the post-quantum packages has anything to change**;
for every other app this is a `core` release like any other: bump the packages together.

- **Every post-quantum key changes.** leanSPHINCS now follows [`ethereum/lean-sphincs`](https://github.com/ethereum/lean-sphincs)
  at `e03316d`, the parameter set the Hegota devnet verifies (`hegota-devnet-0`, `eip155:705632405`, now in
  `DEFAULT_TESTNETS`). Public keys are 36 bytes, signatures 5,646. Keys and signatures of `pq-hash` 0.1.x
  (`lean-sphincs/v0+c4474ed`) are of another set, and the key types changed with it
  (`anywallet.tech/lean-sphincs/e03316d-testnet/std/<family>`): run `addPqKey` again for every key you made. The keyring
  keeps an old record as it is and says so in the error of `getPqSigner`.
- **Signers count.** A leanSPHINCS key keeps its security level for 340,000 signatures (standard profile). Every
  signer now takes a `PqSignCounter` (`pqSignCounter` of `@anywalletkit/core`) and counts each request, stored before
  the signature exists; past half the limit it refuses with `PqLimitError`. With the keyring there is nothing to
  pass: it keeps the counts in its state. Without it, give every signer of a key the same counter over durable
  storage:

  ```ts
  const counter = pqSignCounter({ storage: countStorage })            // one for the app
  const signer = LeanSphincsSigner.fromSeed(seed, 'evm', { counter })  // was fromSeed(seed, 'evm', 0)
  ```

- **A restored phrase.** A key of an imported phrase may have signed elsewhere: its count is not known. Decide what
  your app does then with `Keyring.load({ …, pqSigning: { onUnknown } })` (warn, or refuse and offer a new key);
  `keyring.pqKeyStatus(accountId, family)` shows a key's count.
- **Renamed.** `PqSigner.lifetime` (a bigint) is `limit` (a number), and signers have a `profile`. `onSign` of
  `externalPqSigner` and `nativeLeanSphincsSigner` is gone: pass `counter`. A signature counts once, also when
  it is computed twice to catch faults (`requestsPerSignature` stays 1). In `describePqSigner`, `expected`
  takes `profile` and `limit`.
- **What is signed.** A 32-byte hash followed by four zero bytes, as EIP-8141's verifier checks it. Verify a signer's
  signature with `leanSphincsVerifyHash(publicKey, hash, signature)`; `leanSphincsVerify` takes the 36-byte message.
- **On a phone** the native signer is rebuilt for the new set (on an iPhone 16 Pro: 108 ms per signature, verified
  in TypeScript before it is released); run `nativeLeanSphincsSelfTest()` once after the update.

## 2026-12-21: CCTP between EVM chains and Solana, both ways

`@anywalletkit/protocol-swap2-cctp` 0.7.0, `@anywalletkit/protocol-swap2-core` 0.22.0, `@anywalletkit/protocol-swap2-router`
0.10.1; every other swap2 provider and `extension-kit` get a patch because they depend on the core. EVM ↔ EVM CCTP
routes are unchanged. USDC now moves between the 19 EVM CCTP domains and Solana (domain 5), Fast and Standard, once you
give the provider a Solana RPC:

```ts
cctpProvider({rpcUrls: {"eip155:8453": BASE_RPC, "solana:mainnet": SOLANA_RPC}})
```

- **EVM → Solana** mints to the recipient's USDC account, so the recipient must be a Solana wallet address, not a token
  account. The claim is on Solana: when the status is `action-required` with `claim.chain: "solana:mainnet"`, call
  `claimSwap2(id, solanaAccount)` with an account that has `sendSerializedTransaction` (wallet-solana:
  `(tx, e) => account.sendSerialized(tx, serializedGuardFromExecution(e))`). Any Solana wallet can pay the claim; it
  costs at most 0.003 SOL of rent (`claimNativeAllowance`) plus the network fee, and the USDC goes to the recipient.
- **Solana → EVM** needs `QuoteParams.sender` (the Solana wallet) on the execution quote. The burn locks about 0.0014 SOL
  of rent in an event account; `reclaimEventAccount` in `@anywalletkit/protocol-swap2-cctp/solana` returns it after 5
  days. The claim is the usual `receiveMessage` on the EVM chain.
- **With a backend** (`remoteProvider`): upgrade the server together with the app. `claimSwap2` now sends the claiming
  account to the provider (`IntentRef.claimer`), and an older server drops it, so Solana claims are refused. Keep
  `...cctpPins` on the stub: it now carries `verifyClaim`, the device's own check of a Solana claim.
- **New in the core** for other two-phase providers: an optional `verifyClaim(ref, tx)` (required for a Solana claim)
  and `claimTargets` for `solana:` chains.

## 2026-12-14: 1inch Classic quotes again

`@anywalletkit/protocol-swap2-1inch` 0.3.3. Bump it; nothing else to change. Since about 2026-12-09 1inch's API
appends an 8-byte tag to the calldata instead of a 4-byte one, and up to 0.3.2 every 1inch Classic quote was refused
as `policy_refused` ("not a canonical router swap() encoding"), so routes through 1inch Classic were missing on every
chain. 0.3.3 accepts a tail of exactly 0, 4 or 8 bytes, which the router never reads, and refuses any other length.
Fusion was not affected. An app that checks quotes from a backend (`oneInchPins`, `oneInchRemotePins`) needs 0.3.3 on
both sides: an older app refuses the newer backend's 1inch quotes.

## 2026-12-11: Relay's own answers are no longer safety refusals

`@anywalletkit/protocol-swap2-relay` 0.1.16. Nothing to change in your app. Nothing new is signed; three refusals
now carry a different `reason`, which matters if you alert on `policy_refused` or `vault_mismatch`:

- **An order Relay signs with no refund on the source chain** is `refund-missing` with `upstream_unavailable` (was
  `policy_refused`). Relay signs one for the burn address `0x…dEaD`; its only refund is the output token on the
  destination chain. Every other address still gets both refunds and quotes as before. An order whose refund was
  removed on the way fails its id instead (`order-id-mismatch`, `recipient_unverifiable`).
- **A route that first swaps on the source chain through Relay's own router** (WETH or ARB on Arbitrum, for example)
  is `tx-target` with `unsupported_pair` (was `vault_mismatch`). A deposit calling any other contract stays
  `vault_mismatch`.
- **The minimum may sit 1 bp past the slippage you asked for**, the rounding allowance every other module already has
  (`slippageFloor`). Relay's minimum sat 1 wei under the exact floor on some routes and was refused.

## 2026-12-10: the router quotes every provider at one slippage when you name none

**Changes behaviour** for requests without a `slippage`, from `@anywalletkit/protocol-swap2-router` 0.10.0. An app
that passes a `slippage` on every quote and execution (for example from `suggestSlippage`) has nothing to do.

The router ranks routes by their guaranteed minimum, `toTokenAmountMin`. Up to 0.9.5 a request without a slippage
reached each provider without one and each module applied its own default: 0 for Stargate, 50 for most DEX modules,
100 for NEAR Intents, 200 for Relay, 300 bps from the spot price for THORChain, the venue's own choice for others.
The minimums of one route list were sized with different amounts of room, so at the same price a venue with a smaller
default ranked ahead and one with a larger default behind.

- From 0.10.0 the router fills one value into such a request before it asks any provider: **50 bps for a same-chain
  swap, 100 bps between two chains** (`defaultSlippageBps` on `RouterSwap2Protocol` and `CrossChainRouter`). The dry
  quote, the route list, the execution re-quote and a picked route (`using(provider)`) are all asked at it, and
  every quote is held to it like to a slippage you name.
- **To keep the old behaviour, set `defaultSlippageBps: false`.** A number sets one value for both kinds of route;
  `{ sameChain, crossChain }` sets each.
- A backend behind `remoteProvider` needs no change: the value arrives in `params.slippageBps` like any caller's.

What to check in your app:

- **Minimums you show for a request without a slippage.** Unchanged: 0x, 1inch Classic, Balancer, CoW, Fynd, Jupiter,
  KyberSwap, Nordstern, Uniswap, LI.FI and Omniston on one chain (50), NEAR Intents (100), Across, CCTP, USDT0 and
  Wrap (no slippage). Lower minimum than before: Curve stable pairs (10 → 50), LI.FI between chains (50 → 100),
  Symbiosis stable and major pairs (10 or 50 → 100), Stargate Taxi (exact → 100). Higher minimum, so a swap that is
  refunded or reverted sooner when the price moves: Relay (200 → 100), THORChain (300 bps from the spot price → 100
  bps from the expected output after fees; a refund there costs the outbound fee), Chainflip where its backend
  recommends more than 1 %, Curve's other pairs and high-impact trades (auto → 50). UniswapX and Layerswap are
  asked for the router's value where they chose their own.
- **Routes that are no longer listed.** A venue whose minimum sits further under its output than the round's
  slippage is refused (`price_check_failed`), exactly as when you name that slippage. Upgrade
  `@anywalletkit/protocol-swap2-1inch` to 0.3.2 with the router: from 0.3.2 Fusion asks its quoter for the round's
  slippage (next entry). Up to 0.3.1 it took the quoter's own spread (about 0.55 % on Ethereum, 1 % on BNB Chain and
  Polygon on 2026-12-03) and held it to 100 bps, so at the router's 50 only Base would stay listed; if you keep 0.3.1,
  set `defaultSlippageBps: { sameChain: 100 }`.
- **A `defaultSlippageBps` you set on a provider or on its pins** (0x, 1inch, KyberSwap, Curve, CoW and others) is
  not reached through the router any more, because the request now always names a slippage. Set the router's.
- **Quote and execute through the same router.** A minimum shown at the router's slippage and executed through a
  provider's own protocol class (on that module's default) can be refused as a floor breach; name the same
  `slippage` in both if you mix them. A quote taken before the upgrade and executed after it can be refused once
  the same way; a fresh quote passes.
- **Tests with stub providers.** A stub that answers with a minimum further under its output than the default is
  now refused: `…: rejected by validation (minDest=… is more than 50 bps under destAmount=…, the router's default
  slippage)`. Size the stub's minimum from `params.slippageBps`, or name a slippage in the test.
- **Stargate compose** (`@anywalletkit/protocol-swap2-stargate` 0.1.10): asked without a slippage, the module now
  gives its Ethereum swap 50 bps where it encoded the quoted output itself; a compose quote's minimum is 50 bps under
  its output (100 through the router). The bridge leg stays exact, and Taxi on its own still quotes an exact minimum.

## 2026-12-10: KyberSwap's, THORChain's and Layerswap's minimum is held to the slippage you asked for

Nothing to change in your code. Until `@anywalletkit/protocol-swap2-kyberswap` 0.3.5 the module asked KyberSwap
for one basis point less slippage than the request named, so a KyberSwap quote's `minDestAmount` sat one basis
point closer to its `destAmount` than any other venue's. A router that ranks by the guaranteed minimum then put
KyberSwap ahead of routes that quoted more, and the tighter minimum made it the first to revert.

- From 0.3.6 the minimum is `floor(destAmount × (10000 − bps) / 10000) − 1`: the requested slippage, less the one base
  unit KyberSwap's build always takes. That unit is inside the rounding the engine's slippage floor allows.
- A KyberSwap quote's `minDestAmount` is therefore about one basis point lower than 0.3.5 showed for the same route.
  If your app keeps a quote and passes its minimum as `minAmountOut` to a later execution, a quote taken before the
  upgrade can be refused once as a floor breach; a fresh quote passes.
- Tiny outputs (under 10,000 base units, where one unit is more than a basis point) are asked for less slippage as
  before.
- The same one-basis-point habit is gone from `protocol-swap2-thorchain` (destinations with more than 8 decimals) and
  `protocol-swap2-layerswap`: both now send the slippage you asked for.
- 1inch Fusion had the same habit, ten times larger. Until `@anywalletkit/protocol-swap2-1inch` 0.3.1 it asked the
  quoter for 10 bps less than your slippage from 1.1 %, and for nothing under 1.1 %, where the quoter chose its own
  spread (0 to 2 bps between stablecoins: a minimum almost at the quote, whatever you asked). From 0.3.2 it asks for
  exactly your slippage at every value (5 bps → `0.05`), so a Fusion quote's `minDestAmount` is about 10 bps lower
  than before from 1.1 %, and lower by up to your whole slippage on a stablecoin pair under it. A minimum kept from
  before the upgrade can be refused once as a floor breach, as for KyberSwap.
- On a small order the Fusion quoter ends its auction a few basis points further than asked, by the order's gas. Such
  an answer is never returned: the module asks again, tighter by that overshoot rounded up to a basis point, at most
  three requests for one quote, then refuses. Budget one to three API requests for a Fusion quote (220 for 180 quotes
  when measured on 2026-12-10). An app behind a backend whose provider sets `defaultSlippageBps`, and whose requests
  name no slippage, uses `oneInchFusionRemotePins({defaultSlippageBps})` in place of `oneInchFusionPins`.

## 2026-12-09: prediction markets, starting with Trueo on Base

Nothing to change in an existing app. `@anywalletkit/core` has a new protocol type and there is one new package.

- **`PredictionProtocol` in core.** Markets on a question with a list of outcomes: `getMarkets` / `getMarket`,
  `buy` / `sell` (shares of one outcome against collateral), `split` / `merge` (collateral into a complete set and
  back), `redeem` (after the result), `getPositions`, each write with its `quote…` twin. `ProtocolType` gains
  `'prediction'`; a `switch` over it that must be exhaustive needs the new case.
- **`@anywalletkit/protocol-prediction-trueo-evm`.** Trueo's binary markets on Base, straight from the contracts: no
  API key, no backend. Trades go through the Uniswap Universal Router `@anywalletkit/protocol-swap2-uniswap` pins for
  Base, with an exact approval to Permit2 and one typed-data signature per trade, so the account needs
  `signTypedData` (without it the module sends a `Permit2.approve` transaction instead).
- **Collateral is TYD, not USDC.** Most Trueo markets are paid in TYD, a share of a vault over USDC whose rate moves;
  `depositCollateral` / `redeemCollateral` convert. Show TYD with its USDC value.
- **Markets are small.** A buy of a few TYD can move the price by tens of percent, and most markets refuse 100 TYD.
  Show the quote's `averagePrice` next to `spotPrice`, and `minShares`, before the user confirms.
- **An `allowlist` policy on Base** must name Permit2, the Universal Router, TYD, USDC (for deposits) and, for each
  market the user acts on, the market and its two outcome tokens, or those writes are refused.
- **Conformance.** `describeProtocolModule` accepts `type: 'prediction'`.
- The module is checked on mainnet by reads and by simulation (`eth_call` and `eth_simulateV1` under a state
  override) and by one funded round trip with 1 USDC (deposit, buy, sells, split, merge, redemption of TYD);
  `redeem` of a win is proven by simulation only. See the package README for what it trusts.

## 2026-12-08: 1inch on Avalanche, Sonic, Unichain, Monad, HyperEVM and Arc

Nothing to change in an existing app. `@anywalletkit/protocol-swap2-1inch` serves Classic Swap and Fusion on six more
chains, fifteen in all.

- **The providers quote there by default**, as with the four chains below: `enabledChains` names a shorter list, and
  Classic Swap needs `rpcUrls` for 43114, 146, 130, 143, 999 and 5042 on the backend. The app and the backend both need
  this release for the new chains.
- **HyperEVM and Arc have a router of their own.** `ONEINCH_ROUTER_HYPEREVM` and `ONEINCH_ROUTER_ARC` are what the
  app approves and calls there; the pins (`oneInchPins`, `oneInchFusionPins`) already name them. The canonical router
  address has no code on these two chains.
- **No native coin on Arc.** Gas on Arc is USDC, and the catalog lists USDC's ERC-20 there, not a native coin: a swap
  of USDC is a token swap with an approval, and a request that names the native coin is refused.
- **A Fusion order with a native-coin output is refused by the app's check where the catalog lists no native coin**
  (`oneInchFusionVerifyBuild`, Arc only). The provider refused it already.

## 2026-12-08: 1inch on Arbitrum, Optimism, Gnosis and Linea

Nothing to change in an existing app. `@anywalletkit/protocol-swap2-1inch` serves Classic Swap and Fusion on four more
chains, nine in all.

- **The providers quote there by default.** `oneInchProvider` and `oneInchFusionProvider` serve every pinned chain
  unless `enabledChains` names a shorter list. To keep the earlier five, pass `enabledChains: [1, 8453, 56, 137, 4663]`.
- **Classic Swap needs an RPC per chain.** An execution quote is simulated before it is signed, so without
  `rpcUrls[chainId]` it is refused on that chain: add endpoints for 42161, 10, 100 and 59144 on the backend.
- **The app and the backend both need this release for the new chains.** The app's pins (`oneInchPins`,
  `oneInchFusionPins`) name a router there only from this release on: an older app refuses a quote on these chains, and
  an older backend gives none. The earlier five chains are not affected.

## 2026-12-08: a typed order's extension on the execution plan

Nothing to change in an existing app. For a typed order whose build has an extension (1inch Fusion, Omniston HTLC
orders), `Swap2ExecutionPlan.source` now carries it: `{kind: "typed-order", typedData, orderExtension}`.

- **A review gate can check the whole order.** The account still signs `typedData` only, but the order's salt commits
  to the extension, and part of the order lives there. A Fusion order with a fee names the settlement contract as its
  `receiver`; who is paid is in the extension. `reviewExecution` can now hold that to the swap from the plan alone,
  for example with `checkFusionOrder(order, plan.source.orderExtension, expected)`.
- **A build whose extension is not hex bytes is refused** before the review.

## 2026-12-07: 1inch and UniswapX

Nothing to change in an existing app. Two new packages, both for same-chain swaps on EVM chains:
`@anywalletkit/protocol-swap2-1inch` (Classic Swap and Fusion) and `@anywalletkit/protocol-swap2-uniswapx`.

- **Both need an API key, and it stays on your server.** Under React Native the providers refuse a key. The backend
  runs the provider behind `createSwap2Handler`; the app runs `remoteProvider` with the package's pins
  (`oneInchPins`, `oneInchFusionPins`, `uniswapXPins`), so every build is checked on the device before it is signed.
- **UniswapX has a minimum order.** The Trading API quotes a UniswapX order only above about 300 to 400 USD of input,
  whatever the token; below that the provider answers no route and another provider takes the swap.
- **UniswapX and Fusion sell ERC-20 tokens only.** To sell the native coin, wrap it first.
- **Deploy the backend before the app**, as the section below says: an app on this release reads a 5xx on `register`
  as "maybe placed".

## 2026-12-04: Permit2 witness orders (UniswapX)

Nothing to change unless your own provider returns Permit2 orders. protocol-swap2-core now signs a
`PermitWitnessTransferFrom` (`UnsignedTx.typedData`), but only for a provider that checks it.

- **A provider that returns one** must implement `verifyPermit2Order(order, expect)` and `permit2OrderSpenders(chain)`.
  The first throws unless the order pays what the swap asks for, and returns the witness rebuilt from its own types
  (that is what the account signs). The second lists the reactors pinned in the package. Without both, or with a
  spender outside the list, the swap is refused before any approval. Behind a backend, pass both through the pins:
  `remoteProvider({name, baseUrl, ...uniswapXPins})`.
- **The Permit2 allowance is shared.** 0x swaps, other open orders and other apps use the same Permit2 allowance. A
  provider may set `UnsignedTx.approvalAmount` to the input plus what the account's open orders still need. The engine
  leaves an allowance that covers it alone, and if the order is not placed it restores the previous value, not 0.
- **The account must read allowances.** A Permit2 order from an account without `getAllowance`, or whose read fails,
  is refused before the review.
- **A lost order registration** throws `Swap2MaybeSentError` with the order's id; nothing is revoked. Behind a backend
  this needs the backend on this release (its `register` answers 502 `maybeSent`). Track the order
  with that id instead of signing again.
- **Deploy the backend before the app.** A `remoteProvider` now reads a 5xx on `register` as "maybe placed" for every
  typed-order provider (CoW and Omniston too), and any other answer as a refusal. A backend on the previous release
  answers 500 when its provider refuses a registration, and an app on this release would read that as maybe placed.
- **Cancel behind a backend.** A `remoteProvider` given `cancelTargets` asks the backend's new `cancel` action for the
  transaction and sends it only to those contracts. Deploy the backend handler from this release before you ship
  such an app.
- **Extension wallets:** pass the provider's reactors as `meta.permit2OrderSpenders` to `reviewSwapPlan`. The sheet
  shows the order (`source.permit2Order`) and warns when its spender is not one of them.

## 2026-12-04: post-quantum signatures, experimental and for testnets only

Nothing to change in an existing app. This release adds the first step of
[RFC 0001](https://github.com/ultratestbro/anywalletkit/blob/main/rfcs/0001-pqai-hash-signatures.md): leanSPHINCS, a
hash-based post-quantum signature scheme, for a wallet to try on testnets. No chain has an account that accepts these
signatures yet; that is the RFC's next steps.

- **Versions.** `core` 0.11.0 adds the `PqSigner` interface and changes nothing that exists. Every package that
  depends on `core` pins its exact version, so each has a patch release: bump them together, as after any `core`
  release. `keyring` 0.4.0 and `conformance` 0.8.0 are minor releases with additions only.
- **New packages.** `@anywalletkit/pq-hash` 0.1.0 is the scheme in TypeScript, checked against the reference vectors:
  the signer, its verifier, and key derivation from the BIP-39 seed the wallet already has, as ERC-8499 does it.
  `@anywalletkit/pq-hash-react-native` 0.1.0 is the native signer for phones: one C file behind an Expo module.
- **In the keyring.** Pass a provider and ask for a key; nothing post-quantum happens until you do:

  ```ts
  import { leanSphincsKeyringProvider } from '@anywalletkit/pq-hash'               // Node, a browser extension
  // import { nativeLeanSphincsKeyringProvider } from '@anywalletkit/pq-hash-react-native'   // a phone

  const keyring = await Keyring.load({ storage, secrets, chains, pq: leanSphincsKeyringProvider() })
  await keyring.addPqKey(account.id, 'evm')
  const signature = await keyring.withPqSigner(account.id, 'evm', (signer) =>
    signer.sign(hash, { context: 'evm-frame', chain: 'eip155:11155111' }))
  ```

  An account has one key per chain family, derived from its seed, so there is nothing new to back up. The stored
  state stays version 1: the keys' public records are an optional field that an older build of your app ignores.
- **Testnets only, in code.** The signers refuse every chain that is not a listed testnet, and there is no option to
  turn that off. The key types say `draft`: a key derived today is not a key of the final scheme. The packages are
  not audited.
- **On Hermes, sign natively.** A signature in TypeScript takes tens of seconds there; the native signer took 125 ms
  on an iPhone, and every native signature is still verified in TypeScript (49 ms) before it is released. Android is
  not verified yet: the native package has not been built into an Android app.
- **For a signer of your own** (an HSM, a backend): wrap it with `externalLeanSphincsSigner` and run
  `describePqSigner` from `conformance` against it.

## 2026-12-04: explicit gas limits for `ownGasEstimate` swaps (KyberSwap out of gas)

On Ethereum a KyberSwap swap of 19 WETH → USDC ran out of gas twice in a row: the engine sent it with no gas limit,
so the wallet's estimate × 1.2 decided, and on routes through oracle-priced pools that estimate was 2–3 times too
low. Upgrade `protocol-swap2-core` 0.19.0, `wallet-evm` 0.9.0 and `protocol-swap2-kyberswap` 0.3.1 together. The
kyberswap package depends on that exact swap2-core version. Without the wallet-evm upgrade nothing changes: the limit
is built on the gas units its `quoteSendTransaction` now reports.

- **What the engine sends.** A call of an `ownGasEstimate` provider (KyberSwap, 0x, Uniswap, CoW eth-flow, Layerswap)
  goes out with `max(the dry run's estimate, txRequest.venueGas) × 1.3 + 100 000`. KyberSwap's `venueGas` is the
  `gas` of its build, a floor and never a ceiling. A limit above 10,000,000 (30,000,000 on Monad, its own
  per-transaction limit) is refused as `policy_refused`, nothing sent. Other providers are unchanged.
- **More native coin for gas.** The native-gas check prices that limit, before the first approval when it can and
  again right before the broadcast. A native "max" swap must leave the limit × the fee cap. Where it used to pass
  you may now see `Swap2InsufficientGasError`; after a mined approval the approval is taken back. A kit `maxFee`
  policy and wallet-evm's `transactionMaxFee` price the explicit limit too.
- **Monad** charges the whole gas limit, so Uniswap and 0x swaps there now cost `estimate × 1.3 + 100 000` instead
  of the wallet's `estimate × 1.2`. A Monad call is refused only above 30,000,000 (an estimate of about 23 million).
- **Behind a backend.** `kyberPins` now declares `ownGasEstimate`, so `remoteProvider({name: 'kyberswap', baseUrl,
  ...kyberPins})` is sent the same way. The backend needs this release of swap2-core to carry `venueGas` in its sealed
  quote. Without it the limit is built on the estimate alone.
- **KyberSwap quotes behind a backend are held to 0.5 % by default.** `kyberVerifyQuote` (in `kyberPins`) used to
  skip the slippage check when the request named no slippage, so a backend's minimum of one unit passed. It now holds
  the minimum to `KYBER_DEFAULT_SLIPPAGE_BPS` (50, the provider's own default). If your backend quotes KyberSwap with
  a wider default, pass `slippageBps` from the app.
- **Your own account implementation:** return `gas` from `quoteSendTransaction` (the gas units the fee prices: the
  transaction's gas limit, else your estimate) to get the explicit limit. Without it such calls keep the earlier
  behaviour.
- **Your own provider:** put the venue's gas figure on `txRequest.venueGas` (decimal string, 21,000–10,000,000) and
  carry it unchanged in `buildDeposit`. A build that changes it is refused.

## 2026-12-03: Relay quotes from `/quote/v3`

Relay retires `POST /quote/v2` on 2027-02-23 (rate limits are cut from 2027-01-09). `protocol-swap2-relay` 0.1.10
quotes from `POST /quote/v3`; the order is verified exactly as before.

- **An API key is now required.** `/quote/v3` answers `401` without one (`key_rejected`). Pass `apiKey` on a server,
  or point `baseUrl` at a proxy that adds `x-api-key`. Status reads stay keyless.
- **A proxy in front of Relay** must let `POST /quote/v3` through (it no longer calls `/quote/v2`); the request body
  has the same fields as before.
- **Fees:** the quote's "Relay fee" is now `swap` + `execution` + `platform` from v3's `fees` — the same total v2
  called `relayer`.

## 2026-12-01: Layerswap

Nothing to change in code unless you opt in.

- **New: `@anywalletkit/protocol-swap2-layerswap`**: Layerswap cross-chain transfers from 45 EVM chains, Solana, TON,
  Tron and Bitcoin to any chain Layerswap serves. Keyless (`layerswapProvider()`; an API key only attributes swaps),
  and `remoteProvider({name: 'layerswap', baseUrl, ...layerswapPins})` behind a backend. Its execution quote creates
  the swap at Layerswap (an unfunded one expires after 6 h), so ask for it when the user is about to confirm. A Solana
  account signs through `sendSerializedTransaction`. See [Swaps → Layerswap](/guides/swaps/#layerswap).

## 2026-11-30: KyberSwap limit orders

Nothing is required: `protocol-swap2-kyberswap` 0.3.0 without the new options sends the same requests as 0.2.0.

- **Limit orders.** `kyberswapProvider({rpcUrls, limitOrders: 'include'})` lets KyberSwap route through its own
  limit orders. They pay where makers post orders above the pools, mostly on long-tail tokens (+15 to +59 bps
  measured on DRV), and their fills outlasted the 30-second quote life in every measurement. This is the setting to
  use when an approval sits between the quote and the swap.
- **RFQ makers.** `rfq: 'include'` adds them, but measured RFQ added at most 7 bps, and a quote through an RFQ maker
  lives 10 s, so a slower review ends in "quote expired". See the package README, "RFQ and limit orders".
- A route through either is marked in `providerData.offchain`. A maker quote or order that no longer fills is
  refused before signing as `quote_expired`.
- `excludeRfqSources` is deprecated; `false` still means both `'include'`.

## 2026-11-28: one block per comparison round, gas estimates, reused allowances

Nothing here needs a change in your app: without the new options the engine and the router behave as before
(protocol-swap2-core 0.18.0, router 0.9.0, every swap2 provider). What you can turn on:

- **One block per comparison round.** Read `eth_blockNumber` once per source chain and pass it as
  `QuoteParams.blockNumber` (or `quoteSwap2Routes(options, {blockNumber})`) to compare on-chain venues at the same
  state. Uniswap, Curve and Balancer honour it (`honorsBlockNumber`) and name it in `Quote.blockNumber`; providers
  that price from an API ignore it. A node without that block refuses as `stale_node` — re-read the block and ask
  again. Leave it off the execution quote. A `remoteProvider` stub forwards it, but honours it only with
  `honorsBlockNumber: true` once your backend runs this release.
- **`Quote.gasEstimate` / `gasEstimateSource`.** The gas the source transaction is expected to use, next to
  `txRequest.gasLimit` (which is unchanged and still what the transaction is sent with). To rank routes by it, pass
  `useGasEstimate: true` to `evmSourceGas` / `swapGasUnits`; off, the router ranks exactly as 0.8 did.
- **`allowanceReuse: "sufficient"`** (engine config, or per call: `swap2(options, {allowanceReuse})`): an allowance
  that already covers the input is used as it is, with no approval and no revoke; the review plan and the result name
  it in `reusedAllowance`. Read what the mode gives up in the protocol-swap2-core README ("Approvals") before you
  turn it on. KyberSwap's generic-build routers stay on exact allowances whatever you set.
- **`revokeUnspentApproval: false`**: an approval this execution made and did not spend is left in place, and the
  error carries it — `leftAllowanceOf(error)`. That error is a copy of the one thrown on the way (same class,
  message, reason and cause), never the value itself; compare by class or `reason`, not by identity.

Wrap (0.5.0): a wrap or an unwrap on Flare, zkSync, Sei or MegaETH went out with a 90 000 gas limit, too little
there; their limits are now 350 000, 500 000, 150 000 and 200 000 (`wrapGasLimit(chainId)`).

## Uniswap 0.5.0: Uniswap v4 (opt-in), the price-impact gate (opt-in)

Nothing to change in code unless you opt in; read the rollout note if you serve Uniswap through `remoteProvider`.

- **protocol-swap2-uniswap (minor):** `v4: "native-in"` quotes a native-coin input on the chain's pinned hookless v4
  pools as well and executes the better of v3 and v4; `v4: "all"` does the same for a token input, through Uniswap's
  SwapProxy (simulated with its approval before the quote); the default `"off"` keeps every quote as before.
  `uniswapPins` now lists the Universal Router 2.1.2 as a call target and the SwapProxy as a call target and a spender,
  and `uniswapVerifyQuote` checks their calls (`uniswapV4VerifyQuote`); the v3 check alone is `uniswapV3VerifyQuote`.
  See [Swaps → Uniswap v4](/guides/swaps/#uniswap-v4).
- **Rollout:** bump the app's pins first, then set `v4: "native-in"` (later `"all"`) on the server. An app on 0.4.x pins
  drops a Universal Router or SwapProxy quote and loses Uniswap on that pair while the server has v4 on.
- **Behind a backend, use `uniswapRemoteProvider({baseUrl})`** instead of `remoteProvider({name: "uniswap", baseUrl,
  ...uniswapPins})`: the same pins, plus `ownGasEstimate`, so the engine sends the account's own gas estimate rather
  than the backend's quoted limit. An app that shares `v4ExtraPools` with its server pins them with
  `uniswapPinsWith({v4ExtraPools})` (the server then sets `v4RankedPools: "extra"`).
- **`maxPriceImpactBps` (opt-in):** refuses a quote that loses that many bps or more to price impact (the larger of the
  1/1000 probe and the spot value loss at one block) as `insufficient_liquidity`; unset, impact stays information.
- **`rpcCallsPerSecond` (opt-in):** at most that many calls to one endpoint a second, each quote's reads sent within 5 s
  of its start (refused `rate_limited` past that). An integer ≥ 13, and ≥ 34 with `v4` on (a lower value throws when the
  provider is made): a server that limits its calls raises it to 34 or more before it turns v4 on.
- **`venueRoutes: "both"` (opt-in, needs v4 on):** the v3 and the v4 route as two Uniswap rows (`routeId` `"v3"` /
  `"v4"`). Behind a backend, set it on the server first, then `uniswapRemoteProvider({baseUrl, multiQuotes: true})` in
  the apps: a `multiQuotes` app against a server without `"both"` gets no Uniswap quote at all.
- **Always on (with v4 off too):** a route whose gas need is above the chain's per-transaction cap, block gas limit or
  (Arbitrum, Robinhood Chain) Nitro's 32M execution cap is ranked out and the next route the chain can carry is quoted
  — a different route and amount from what 0.4.11 may have quoted — and the quote is refused only when no route fits;
  a padded gasLimit above the cap is clamped to it. Per-item RPC errors are retried and refused as `rate_limited` /
  `upstream_unavailable`, never read as "no pool". The provider (and `uniswapRemoteProvider`) declares
  `ownGasEstimate`, so the engine sends each Uniswap call with the account's own gas estimate of that exact call,
  dry-run right before broadcast (a dry run that reverts refuses the swap), never the quoted limit. Activity recognizes
  Uniswap v4 swaps.

## 2026-11-26: KyberSwap

Nothing to change in code unless you opt in.

- **New: `@anywalletkit/protocol-swap2-kyberswap`**: KyberSwap Aggregator same-chain swaps on 18 EVM chains, no
  integrator fee. Keyless, or with an API key kept on your server (`kyberswapProvider({apiKey, rpcUrls})`, and
  `remoteProvider({name: 'kyberswap', baseUrl, ...kyberPins})` in the app). Every build is decoded and checked on the
  device, and simulated before any approval. See [Swaps → KyberSwap](/guides/swaps/#kyberswap).

## 2026-11-23: CoW Protocol, gas in the router's value, Zcash shielded recipients

Nothing to change in code unless you opt in.

- **New: `@anywalletkit/protocol-swap2-cow`** — CoW Protocol same-chain swaps as signed orders on Ethereum, Base and
  Arbitrum, **off by default** (`cowProvider({enabled: true, enabledChains: [8453]})`). Token sells need no gas
  (EIP-2612 permit) or one exact approval; native sells go through eth-flow. A swap is `pending` until a solver fills
  it; `cancelSwap2(id, account, {onchain?})` cancels. Runs on the device, not behind `remoteProvider`. See
  [Swaps → CoW Protocol](/guides/swaps/#cow-protocol).
- **protocol-swap2-core (minor):** resting orders at the engine gate (GPv2 order, EIP-2612 permit and cancellation
  checks), `cancelSwap2`, and `Quote.gasless` (the user signs, a third party sends and pays the gas). A provider's
  `registerSignedOrder` may return the placed order's id. Core minor republishes every swap2 provider (patch).
- **protocol-swap2-router (minor):** optional `sourceGasUsd` (and `evmSourceGas({prices, rpcUrl})`) subtracts each
  route's source gas from its net value; gas comes off every quote of an auction or none. `RankedQuote.gasUsd` /
  `Swap2Route.gasUsd` say what was subtracted. Without it nothing changes.
- **protocol-swap2-omniston (patch):** EVM → TON orders are marked `gasless`, with the order protocol as
  `providerData.approvalAddress`.
- **kit 0.9.2 (released earlier today):** Zcash shielded (`zs1…`), unified (`u1…`) and TEX (`tex1…`) recipients are
  known destinations again; an allowlist no longer refuses them.

## 2026-11-20: CCTP Standard route, a failed dry run after an approval is re-quoted, Permit2 allowances stay

Nothing to change in code. Bump `protocol-swap2-core` to 0.16.0 for fewer approval transactions when a swap fails,
and `protocol-swap2-cctp` for the free Standard route.

- **protocol-swap2-cctp (minor):** quotes carry `routeId: "fast"` or `"standard"`, and `getQuotes` lists Standard (no
  Circle fee, waits for the source's finality: 15–19 min from Ethereum and its L2s, ~30 min from Ink and Morph, hours
  from Linea) next to Fast when it pays out more. Without a `routeId` nothing changes (Fast when offered). A CCTP stub
  behind your server lists both only with `remoteProvider({name: "cctp", baseUrl, multiQuotes: true, ...cctpPins})`.
  Standard's `etaSeconds` now follows the source domain (was ~17–20 min everywhere).

- **protocol-swap2-core 0.16.0:** when the dry run of the swap fails right after an approval the execution mined (a
  node behind the approval's block, a price that moved while it mined), the engine quotes once more on that
  allowance before giving up, like it does when the quote expires during the approval. Expect the `requoting` phase
  and, when the plan changed, a second `reviewExecution` call with `requoted: true` in this case too. One re-quote
  per execution; the allowance is revoked only when that pass fails as well.
- **Permit2 signature transfers (0x) no longer revoke:** after a failed 0x swap the Permit2 allowance stays. Permit2
  moves nothing on it without a fresh signature per transfer. Every other spender is still revoked. An app that
  counted an `approve(…, 0)` after a failed 0x swap sees none now.
- **`simulation_failed` names the revert:** the message reads `(reverted: 0x97a6f3b9 TooMuchSlippage)` when the
  account's error carries revert data (selector, and the name for known errors: 0x Settler, Permit2, ERC-20, Uniswap
  routers), and the node's text as before otherwise. No addresses or amounts.
- Apps pinned to `protocol-swap2-core` 0.15.0: 0.15.1 already signs the 0x permit after the approval, once.

## 2026-11-17: Stargate, Fynd's redeployed router, routes per provider

Bump `protocol-swap2-fynd` now: 0.2.12 and older refuse every Fynd quote. Code that reads an ETA must accept `null`.

- **protocol-swap2-fynd 0.3.0, bump required:** Tycho redeployed TychoRouterV3 on every chain on 2026-11-16 and
  Fynd's API builds every transaction to the new routers, so older versions refuse each quote ("the transaction
  targets 0xe41c…5126, not the Tycho router on Ethereum"). `FYND_CHAINS`, `fyndPins.callTargets` and
  `fyndPins.spenders` now hold only the redeployed routers. A signing allowlist or `knownSpenders` map with a
  hard-coded router address must take the new one (spread `fyndPins` rather than copying addresses). Fynd also runs
  on Arc (5042) and Elysium (99901); a swap with a chain's native coin on either side is refused where the token
  catalog lists no native coin (Arc).
- **protocol-swap2-core 0.15.0, protocol-swap2-router 0.7.0, extension-kit 0.7.0, Breaking (types):** a quote's
  `etaSeconds` may be `null` (no defensible delivery estimate; Stargate quotes carry none), and `RouteSet.fastest` is
  `RankedQuote | null`: `null` when no route has a known ETA. A route list that reads `routes.fastest.…` must check
  it first. A route with an unknown ETA gets no speed bonus and never the `fastest` tag.
- **New package, protocol-swap2-stargate:** Stargate V2 Taxi transfers of USDC, USDT and ETH (and the pinned OFT
  assets) between 15 EVM chains, quoted from the pools, no API key. Off until `enabled: true`. Delivery counts only
  when the destination payout is proven from finalized receipts; cached tokens and undelivered messages get a
  separately reviewed, paid recovery. An opt-in `compose` route bridges into the pinned Ethereum LI.FI receiver and
  swaps into another ERC-20 there. See [Stargate](/guides/swaps/#stargate).
- **Several routes per provider (opt-in):** a provider may return more than one route through `getQuotes`; each
  carries a stable `routeId`, and `using(route.provider, route.routeId)` executes exactly that route (the router keeps
  the provider, path and your `minAmountOut` when it re-quotes an expired quote). Behind a backend, `remoteProvider`
  asks the server's new `quotes` action only with `multiQuotes: true`; a `createSwap2Handler` `guard` that lists the
  actions it allows must add `quotes` for that. Existing single-route providers and `awk1` status ids are unchanged.
- **Durable swap journal (opt-in):** with `operationStore` in the engine config (and a fresh `operationId` per swap:
  both or neither), every step around a signature or a broadcast is written ahead to your storage. After a crash or a
  `Swap2MaybeSentError`, `resumeSwap2(operationId)` reconciles from the journal instead of sending again;
  `recoverSwap2` runs a provider's reviewed, value-bounded recovery (Stargate today).
- **Remote providers:** the client-side build check now runs again after the backend's preflight, so an approval or a
  slow review cannot let a stale build through unchecked. Nothing to change.

## 2026-11-15: Across, `QuoteParams.sender`

Not breaking for existing providers.

- **New package, protocol-swap2-across:** Across Protocol as a swap2 provider — EVM → EVM bridging of the same asset
  (USDC, USDT / USDT0, ETH / WETH, WBTC) between 17 chains through a plain SpokePool `deposit` built and verified on
  the device. It needs an Across API V5 key, kept on a server: run `acrossProvider({ apiKey, rpcUrls })` behind
  `createSwap2Handler` and `acrossRemoteProvider({ baseUrl, maxFeeBps?, rpcUrls?, suggestedFeesUrl? })` in the app (under
  React Native a provider built with `apiKey` throws). The remote provider reads Across's keyless relayer fee from the
  app itself: a browser app's CSP must allow `https://app.across.to` in `connect-src` (or pass `suggestedFeesUrl: null`,
  which leaves only Ethereum, Optimism, Base and Arbitrum to Optimism, Base and Arbitrum). Conventional env names: `ACROSS_ENABLED`, `ACROSS_API_KEY` (the V5 key;
  Across's integrator id and V4 key are not used). Without a key the provider reports itself disabled and quotes
  nothing. Ethereum as a destination is not served yet. See [Across](/guides/swaps/#across).
- **protocol-swap2-core, `QuoteParams.sender`:** the account that signs the source transaction. The engine sets it on
  every execution quote (its own address) and `createSwap2Handler` passes it through; a dry quote has none. A provider
  whose deposit gives its sender more than refunds binds to it instead of `refundAddress` (Across: the depositor can
  sign a speed-up that pays the output elsewhere, so a live Across quote without `sender`, or with a `refundAddress`
  other than it, is refused). A custom server that rebuilds `QuoteParams` field by field must copy `sender`, or live
  Across quotes through it are refused ("a live quote needs the signing account (sender)").

## 2026-11-15: Permit2 signature transfers, and 0x

Not breaking for apps that do not use the new provider: every existing text and check is unchanged.

- **protocol-swap2-core (minor):** the engine can pay a swap with a Permit2 signature transfer
  (`txRequest.permit2Transfer`, used by the new 0x provider). It reads the provider's EIP-712 `PermitTransferFrom`
  strictly, holds it to the swap (Permit2's domain on the source chain, the source token, exactly the input, the
  called contract as the only spender, a deadline at most an hour away, no witness), rebuilds it from local
  constants and signs that — typed data only, before the exact approval to Permit2 goes out. The signature is
  appended to the calldata, the signed call is estimated once the allowance is in place, and it is broadcast with
  the account's own gas estimate, never the quoted limit. A dry run that reverts is `simulation_failed`; one the
  account's RPC does not answer is retried once, then `upstream_unavailable`. A permit never rides with native value
  (`policy_refused`). Its refusals are classified like the others.
- **Custom providers (`CrossChainProvider.ownGasEstimate`):** a provider may declare that its EVM calls (a native-coin
  sale included) go out like a Permit2 call — dry-run from the account right before the broadcast and sent with the
  account's own gas estimate, the quoted limit neither sent nor shown in the plan. 0x does. A custom router or a
  wrapper that copies a provider's members must copy this flag too (protocol-swap2-router does).
- **A custom review screen (`reviewExecution`):** a `call` source may now carry `permit2Transfer`, the JSON typed
  data the account signs right before the call (whose calldata then ends with `uint256(length)` and the signature).
  Show it; `extension-kit`'s `swapApprovalPayload` does (`source.permit2Transfer`). Apps with their own gate that
  pre-approves the reviewed operations must match the permit by its EIP-712 digest and the call by its signed
  structure, not by the unsigned calldata (`extension-kit` `planMatchers` / `evmSignedCallMatcher` do).
- **Accounts:** a Permit2 swap needs an account with `signTypedData`. One without it is refused before anything is
  approved.
- **A swap2 server and its clients:** bump them together before enabling 0x. `createSwap2Handler` keeps
  `permit2Transfer` through the seal, `build` and `preflight` only from this release; a client facing an older
  server refuses the build fail-closed.
- **Signing policies (kit `allowlist`, `knownSpenders`):** the engine's permit is described as a Permit2 transfer to
  the 0x Settler, which rotates. `await zeroExKnownSpenders(zeroex, chainId)` gives `{ [settler]: "0x Settler" }`
  from the resolver your 0x provider reads through: pass it as `knownSpenders` to `describeTypedData` and list its
  keys in the allowlist next to Permit2 and the token, not a fixed address.
- **New package `@anywalletkit/protocol-swap2-0x`:** `zeroExProvider({ apiKey, rpcUrls })` on your server only (under
  React Native it refuses a key), `zeroExRemoteProvider({ baseUrl, rpcUrls })` in the app (see
  [0x](/guides/swaps/#0x)). Conventional flags: `ZEROEX_ENABLED` (dark unless set) and `ZEROEX_API_KEY`. The chain
  table pins, per chain, the Settler deployments the registry named as current and previous when it was pinned
  (`newestLiveNonce`, `previousLiveNonce`): native-coin sales go only to those two, token sales also to the next two
  once they hold code. A custom `chains` entry must name both; update the package (or raise both pins) when 0x
  deploys a new Settler, or native sales on that chain are refused.
- **extension-kit (minor), conformance (minor):** the Permit2 swap is one sheet and three pre-approved operations;
  the behaviour suite runs Permit2 swaps (`createMockAccount({ signTypedData: true })`).

## 2026-11-13: refusal reasons

Not breaking: every refusal text is unchanged. A classified refusal now also carries `reason`, one of the 17
`Swap2RefusalReason` values (see [Refusal reasons](/guides/swaps/#refusal-reasons)).

- **protocol-swap2-core:** `refusalOf(err)` reads it from an error or its `cause` chain. The engine's "no route
  available" (`Swap2QuoteError`) lists each venue's refusal in `refusals`, and its `reason` is their shared one, or
  `no_route`. The engine's own refusals are classified too: the floor and slippage (`price_check_failed`), fee caps and
  the native fee cap (`policy_refused`), an expired quote (`quote_expired`), and the build checks. `onRefusal`
  receives a second argument, `{ reason, retryAfterMs?, httpStatus? }`.
- **A swap2 server and its clients:** `createSwap2Handler` adds `reason` (and `retryAfterMs`, `httpStatus`) to error
  bodies and to `noQuote`. A test that compares a whole body with `toEqual` needs the new field. `remoteProvider`
  puts the reason back on the error, or reads it from the status when the body has none: 429 → `rate_limited`,
  401 / 403 → `key_rejected`, 408 / 425 / 5xx → `upstream_unavailable`. A disabled provider's 403 says
  `policy_refused`, so it is not read as a rejected key. Bump the server and the app together to get reasons from
  the server; either side alone works as before.
- **protocol-swap2-router:** `lastRefusals` and `RouteSet.refusals` hold the same refusals as `lastRejections`, each
  with its `reason` (`refusalsFor(params)` for one auction). With nobody to ask, `lastRefusals` lists the disabled
  venues that serve the route (`policy_refused`), or one `unsupported_pair` entry.
- **Refusals matched by text:** switch them to `reason`. A refusal without one is not classified. A wallet's
  `SimulationError` keeps its own `reason` field (the revert text).

## 2026-11-13: USDT0 dry quotes without an address

`protocol-swap2-usdt0` quotes are dry unless `dry: false`. A dry quote without `destAddress` used to be built for a
stand-in recipient — vitalik.eth between EVM chains, the zero account on Tron and TON — and one without `refundAddress`
for vitalik.eth as the refund address; `buildDeposit` and `preflightDeposit` passed that transaction, so signing it paid
the USDT to vitalik.eth or burned it. The engine's `swap2` never signed one (it re-quotes live with the account's own
addresses).

- **protocol-swap2-usdt0, Breaking:** such a quote is now its price only: no `txRequest`, `providerData.placeholder`
  set to `"recipient"` or `"refund"`, the LayerZero fee still in `providerData.nativeFee`. `buildDeposit` refuses it
  ("swap2: this USDT0 quote was priced for a placeholder recipient … has no transaction to build — quote again with the
  recipient and the refund address"), and so does `preflightDeposit` ("usdt0: this quote was priced for a placeholder
  … has nothing to sign — …"). If your app builds, signs or shows the transaction of a dry USDT0 quote, pass both
  addresses. `quoteSwap2` and `swap2` need nothing.
- **Routers, Breaking:** without `txRequest`, `usdValue` cannot net the LayerZero fee of such a quote, and
  `getBestQuote(params, {requireImmediateExecution: true})` drops it. Pass the account's own address as `recipient` and
  `refundAddress` in dry previews that rank by `usdValue` or need an executable answer.
- **Behind `remoteProvider`, Breaking:** `usdt0Pins` refuse a dry quote that carries a transaction for a request
  without one of the addresses, and hold a price-only one to the input, the floor and the route. Bump the server and
  the app together: an app on 0.4.4 refuses the new server's price-only dry quotes ("the quote carries no OFT call"),
  and the new app refuses a 0.4.4 server's dry quotes with the stand-in's send. Until both are bumped USDT0 is missing
  from dry previews; execution is not affected.
- **Zero-account recipients, Breaking:** `0x000…0`, Tron `T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb` and TON `0:000…0` (any
  spelling) are refused, dry or live: "destination is the zero account — nothing sent there can be recovered". An app
  that used the zero address as a "no recipient yet" value in USDT0 quotes must leave `destAddress` empty instead.

## 2026-11-13: THORChain's rotating inbound vault

THORChain's inbound address moves among its active asgard vaults every few minutes, and public nodes a browser can
reach often trail the quoting node by ~25–28 blocks. `protocol-swap2-thorchain` 0.3.5 and older required the
confirming node's current inbound to equal the quoted vault, so most quotes were refused ("a second node reports
another inbound vault — refused until they agree").

- **protocol-swap2-thorchain:** a confirming node now also confirms the source chain's address of a vault it lists
  as `ActiveVault` and its mimir does not flag compromised or insolvent; a `RetiringVault` never confirms. A node
  more than `confirmMaxLagBlocks` (default 50) behind the quoting node, slower than `confirmTimeoutMs` (default
  2500 ms), redirecting or answering another shape is skipped for the next one. The vault check has its own 8 s
  budget from the moment the quote is in hand, so a slow first `nodeUrl` host no longer leaves it without time.
  Bump; no code change.
- **A proxy in front of a confirming node:** pass `GET /thorchain/lastblock`, `/thorchain/vaults/asgard` and
  `/thorchain/mimir` next to `/thorchain/inbound_addresses`, no query string (`THORNODE_CONFIRM_PATHS` lists them).
  A proxy that answers 404 to the new paths is skipped and the next confirming node is asked, so update the proxy
  before the app.
- **Breaking: a proxy in front of the quoting node (`nodeUrl`):** pass `GET /thorchain/lastblock` without a query
  string too, next to `/thorchain/quote/swap` and `/thorchain/inbound_addresses`. The quoting node's height is what a
  confirming node's lag is measured against; a `nodeUrl` that does not answer it is skipped for the next one, and with
  none left the quote is refused with "THORChain height (/thorchain/lastblock) unavailable from every node that
  answered the inbound addresses".
- **A proxy that rewrites THORNode answers:** keep THORNode's field types. A field of another type (an address or
  router as a number, a halt flag as a string, a `null` entry) is another shape: a confirming node answering it is
  skipped, and a quoting node is unavailable, so the next `nodeUrl` host is asked ("inbound addresses unavailable
  from every node" when none is left). Before, such an answer threw a TypeError out of `getQuote`.
- **Refusals matched by text:** existing texts are unchanged. New ones: "no confirming node is within 50 blocks of
  the quoting node's THORChain height (behind or unreachable) — refused until one catches up", "a second node lists
  the inbound vault as RetiringVault, not ActiveVault — refused" (the status as the node names it), "a second node's
  mimir flags the inbound vault as compromised — refused" (or `insolvent`), "the 8 s confirmation budget ran out
  before a second node could be asked to confirm the inbound vault — retry", "THORChain height (/thorchain/lastblock)
  unavailable from every node that answered the inbound addresses" and, before broadcast, "cannot read THORChain
  height (/thorchain/lastblock) before broadcast from any node that answered the inbound addresses". "… is halted /
  paused on the confirming node" can now name the destination chain too.
- **`thorchainPins().verifyBuild`** (the device's check of a remote build) now applies the same rule, so a rotation
  between your backend's quote and the device's check no longer refuses. It asks every `nodeUrl` node in parallel on
  the same four fixed GET paths, each within `confirmTimeoutMs` (new option, default 2500 ms), and skips a node more
  than `confirmMaxLagBlocks` (new option, default 50) behind the highest THORChain height the nodes report. If the
  device reaches THORNodes through a proxy, that proxy needs the four paths as well. Its texts are unchanged; new
  ones: "a THORNode lists the inbound vault as RetiringVault, not ActiveVault", "a THORNode's mimir flags the inbound
  vault as compromised" (or `insolvent`), "two THORNodes within 50 blocks of the highest THORChain height they report
  could not confirm the inbound vault (behind or unreachable)"; "`<CHAIN>` is halted / paused" can now name the
  destination chain.

## 2026-11-13: LI.FI to Solana, LI.FI Intents and dry quotes

`protocol-swap2-lifi` quotes EVM → Solana routes (Mayan, Polymer CCTP and Chainflip, their Solana recipient read from
the calldata on the device), refuses LI.FI Intents on every route from an EVM chain, and no longer hands out a transaction LI.FI built for a
placeholder address. `protocol-swap2-router` values the quotes that carry no transaction net of their bridge fee.

- **protocol-swap2-lifi, Breaking:** LI.FI Intents (`lifiIntents`) is refused between EVM chains too, not only to
  Solana: its escrowed order names its own oracles, output settler and output amount, none of which is pinned, so its
  escrow could release the input without the delivery. Every cross-chain request from an EVM chain denies it, and a
  remote quote carrying its Diamond call fails `lifiPins` with "a LI.FI Intents order to an EVM chain names its own
  oracles, output settler and output amount, which cannot be checked here — its escrow could release the input without
  the delivery". LI.FI serves those pairs through another bridge (13 of 14 live EVM → EVM corridors still quote); where
  LI.FI Intents is its only bridge LI.FI answers "No available quotes" — Elysium has no cross-chain LI.FI route for now.
  No code change; route Elysium transfers through another provider. Bump the device too: a mobile app or an extension
  that checks remote LI.FI quotes with `lifiPins` still accepts an Intents call until it ships the new version.
- **protocol-swap2-lifi, Breaking:** a dry quote (`dry` not `false`) without `refundAddress`, or a dry EVM → Solana
  quote without `destAddress`, is priced for a placeholder (vitalik.eth, or the public "abandon" account on Solana) and
  now carries no `txRequest`: `providerData.placeholder` says `"sender"` or `"recipient"`, `buildDeposit` refuses it,
  and `lifiPins` refuse such a quote that carries a transaction. If your app built, signed or showed the transaction of
  a dry LI.FI quote, pass both addresses (the sender as `refundAddress`, the recipient as `destAddress`) or quote again
  with them before you build. A dry EVM → EVM quote with a `refundAddress` but no recipient keeps its transaction.
- **Valuing quotes yourself:** a price-only LI.FI quote declares a bridge's native fee on top of the input as
  `providerData.nativeFee` (base units of the source chain's native coin) instead of `txRequest.nativeFee`. The router's
  `usdValue` and `quoteValues` read it when there is no `txRequest` (bump `protocol-swap2-router` with
  `protocol-swap2-lifi`); a `valueUsd` of your own should do the same, or a dry auction without the sender ranks a LI.FI
  route with a bridge fee on its gross output.
- **New: EVM → Solana through LI.FI.** Apps that kept LI.FI away from EVM → Solana pairs can stop doing so. NEAR Intents,
  LayerSwap, Smart Deposits and LI.FI Intents are refused for that direction with named reasons; other Solana bridges
  keep the existing refusal.

## 2026-11-13: an app-set native fee ceiling for swaps

Not breaking, and nothing to do unless you want it: without the new option every swap behaves as before, with the
same caps and the same error texts.

- **protocol-swap2-core, new option:** `nativeFeeCeiling` on the engine config (`RouterSwap2Protocol` and every
  swap2 protocol) lets your app set the cap on the native fee one route charges on top of the input, in place of
  the chain's (0.005 ETH on Ethereum and on chains without a row, 100 CELO on Celo, …). It is called with
  `{ provider, intentId, fromChain, destChain, nativeFee, defaultCap, maxCeiling }` before the review and before any
  approval. A non-negative `bigint` is the cap, `undefined` keeps the chain's. Anything else, a throw, or a value
  above `maxCeiling` (20 × the chain's cap) refuses the swap with a `Swap2ConfigurationError`. See
  [Native fee ceiling](/guides/swaps/#native-fee-ceiling) for the USDT0 → Tron example: provider `usdt0`, destination
  `tron:728126428`, Tron eid 30420 in the intent id, 0.01 ETH on Ethereum and Arbitrum, 300 CELO on Celo.
- **Only `swap2()` applies the cap:** `quoteSwap2` and `quoteSwap2Routes` do not check native fees, as before. A
  route whose fee your hook does not allow is still listed, and its `swap2()` is refused.
- **protocol-swap2-router:** `using(provider)` now runs with the config the router was created with (a frozen copy),
  so the picked route keeps your `nativeFeeCeiling` and `reviewExecution` even if you change the config object later.

## 2026-11-12: Omniston's new TON Escrow Minter

Since 2026-11-10 Omniston quotes TON ↔ EVM orders on a new TON Escrow Minter (rev2),
`EQDybO88l2lrrAmALRUqpmgEE_tuxk510F4Yd4xjbQZxC9IA`. `protocol-swap2-omniston` 0.5.4 and older refuse those quotes
("untrusted TON settlement contract" for TON → EVM, "untrusted ton:-239 settlement contract" for EVM → TON), so TON ↔
EVM routes are gone until you bump. TON → TON swaps are not affected.

- **protocol-swap2-omniston:** the audited table trusts rev2 only, and `DEFAULT_OMNISTON_TON_CODE_HASHES.position`
  pins only the code of the positions rev2 deploys. Bump; no code change. Bump every place that runs the validators,
  not only the server: a mobile app or an extension that checks a remote TON → EVM build or an EVM → TON position on
  the device refuses rev2 until it ships a build with the new version.
- **The old minter is no longer trusted:** `EQAbWJ3Y1HgIIvcMq1prG1anlDC0T3cZlAU7luPT6LmTpmrZ` (rev1) left the default
  table and its position code `e4d5115a…` left the pins. Omniston's quotes moved off it (it still took a few orders on 2026-11-12), and it lacks the
  escrow-code whitelist rev2 checks every order against. A quote or a build that names rev1 is refused with its
  address in the reason; a rev1 output position fails `position-code-hash`.
- **Old rev1 orders need nothing:** activity history still recognizes them (rev1 stays in `OMNISTON_ESCROWS`), and
  `trackIntent` reads no trust table. Every disclosure check refuses a quote older than 6 hours, so a rev1 order
  quoted before the switch (2026-11-10 ~19:00Z) can no longer be closed by any version; it is cancelled after its
  timelocks and the input goes back. The one exception is an EVM → TON order quoted on rev1 less than 6 hours before
  you deploy: it would fail `position-code-hash`. To let it complete, pass
  `positionCodeHashes: ["eb503578b4d9cd791c9c0ecd0da6da4064aae2bcb19d3c924d4001c493386bc5", "e4d5115a321ade7b827e38fb522c20d2f2cd46e4c6b0b5f7dd8b6b096792d77b"]`
  to `createOmnistonTonValidators` until 6 hours after the deploy; that pin trusts no new order. TON → EVM orders in
  flight need nothing.
- **Refund backstops:** a backstop that looks for the input coming back from a minter should read `OMNISTON_ESCROWS`
  too, not only the trusted table: the trusted table no longer has rev1, and your own table may hold a minter the list
  does not. `OMNISTON_ESCROWS` is exported by the package root (`@anywalletkit/protocol-swap2-omniston`), not by
  `/validators`.
- **Your own settlement table:** a `trustedSettlementContracts` table, a `trustedProtocolAddresses` list or an env
  such as `OMNISTON_TRUSTED_SETTLEMENT_CONTRACTS` replaces the built-in table. List rev2 under `ton:-239`, spelled
  exactly as above (TON addresses are compared as strings), and leave rev1 out: listing it trusts rev1 again for new
  orders and does not help close an old one. A custom `positionCodeHashes` needs
  `eb503578b4d9cd791c9c0ecd0da6da4064aae2bcb19d3c924d4001c493386bc5`: without it EVM → TON orders on rev2 fill and
  then fail the check before the secret is disclosed, and are cancelled after their timelocks.

## 2026-11-12: hidden hashes in text messages

A message whose signed bytes are exactly 32 is a blind hash signature (an order or a transfer to a CoW
Protocol `ethsign` or Safe verifier), whatever form it comes in. Until now only the hex form and raw bytes were
caught; text whose UTF-8 encoding is 32 bytes passed as a normal message.

- **kit, Breaking:** an EVM `sign` of such text is `kind: 'typedData'`, `blindHash: true`, `blindHashForm: 'text'`,
  `destinationUnknown: true`, no longer `kind: 'message'`. A `confirm` that turns `blindHash` into a danger screen
  covers it; word it with `blindHashForm` ("This looks like a hidden hash. Signing it may authorize a transfer or an
  order."). Without `confirm`, an allowlist or a blocklist now refuses it. With `confirm`, `confirm` gets it, under
  an allowlist too (the hex and bytes forms stay refused there before `confirm`). The form's type is
  `EvmSignBlindHashForm`. Only a function is a `confirm` hook: `confirm: uiReady ? showSheet : null` (or `false`,
  `0`, `''`) is no hook, and the lists refuse; any other value that is not a function refuses every write with a
  `TypeError`.
- **kit, Breaking:** the blind hash rule follows the account's namespace, not the spelling of the chain it was asked
  for: an EVM account asked for as `eip155`, registered under another key, or wrapped with
  `applyPolicies(account, policies, 'eip155')` now gets all three forms flagged, as an account asked for as
  `eip155:1` already did. For the hex and bytes forms, which passed there as plain messages, that means: `confirm`
  gets `kind: 'typedData'` with `blindHash: true` instead of `kind: 'message'`, an allowlist refuses them with or
  without `confirm`, and a blocklist refuses them when there is no `confirm`.
- **kit, Breaking:** the rules of the account's own namespace apply however you asked for it. An EVM account whose
  chain was not known yet (wallet-evm without `chainId`), asked for under a key that is no chain id of its family —
  your own registration key (`registerWallet('evm', …)`, then `getAccount('evm')` or `getManager('evm')`),
  `applyPolicies(account, policies, 'ethereum')`, another family's id — matched no rule: a blind hash `sign` and
  typed data without `domain.chainId` were signed under an `eip155` allowlist or blocklist. They are judged by it
  now. Under such a key an exact-id rule (`'eip155:1'`) needs the account's chain as under `eip155`. Registering
  EVM wallets under `eip155` or an exact id avoids the question.
- **kit, Breaking:** an account of any chain asked for under a key that is neither a chain id of its family nor its
  namespace (`'evm'`, `'sol'`, `'tonkey'`, `'zec'`) has its writes read on its own chain, not on the key, whether
  its chain was known or not. `confirm` sees the account's chain id (`eip155:1`, `ton:-239`, …) instead of the key,
  and the write is read by its chain's rules. EVM: an ERC-20 recipient in a transaction's calldata is a
  destination (an `eip155` allowlist of the token alone now refuses a transfer to a recipient not on it; a
  blocklist on the recipient refuses it), and `approve({ token, amount: 0 })` on an ERC-20 is a revoke (a revoke skips the allowlist). TON: a
  jetton transfer carries `attachedValue` / `forwardTonAmount` and the jetton is a destination (a blocklist on it
  refuses). Zcash: a recipient padded with a space or U+FEFF is `destinationUnknown` (a blocklist without `confirm`
  refuses it). Tron and NEAR token transfers through a contract, which had no destination there (an allowlist
  refused them, so did a blocklist without `confirm`), now have the token contract and its recipient as
  destinations. An account asked for by its namespace (`getAccount('ton')`) is read as before.
- **kit, Breaking:** a blind hash needs the account's chain like typed data when an exact-id rule of the family
  (`'eip155:1'`) could be the account's own. An account that reports `eip155:unknown` (wallet-evm without `chainId`)
  now asks its RPC for the chain id first (an RPC error comes back as the error); an offline one is refused with
  `PolicyViolationError('chain')`. Until now it was signed without any rule. Pass `chainId`, or ask for the account
  by its exact chain id.
- **kit, Breaking:** an EVM `sign` takes a string or a `Uint8Array` (from any realm, a subclass, a Node `Buffer`
  too). Anything else — an array of numbers, another typed array, an `ArrayBuffer`, `{ raw }` — is refused with
  `PolicyViolationError('method')`; convert it to a `Uint8Array` first.
- **kit, Breaking:** an EVM `sign` of a string with a lone surrogate (a UTF-16 unit U+D800–U+DFFF that is not half
  of a pair) is refused with `PolicyViolationError('method')` before any rule. UTF-8 encoders disagree on such a
  string: the Hermes `TextEncoder` polyfill signs other bytes than the kit counts (32 for 33). Text decoded from
  UTF-8 never has one; a string cut in the middle of an emoji, or built from a `\uD83E` escape, does — cut text at
  a code point. The account is handed the string as it came, as before.
- **kit, Breaking:** both `method` refusals hold for every EVM account behind the policies, even with no rule set:
  every account of a `Wallet` created with `policies` (`{}` included), every account a protocol module is given, and
  an account of a `Wallet` without policies asked for by an exact chain id other than the one it reports. They
  do not touch an account of a `Wallet` without policies asked for by namespace, by a registration key or by the
  chain id it reports: that one is the chain package's own.
- **kit, Breaking:** an EVM `sign` of a `Uint8Array` hands the account a plain `Uint8Array` of the kit's realm,
  copied from the argument's elements: a Node `Buffer` arrives as a `Uint8Array`, a `Uint8Array` from another realm or a
  subclass as one of this realm. Until now the copy kept its class. If your own EVM account calls `Buffer` methods
  on the message, wrap it (`Buffer.from(message)`); wallet-evm does not.
- **extension-kit, Breaking if your sheet has no `blindHash` branch:** such a `personal_sign` reaches the sheet with
  `blindHash: true`, `blindHashForm: 'text'`, also when `allowBlindHash` is off. Until now `blindHash` came only
  with that opt-in, so a wallet that never turned it on may show `blindHash` on the normal message sheet. Add a red
  danger screen for `blindHash` (Reject / Sign anyway) before you bump; a sheet that already has one covers it. The
  hex form is unchanged and now carries `blindHashForm: 'hex'`. The form's type is `PersonalSignBlindHashForm`.

## 2026-11-02: the audit fixes

A second external audit and our own review of the fixes found more places where what is checked and what is signed
could differ. All are fixed. The ones your app has to handle come first.

- **Review (`tx-preview-evm`): two new check codes.** With `expectedRecipient` set and an ok simulation,
  `output-missing` (nothing arrives at the recipient) and `output-foreign` (a third party keeps more than 5 % of the
  output, `detail.address`, `token`, `amount`, `holders`) are reported. An exhaustive `switch` over check codes needs
  both cases. Pass `expectedRecipient` (and the new `expectedOutputToken`) **only for same-chain swaps and sends**: a
  bridge's output never arrives on the source chain, so it would always read `output-missing`.
- **Solana bridges: map the swap expectation with `serializedGuardFromExecution`.** swap2 now sends a `bridgeOut`
  (destination chain, recipient, token, minimum) with every cross-chain serialized leg, and `wallet-solana` holds a
  Mayan order to it. A hand-written mapping that copies only `maxLamportsOut` / `tokenIn` / `maxTokenOut` drops it:
  call `account.sendSerialized(tx, serializedGuardFromExecution(expect))` instead. Solana bridges other than Mayan
  (Relay, LayerSwap, NEAR Intents and LI.FI Intents through LI.FI) carry their recipient in an off-chain order and are
  not recipient-checked on the device.
- **More "maybe sent" errors.** `BroadcastUnknownError` (`maybeSent: true`, `hash`) now also comes from Tron and NEAR
  (an unrecognised node answer, an unnamed JSON-RPC error, a gateway page, "P2P broadcast failed") and from an EVM
  or Tron provider list when an earlier endpoint gave no answer. A successful send always returns the locally
  computed hash. Every send, swap, Earn and dApp path should show "check Activity before sending again" and track
  the hash; never resend by itself.
- **EVM fee-rate ceiling.** Caller-set `gasPrice` / `maxFeePerGas` / `maxPriorityFeePerGas` above 10× the network's
  quote (at least 10 gwei) are refused before signing. `maxFeeRateMultiplier` changes it; `null` turns it off. Fees
  the account fills itself are not affected.
- **Input shapes.** `wallet-evm` refuses a list or a class instance as a transaction; `wallet-btc` / `wallet-zcash`
  refuse it as a spend (`malformed-spend`). A `value` string longer than 300 characters or with whitespace is
  refused. In policies, a raw send's amount is its `value`: a differing `amount` field makes the amount unknown.
- **NEAR.** `signBuilt` runs the same checks as `signTransaction` (dangerous actions need `allowDangerousActions`),
  and every signing path signs the copy it checked. `WriteIntent.accountChanges` lists key, code, stake and account
  changes; show them on the confirm screen. An allowlist refuses such transactions.
- **LI.FI.** EVM bridges that do not bind the recipient on chain (Relay depository, Garden, deBridge DLN, ThorSwap,
  Squid, Symbiosis) are refused and denied in requests, so LI.FI routes those pairs through another bridge. Every
  refund, depositor and fallback address in a bridge's own data must be the sender or the recipient (Superset quotes
  are refused while LI.FI fills them with a third address).
- **Swaps.** A bridge to a destination token the catalog does not list needs `toTokenDecimals` for a Mayan route.
  A minimum that sits exactly at the requested slippage is no longer refused over provider rounding (+1 bp).
- **CCTP.** Without a destination RPC a recorded claim stays `pending` until `claimSwap2` saw it succeed; the id it
  returns then ends in `.ok` and reads `completed`. Keep the id `claimSwap2` returns.
- **New: NEAR Intents credits.** `nearIntentsProvider({recipientType: "INTENTS"})` credits a NEAR Intents
  (near.com) account inside `intents.near` instead of withdrawing to a chain; `"CONFIDENTIAL_INTENTS"` credits its
  confidential balance and needs a 1Click partner `jwt`. Both take `destChain: "near:mainnet"` (an intents token id
  such as `nep141:…` may be the `destToken`) and a recipient that is a named `.near`-style account, a 64-hex implicit
  id or a lowercase `0x` + 40 hex id. The default `DESTINATION_CHAIN` is unchanged.
- **Conformance.** Behaviour fixtures declare `callTargets` and a `decode` that reads who router calldata pays;
  undeclared targets, native value into unknown contracts and unreadable approvals fail the suite.

## 2026-11-02: the 2026-10-31 review fixes

An external review of the 2026-10-30 release found 16 issues; all are fixed. The ones that can change what your
app sees come first.

- **EVM: an ambiguous RPC error on a send is "maybe sent".** `wallet-evm` used to read any numeric JSON-RPC code as
  the node's refusal. `-32603`, `-32005` or a gateway's `-32000` "upstream request timeout" now throw
  `BroadcastUnknownError` (`maybeSent: true`, `hash`); only refusal wording (nonce, underpriced, insufficient
  funds, …) and request-level codes (`-32700`, `-32600`, `-32601`, `-32602`, `-32003`) stay plain errors. Handle it
  as before: check Activity before sending again, track the hash, never resend by itself.
- **TON: back-to-back sends wait for each other.** A second `transfer()` right after the first used to sign the
  same seqno and silently never execute. The account now waits until the first one is in a block (up to
  `pendingSeqnoTimeoutMs`, default 60 s) and otherwise throws "The previous transfer is still pending"; nothing is
  signed. Show it as "try again in a moment".
- **NEAR:** back-to-back sends sign increasing nonces, and `getTransactionReceipt` returns `undefined` until the
  transaction executed (it used to answer `status: 1` while pending; `raw.pending` is gone).
- **EVM `waitForTransaction(hash)`** is new on the account: it waits for the receipt and throws
  `TransactionRevertedError` (`code: 'reverted'`) on a revert. swap2 uses it to wait for approvals and claims.
  A claim proven reverted throws `Swap2ExecutionError`; poll with the id you had and claim again.
- **EVM chains without EIP-1559** now send plain transfers at `gasPrice` (the quote already did).
- **Policies:** with `allowCrossChainTypedData: true`, typed data is also judged by the policies of its
  `domain.chainId`, and `confirm` gets the new `WriteIntent.domainChain`.
- **Review (`tx-preview-evm`):** every native transfer in a batch is a recipient check, and a network error in the
  `eth_call` fallback is `unavailable`, not `reverted`.
- **History:** pending and failed journal intents respect `chains`, `addresses` and `since`; a backend switch no
  longer repeats rows.
- **Swaps and lending:** USDT0 stored-payload claims work through `claimSwap2` (`usdt0ClaimTargets`, also in
  `usdt0Pins`); a CCTP claim with a configured but failing destination RPC reads `pending`, not `completed`; a Kamino
  withdrawal that pays out more than asked is refused before signing.
- **extension-kit:** an empty vault refuses a key that is not its own (`dekCheck` in new envelopes; old envelopes
  open as before).
- **Hardening:** the Hermes `structuredClone` polyfill keeps an own `"__proto__"` key as a key; Tonstakers caps a
  TON node answer at 1 MiB; the example server answers a malformed request target with 400.

## 2026-10-30: the re-audit fixes

A re-audit of the 2026-10-30 release found five more issues; all are fixed. Only the TON one can change what your
app sees.

- **TON: a gateway error on a send is "maybe sent".** `wallet-ton` used to read any JSON error from an endpoint
  as the node's refusal. A gateway's JSON 502 / 504 / 408 or an empty `{}` after the node had taken the message
  surfaced as a plain `NetworkError`, so a retry could pay twice. Now only toncenter's refusal envelope
  (`{ok: false, error}` outside 408/502/503/504, not a timeout) is a refusal; anything else throws
  `BroadcastUnknownError` (`maybeSent: true`, `hash`). Handle it as for EVM: tell the user to check Activity before
  sending again, track the hash, never resend by itself.
- **USDT0 remote quotes are bound to the requested tokens.** `usdt0VerifyQuote` now requires both the source and
  the destination token to be the deployment's USDT / USDT0. Honest routes are unchanged.
- **Fynd remote quotes are same-chain only.** `fyndVerifyQuote` refuses a request whose destination chain differs
  from the source chain.
- **Policies: a class prototype is read as it was.** The snapshot of a write keeps a class prototype (so
  `instanceof` and methods work) but no longer sees fields or methods added to it after the snapshot.
- **`verifyNetwork` caps an answer at 1 MiB** (`MAX_RESPONSE_BYTES`); a larger one fails with `too-large: …`.

## 2026-10-30: the scan fixes

This release fixes all 19 findings of the external scan of 2026-10-30 and makes Jito-style SPL stake-pool
delayed exits work under the default Solana guard again. The sections below are grouped by area.

### Policies, snapshots and EVM nonces

This release fixes six findings of the 2026-10-30 scan in `kit` and `wallet-evm`.

#### Allowance increases are approvals (`kit`)

A raw `increaseAllowance(spender, x)` or `increaseApproval(spender, x)` call reaches `confirm` as
`kind: 'approval'` with the spender in `to` and the increase in `amount` (it was a `send` to the
token, and `increaseApproval`'s spender was never checked by the lists). Show it like an approve.

#### Permit2 is read through its declared schema (`kit`, `wallet-evm`)

The Permit2 approval `confirm` sees — `approvals`, `token`, `amount`, `unlimited`, `to`, `deadline` — comes
only from fields the typed data declares, as Permit2 signs them. A payload whose schema is not Permit2's
(a missing or retyped `details` / `permitted`, both declared, a list where one entry belongs) reaches
`confirm` as the worst case: `unlimited: true`, `approvals: []`; one without a declared `spender` has an
unknown destination, so an allowlist refuses it. `describeTypedData` flags such a payload
`approve-unlimited`. Canonical Permit2 payloads from Uniswap, 1inch and other dApps read as before.

#### Case-sensitive addresses are compared exactly (`kit`)

Allowlist and blocklist entries for Solana (and Bitcoin / Zcash base58, and any namespace without its
own rule) must be spelled exactly as the address: they were compared lowercased, which let a different
Solana key that differs only in letter case pass an allowlist. EVM, NEAR, Aptos and Starknet entries
still match in any case, bech32 Bitcoin / Zcash addresses in either case, Tron and TON in any of their
forms. If your lists hold lowercased Solana keys, store them as the wallet shows them.

#### `nonce too low` from one RPC is not re-signed (`wallet-evm`)

A send whose transaction the node refuses with "nonce too low", and whose hash it says it never saw, was
signed again with the next nonce. The RPC that refused already holds the first signed bytes, so a lying
RPC could broadcast both. Now the account signs again only when at least two distinct configured RPCs
show the nonce mined by another transaction. Otherwise the send throws `NonceConflictError` — a
`BroadcastUnknownError` (`maybeSent: true`, `hash`), with `nonce` and the node's `nextNonce`. Apps should
show "the network didn't confirm — check activity, then retry": keep the operation pending on `hash`,
and let the user send again once activity shows the first transaction is not coming; the account's next
send already skips the refused nonce. With one RPC configured, a stale `pending` nonce now costs one
retry instead of being fixed silently; configure two RPCs to keep the automatic recovery.

### Remote swap pins

- **THORChain memo.** `thorchainPins().verifyBuild` refuses a remote build whose memo is not exactly the
  canonical memo for the request (output asset, destination/refund, limit, affiliate). Your server's
  `thorchainProvider` already builds that memo; nothing to wire.
- **CCTP burn decoded on the device.** `cctpPins` carry `verifyQuote` (`cctpVerifyQuote`): a remote
  `depositForBurn` must burn exactly the input of the source USDC for the recipient on the requested
  domain, with no destination caller and a `maxFee` that leaves the quoted minimum. Spread the pins as
  before.
- **USDT0 send decoded on the device.** `usdt0Pins` carry `verifyQuote` (`usdt0VerifyQuote`): the OFT
  `send` must go to the requested chain's eid and recipient, move exactly the input with a
  `minAmountLD` that keeps the quoted minimum, carry no options or compose message, refund the trader,
  and attach the declared native fee. Spread the pins as before.
- **Wrap call checked on the device.** `wrapPins` carry `verifyQuote` (`wrapVerifyQuote`): only
  `deposit()` with the input as value, or `withdraw(input)` with no value, on the chain's wrapped
  native, for the sender.
- **LI.FI Diamond call decoded on the device.** `lifiPins` carry `verifyQuote` (`lifiVerifyQuote`):
  the same calldata check the server's provider runs on LI.FI's answer — receiver, minimum, input,
  output token, destination chain — runs again in the app, with the input's value and approval.
  Checked against live LI.FI answers on 32 corridors (every route the provider accepts passes).
- **Breaking: a pinned call needs a check of the call.** A remote stub's EVM calldata route — a call on
  a contract its `callTargets` pin — now also needs the app's own check of what the call does:
  `verifyQuote` or `verifyBuild` on `remoteProvider`. Without either, the router and the
  single-provider path drop the route with the reason, and the engine refuses it. Every shipped EVM
  pins export carries one (`lifiPins`, `cctpPins`, `usdt0Pins`, `wrapPins`, `uniswapPins`,
  `balancerPins`, `fyndPins`, `chainflipPins`; `thorchainPins()` checks builds), so spreading the
  pins is enough. If you build `callTargets` by hand, pass a `verifyQuote` or `verifyBuild` that
  decodes the call against the request. Omniston: keep adding
  `verifyBuild: omnistonVerifyBuild(...)` next to `...omnistonPins(...)` — `omnistonPins` alone has no
  check, and the app-supplied `verifyBuild` satisfies this rule. NEAR Intents (`nearIntentsPins`)
  and Jupiter are not affected: they pin no EVM call targets.

### Omniston

- **TON → TON swaps need `validateTonSwapLeg`.** Same-chain TON swaps are advertised and built only with
  `validateTonJettonWallet`, `validateTonSwapTarget` and `validateTonSwapLeg`: the leg check is what proves
  the DEX pays out the quoted token. A server that builds Omniston locally and wires the TON validators one
  by one loses TON → TON routes until it passes the leg check too — use `createOmnistonTonValidators()`
  whole (`omnistonProvider({...createOmnistonTonValidators(), ...})`). On the device,
  `omnistonVerifyBuild` refuses a TON swap body without `validateTonSwapLeg`; spreading
  `createOmnistonTonValidators()` into it, as the guide shows, already passes it.
  `tonSwapPayloadCheck: "report"` keeps building without it as an explicit, temporary opt-in.
- **FULLY_FILLED needs proof.** `trackIntent` reports an Omniston order `completed` only once every
  execution's secret was disclosed or a delivery locator (`locateEvmDelivery`, `locateTonDelivery`)
  found the payout; a feed that says FULLY_FILLED without that stays `pending` and keeps its secrets.
  Keep polling pending orders and keep your refund backstop as before; an order that never shows a
  disclosure or a delivery is closed by TTL or by the backstop, not by the feed.
- **Intent ids carry the quote's digest.** An Omniston intent id now ends its dest segment with
  `#<digest>` of the quote's terms, and a build whose cached quote differs refuses with "quote was
  replaced — request a fresh quote"; a reused quote id with other terms is refused at quote time. Quotes
  issued by the previous version (no digest) are refused on build with "request a fresh quote" — a quote
  is valid for under a minute, so only a quote taken right across the deploy is affected; re-quote.
  Orders already signed keep being tracked and disclosed. If your code splits the id, strip `#…` from
  the dest segment; the quote id, trader and source chain segments are unchanged.

### Chain packages

- **NEAR AddKey permissions are exactly one variant.** `wallet-near` refuses an AddKey whose
  permission is not exactly `{ fullAccess: {} }` or `{ functionCall: { receiverId, methodNames,
  allowance? } }` (`malformed-action`); it used to encode anything else as FullAccess. Keys built
  from the documented shapes are unchanged.
- **Tron history fails instead of hanging on a malformed page.** `listActivity` throws
  `HistoryUnavailableError` when a TronGrid row's `block_timestamp` is not a non-negative integer;
  it used to loop forever. Handle it like any other history outage.
- **Tonstakers derives the tsTON jetton wallet.** The unstake destination is computed on the device
  from the minter's pinned wallet code and must match the node's `get_wallet_address`. The default
  mainnet and testnet deployments need nothing. With a custom `addresses.jetton`, pass that minter's
  `jettonWalletCode`, or `allowUnverifiedJettonWallet: true` to keep the old unchecked behaviour.
- **SPL stake-pool delayed exits reclaim pre-funded slots.** When someone sent SOL to the wallet's
  next delayed-exit slot address, the exit transaction now starts with a System `TransferWithSeed`
  that returns that SOL to the wallet. A signing review shows one extra incoming transfer; nothing
  to change in the app.
- **SPL stake-pool delayed exits sign with the default Solana guard.** `wallet-solana` refused every
  delayed exit (`requestWithdrawal({ mode: 'delayed' })`, e.g. Jito) with `sets-authority` ("funds
  stake account … without making this wallet its staker and withdrawer") unless
  `allowAuthorityChanges` was set. It now takes a stake account the wallet funds as the wallet's
  when an SPL Stake Pool `WithdrawStake` in the same transaction splits into it and names this
  wallet as the user stake authority. Nothing to change in the app; drop any `allowAuthorityChanges`
  you set to work around it. Any other authority or program is refused as before.

### Endpoint checks and CCIP-Read gateways

This release fixes findings of the 2026-10-30 scan in `@anywalletkit/networks` and
`@anywalletkit/names-ens`.

- **`verifyNetwork` refuses redirects.** An endpoint that answers through a redirect fails with
  `redirected: Endpoint redirected to <host>; enter the final URL` — the URL policy judged the address
  that was entered, not where it points. Ask the user for the final URL. A custom `fetch` that cannot
  refuse redirects (it gets `redirect: 'error'`) should report `url` or `redirected` on the response.
  `http-<status>` and `bad-json` errors no longer carry body text.
- **Answer the site generically.** When a site's `wallet_addEthereumChain` endpoint fails the check,
  answer `{ code: -32603, message: "The network's RPC failed the check." }`; show `result.error` on the
  user's own screen only.
- **CCIP-Read answers are capped on the device.** `ensCcipRequest` (behind `ensResolver({ rpcUrl })`)
  reads a gateway's answer to at most 1 MiB and gives each gateway 10 s for the request and the whole
  answer: `ccip: { maxResponseBytes, timeoutMs }`. Real answers are a few KB; nothing to change unless
  you lowered your own limits.
- **On Node, CCIP-Read gateways go through the pinned transport.** With no `ccip.fetch`,
  `ensResolver({ rpcUrl })` on Node asks gateways the way `createEnsCcipHandler` does: DNS answers
  checked, the connection pinned. A gateway host that resolves to a private address — or mixes public
  and private records — is refused. Behind a corporate split-horizon DNS or an outbound proxy, pass
  `ccip: { fetch }`. Browsers are unchanged (no DNS-level check there; use `ensCcipViaProxy` where it
  matters); React Native is unchanged.

## 2026-10-29: remote swaps checked on the device

This release fixes four findings of the 2026-10-28 scan in `remoteProvider` setups. If you run swaps
through your own server:

- **Pins now open the call.** `uniswapPins` and `balancerPins` carry `verifyQuote`
  (`uniswapVerifyQuote`, `balancerVerifyQuote`): the router or Vault call is decoded on the device and
  must be exactly the swap the user asked for — tokens, input, minimum, recipient. `chainflipPins`
  carry `chainflipVerifyQuote`. Spread the pins as before; nothing else to wire.
- **Deposit-address routes need an opt-in.** A remote stub's route that pays an address the server
  names — a deposit address or a plain value send — is refused unless the stub has
  `depositAddressRoutes: true`. `nearIntentsPins`, `thorchainPins()` (Tron) and `chainflipPins` (Tron)
  set it; add `...nearIntentsPins` to your NEAR Intents stub.
- **Remote typed orders need `verifyBuild`.** The engine signs a remote EIP-712 order only after the
  stub's `verifyBuild` ran. `omnistonVerifyBuild` now opens Omniston's EVM orders too, with the order
  extension the server's build carries: deploy the new server before the new app, or remote EVM → TON
  and EVM → EVM orders are refused.

## 2026-10-29: the audit fixes

This release fixes three findings of the 2026-10-29 external audit.

### The signer is no longer a property of an account

Every chain account (`wallet-evm`, `-solana`, `-ton`, `-tron`, `-btc`, `-near`, `-zcash`) keeps its
signer in a private field. `account.signer` is `undefined` now, on the accounts your app gets too,
and `LocalSigner` has no `key()` method at runtime. A protocol module always gets the policy wrapper,
even on a `Wallet` without `policies`; without them the wrapper applies no limits.

What to change:
- `account.signer.kind` → `account.signerKind` (`'seed' | 'key' | 'external'`);
- `account.signer.publicKey` → `account.publicKey`;
- an injected `Signer` you need later: keep your own reference to it;
- tests that patched `account.signer.sign` to count signatures: spy on your own external signer, or
  on `LocalSigner.prototype.sign`;
- do not compare a module's account with `wallet.getAccount(chain)` by identity: it is a wrapper.

### `setProtection` reports an old copy it could not remove

`@anywalletkit/secure-storage-react-native` used to ignore a failed delete of the old copy after it
rewrote a secret. `setProtection(id, 'biometricsOnly')` resolved, `info` and `list` said strict mode,
and the old `biometricsOrPasscode` copy stayed in the Keychain.

Now:
- `setProtection` and `set` reject with `SecureStorageError` code `stale-copy` when the new copy is
  stored but the old one could not be removed;
- `info` and `list` report the weakest protection among the copies still stored;
- the store retries the removal on its next operation, on first use after a restart and in `prune`
  (which rejects with `stale-copy` if a copy still stays).

What to change: catch `stale-copy` where you call `setProtection` and do not show strict mode as on.
Offer a retry: calling `setProtection` again removes the old copy without another sheet. After `set`,
`stale-copy` means the new secret is stored, so do not roll back the account.

### Permit calls in the transaction preview

`@anywalletkit/tx-preview-evm` decodes the calls that grant an allowance without `approve`: an EIP-2612
`permit()` call (the token is the target), Permit2 `permit()` single and batch (the token is inside the
struct) and `increaseApproval`. They now carry `approval`, with the usual `approval-unlimited` and
`approval-unknown-spender` warnings. A Permit2 batch lists every allowance in the new `approvals`
field. A permit body whose arguments can't be read gives the new `approval-unparsed` warning.

What to change: if your review screen maps check codes to text, add `approval-unparsed`. If it shows
`approval`, show every entry of `approvals` when it is set.

## 2026-10-29: names, typed data, Solana and URLs

This release fixes the 2026-10-28 scan. Four changes can need something from you: offchain ENS names
on React Native, typed-data signatures under policies, Solana transactions that create token accounts,
and URLs with a backslash.

### ENS on React Native (`names-ens`)

React Native's fetch follows a redirect whatever `redirect: 'error'` says, so an offchain name's
gateway could redirect the device to a host on the user's network. There, the resolver no longer asks
gateways with the global fetch. **Offchain names (`cb.id`, Basenames, `uni.eth` subnames) fail with
`lookup-failed`** until you set `ccip`. The error's `reason` is `ccip-proxy-required` and its message
says what to set. Browsers, extensions and Node are unchanged.

The safe fix is one route on your server with the new `createEnsCcipHandler`, and the new
`ensCcipViaProxy` in the app:

```ts
// server (Node), behind your auth and rate limits
import { createEnsCcipHandler } from '@anywalletkit/names-ens/server'
const ccip = createEnsCcipHandler()
// POST /ccip: const out = await ccip(JSON.parse(rawBody)); reply out.status with JSON out.body

// app
import { ensCcipViaProxy, ensResolver } from '@anywalletkit/names-ens'
const ens = ensResolver({
  rpcUrl: ETHEREUM_RPC,
  ccip: { fetch: ensCcipViaProxy('https://api.example.com/ccip', { headers: { authorization: `Bearer ${token}` } }) },
})
```

- **The server route** asks only https gateways on public hosts, checks every address the host
  resolves to, connects to the checked one, and never follows a redirect. See
  [Names](/guides/names/#react-native) and the reference server's `POST /ccip`.
- **Without a server**, `ccip: { allowRedirectFollowingFetch: true }` brings direct lookups back and
  accepts that a redirecting gateway can make the device send one blind request.
- **Your own viem `client`:** pass the same options as `ccipRead: createEnsCcipRead({ … })`.
- **A 3xx answer is never used**, on every runtime.

### Policies and typed data (`kit`)

The policies now read typed data that moves value by itself:
- EIP-3009 `TransferWithAuthorization` / `ReceiveWithAuthorization` is a `send` to `to`, with the
  verifying contract as the token and `value` as the amount;
- an ERC-2771 `ForwardRequest` and a `MetaTransaction` are judged by the call they make;
- a 1inch LOP `Order` (the Omniston EVM order) by its settlement contract, and by a `receiver` other
  than the maker.

What this changes:
- **Under an allowlist,** these signatures need their destinations on the list. Typed data the
  policies cannot read is refused: it is `kind: 'typedData'` with `destinationUnknown: true`.
- **Under a blocklist,** unreadable typed data is refused unless you have a `confirm` hook, which then
  sees `destinationUnknown: true`.
- **A blocklisted verifying contract** is refused for all typed data, Permit and Permit2 included. The
  new `WriteIntent.verifyingContract` carries it.
- **`WriteIntent.message`** is now `false` for every `signTypedData`.

See [Policies](/concepts/policies/).

### Solana token accounts the transaction creates (`wallet-solana`)

The guard that simulates what a program does by CPI now also watches token accounts the transaction
creates, such as an associated token account made with `CreateAssociatedTokenIdempotent`.
- A transaction that leaves a close authority or another owner on a token account of this wallet that
  it creates, or a delegate allowance no top-level `Approve` shows, is refused with
  `UnsafeTransactionError` (`sets-authority` / `approves-delegate`).
- Creating this wallet's associated token account for another owner is refused.
- `allowAuthorityChanges` still overrides the guard, for example for a token launch.
- `checkSerialized` asks the simulation only for accounts of the transaction. An address outside it
  keeps its pre-state.

### URLs with a backslash (`networks`)

A WHATWG parser (browsers, Node, the extension) and OkHttp end a host at `\` and drop tabs and line
breaks, so `https://192.168.1.1\admin` was checked as one host and fetched from another. Now a URL with
`\`, a tab, CR, LF or another control character anywhere is refused:
- `checkRpcUrl` answers `not-a-url`;
- `isPublicHttpsUrl` answers `false`;
- a site's `rpcUrls` entry in `wallet_addEthereumChain` is dropped;
- ENS gateway and avatar URLs with one are not used.

If you store user-entered RPC URLs, a saved one with a backslash no longer passes: ask the user to
enter it again.

## 2026-10-28: the modules security release

This release fixes the second 2026-10-27 security scan: 37 findings in the protocol modules. Most of
the changes are stricter checks, so input that used to pass is now refused. Go through the sections for
the packages you use.

### Swaps through your own server (`remoteProvider`)

#### Pins

A remote provider now takes the contracts its calldata may call and approve from your app, never
from your server. Without pins it gets **no EVM calldata route at all**. Jupiter's Solana transactions
need no pins; deposit-address routes such as NEAR Intents need `depositAddressRoutes` since the next
release (above). Every other provider package exports
its pins:

```ts
import { remoteProvider } from '@anywalletkit/protocol-swap2-core/remote'
import { lifiPins } from '@anywalletkit/protocol-swap2-lifi'
import { thorchainPins } from '@anywalletkit/protocol-swap2-thorchain'
import { chainflipPins } from '@anywalletkit/protocol-swap2-chainflip'
import { omnistonPins, omnistonVerifyBuild } from '@anywalletkit/protocol-swap2-omniston'
import { AUDITED_OMNISTON_EVM_ORDER_PROTOCOLS, createOmnistonTonValidators } from '@anywalletkit/protocol-swap2-omniston/validators'

const PINS = {
  lifi: lifiPins,
  chainflip: chainflipPins,
  // Exactly your server's THORChain affiliate and affiliateBps: the memo must carry both as configured
  // there. If your server has no affiliate, use thorchainPins().
  thorchain: thorchainPins({ affiliate: 'your-affiliate', affiliateBps: '30' }),
  // integratorAddress: only if your server's Omniston provider sets one. It is the only referral a TON
  // swap body may name.
  omniston: {
    ...omnistonPins(AUDITED_OMNISTON_EVM_ORDER_PROTOCOLS),
    verifyBuild: omnistonVerifyBuild({ ...createOmnistonTonValidators(), integratorAddress: null }),
  },
}
const remote = (name: string) => remoteProvider({ name, baseUrl: 'https://api.example.com/swap2', ...PINS[name as keyof typeof PINS] })
```

The other pins are:
- `fyndPins`: it carries `verifyQuote: fyndVerifyQuote`, so the quote is also checked on the device;
- `cctpPins`, with its `claimTargets`;
- `uniswapPins`, `usdt0Pins`, `balancerPins` and `wrapPins`.

The reference server's client shows the whole wiring: [Ship a wallet](/build-a-wallet/ship-a-wallet/).

#### The server address

`baseUrl` must be https, or a same-origin path such as `/api/swap2`. Leading spaces and
scheme-relative values (`//host/…`) are refused too. For a server on your own machine during
development, pass `allowInsecureBaseUrl: true`.

#### Typed orders

Typed data is signed only when it is the swap's own order. That means an EIP-712 `Order` that is:
- from the user;
- selling the source token, exactly the input;
- on the swap's chain, to the approval address.

A permit, or any other message from a provider, is refused.

#### TON swaps

- **Attached TON.** A TON message may attach at most the input plus the gas ceiling; for a jetton
  source, the ceiling alone. The ceiling is 1 TON by default. Change it on the swap engine, for example
  `new RouterSwap2Protocol(account, { …, tonGasCeiling })`, not on `remoteProvider`.
- **Jetton source.** It must be a plain TEP-74 transfer of exactly the input to your own jetton
  wallet, so **the TON signer must have `getJettonWalletAddress`**.
- **Server-built bodies.** A TON cell body built by your server is refused unless the app checks it
  (`verifyBuild`; for Omniston, `omnistonVerifyBuild({...createOmnistonTonValidators()})`). It checks
  TON → TON swap bodies and, from omniston 0.3.1, TON → EVM escrow bodies too (`verifyTonEscrowBuild`).
  On 0.3.0 a remote TON → EVM build was refused: upgrade to 0.3.1, and if you turned the route off with
  a `supportsRoute` filter, turn it back on.

#### Omniston quote store

If Omniston runs on your server, give your durable quote store a `claim(quoteId, json)` that writes
only if nothing is stored yet (Redis `SET NX`). Without it, two server instances can race on one quote
id.

### Swap providers in your own process

#### Every provider

When the swap call is itself a token call (`transfer`, `approve`, `increaseAllowance`), it may only
move the source token, by at most the input. It may only pay the user, the deposit address or the
declared spender.

These are refused as the swap call:
- an operator approval (`setApprovalForAll`);
- a Permit2 approval;
- a `transferFrom`;
- calldata that is not hex bytes.

Valid hex that calls an unknown function still goes through as a plain contract call. A router's
calldata is not decoded by this check: each provider checks its own targets.

#### LI.FI

- `apiUrl` must be https; `allowInsecureApiUrl` allows a local mock.
- On an EVM source, every step of the Diamond call is checked:
  - steps must chain;
  - only the input token may be deposited;
  - a bridge without source swaps must bridge the input, less at most 1 % (its `minAmount`). What
    arrives on the destination is still LI.FI's figure.

#### THORChain

- **A second node confirms the vault.** The inbound vault must be confirmed by a second node, at
  quote time and before broadcast. The second node is any node other than the one that quoted.
- **The default nodes** are Liquify (`https://gateway.liquify.com/chain/thorchain_api`) and IBS
  (`https://thorchain.ibs.team/api`). They are run by different operators.
- **With one configured `nodeUrl`**, the default nodes confirm it, unless `confirmNodeUrl` names
  another node; if you name your own, pick one of another operator. A quote is refused when no second
  node answers, or when one reports another vault or router. For a local mock, name a second mock in
  `confirmNodeUrl`, because the public nodes report another vault.
- **https only.** Nodes must be https; `allowInsecureNodeUrl` allows a local mock.
- **Routers are pinned per chain.** Pass `trustedRouters` if THORChain migrates its router before you
  upgrade.

#### Jupiter, Balancer and Fynd

- **Jupiter:** every instruction of a `/build` transaction besides the swap must have one of the
  expected shapes. Anything else is refused.
- **Balancer:** `preflightDeposit` refuses calldata that is not the quote's own batch.
- **Fynd:** `preflightDeposit` refuses a transaction whose target, calldata or value differs from
  the quote's.

Pass the transaction `buildDeposit` returned, unchanged.

### Earn

#### Kamino

Upgrade `@anywalletkit/wallet-solana` together with the Kamino module.

- **Chain reads.** Writes and their quotes (`supply`, `withdraw`, `borrow`, `repay` and every
  `quote…` call) need an account that can read accounts from the chain (`getAccountInfos`), because
  the module checks the API's figures against the chain. Reads do not.
- **Vaults.** On a vault write or quote, an API `tokensPerShare` more than 1 % away from the share
  price computed on chain is refused.
- **Lend `'max'`.** It is refused when the API reports a deposit or debt more than 1 % away from the
  obligation's. APYs and other reads are still the API's.
- **`WITHDRAW_ALL`.** It is deprecated, and Kamino's API now refuses it (above u64). To withdraw
  everything, use the vault's `withdraw({ amount: 'max' })`, which sends the exact share count read
  from the chain.

#### Mellow

- **Vaults picked with `preset`** work as before. A queue Mellow adds after this release needs a
  package update or `config.queues`.
- **Any other vault needs `config.queues`**: the deposit and redeem queues you expect. That includes a
  preset's vault passed only by address as `vault`; pass `preset` for it instead.
- **No queue is trusted on the RPC's word.** Deposits, redemptions, `cancelSupply`, `claimShares`
  and `claimWithdrawals` go only to a pinned queue.

### Approvals

#### `isRevokeTransaction(tx, { targets })`

- Without `targets`, only a Permit2 `lockdown` counts as a revoke.
- Pass the approvals your scan returned, a `Map` from address to standard, or a plain object from
  address to standard (`RevokeTargets`).
- `approve(spender, 0)` is a revoke only on an ERC-20. On an ERC-721 the same call approves
  `spender` for token #0. A bare address list no longer makes it one.
- It never throws.

#### `revoke()` / `revokeAll()`

- **ERC-165 first.** An `'erc20'` revoke first asks the token for ERC-165 (one `eth_call`, with
  CCIP-Read off), so it needs the protocol's provider (`config.provider` or the account's). Without one
  it is refused (`provider-required`).
- **Outcomes:**
  - an ERC-721 is refused (`invalid-approval`);
  - a token without ERC-165 (the call reverts) is revoked as before;
  - a read that fails sends nothing (`source-failed`).
- **`revokeAll()`** applies this per approval: a refused one comes back as that approval's `error`,
  and the others still go out.
- **`buildRevokeTransaction()`** does not check. Run your own ERC-165 read before you batch its
  output.

### Extension kit

- **Method names.** The relay drops a request whose `method` is not a method name: letters, digits
  and `_`, at most 128 characters (`isRelayMethod`). Reject such a request in your injected provider
  with `-32600`, so the page gets an answer instead of a promise that never settles.
- **`setSecret` refuses a key that does not open the vault's secrets** (`locked`). A vault that holds
  no secret yet has nothing to check the key against, so the first `setSecret` after `create`, or after
  the last secret is deleted, must get the key that `create` or `rotateVaultKey` returned. After the
  new `vault.rotateVaultKey(password)`, hand the returned key to `session.unlock`.
- **Re-keying.** `changePassword` keeps the same vault key. After a suspected compromise, offer
  `rotateVaultKey`. It drops the passkeys, so ask the user to add them again: see
  [Extension kit](/guides/extension-kit/).
- **`wallet_addEthereumChain`.** A site's RPC URL is kept only when it is https on a public host
  (`isPublicHttpsUrl`).

### Names, tokens and networks

#### ENS

- **Your own client.** If you pass your own viem `client` to `ensResolver`, create it with
  `ccipRead: ensCcipRead`. With viem's default, an offchain name's resolver chooses URLs the device
  fetches, including addresses on the user's network. See [Names](/guides/names/).
- **https avatars on a public host** come back as written, without a fetch.
- **`ipfs://` avatars** come back through `ipfsGateway`: an origin (`/ipfs/<cid>` is appended) or a
  prefix ending in `/ipfs/`.
- **Every other avatar now comes back `null`:** NFT avatars, and `http://`, `data:`, `ipns://` and
  `ar://` ones. Show your placeholder.

#### Tokens

- **Length.** A user token's symbol is stored trimmed and cut to 32 characters, and its name to 128.
  Longer stored symbols are cut when the table loads.
- **Look-alikes.** The check now also folds ASCII look-alikes ("DAl" reads as DAI) and spacing
  accents.
- **`odd-characters` at `danger`** applies when a symbol has:
  - any letter of a script whose letters pass for Latin ones: Cyrillic, Greek, Armenian, Cherokee and
    others, the whole script (`ЖЛБ` too);
  - small capitals, Roman numerals, enclosed or math letters;
  - characters that hide in text: zero-width, bidi, controls, line breaks, tag characters.

  Emoji (™ included), CJK, other scripts and accented Latin stay a `caution`.

#### Networks

`isPrivateHost` now also treats these as private:
- IPv4 in every ASCII spelling a URL parser accepts (`127.1`, `2130706433`, `0x7f.0.0.1`);
- any host that is not printable ASCII, which a URL parser would map to ASCII (`127.0.0.１`);
- CGNAT and link-local ranges;
- all of 0/8, 192.0.0/24, the 198.18/15 benchmark range, multicast and reserved addresses (224/4 and
  up);
- a numeric host that is no valid IPv4 (`256.1.1.1`);
- IPv6 addresses that carry a private IPv4 one (IPv4-mapped `::ffff:…`, IPv4-compatible, NAT64
  `64:ff9b::…`, 6to4 `2002::…`), IPv6 multicast, and hosts with `%` (an IPv6 zone);
- `*.internal`, `*.home.arpa` and `*.lan`.

What this changes:
- **`checkRpcUrl`** reports them as `local`. http to them is accepted behind `allowHttpLocal`; it used
  to be refused as `http-not-local`. https is accepted as before.
- **`parseAddChainParams`** now drops a site's RPC URL on them, https included, unless
  `allowHttpLocal` is on.
- **For your own fetches,** use the new `isPublicHttpsUrl`. Import it from `@anywalletkit/networks/url`,
  together with `isPrivateHost`, `checkRpcUrl` and `parseUrl`, to leave the catalog out: the package
  root loads it.
- **CCIP-Read is off** in the viem clients the SDK creates (wallet-evm and the protocol modules;
  names-ens has its own filter). A contract's `OffchainLookup` revert, such as a spam token's, no
  longer makes the device fetch the URLs it names.
