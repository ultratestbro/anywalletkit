# @anywalletkit/protocol-swap2-uniswapx

## 0.1.1

### Patch Changes

- Updated dependencies [4573a1b]
  - @anywalletkit/protocol-swap2-core@0.21.0

## 0.1.0

### Minor Changes

- 57a77cc: First release. UniswapX gasless orders as a same-chain swap2 provider through the Uniswap Trading API: Dutch V2 on Ethereum, Dutch V3 on Base, Arbitrum, BNB Chain and Robinhood Chain. The order is decoded on the device and held to the request (a pinned reactor and cosigner, exactly the input, one output to the recipient, the floor), and the account signs one Permit2 witness transfer rebuilt from this module's own types. The swap id carries the order's hash, deadline and nonce, so the status and the on-chain cancellation need no server memory. The API key stays on a server: the app runs `remoteProvider` with `uniswapXPins`. The Trading API quotes a UniswapX order only above about 300 to 400 USD of input; below that the provider has no route. Checked on live quotes through the swap2 engine up to the signature (18 pairs on the five chains, with the provider and behind a backend, 2026-12-07): the signed digest equals the API's own. No order has been placed with funds yet.

### Patch Changes

- Updated dependencies [958e5ed]
  - @anywalletkit/protocol-swap2-core@0.20.0
