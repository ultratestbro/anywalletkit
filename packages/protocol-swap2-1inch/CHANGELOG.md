# @anywalletkit/protocol-swap2-1inch

## 0.3.1

### Patch Changes

- Updated dependencies [9f4c120]
  - @anywalletkit/core@0.12.0
  - @anywalletkit/protocol-swap2-core@0.21.1
  - @anywalletkit/protocol-swap2-wrap@0.5.5
  - @anywalletkit/swap2-assets@0.3.0

## 0.3.0

### Minor Changes

- 7e7362a: Six more chains for Classic Swap and Fusion: Avalanche, Sonic, Unichain, Monad, HyperEVM and Arc, fifteen in all. HyperEVM and Arc have a router of their own (`ONEINCH_ROUTER_HYPEREVM`, `ONEINCH_ROUTER_ARC`); the Fusion settlement is `0x2Ad5…1Ef5` on Avalanche, Sonic and Unichain and `0x6549…B30F` on Monad, HyperEVM and Arc; each is what the API names there (2026-12-08). Where Sourcify has no record (every one of the six settlements, the routers of Unichain, Monad and Arc) the contract's runtime code is proven by `scripts/verify-twins.mjs` (the same bytes as a verified contract of another chain, outside the immutables) and `scripts/verify-builds.mjs` (compiled with solc 0.8.30 from a verified source with one named change). `unoswap*` routes are proven against the router's UniswapV3 factory on Avalanche and against Uniswap V2 and SushiSwap pairs. Arc has no native coin in the catalog: USDC there is a token, and a request that names the native coin is refused; `oneInchFusionVerifyBuild` now refuses a native-coin output on such a chain too. The providers quote on the new chains by default: pass `enabledChains` to serve fewer, and `rpcUrls` for each chain Classic Swap executes on. No swap has been made with funds on the six new chains yet.

## 0.2.0

### Minor Changes

- 63c60f7: Four more chains for Classic Swap and Fusion: Arbitrum, Optimism, Gnosis and Linea, nine in all. On each the router is the canonical Aggregation Router V6 and the Fusion settlement is `0x2Ad5…1Ef5`, both an exact match on Sourcify and both what the API names there (2026-12-08). `unoswap*` routes are proven against the pinned factories: the router's UniswapV3 factory on Arbitrum and Optimism, and Uniswap V2 and SushiSwap pairs (SushiSwap only on Gnosis). On Gnosis and Linea the address the router takes for its UniswapV3 factory is no factory, so a UniswapV3 pool of an `unoswap*` route is refused there. The providers quote on the new chains by default: pass `enabledChains` to serve fewer, and `rpcUrls` for each chain Classic Swap executes on. `scripts/record-fixtures.mjs` takes `--only REGEX`. No swap has been made with funds on the four new chains yet.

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
