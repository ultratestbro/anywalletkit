---
"@anywalletkit/protocol-swap2-core": minor
---

The execution plan of a typed order carries the build's order extension: `Swap2ExecutionPlan.source` is `{kind: "typed-order", typedData, orderExtension?}`, with `orderExtension` exactly `UnsignedTx.orderExtension` (what the order's salt commits to: 1inch Fusion, Omniston HTLC orders) and absent when the build has none. Nothing about signing changes, the account signs `typedData` only. An app's `reviewExecution` can now check the whole order from the plan, for example who a Fusion order pays when its own `receiver` is the settlement contract. A remote stub passes the field as its backend built it. A build whose `orderExtension` is not 0x-hex bytes is refused before the review.
