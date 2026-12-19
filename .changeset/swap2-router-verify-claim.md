---
"@anywalletkit/protocol-swap2-router": patch
---

The router's dispatch snapshot carries a provider's `verifyClaim`: without it a routed claim on Solana was refused and an
EVM claim went without the provider's own check.
