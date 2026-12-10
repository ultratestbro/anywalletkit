---
"@anywalletkit/protocol-swap2-kyberswap": patch
---

The minimum is now held to the requested slippage; KyberSwap no longer ranks 1 bp ahead.

`kyberApiSlippage` asked KyberSwap for one basis point less slippage than the caller chose, to win back the one base unit by which KyberSwap's build undercuts the plain floor. So a KyberSwap quote's `minDestAmount` sat `bps − 1` under its `destAmount` while every other venue's sat `bps` under: in a router that ranks by the guaranteed minimum it outranked routes that quoted more (cp0x Swap, 2026-12-10: 200,000 USDC → USDT at 5 bps, KyberSwap tagged best on a minimum 12.19 USDT higher than a route quoting 7.81 USDT more), and it was the route most likely to revert on a small price move.

- For an output of 10,000 base units or more the module now asks for exactly the caller's slippage. The minimum is `floor(amountOut × (10000 − bps) / 10000) − 1`, in the quote, in the build request and in the calldata check alike. The one unit is inside the rounding core's `slippageFloor` already allows every venue (one basis point).
- A tiny output, where one unit is more than a basis point, is asked for less slippage exactly as before (`KYBER_UNIT_WITHIN_A_BPS` marks the line).
- A request for 1 bp of slippage on an ordinary output is now quoted; it used to be refused as "too small to carry a minimum".
- Nothing else changed: the calldata is decoded and held to the request, a minimum under the caller's `minAmountOut` is refused, fee receivers, flags and permits are refused, the swap is simulated, the router is pinned, approvals are exact.
- Re-read live on 2026-12-10 (read-only): KyberSwap's build encodes one unit under the plain floor at 4, 5, 10, 30 and 50 bps, for 1,000 and 200,000 USDC → USDT on Ethereum.
