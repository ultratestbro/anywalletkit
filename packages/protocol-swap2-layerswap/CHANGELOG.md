# @anywalletkit/protocol-swap2-layerswap

## 0.1.7

### Patch Changes

- Updated dependencies [3545261]
  - @anywalletkit/protocol-swap2-core@0.22.0

## 0.1.6

### Patch Changes

- d826076: The minimum is held to the requested slippage, not a basis point tighter. Both modules asked their venue for one basis point less than the caller chose, to keep the venue's rounding from landing under an exact floor. The engine's `slippageFloor` already leaves one basis point for that rounding, so the extra basis point only made the minimum tighter than asked: a head start in a router that ranks by the guaranteed minimum, and a transfer more likely to be refunded.
  
  - **THORChain**: a destination with more than 8 decimals (ETH, BNB and other 18-decimal coins) is asked for `liquidity_tolerance_bps` exactly as requested; it used to be the request less one. The node floors its limit in 1e8 units, under 1e-8 of a token from the exact floor, and the module's own check now uses core's `slippageFloor` instead of an exact floor. A request for 1 bp to such a destination now goes out as a liquidity limit of 1 bp. Read live on 2026-12-10 (read-only): BTC → BNB at 100 bps, the memo limit is exactly `floor(expected × 0.99)`.
  - **Layerswap**: `slippageText(bps)` writes the slippage asked for (`50` → `0.005`, it was `0.0049`). Read live on 2026-12-10 (read-only): 0.05 ETH Base → Arbitrum at 9, 10, 49, 50 and 100 bps, Layerswap's `min_receive_amount` lands within a thousandth of a basis point of `receive × (1 − slippage)`.
  - Nothing else changed in either module.

## 0.1.5

### Patch Changes

- Updated dependencies [9f4c120]
  - @anywalletkit/core@0.12.0
  - @anywalletkit/protocol-swap2-core@0.21.1
  - @anywalletkit/swap2-assets@0.3.0

## 0.1.4

### Patch Changes

- Updated dependencies [4573a1b]
  - @anywalletkit/protocol-swap2-core@0.21.0

## 0.1.3

### Patch Changes

- Updated dependencies [958e5ed]
  - @anywalletkit/protocol-swap2-core@0.20.0
  - @anywalletkit/swap2-assets@0.3.0

## 0.1.2

### Patch Changes

- Updated dependencies [4f81475]
  - @anywalletkit/core@0.11.0
  - @anywalletkit/protocol-swap2-core@0.19.1
  - @anywalletkit/swap2-assets@0.3.0

## 0.1.1

### Patch Changes

- Updated dependencies [27f804e]
- Updated dependencies [27f804e]
  - @anywalletkit/core@0.10.0
  - @anywalletkit/protocol-swap2-core@0.19.0
  - @anywalletkit/swap2-assets@0.3.0

## 0.1.0

### Minor Changes

- 9516586: New module: Layerswap cross-chain transfers from 45 EVM chains, Solana, TON, Tron and Bitcoin to any chain Layerswap serves. EVM pays the pinned Layerswap Depository (exact approval; `depositERC20` / `depositNative` rebuilt byte for byte with a pinned solver receiver); Solana signs Layerswap's prepared legacy transfer after it is read instruction by instruction (one transfer of the input to the deposit address, the swap's memo, token accounts derived on the device); TON and Tron send a transfer with the swap's memo; Bitcoin pays a deposit address minted for the swap. The swap record (networks, tokens, recipient, sender, amount) is held to the request at creation, before the build and before the signature, and the deposit's memo must name that swap; Solana priority fees are capped; integrator fees and gas top-ups that were not asked for are refused; one deposit per swap; `layerswapPins` with an on-device `verifyQuote` for `remoteProvider`.
