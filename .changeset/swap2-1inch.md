---
"@anywalletkit/protocol-swap2-1inch": minor
---

First release. 1inch as a same-chain swap2 provider on Ethereum, Base, BNB Chain, Polygon and Robinhood Chain, in two modes. Classic Swap (`oneInchProvider`, `OneInchSwap2Protocol`): one transaction through the pinned Aggregation Router V6, its calldata decoded strictly and held to the request, simulated before it is signed, with an exact approval and 1inch's fee as its own line. Fusion (`oneInchFusionProvider`, `OneInchFusionSwap2Protocol`): a gasless order built on the device and checked before the account signs; a resolver fills it and pays the gas. The 1inch API key stays on a server: the app runs `remoteProvider` with `oneInchPins` / `oneInchFusionPins`. Checked with funds on Base on 2026-12-07: a Classic swap and a Fusion order, each with an exact approval that the swap used up.
