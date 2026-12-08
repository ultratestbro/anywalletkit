# @anywalletkit/protocol-lending-lido-evm

[![npm](https://img.shields.io/npm/v/@anywalletkit/protocol-lending-lido-evm?label=npm)](https://www.npmjs.com/package/@anywalletkit/protocol-lending-lido-evm)

[Lido Lend](https://lend.lido.fi) for `@anywalletkit/wallet-evm` accounts: Lido's own lending
protocol on Ethereum, as a `LendingProtocol`. One market today: lend WETH, borrow it against
wstETH, liquidation LTV 98 %.

- **`LidoLendProtocolEvm`**: `supply` and `withdraw` WETH through the market's ERC-4626 vault,
  `fallbackExit` for when the market has no free liquidity, `supplyCollateral`, `borrow`, `repay`
  and `withdrawCollateral` on the core, and reads of the market and of both kinds of position.

No API key and no backend: every read is an `eth_call`, every write a transaction the account
signs. No address comes from a server, an indexer or a lookup: the market is chosen by a preset
key.

## Install

```sh
npm install @anywalletkit/protocol-lending-lido-evm @anywalletkit/core
# or: pnpm add @anywalletkit/protocol-lending-lido-evm @anywalletkit/core  ·  yarn add @anywalletkit/protocol-lending-lido-evm @anywalletkit/core
```

On npm: [@anywalletkit/protocol-lending-lido-evm](https://www.npmjs.com/package/@anywalletkit/protocol-lending-lido-evm), published from the [release workflow](https://github.com/ultratestbro/anywalletkit/blob/main/RELEASING.md) with provenance.

The ABIs, the arithmetic and the rule checks are written for this package from the deployed
contracts' interfaces and behaviour. One dependency (viem).

## Chain and market

Ethereum (`eip155:1`) only, and one market, `'weth-wsteth'` (the default). An account on another
chain, or a read RPC that answers another chain id, is refused (`WrongChain`) before anything
else is read.

## Usage

```ts
import WalletManagerEvm from '@anywalletkit/wallet-evm'
import { LidoLendProtocolEvm, LidoLendRefusalError } from '@anywalletkit/protocol-lending-lido-evm'

const account = await new WalletManagerEvm(seed, { provider: 'https://ethereum-rpc…', chainId: 1 }).getAccount(0)
const lend = new LidoLendProtocolEvm(account) // { market: 'weth-wsteth' }

const market = await lend.getMarket()
// { liquidity, utilization, borrowApy, supplyApy, supplyRoom, isPaused, isFrozen, hasBadDebt, activation: {…}, pinIssues: [] }

// Lender
const q = await lend.quoteSupply({ amount: 10n ** 18n })   // { shares, approvals: 1, proven: 'simulated', fee }
await lend.supply({ amount: 10n ** 18n })                    // approve(vault, exact) → deposit
const mine = await lend.getLendPosition()                   // { shares, assets, withdrawable, fallbackOnly }
try {
  await lend.withdraw({ amount: 'max' })
} catch (e) {
  if (e instanceof LidoLendRefusalError && e.code === 'ExceedsWithdrawable') {
    // e.withdrawable WETH can leave now; the rest only through the fallback exit, partly in wstETH
    const exit = await lend.quoteFallbackExit({ shares: 'max' })     // { loanAssets, collateralSeized, sharesBurned, complete }
    await lend.fallbackExit({ shares: 'max', minLoanAssets: exit.loanAssets, minSharesBurned: exit.sharesBurned })
  }
}

// Borrower
const c = await lend.quoteSupplyCollateral({ amount: 20n * 10n ** 18n })  // { bucket: 'activating', delay, unlockTime, warnings }
await lend.supplyCollateral({ amount: 20n * 10n ** 18n })
const pos = await lend.getBorrowPosition()  // { active, activating, dust, maturity, unlockTime, maxBorrow, debt, healthFactor, … }
await lend.borrow({ amount: 5n * 10n ** 18n })                // once pos.maturity is 'matured' or 'none'
await lend.repay({ amount: 'max' })
await lend.withdrawCollateral({ amount: 'max' })
```

Amounts are `bigint` in base units (WETH, wstETH and the vault's shares have 18 decimals). Every
write has a `quote*` twin that signs nothing. A read-only account reads and quotes; a write on it
throws `ReadOnlyAccountError` before anything is read.

## How Lido Lend works

Lido Lend is a fork of Morpho Blue behind proxies the Lido DAO administers, with a policy
contract per market in front of every action.

- **The core** (`LidoLend`) holds every token and position. Its user-facing functions are Morpho
  Blue's (`supplyCollateral`, `borrow`, `repay`, `withdrawCollateral`, the same market id
  formula), plus `settle`. Before each action it calls the market's **controller**.
- **The vault** (`lendWETHwstETH`, ERC-4626) is the lenders' way in: it supplies their WETH to the
  market and its shares grow with the borrowers' interest, less the market fee (10 % of interest
  on 2026-12-08, paid to the Lido DAO).
- **The controller** holds the rules: a supply cap; collateral that becomes borrowable only after
  a delay; bans from a guardian registry; freeze; pause; and the queue of borrowers a lender's
  exit can be settled against.
- **The oracle** is `wstETH.getStETHByWstETH`: Lido's own accounting rate, with 1 stETH counted as
  1 ETH. No market price is involved.

### Collateral activation

New collateral cannot back a borrow at once. The controller keeps each position's collateral in
three buckets, and `getBorrowPosition` reports all three:

| Bucket | What it is | Can back a borrow | Can be withdrawn |
|---|---|---|---|
| `dust` | a deposit that, with any dust already there, is under the activation threshold (10 wstETH) | no | yes, whole |
| `activating` | collateral inside the timer | no | yes, whole (after the lock, which is 0 today) |
| `active` | everything else | yes, from 10 wstETH up | yes |

- A deposit must be at least 1 wstETH (`DepositTooSmall`). Under the threshold it is held as dust,
  and only while there is no dust yet: onto dust, the next deposit must bring the dust to the
  threshold (`DustNotResolved`). The threshold is compared with the deposit plus the dust only:
  **a 5 wstETH top-up onto 100 active wstETH is held as dust**, and until it is resolved or
  withdrawn every withdrawal must take at least that dust.
- At the threshold the deposit, with the dust, enters the timer. The delay is 2 hours when the
  market saw no recent collateral inflow and up to 8 hours as recent inflow nears 1,000 wstETH; a
  guardian flag or an active suspect report on the account adds 12 hours each. All activating
  collateral shares one timer: a later deposit whose own delay ends later restarts it for
  everything (`restartsTimer`).
- After the unlock time the collateral matures only once the guardians' scan (their "quorum
  frontier", advanced by a heartbeat about once an hour) has passed that time, or 48 hours after
  the timer started, whichever comes first.
- **Maturity is applied lazily.** The controller moves collateral from `activating` to `active` on
  the borrower's next action, so what it stores can be long matured. The module computes the
  maturity itself (`maturity`: `matured`, `waiting-time`, `waiting-guardians`, `frozen`, `banned`,
  `unknown`) and reports `active` as the controller will count it on that next action; `stored`
  keeps the controller's own numbers.
- The 48-hour fallback is counted from the timer's start, for which the controller has no getter.
  The module reads it from the controller's storage (`LIDO_LEND_CONTROLLER_ACTIVATION_SLOT`) only
  when nothing else can decide, and only trusts the read when the same record's amounts and its
  start plus delay equal what the controller's `positionOf` reports. Otherwise `maturity` is
  `unknown`, the collateral is not counted as active, and a borrow is left to the `eth_call`
  proof, which answers with the core's own error.

### Withdrawals and the fallback exit

`withdraw` pays out of the market's free liquidity. Supplied WETH is lent out, so a withdrawal
above what is free cannot be paid: the module refuses it with `ExceedsWithdrawable`, which carries
`withdrawable` (what can leave now) and `alternative: 'fallbackExit'`. It never turns a withdrawal
into a fallback exit by itself.

`fallbackExit` is the vault's exit for that case, and a different trade: it pays what liquidity
covers in WETH and **settles the rest**: it cancels debt of the riskiest borrowers against the
vault's supply and pays the exiting lender their wstETH, at the oracle rate with no bonus. If
wstETH trades under that rate, the lender carries the difference when converting. An exit can burn
fewer shares than asked (the step limit, or no cut left to make), and a settlement reverts while
the riskiest borrower has bad debt (an exit that liquidity covers whole still goes).

- `quoteFallbackExit` returns the vault's own answer in `eth_call`: `loanAssets` (WETH),
  `collateralSeized` (wstETH), `debtCanceled`, `sharesBurned`, `complete`.
- `minLoanAssets` and `minSharesBurned` are the caller's floors: a proof that pays less WETH or
  burns fewer shares is refused (`FloorNotMet`). A proof that pays, at the oracle rate, visibly
  less than the burned shares are worth is refused too (`ValueShortfall`).
- **The floors hold at proof time only.** The vault's own `fallbackExit` takes no minimum, so
  between the proof and the block the split between WETH and wstETH can move (it cannot pay less
  in total at the oracle rate). Lido's bundler adapter enforces minimums on chain; this version
  does not use it (see Out of scope).

## Safety before money moves

- **Every address is a constant** (`pins.ts`), and each call target is one of two: the vault or
  the core. The module approves WETH to the vault (lending), wstETH to the core (collateral) and
  WETH to the core (repayment), nothing else, and gives no `setAuthorization`.
- **The chain is compared with the pins before every write** (`checkPins()`): each of the six
  proxies' EIP-1967 implementation slot; on first use also each proxy's code hash, each
  implementation's code hash and the rate model's; the market's parameters, controller and
  settlement flag on the core; the vault's core, market id, controller and asset; the controller's
  core, market id and guardian registry; the rate router's core and the model it names; the
  oracle's token, and its price against the rate read from wstETH itself (and above zero).
- **What a difference does.** `supply`, `supplyCollateral` and `borrow` refuse with `PinMismatch`
  (`issues` lists every difference): the module does not put money under code it was not written
  against. `withdraw`, `fallbackExit`, `repay` and `withdrawCollateral` go on, with the difference
  in `warnings`: the funds are already there, and these calls are built from the pinned constants
  only. `getMarket().pinIssues` shows the same list.
- **Rules are checked before any approval is sent**, each as a `LidoLendRefusalError` with its own
  `code` and the numbers of the rule (`limit`, `requested`, `until`, `withdrawable`):

  | `code` | Refused |
  |---|---|
  | `WrongChain`, `UnknownMarket`, `WrongToken`, `Unsupported` | another chain; a market key that is not shipped; a token that is not the market's; `onBehalfOf` / `to` other than the account |
  | `PinMismatch` | a deposit, new collateral or a borrow while the chain differs from the pins |
  | `MarketPaused` | everything while the controller is paused (`until`) |
  | `MarketFrozen` | a borrow; a collateral withdrawal while debt remains |
  | `AddressBanned` | a borrow by a banned account |
  | `SupplyCapExceeded`, `AmountTooSmall` | a deposit above the room under the cap (`limit`), or one that mints no share |
  | `ExceedsWithdrawable` | a withdrawal above the free liquidity (`withdrawable`, `alternative`) |
  | `BadDebt`, `FloorNotMet`, `ValueShortfall`, `NothingToExit` | a fallback exit that needs settlement while bad debt blocks it; one whose proof is under the caller's floors, under the shares' worth, or burns nothing |
  | `DepositTooSmall`, `DustNotResolved` | a collateral deposit under the minimum, or onto dust without reaching the threshold |
  | `CollateralNotMatured` | a borrow that needs collateral still activating (`until`) |
  | `BelowActivationFloor` | a borrow with under 10 wstETH active; a withdrawal that would leave a position with debt under it |
  | `InsufficientCollateral`, `InsufficientLiquidity` | more debt than the active collateral backs at 98 %; more than the market holds |
  | `InactiveCollateralNotCleared`, `ActivatingCollateralLocked` | a withdrawal of part of the dust and activating collateral; of locked activating collateral |
  | `NoPosition`, `ExceedsDebt` | nothing to withdraw or repay; a repayment above the debt |

  More than the wallet or the position holds is core's `InsufficientFundsError`.
- **Every write is proven before it is sent.** With no approval pending, the transaction runs in
  `eth_call` from the account. With one pending, the approval and the transaction run together in
  one `eth_simulateV1` block first, so a transaction the chain would refuse is known before the
  approval is paid for; after the approval is mined the transaction is proven again with
  `eth_call`. A quote says which it got in `proven`: `call`, `simulated`, `rules` (the node does
  not serve `eth_simulateV1`: the rule checks stand alone until the approval is mined) or
  `unfunded` (the account does not hold the tokens, so nothing could be run). Reverts are decoded
  into the controller's, the vault's and the core's own error names.
- **Approvals are exact, and none is left behind.** A deposit, a collateral deposit and a
  repayment of an amount approve exactly that amount, which the call spends. `repay({ amount:
  'max' })` repays by shares so no debt remains; because interest accrues until the block, its
  approval covers the debt plus one hour of interest, and once the repayment is mined the module
  sets what is left back to 0 with one more transaction (`revokeHash`).
- **An approval is not stranded.** A receipt read that fails is asked again until
  `waitTimeoutMs` (default 180 s): one refused request does not leave an approval without its
  action.
- **Interest moves between the plan and the block.** `maxBorrow`, `maxWithdrawCollateral` and a
  collateral withdrawal from a position with debt leave room for an hour of interest on the debt.
  A result reports the numbers of the plan and of the last proof, not a reading of the mined
  transaction. Borrowing all of `maxBorrow` puts a position at the liquidation threshold: show
  `healthAfter` before a borrow.

## What you trust

In plain words, what can go wrong outside this module's checks. Every role and number below was
read on Ethereum on 2026-12-08; "Lido's docs" marks what was not.

- **The Lido DAO can replace every contract.** The core, the vault, the controller, the oracle,
  the rate router and the guardian registry are upgradeable proxies whose admin is the Lido DAO
  Agent (`0x3e40…9C8c`). An upgrade can change any rule, the oracle included, so it is full power
  over the funds; none of the proxies has been ossified. The module notices an upgrade (the
  implementation slot is read before every write) and then refuses new money and warns on exits;
  it cannot protect money already inside. Lido's docs describe the path of an upgrade (a DAO
  vote, Dual Governance); this package did not verify its delays.
- **A committee can freeze, a committee can pause.** The freezer role is held by a dashboard
  contract (`0xC3C2…15D7`) whose steward for this market is a Safe with 3 of 7 signers: it can
  freeze the market at once (no new borrowing, no collateral maturing, no collateral out while
  debt remains), and only the core's owner contract can unfreeze. The pauser role is held by a
  circuit breaker (`0xd0A8…3afd`, registered pauser a Safe with 3 of 6 signers, pause length
  21 days) and by a second contract (`0x7914…2d24`), which alone can resume early: a pause stops
  every action, **repayment and withdrawal included**, while interest keeps accruing. Freeze and
  pause were simulated against mainnet: the module reports them (`isFrozen`, `isPaused`,
  `pausedUntil`) and refuses what they block.
- **One guardian can ban an address from borrowing, and one key can act for it.** The registry
  has one guardian (the same 3-of-7 Safe) and a quorum of 1, and that guardian has a delegate
  (`0xB377…3651`) that is an address without code: a plain key that can flag accounts and send
  heartbeats in the guardian's name. A banned account cannot borrow and its collateral never
  activates; it can still repay and withdraw. The heartbeats gate every activation: if they stop,
  collateral activates 48 hours after its timer started instead of 2 to 8.
- **A lender can be paid in wstETH.** At full utilisation the only exit is `fallbackExit`, and
  the oracle counts stETH at par. On the pin date the market held 1,020.6 WETH of supply against
  905.9 borrowed (114.7 free), and one supplier held about 98 % of the supply: if it leaves, every
  other lender's exit goes through settlement until borrowers repay.
- **A borrower can be settled without asking.** When a lender exits through the fallback and
  this position is the riskiest, part of its debt is cancelled and collateral of the same oracle
  value is taken: no penalty, but the leverage is unwound. `getBorrowPosition` shows
  `isNextToSettle` and `settlementCut`. Liquidation is at 98 % LTV with an incentive of about
  0.6 %, on the accounting rate: a position moves with staking rewards, slashing and interest, not
  with the market price of stETH.
- **Bad debt is shared.** A liquidation that leaves debt behind writes it off against all
  suppliers, and while the riskiest borrower has bad debt no fallback exit can settle.
- **Rates and limits can change without an upgrade.** The rate router's owner or manager can
  route the market to another model (the module then refuses new money: `rate-model`), the
  model's curve parameters can be replaced (the module reads the live rate for every quote), and
  the cap, the activation and settlement parameters and the fee (up to 25 %) are set by roles on
  the controller and the core. The module reads the parameters on every call; none is hard-coded.
- **The read RPC.** Everything is read through one RPC. Call targets and market parameters are
  constants, so a lying node cannot redirect a transaction; it can misstate a quote or a
  position. Use an endpoint you trust.

## How each pin was verified

On 2026-12-08, at block 26,587,131, through three RPC operators (ethereum-rpc.publicnode.com,
ethereum.reth.rs, rpc.mevblocker.io) that agreed on every value:

- the six proxies carry one runtime code (`OssifiableProxy`, 2,018 bytes); each one's EIP-1967
  implementation slot, that implementation's code hash, and its admin slot (the Agent);
- `core.idToMarketParams(id)` returned WETH, wstETH, the oracle, the rate router and 98 %; those
  five hash to the pinned id; `marketController(id)` is the controller; `isSettlementEnabled(id)`;
- the vault's `LIDO_LEND()`, `marketId()`, `controller()`, `asset()`; the controller's
  `LIDO_LEND()`, `marketId()`, `guardianSignals()`; the router's `MORPHO()` and `marketIrm(id)`;
  the oracle's `WSTETH()` and `price() == wstETH.getStETHByWstETH(1e36)`;
- the controller's activation records against `positionOf` for the eight borrowers then in the
  settlement queue (two with a running timer: start + delay equalled the unlock time);
- every address against Lido's own list at docs.lido.fi/lend/deployed-contracts (the Agent,
  wstETH: docs.lido.fi/deployed-contracts).

Source verification, from Sourcify the same day: the core, vault, rate router and guardian
registry implementations and the rate model are `match` (creation and runtime bytecode; not
`exact_match`, so the metadata hash is not confirmed). **The controller and oracle
implementations are not on Sourcify**; Blockscout lists them as partially verified. This package
did not rebuild any bytecode from source and did not read the audit reports Lido's docs list.

`scripts/verify-live.mjs` repeats all of it, and the module watch (`watch.json`) reads the same
addresses and getters daily.

## Reads

| Method | Returns |
|---|---|
| `getMarket()` | Totals with interest accrued to the block, oracle price, free liquidity, utilisation, borrow and lender APY, fee, supply cap and room, `isPaused` / `pausedUntil`, `isFrozen`, `hasBadDebt`, the activation and settlement parameters, the guardians' count, quorum and frontier, `pinIssues` |
| `getLendPosition(address?)` | Shares, their worth, `withdrawable` now, `fallbackOnly` (the part only the fallback exit can service) |
| `getBorrowPosition(address?)` | Collateral as `active` / `activating` / `dust`, `maturity`, `unlockTime`, `guardianFallbackTime`, debt, LTV, health factor, liquidation price, `banned`, `isNextToSettle` and `settlementCut`, `maxBorrow`, `minWithdrawCollateral` / `maxWithdrawCollateral` |
| `getActivationDelay(amount)` | Where a deposit of that amount would land and how long it would activate (an estimate: the inflow moves with every deposit) |
| `getActivationTimer(address?)` | Start and base delay of a running timer, or null when it cannot be read and matched |
| `checkPins()` | Every difference between the chain and the pins |

The interest and share arithmetic is the module's own (`accrue`, `toAssetsUp`, …, exported);
`verify-live` holds it equal to the controller's and the vault's own figures at one block.

## Out of scope

- **Lido's Bundler3 paths**: native ETH in and out, stETH as collateral, bundles (repay and
  withdraw in one transaction), the fallback exit with on-chain minimums. They need a standing
  `setAuthorization` for Lido's adapter on every market of the core. Convert first
  (`@anywalletkit/protocol-swap2-wrap`, `@anywalletkit/protocol-staking-lido-evm`).
- Lending straight to the core, `settle`, `setSettlementLtv`, liquidations, flash loans.
- A loop helper: each round waits 2 to 8 hours.
- Other markets (none is on mainnet), and Lido's indexer: the module has no HTTP client at all.
- `onBehalfOf` / `to` other than the account.
- Lido's Hoodi test deployment is not a preset. `{ deployment }` takes a complete test deployment
  (every address, implementation and code hash) on any chain but Ethereum, and runs the same
  checks against it.

## Tests

```sh
pnpm --filter @anywalletkit/protocol-lending-lido-evm test         # offline
pnpm --filter @anywalletkit/protocol-lending-lido-evm verify:live  # read-only, Ethereum mainnet
```

- **Offline** (`tests/`): a fake chain that models the core, the vault and the controller's
  rules as one state machine (`fake-chain.ts`); every pin comparison broken one at a time
  (`checks.test.ts`); every refusal (`refusals.test.ts`, `borrower-refusals.test.ts`, where each
  borrower rule is also put to the fake core, which must refuse the same call); the paths and what
  they send (`lender.test.ts`, `borrower.test.ts`); the arithmetic against figures recorded from
  mainnet (`math.test.ts`); the conformance suite; 16 activity fixtures recorded from mainnet and
  5 negatives.
- **Live** (`scripts/verify-live.mjs`), read-only, public RPCs, no key: the pins; the module's
  accrual against the controller's debt figure and the vault's `totalAssets()` at one block; then
  the module's own methods for throwaway addresses by `eth_simulateV1`, each "sent" transaction
  replayed before every later read, tokens moved out of real holders (Aave's aToken contracts)
  inside the simulation, time moved by block overrides, balances read before and after:
  - supply, withdraw an amount, withdraw everything an hour later;
  - a second address borrows all free liquidity but 3 WETH; `withdraw` is refused with the
    withdrawable amount; `fallbackExit` pays 3 WETH plus wstETH for the rest, as quoted;
  - each borrower rule, and for each the core's own answer to the same call;
  - a guardian heartbeat, the freeze, the pause and a ban, applied inside the simulation from
    the addresses that hold those powers.

## Status

2026-12-08: built, offline tests green, live read-only verification on Ethereum mainnet
including the simulated executions above (135 checks). **No transaction with funds was made.**
Nothing in this package has been sent to the chain by its authors: every figure above is a read
or a simulation.

Not proven, by simulation or otherwise:

- anything a simulation cannot show: a transaction really mined, its gas, a wallet's own signing
  path, the revoke after a full repayment as three real transactions;
- the guardian-fallback timer read inside the simulated runs: a simulation cannot serve the
  controller's storage, so there the module reported `maturity: 'unknown'` and its `eth_call`
  proof decided. The read itself was checked against the two live borrowers with a stored timer;
- a guardian's real behaviour: the heartbeat was impersonated inside the simulation;
- a fallback exit that stops part-way on mainnet state, and one blocked by bad debt: both are
  covered offline only;
- the activating lock (`activatingLockDuration` is 0 on mainnet) and the suspect-report
  surcharge: offline only;
- Lido's Hoodi deployment: its core proxy and implementation carry the same code as mainnet's;
  nothing else of it was read.

## Activity

`describeActivity(tx, { own })` labels Lido Lend transactions on Ethereum for a wallet's history,
offline and synchronously:

- **The vault**: `deposit` / `mint` → `supply` (`"Supplied WETH"`), `withdraw` / `redeem` →
  `withdraw`, `fallbackExit` → `withdraw` (`"Exited to WETH and wstETH (fallback exit)"`, both
  assets shown as received).
- **The core**, when the call's market parameters hash to the pinned market id:
  `supplyCollateral` → `supply` (`"Supplied wstETH collateral"`), `withdrawCollateral` →
  `withdraw`, `borrow` → `borrow`, `repay` → `repay`; `setAuthorization` → `approve` / `revoke`.
- **Approvals**: WETH to the vault or the core, wstETH to the core, the vault's shares to one of
  Lido's two bundler adapters → `approve` (`revoke` for 0).
- **lend.lido.fi's bundles**: a `multicall` on Lido's own Bundler3 whose calls all go to its two
  pinned adapters is named after the action inside (`"Supplied ETH"`, `"Borrowed ETH"`, `"Repaid
  ETH and withdrew wstETH collateral"`, …). Labelling only: the module never builds a bundle.
- **Through another contract** (a Safe, a multicall): vault shares minted to or burned from the
  wallet → `supply` / `withdraw`.
- **Null** otherwise: another market on the same core, Morpho's own contracts and vaults, other
  ERC-4626 vaults, every chain but Ethereum.

Not labelled: borrower actions made through another contract (a Safe repaying or posting
collateral moves no token the receipt ties to the market for the wallet). A history source that
reads only the receipt does not see native ETH paid out inside a bundle, so those rows carry the
title without that amount.

`@anywalletkit/protocol-lending-morpho-evm` also labels a direct deposit into, or redemption from,
any ERC-4626 vault whose shares are minted to the wallet on a Morpho chain as "Morpho Vault": in a
kit, register this module before it.
