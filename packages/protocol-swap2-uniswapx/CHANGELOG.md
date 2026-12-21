# @anywalletkit/protocol-swap2-uniswapx

## 0.2.2

### Patch Changes

- Updated dependencies [3545261]
  - @anywalletkit/protocol-swap2-core@0.22.0

## 0.2.1

### Patch Changes

- Updated dependencies [9f4c120]
  - @anywalletkit/core@0.12.0
  - @anywalletkit/protocol-swap2-core@0.21.1

## 0.2.0

### Minor Changes

- 3bba17c: UniswapX on Avalanche and Arc (Dutch V3). The reactors, `0x00000000862cCF095823fc7576Fa6C7e6b7385ef` on Avalanche and `0x0000000015134054eA82AE0bb9fda66b36402C36` on Arc, are those of the SDK's `REACTOR_ADDRESS_MAPPING` and UniswapX's `deployments.md`; each holds the bytecode of Ethereum's V3 reactor and its `permit2()` returns the canonical Permit2 (read on chain, 2026-12-07). The cosigner pinned for both is the one of the other chains: every order filled through those reactors in the days before named it, with a cosignature that recovers to it (14 fills on Avalanche, 5 on Arc). The Trading API answers `DUTCH_V3` on both, and its own orders name the pinned reactor and cosigner (read-only check of 2026-12-08, five pairs: the digest this module signs equals the API's). `scripts/verify-live.mjs` now takes a list of chain ids and prints the reactor and the cosigner of each order; an order that names another reactor or cosigner is refused. No order has been placed with funds on these two chains.
  
  On Arc the native coin is USDC, counted in 18 decimals natively and in 6 through its ERC-20 at `0x3600000000000000000000000000000000000000`. An order never pays the coin there: the provider refuses the request before the API is asked (`unsupported_pair`), `supportsRoute` is false for it, and `checkUniswapXOrder`, `uniswapXVerifyBuild` and `uniswapXVerifyPermit2Order` refuse an order built for it. Ask for the ERC-20. New exports: `UNISWAPX_NO_NATIVE_OUTPUT`, `uniswapXNativeOutputRefused`.
  
  A backend on this release quotes the two chains by default (`enabledChains` is every pinned chain). An app on an earlier release has no pins for them and refuses their orders, so update the app with the backend, or keep `enabledChains` to the earlier five until it is.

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
