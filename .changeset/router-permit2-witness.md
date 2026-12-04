---
"@anywalletkit/protocol-swap2-router": patch
---

The router's provider snapshot carries `verifyPermit2Order` and `permit2OrderSpenders`: a Permit2 witness order (UniswapX) through `RouterSwap2Protocol` is signed instead of refused as from a provider that does not check its orders.
