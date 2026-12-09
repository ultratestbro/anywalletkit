# @anywalletkit/protocol-prediction-trueo-evm

[![npm](https://img.shields.io/npm/v/@anywalletkit/protocol-prediction-trueo-evm?label=npm)](https://www.npmjs.com/package/@anywalletkit/protocol-prediction-trueo-evm)

[Trueo](https://trueo.com) for `@anywalletkit/wallet-evm` accounts: binary prediction markets on
Base, held entirely by contracts. The first module of the SDK's `PredictionProtocol` type.

- **`TrueoPredictionProtocolEvm`**: list markets, `buy` and `sell` YES / NO shares, `split`
  collateral into a complete set and `merge` it back, `redeem` after the result, read positions,
  and move between USDC and TYD (the collateral most markets use).

No API key and no backend: every read is an `eth_call`, every write a transaction the account
signs. No address comes from a server.

## Install

```sh
npm install @anywalletkit/protocol-prediction-trueo-evm @anywalletkit/core
# or: pnpm add @anywalletkit/protocol-prediction-trueo-evm @anywalletkit/core  ·  yarn add @anywalletkit/protocol-prediction-trueo-evm @anywalletkit/core
```

On npm: [@anywalletkit/protocol-prediction-trueo-evm](https://www.npmjs.com/package/@anywalletkit/protocol-prediction-trueo-evm), published from the [release workflow](https://github.com/ultratestbro/anywalletkit/blob/main/RELEASING.md) with provenance.

Written from Trueo's contract sources ([trueo-protocol/trueo-contracts](https://github.com/trueo-protocol/trueo-contracts)
at `a00730bf`, MIT), Yearn's VaultV3.vy 3.0.4, Uniswap's Universal Router 2.1.2, v4-periphery and
Permit2. One dependency (viem).

## Chain

Base (`eip155:8453`) only. An account on another chain, or a read RPC that answers another chain
id, is refused (`WrongChain`) before anything else is read.

## Usage

```ts
import WalletManagerEvm from '@anywalletkit/wallet-evm'
import { TrueoPredictionProtocolEvm } from '@anywalletkit/protocol-prediction-trueo-evm'

const account = await new WalletManagerEvm(seed, { provider: 'https://base-rpc…', chainId: 8453 }).getAccount(0)
const trueo = new TrueoPredictionProtocolEvm(account)

const [market] = await trueo.getMarkets({ status: 'trading' })   // newest first; 20 per page, 100 at most
market.question; market.closesAt; market.outcomes                // [{ id: 'yes', name, token, price }, { id: 'no', … }]
market.notTradable                                               // why buy / sell would refuse, or undefined

await trueo.getCollateral()                                      // { usdc, tyd, tydInUsdc, usdcPerTyd, redeemable, vault }
await trueo.depositCollateral({ amount: 50_000_000n })           // 50 USDC → TYD (exact approve, then deposit)

const quote = await trueo.quoteBuy({ market: market.id, outcome: 'yes', amount: 10_000_000n })  // 10 TYD
quote.shares; quote.minShares; quote.averagePrice; quote.spotPrice; quote.tradeFees; quote.fee
await trueo.buy({ market: market.id, outcome: 'yes', amount: 10_000_000n, minShares: quote.minShares })

await trueo.getPositions()                                       // [{ market, balances: [{ outcome, shares }], claimable }]
await trueo.sell({ market: market.id, outcome: 'yes', shares: 5n * 10n ** 18n })
await trueo.split({ market: market.id, amount: 5_000_000n })     // 5 TYD → 5 YES + 5 NO
await trueo.merge({ market: market.id, shares: 5n * 10n ** 18n })// 5 YES + 5 NO → 5 TYD
await trueo.redeem({ market: market.id })                        // after the result: winning shares at par
await trueo.redeemCollateral({ shares: 'max' })                  // TYD → USDC
```

Amounts are base units as bigints: TYD and USDC have 6 decimals, YES / NO shares 18. A market's
`id` is its contract address; an outcome's `id` is `yes` or `no`. Every write has a `quote…` twin
that signs nothing, and a read-only account can quote but not write.

## How a market works

- **Complete sets.** `mint(amount)` on the market takes collateral and mints the same number of
  YES and NO tokens (10^12 share units per collateral unit); `burn` does the reverse. A YES and a
  NO together are always worth one unit of collateral, so `split` and `merge` have no price and
  no fee. They stay open after trading ends, until the market is final.
- **Trading.** Each outcome token has its own Uniswap v4 pool against the collateral, behind
  Trueo's hook. `buy` and `sell` are one exact-input swap in that pool.
- **The result.** After `closesAt` nobody can trade; a resolver proposes YES, NO or CANCELED, a
  challenge period runs, disputes go to Trueo's council. Once the market is final, `redeem` burns
  the winning token and pays one unit of collateral per share; the losing token pays nothing. A
  cancelled market pays half a unit per YES and per NO token, and its refund always takes every
  share the account holds.

| `status` | Trueo's `getCurrentStatus()` |
| --- | --- |
| `trading` | 0 Created, before the end of trading |
| `closed` | 1 OpenForResolution |
| `resolving` | 2 ResolutionProposed, 4 SetByCouncil (a result is proposed and can be challenged) |
| `disputed` | 3 DisputeRaised, 5 ResetByCouncil, 6 EscalatedDisputeRaised |
| `resolved` | 7 Finalized with YES or NO |
| `cancelled` | 7 Finalized with CANCELED |

`winningOutcome` is set as soon as a result is proposed; it is final only when `status` is
`resolved`. `claimable` in a position is 0 until then.

## How a trade is sent

A buy of 10 TYD is, at most, three steps the user sees:

1. **An exact approval** of 10 TYD to Permit2 (`approve(Permit2, 10 TYD)`), when the allowance is
   short. Never unlimited.
2. **One signature** (EIP-712, no gas): a Permit2 `PermitSingle` that lets the pinned Universal
   Router pull exactly 10 TYD, with the nonce Permit2 holds, valid until the trade's deadline.
   The typed data is built from constants and the trade's own values. An account that cannot sign
   typed data sends `Permit2.approve(token, router, amount, deadline)` as a transaction instead.
3. **One transaction** to the Universal Router: `execute(0x0a10, [PERMIT2_PERMIT, V4_SWAP], deadline)`,
   where `V4_SWAP` is `SWAP_EXACT_IN_SINGLE` (the market's pool key, no hook data), then
   `SETTLE_ALL(TYD, 10 TYD)` and `TAKE_ALL(YES, minShares)`.

`SETTLE_ALL` makes the router take the input from the caller and reverts above the amount;
`TAKE_ALL` sends the output to the caller and reverts below the minimum. So the recipient is
always the account, and after the trade nothing is left to spend: the ERC-20 allowance and
Permit2's allowance for the router are both used up.

- **The minimum.** Uniswap's V4Quoter is asked for the output (`quoteExactInputSingle`; its answer
  already has the hook's fee taken out), and the minimum is that figure less `slippageBps`
  (default 50 = 0.5 %, the default of the SDK's swap providers; 1 to 4999). Pass the quote's
  `minShares` (or `minAmount` for a sell) back to `buy` / `sell`: the trade is then refused
  (`PriceMoved`) when a fresh quote no longer reaches what the user confirmed, and never accepts
  less.
- **The deadline** is 600 s after the chain's own clock (`deadlineSeconds`, 60 to 3600), for the
  router, the signature and the allowance alike, and never later than the market's end of
  trading. A trade is refused in the last 30 s of trading.
- **The proof.** After the approval is mined and the permit is signed, the exact transaction is
  run with `eth_call` from the account. A revert is decoded (`V4TooLittleReceived`,
  `PoolIsPaused`, `TickOutOfBounds`, Permit2's and the market's errors) and nothing is sent.

This is the call trueo.com's own front end sends for a holder of TYD, with one difference. It
goes to the Universal Router **2.1.2** that `@anywalletkit/protocol-swap2-uniswap` pins for Base
(`0xd6145b2D…9c40`), not to the 2.0 build trueo.com calls (`0x6fF5693b…9b43`). The two builds
read different `ExactInputSingleParams` structs (2.1 adds `minHopPriceX36`), and each reverts on
the other's layout (checked on Base), so the module writes the 2.1 layout.

## Safety before money moves

Every refusal is a `TrueoRefusalError` with a `code`; nothing is approved, signed or sent once
one is thrown. A check whose read did not answer fails: it never counts as a pass.

**A market is used only when**

| Check | Refusal |
| --- | --- |
| the pinned manager lists it (`isActiveMarket`) | `NotAMarket` |
| its runtime code is exactly the 45-byte EIP-1167 clone of a pinned implementation | `UnknownMarketCode` |
| its `marketManager()` is the pinned manager | `ForeignManager` |
| it is paid in TYD, or in USDC for a V1 market | `UnsupportedCollateral` |

The second and third checks matter together: anyone can deploy a clone of the real
implementation and initialise it with their own manager and tokens.

**A trade also needs**

| Check | Refusal |
| --- | --- |
| a V2 market (Uniswap v4 pools) | `V1NotTradable` |
| status Created, the end of trading at least 30 s away | `TradingClosed` |
| neither the market nor the manager paused | `MarketPaused` |
| a pool key whose hook is one of the two pinned ones, and the one `hookAddress()` names | `UnknownHook` |
| pool currencies that are exactly the outcome token and the collateral, in order; a static fee; a tick spacing in range; a pool id equal to the one the market reports | `PoolKeyMismatch` |
| a pool with a price | `PoolNotInitialized` |
| neither of the market's two pools paused by the hook | `PoolPaused` |
| the hook's fee plus the pool's fee at most `maxFeeBps` (default 200 = 2 %) | `FeeAboveCap` |
| a pool that fills the whole amount | `InsufficientLiquidity` |
| an output above zero after slippage | `AmountTooSmall` |
| a fresh quote that reaches the caller's `minShares` / `minAmount` | `PriceMoved` |

**Complete sets and the result:** `MarketFinalized` (split or merge on a final market),
`MarketNotFinalized` (redeem before it), `MarketPaused`, `TokenCapExceeded` (a split above the
market's cap), `AmountTooSmall` (a merge of less than 10^12 share units pays nothing),
`NothingToRedeem`, `CancelledRedeemsAll` (a share amount on a cancelled market).

**The TYD vault** is checked once per instance before a deposit or a redemption
(`TydVerificationError`, with `check`): its code is the EIP-1167 clone of the pinned Yearn VaultV3
implementation, that implementation's code hash is the pinned one, `apiVersion()` is "3.0.4",
`asset()` is USDC. Deposits read `isShutdown` (`VaultShutdown`) and `maxDeposit`
(`ExceededMaxDeposit`); redemptions read what the vault can pay now (`ExceededMaxRedeem`) and
always pass `max_loss = 0`, because VaultV3's three-argument `redeem` accepts any loss.

Approvals are exact and go only to Permit2 (trades), to the market (split, merge, redeem) or to
the vault (deposit). Every transaction carries `chainId: 8453` and no value. The account's
balance is checked before a write, and `InsufficientFundsError` (from `core`) says what is short.

With the kit, [policies](https://docs.anywallet.tech/concepts/policies/) see every approval, the
permit (as an approval of the exact amount to the router) and every transaction. An `allowlist`
on Base must name Permit2 (`0x000000000022D473030F116dDEE9F6B43aC78BA3`), the Universal Router
(`0xd6145b2D3F379919E8CdEda7B97e37c4b2Ca9c40`), TYD, USDC for deposits, and for each market the
user acts on the market and its two outcome tokens (`market.tokens`): an approval is a call to the
token, so the token is a destination too (`tests/policies.test.ts`).

## What you trust

In plain words, what can go wrong outside this module's checks:

- **The manager can be replaced.** `TruthMarketManager` is an upgradeable proxy owned by a Safe
  with 3 of 5 signers and no timelock (so are Trueo's two adapters, which this module does not
  use). The manager owns every market: it proposes and finalises results, pauses markets, moves
  the end of trading. Three signers can change any of that at once, and resolve a market any
  way. The module does not stop working when the implementation changes; the module watch
  reports it.
- **The hook's admin is one key.** `DEFAULT_ADMIN_ROLE` of both hooks is held by
  `0xa9d19Dd3…4a57`, an address without code (read 2026-12-08), not by the Safe. That key can set
  the swap fee to any value (the contract has no cap), replace the swap validator and the order
  manager the hook calls in every swap, and grant the role that pauses pools. A raised fee is
  inside every quote and is refused above `maxFeeBps`. Inside one trade none of this can take
  more than the trade allows: the input is exact, and the router reverts below the minimum
  output. A paused pool cannot be traded: shares can still be merged as complete sets, or held to
  the result.
- **A result is decided by people.** A resolver proposes it, bonded disputes go to Trueo's
  council and then to an escalation contract. A wrong result that nobody disputes in time is
  final.
- **TYD is not USDC.** It is a share of a Yearn V3 vault whose USDC is all lent out through one
  strategy (a Yearn strategy over a Morpho vault): 1,140,412 USDC, 4 base units idle, on
  2026-12-08. Its rate (1.0513 USDC) moves with that strategy, and a loss there is a loss for
  every market's collateral. Redeeming TYD needs the strategy to pay out: when it cannot,
  `redeemCollateral` is refused, and a market still pays in TYD. The vault's role manager
  (`0xea348124…D456`) can add strategies and change limits.
- **Markets are small.** On 2026-12-08, 73 of the 80 open markets traded, and together they held
  39,730 TYD of collateral: the median market 221 TYD, the upper quartile 1,000, the largest
  1,992, the smallest half a TYD. A YES buy of 1 TYD quoted on 69 of the 73, of 10 TYD on 67, of
  100 TYD on 19, of 1,000 TYD on 6. The limit is usually not liquidity but the swap validator,
  which bounds how far one trade may move the price (`TickOutOfBounds`). Size moves the price a
  lot: on the median market, with NO at a mid price of 0.057, 1 TYD bought NO at 0.166 and 10 TYD
  at 0.258. Compare `averagePrice` with `spotPrice` in every quote, and show both.
- **Three open markets cannot be traded.** The three on the older hook (1.1.0), the three
  largest by collateral, have their pools paused by the hook. The module lists them with
  `notTradable: PoolPaused`.
- **The first redeem of a market does more.** `redeem` and `withdrawFromCanceledMarket` settle the
  market's bonds when nobody has yet: more gas for whoever is first, and a failure there fails
  the redeem (the `eth_call` proof shows it before anything is sent).
- **Dust.** Collateral has 6 decimals and shares 18: `merge` and `redeem` pay whole collateral
  units and burn the rest of the shares named (less than 0.000001 of collateral).

## How each pin was verified

Read on Base on 2026-12-08 (block 67,766,413) through two RPC operators, compared with Trueo's
`network_config.json` and with Sourcify. `pnpm verify:live` repeats every row but the Safe's
owner count, which it prints.

| Pin | Address | Verified by |
| --- | --- | --- |
| TruthMarketManager (proxy) | `0x61A98Bef11867c69489B91f340fE545eEfc695d7` | `network_config.json`; EIP-1967 implementation slot; `paymentToken()` = TYD; `owner()` = the Safe |
| its implementation | `0x7BDaE0709F2ecd07E176822B79206b0B67275999` | Sourcify exact match (TruthMarketManager); code hash pinned. Not checked at runtime |
| owner Safe | `0x303A5c7f55cD8477CAB1A84519638f68344cEA79` | `getThreshold()` 3, `getOwners()` 5 |
| market implementation 2.0.0 | `0x2CA897F98F6a45729968f0057F1fBf88DB3e3409` | `network_config.json`; Sourcify exact match (TruthMarketV2); `VERSION()`; code hash; 759 clones |
| market implementation 1.2.0 | `0xB7b53c6B219A29aFD8F2EbBeD1ea2B8867eef3d1` | `network_config.json`; Sourcify match (TruthMarket); `VERSION()`; code hash; 356 clones |
| market implementation 1.1.0 | `0xd511918D3ab9813005ee44F76dA3Bbf1Bc7720e2` | the clone target of 397 listed markets; Sourcify exact match (TruthMarket); `VERSION()`; code hash |
| hook 2.0.0 | `0x3E83479B2276EcFb7C7181F67b5d092d3511e0C4` | `network_config.json`; Sourcify exact match (TruthMarketHook); `poolManager()`; code hash; `feeNumerator()` 80 |
| hook 1.1.0 | `0x1cFeAD8E66cebC5E51093Dfd247Ad34f841740c4` | `network_config.json`; Sourcify exact match; `poolManager()`; code hash; `feeNumerator()` 20 |
| TYD | `0xb13CF163d916917d9cD6E836905cA5f12a1dEF4B` | `network_config.json`; clone code of the Yearn implementation; `apiVersion()` 3.0.4; `asset()` USDC |
| Yearn VaultV3 3.0.4 | `0xd8063123BBA3B480569244AE66BFE72B6c84b00d` | Sourcify match (VaultV3.vy); the address and code hash `protocol-lending-curve-evm` pins on Ethereum |
| USDC | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | Circle's FiatTokenProxy; TYD's `asset()` |
| Universal Router 2.1.2, V4Quoter, StateView, PoolManager, Permit2 | see `pins.ts` | equal to `UNISWAP_V4[8453]` of `protocol-swap2-uniswap` (a test holds them equal); `poolManager()` linkage; router code hash |
| Universal Router 2.0 (activity only) | `0x6fF5693b99212Da76ad316178A184AB56D299b43` | the `to` of trueo.com's own trades; Sourcify match; `poolManager()` |

All 1,512 markets the manager lists were clones of the three implementations (759 / 356 / 397).
The YES / NO tokens are not pinned and not on Sourcify: each is the address a verified market
names, created by the manager with `new YesNoToken(…)` (OpenZeppelin ERC20 + ERC20Burnable).

## Reads

| | returns |
| --- | --- |
| `getMarkets({ status?, limit?, offset? })` | markets newest first, in TYD or USDC only |
| `getMarket(id)` | one market, checked: status, collateral, outcomes with prices, pools, `notTradable` |
| `getMarketCount()` | how many markets the manager lists |
| `getPositions({ markets? })` | markets where the account holds shares, with `claimable` |
| `getCollateral()` | USDC and TYD balances, the TYD rate, what is redeemable and depositable, the vault's state |
| `verifyTyd()` | the TYD identity checks |

A price in `outcomes` is the pool's mid price before fees (1 or 0 once resolved, 0.5 each when
cancelled); a quote's `averagePrice` is what a trade of that size pays, fees included. The two
can be far apart even for a small trade: on the largest market YES stood at 0.107 while a buy of
1 TYD paid 0.119.
`getPositions()` without `markets` reads the manager's whole list in batches (about eight
requests for 1,512 markets); `claimable` is computed with the market's own payout formulas.

## Out of scope

- Limit and range orders through Trueo's `OrderManager`.
- Disputes, bonds and anything else in the resolution process.
- Providing liquidity, and creating markets or launchpads.
- Markets collateralised by another market's YES / NO token (4 of the 80 open ones): refused as
  `UnsupportedCollateral`.
- Trading V1 markets (Uniswap v3). None is open; their positions, `merge` and `redeem` work.
- Trueo's `UniversalRouterAdapter` and `TruthMarketAdapter` (USDC in, TYD handled inside). Both
  are upgradeable by the Safe; the module converts USDC to TYD on the vault itself.

## Tests

`pnpm test` runs offline over an in-memory Base (`tests/fake-trueo.ts`): the manager and its
market clones with their real clone code, the tokens, the TYD vault with the real VaultV3 runtime
code, both hooks, the quoter, the Universal Router with both struct layouts, and Permit2 with its
EIP-712 digest written out by hand, so a permit the module signs is checked against what Permit2
computes. A write the module sends is applied to that chain, and an `eth_call` of a write runs
the same code on a copy.

- `tests/protocol.test.ts`: every operation end to end, with the transactions sent, the typed
  data signed, and balances and allowances afterwards.
- `tests/refusals.test.ts`: one test per check above, on a fixture that is right in every
  respect but one.
- `tests/encode.test.ts`: two transactions trueo.com's users sent on Base
  (`0xf338331e…16c7`, a buy; `0x80c13718…bdd1`, a sell). Decoding each and encoding the decoded
  values again gives the same bytes in the 2.0 layout; in the 2.1 layout only the swap struct
  differs, by the one `minHopPriceX36` word.
- `tests/pins.test.ts`: the Uniswap pins equal `protocol-swap2-uniswap`'s for Base, the Yearn
  code hash is the hash of the real code.
- `tests/policies.test.ts`: the module under the kit's policies: what a `confirm` hook sees, what
  an allowlist must name.
- `tests/wallet-evm.test.ts`: a `wallet-evm` account (from a throwaway seed) signs the permit;
  its own hash of the typed data is Permit2's digest and the fake router accepts the signature.
- `tests/activity.test.ts`, `tests/conformance.test.ts`: `describeActivity` and the conformance
  suite, on recorded mainnet transactions.

`pnpm verify:live` reads Base through public RPCs (`TRUEO_RPC`; no key): the pins, the code hash
of every listed market, quotes on open markets, and then the module's own transactions for a
throwaway address under a state override. With `eth_call`, the token balance and the allowances
are written into storage (slots found by probing) and a buy, a sell, a split and a merge run end
to end, signature included. With `eth_simulateV1`, only the balance is overridden and every
transaction the module sends, approvals first, runs in one simulated block with balances read
before and after. On 2026-12-08 (block 67,793,886, 163 checks, 3 warnings for the paused
pools): a buy spent exactly 5 TYD and returned the quoted 41.878573 shares, with no allowance
left afterwards; the same buy through `Permit2.approve` instead of a signature returned the same
shares; a sell of 5 shares returned the quoted 4.364982 TYD; the same held in a pool where TYD
is `currency0`; a split merged back returned every unit; a redeem on a final market
paid 7 TYD for 7 winning shares, the amount the market's own `getUserClaimableAmount` named; the
cancelled refund paid 6.5 TYD for 9 YES and 4 NO; 250 USDC deposited into TYD and redeemed came
back as 249.999999 USDC. The same buy calldata reverted without the allowance and from another
sender.

## Status

2026-12-09: built, offline tests green, live read-only verification on Base including the
simulated executions above, and **one funded round trip on Base mainnet with 1 USDC** through a
`wallet-evm` account: USDC into TYD, a buy with a signed Permit2 permit, three sells, a split, a
merge, TYD back into USDC. Sixteen transactions; after every step the balances equalled the
quote to the base unit and no allowance was left. The first attempt stopped in the middle of a
sell when a public RPC refused one receipt read after the approval was mined; the wait now asks
again (see the changelog), and the run was finished from the shares already held.

Not proven with funds, only by simulation:

- `redeem` of a win and the refund of a cancelled market: both need a market that has ended;
- the `Permit2.approve` path of an account that cannot sign typed data.

Not proven, by simulation or otherwise:

- a trade in the older hook's pools: all three are paused;
- the first redeem of a market, the one that also settles its bonds: every final market found
  with collateral in it had its bonds settled already;
- `withdrawFromCanceledMarket` as a real transaction: no call of it was found on the cancelled
  V2 markets since they were finalised, so there is no recorded fixture, only the simulation.

## Activity

`describeActivity(tx, { own })` labels Trueo transactions on Base for a wallet's history, offline
and synchronously:

- **Trades**: a call to a pinned Universal Router (the 2.1.2 one, or the 2.0 one trueo.com
  calls) whose `execute` holds a single-pool v4 swap in a pool behind a pinned Trueo hook →
  `swap`, `"Bought Yes shares"` / `"Sold No shares"` (the symbol as the history source reports
  it). A swap in any other pool on the same routers is left to other modules.
- **Market calls**: the 1,512 market clones cannot be listed offline, so `mint`, `burn`,
  `redeem` and `withdrawFromCanceledMarket` are recognized by selector **and** by what the receipt
  shows: collateral between the wallet and the called contract, and YES / NO tokens minted to or
  burned from the wallet in exactly the amounts the market's arithmetic gives (10^12 share units
  per collateral unit; half a unit per token for a cancelled market). `mint` and `burn` →
  `swap` (`"Split TYD into YES and NO shares"`, `"Merged YES and NO shares into TYD"`), `redeem`
  and the refund → `claim`. A market the instance has already read is also accepted by address,
  so a failed call to it is labelled too.
- **Collateral**: a VaultV3 entry point on the TYD vault (every Vyper arity), or TYD minted to /
  burned from the wallet against USDC through another contract → `supply` (`"Deposited USDC for
  TYD"`) / `withdraw`; `approve(Permit2, …)` on TYD and `approve(TYD, …)` on USDC → `approve` /
  `revoke`.
- **Null** otherwise, and on every chain but Base.

Not labelled: trades made through Trueo's `UniversalRouterAdapter` (USDC in), which most of
trueo.com's USDC buys use; approvals of YES / NO tokens (their addresses are not known offline).

Fixtures in `fixtures/activity/` are twelve mainnet transactions of other accounts (a buy and a
sell on trueo.com, `mint`, `burn`, `redeem`, four vault calls, a deposit through another
contract, two approvals), captured with `scripts/capture-fixtures.mjs`; `negatives/` holds a
plain TYD transfer, Universal Router swaps in a hookless pool and behind another hook, Moonwell's
`mint(uint256)` and `redeem(uint256)`, another contract's `burn(uint256)` and a Morpho vault
deposit.

Apache-2.0
