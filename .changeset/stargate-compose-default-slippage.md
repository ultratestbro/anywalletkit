---
"@anywalletkit/protocol-swap2-stargate": patch
---

Compose: the destination swap has a default slippage of 50 bps when the request names none.

`createStargateComposer` read a missing slippage as zero, so the Ethereum swap of a compose route (`routeId: "compose"`) was encoded with `minReturn` equal to its quoted output. That is not a guarantee the protocol gives: the swap runs minutes after the source transaction and fails on any move against the user, after which the LI.FI receiver pays the bridged USDC or USDT to the recipient instead of the requested token (`partial`). The client preflight refused the build for the same reason as soon as the price ticked down by one unit.

- With no slippage named, `minReturn` is now `ceil(quoted output × 0.995)` (`STARGATE_COMPOSE_DEFAULT_SLIPPAGE_BPS`, 50: what the SDK's same-chain DEX modules take). A compose quote's `minDestAmount` is therefore 50 bps under its `destAmount` where it used to equal it. A caller's `minAmountOut` above that still wins.
- A named slippage is used exactly as before, a named `0` included.
- The bridge leg is unchanged and exact: `minAmountLD` is the quoted output, enforced on the source chain. Taxi is unchanged: with no slippage named its minimum is the quoted output.
- The README says what happens when the destination swap misses its minimum: the receiver's fallback pays the whole bridged stablecoin to the recipient on Ethereum, nothing returns to the source chain, and the compose message is consumed.
