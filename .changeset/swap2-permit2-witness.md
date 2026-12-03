---
"@anywalletkit/protocol-swap2-core": minor
---

The engine signs UniswapX-style orders: a typed order whose primary type is Permit2's `PermitWitnessTransferFrom` (`readPermit2WitnessOrder`). It is held to the swap before any approval: the Permit2 domain on the source chain, exactly the source token and input amount, the contract the build names (`to`) as spender, a deadline at most an hour away, and a witness that starts with an `OrderInfo` naming the same reactor, this account as swapper and the permit's nonce and deadline. The allowance goes to Permit2 only; the signed payload is rebuilt from the checked values. The order's outputs and recipient stay the provider's to check. Other permits are still refused as typed orders.
