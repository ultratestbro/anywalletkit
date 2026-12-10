---
"@anywalletkit/protocol-swap2-thorchain": patch
"@anywalletkit/protocol-swap2-layerswap": patch
---

The minimum is held to the requested slippage, not a basis point tighter. Both modules asked their venue for one basis point less than the caller chose, to keep the venue's rounding from landing under an exact floor. The engine's `slippageFloor` already leaves one basis point for that rounding, so the extra basis point only made the minimum tighter than asked: a head start in a router that ranks by the guaranteed minimum, and a transfer more likely to be refunded.

- **THORChain**: a destination with more than 8 decimals (ETH, BNB and other 18-decimal coins) is asked for `liquidity_tolerance_bps` exactly as requested; it used to be the request less one. The node floors its limit in 1e8 units, under 1e-8 of a token from the exact floor, and the module's own check now uses core's `slippageFloor` instead of an exact floor. A request for 1 bp to such a destination now goes out as a liquidity limit of 1 bp. Read live on 2026-12-10 (read-only): BTC → BNB at 100 bps, the memo limit is exactly `floor(expected × 0.99)`.
- **Layerswap**: `slippageText(bps)` writes the slippage asked for (`50` → `0.005`, it was `0.0049`). Read live on 2026-12-10 (read-only): 0.05 ETH Base → Arbitrum at 9, 10, 49, 50 and 100 bps, Layerswap's `min_receive_amount` lands within a thousandth of a basis point of `receive × (1 − slippage)`.
- Nothing else changed in either module.
