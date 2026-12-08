---
"@anywalletkit/conformance": minor
---

`describeProtocolModule` accepts `type: 'prediction'`: the surface of `IPredictionProtocol` from core (`buy`, `sell`, `split`, `merge`, `redeem` as writes that a read-only account must refuse; `quoteBuy`, `quoteSell`, `quoteSplit`, `quoteMerge`, `quoteRedeem`, `getMarkets`, `getMarket`, `getPositions` as reads that must never sign or send). Nothing changes for the other types.
