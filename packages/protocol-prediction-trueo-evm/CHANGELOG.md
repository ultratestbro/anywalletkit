# @anywalletkit/protocol-prediction-trueo-evm

## 0.1.0

### Minor Changes

- 44f1b06: New module: Trueo (trueo.com) binary prediction markets on Base as a `PredictionProtocol` (`TrueoPredictionProtocolEvm`). Everything is read from and sent to the chain: no API key, no backend.
  
  - **Every address is pinned** (`pins.ts`): the TruthMarketManager, the three market implementations, the two hooks, the TYD vault and its Yearn VaultV3 implementation, USDC, and the Uniswap v4 router, quoter, StateView and Permit2 that `@anywalletkit/protocol-swap2-uniswap` pins for Base. Each was read on Base on 2026-12-08 and compared with Trueo's `network_config.json` and Sourcify.
  - **A market is used only when** the pinned manager lists it, its code is exactly the EIP-1167 clone of a pinned implementation, its `marketManager()` is the pinned manager and its collateral is TYD (USDC for V1 markets). **A trade also needs** a V2 market in its trading phase, not paused, whose pool key names a pinned hook and exactly the outcome token and the collateral, a pool that has a price and is not paused, and a hook fee plus pool fee within `maxFeeBps` (default 2 %). Each failed check is a `TrueoRefusalError` with its own `code`.
  - **`buy` / `sell`**: an exact approval to Permit2 when the allowance is short, one signed Permit2 `PermitSingle` for exactly the input (a `Permit2.approve` transaction when the account cannot sign typed data), then one Universal Router call, `PERMIT2_PERMIT` + `V4_SWAP[SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE_ALL]`: the call trueo.com's own front end sends, written for the Universal Router 2.1.2. The minimum is Uniswap's quote less `slippageBps` (default 50); `minShares` / `minAmount` bind a trade to a confirmed quote; the deadline is 600 s and never after the end of trading; the output goes to the account.
  - **`split` / `merge` / `redeem`**: `mint`, `burn`, `redeem` and `withdrawFromCanceledMarket` on the market, with exact approvals. V1 markets (Uniswap v3) are not traded; their positions, `merge` and `redeem` work.
  - **Collateral**: `getCollateral`, `depositCollateral` (USDC → TYD) and `redeemCollateral` (TYD → USDC, `max_loss` 0) on the TYD vault, whose identity is checked first.
  - **`getPositions`** reads the manager's whole market list in batches, or only the markets named.
  - Every write is built locally and run with `eth_call` from the account before it is sent; reverts are decoded. A read-only account quotes and reads.
  - **Activity**: `describeActivity` labels trades through both Universal Router builds (by the pinned hook in the pool key), market calls (by selector and by the token movements only a Trueo market produces), TYD vault calls and the two approvals on known tokens.
  - Checked on Base mainnet by `scripts/verify-live.mjs`: the pins, the code hash of all 1,512 listed markets, quotes, and the module's own buy, sell, split, merge, redeem, cancelled refund, vault deposit and redemption for a throwaway address under a state override (`eth_call`, and `eth_simulateV1` with balances read before and after). **One funded round trip with 1 USDC** on Base mainnet (USDC into TYD, buy, sells, split, merge, TYD back into USDC) matched the quotes at every step; a win's `redeem` and a cancelled market's refund are proven by simulation only.
  - Out of scope: `OrderManager` limit orders, disputes and bonds, liquidity provision, market creation, markets collateralised by another market's token, Trueo's upgradeable adapters. The README says what the module trusts: the manager is upgradeable by a 3-of-5 Safe without a timelock, the hooks' admin is a single key that can change the fee and pause pools, TYD is a Yearn vault whose value and liquidity depend on one strategy, and the markets are small.

### Patch Changes

- Updated dependencies [9f4c120]
  - @anywalletkit/core@0.12.0
