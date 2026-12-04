---
"@anywalletkit/extension-kit": minor
---

The swap sheet reads a Permit2 witness order (UniswapX) out as a swap: `source.permit2Order` (token, exact amount, the reactor as spender, deadline), a check that the amount is the swap's, and a warning when the spender is not in `meta.permit2OrderSpenders` (the provider's pins). The gate still matches the order by its EIP-712 digest.
