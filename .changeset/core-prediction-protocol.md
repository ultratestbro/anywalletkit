---
"@anywalletkit/core": minor
---

Add the `prediction` protocol type: `IPredictionProtocol` and the `PredictionProtocol` base class, for markets on a question with a fixed list of outcomes (binary YES / NO is the common case; outcomes are a list).

- **Reads**: `getMarkets({ status?, limit?, offset? })` (newest first), `getMarket(id)`, `getPositions({ markets? })`. A `PredictionMarket` carries `id`, `question`, `status` (`trading` | `closed` | `resolving` | `disputed` | `resolved` | `cancelled`), `closesAt`, `collateral`, `shareDecimals`, `outcomes` (`id`, `name`, `token`, `price?`) and `winningOutcome?`; a `PredictionPosition` the market, the shares per outcome and `claimable`.
- **Writes, each with a `quote*` twin that signs nothing**: `buy` / `sell` (an exact amount of collateral or of shares for one outcome; the quote gives the expected amount, the minimum after `slippageBps`, the average price and the venue's `tradeFees`; `minShares` / `minAmount` bind the trade to a quote the user confirmed), `split` / `merge` (collateral into a complete set and back, at par), `redeem` (after the result, a cancelled market included). Results carry `hash`, `fee` and `approveHashes`.
- Amounts are `bigint | number` in base units, as in lending and staking; every base-class method throws `NotImplementedError`.
- `ProtocolType` gains `'prediction'`. Nothing existing changes; a `switch` over `ProtocolType` that must be exhaustive needs the new case.
