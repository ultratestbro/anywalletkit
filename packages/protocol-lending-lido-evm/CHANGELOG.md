# @anywalletkit/protocol-lending-lido-evm

## 0.1.1

### Patch Changes

- Updated dependencies [9f4c120]
  - @anywalletkit/core@0.12.0

## 0.1.0

### Minor Changes

- 6bca10d: New module: Lido Lend (lend.lido.fi) on Ethereum as a `LendingProtocol` (`LidoLendProtocolEvm`): the WETH / wstETH market, liquidation LTV 98 %. Everything is read from and sent to the chain: no API key, no backend, no indexer.
  
  - **Lender**: `supply` and `withdraw` WETH through the market's ERC-4626 vault. A withdrawal above the market's free liquidity is refused with `ExceedsWithdrawable`, which says how much can leave now; it never turns into another kind of exit. **`fallbackExit`** is that other exit, by its own explicit call: it pays what liquidity covers in WETH and the rest in wstETH taken from borrowers at the oracle rate. Its quote is the vault's own answer in `eth_call`, and the caller's floors (`minLoanAssets`, `minSharesBurned`) refuse a proof that is worse.
  - **Borrower**: `supplyCollateral` (wstETH), `borrow`, `repay`, `withdrawCollateral` on the core. What the market's controller would refuse is refused before any approval is sent, as a `LidoLendRefusalError` whose `code` names the rule: a deposit under 1 wstETH, unresolved dust, collateral that has not matured, a banned address, a frozen or paused market, a withdrawal that takes only part of the inactive collateral, a position with debt under the 10 wstETH floor.
  - **Reads**: `getMarket` (rates, liquidity, cap, paused / frozen / bad debt), `getLendPosition` (what is withdrawable now, what only the fallback exit can service), `getBorrowPosition` (collateral split into active / activating / dust, with a maturity the module computes itself because the controller applies it lazily), `getActivationDelay`.
  - **Every address is pinned** (`pins.ts`) and the chain is compared with the pins before every write: the six proxies' EIP-1967 implementation slots and code hashes, the rate model, the market's parameters and wiring, the oracle's rate. When they differ (an upgrade by the Lido DAO), `supply`, `supplyCollateral` and `borrow` refuse with `PinMismatch`; `withdraw`, `fallbackExit`, `repay` and `withdrawCollateral` go on with a warning.
  - Approvals are exact and none is left behind (a full repayment revokes what its approval did not use). Every write is proven with `eth_call` from the account before it is sent, and with an approval pending the pair is simulated with `eth_simulateV1` first; reverts are decoded.
  - **Activity**: `describeActivity` labels vault and core calls, their approvals, and the bundles lend.lido.fi sends through Lido's own Bundler3 (labelling only).
  - Checked on Ethereum mainnet by `scripts/verify-live.mjs`: every pin, the module's interest maths against the controller's and the vault's own figures, and its own methods for throwaway addresses by `eth_simulateV1`, including a fallback exit paid partly in wstETH and each borrower rule against the core's own answer. **No transaction with funds was made.**
  - Out of scope: native ETH and stETH (Lido's Bundler3 paths), lending straight to the core, `settle`, liquidations, other markets. The README says what the module trusts: the Lido DAO can replace every contract, committees can freeze and pause (a pause stops repayment too), one guardian key can ban an address from borrowing, and a lender's exit can be paid in wstETH.
