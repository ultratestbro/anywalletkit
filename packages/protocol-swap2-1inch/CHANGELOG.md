# @anywalletkit/protocol-swap2-1inch

## 0.1.1

### Patch Changes

- Updated dependencies [4573a1b]
  - @anywalletkit/protocol-swap2-core@0.21.0
  - @anywalletkit/protocol-swap2-wrap@0.5.4

## 0.1.0

### Minor Changes

- 57a77cc: First release. 1inch as a same-chain swap2 provider on Ethereum, Base, BNB Chain, Polygon and Robinhood Chain, in two modes. Classic Swap (`oneInchProvider`, `OneInchSwap2Protocol`): one transaction through the pinned Aggregation Router V6, its calldata decoded strictly and held to the request, simulated before it is signed, with an exact approval and 1inch's fee as its own line. Fusion (`oneInchFusionProvider`, `OneInchFusionSwap2Protocol`): a gasless order built on the device and checked before the account signs; a resolver fills it and pays the gas. The 1inch API key stays on a server: the app runs `remoteProvider` with `oneInchPins` / `oneInchFusionPins`. Checked with funds on Base on 2026-12-07: a Classic swap and a Fusion order, each with an exact approval that the swap used up.

### Patch Changes

- Updated dependencies [958e5ed]
  - @anywalletkit/protocol-swap2-core@0.20.0
  - @anywalletkit/protocol-swap2-wrap@0.5.3
  - @anywalletkit/swap2-assets@0.3.0
