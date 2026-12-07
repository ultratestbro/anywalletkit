---
"@anywalletkit/protocol-swap2-1inch": minor
---

Four more chains for Classic Swap and Fusion: Arbitrum, Optimism, Gnosis and Linea, nine in all. On each the router is the canonical Aggregation Router V6 and the Fusion settlement is `0x2Ad5…1Ef5`, both an exact match on Sourcify and both what the API names there (2026-12-08). `unoswap*` routes are proven against the pinned factories: the router's UniswapV3 factory on Arbitrum and Optimism, and Uniswap V2 and SushiSwap pairs (SushiSwap only on Gnosis). On Gnosis and Linea the address the router takes for its UniswapV3 factory is no factory, so a UniswapV3 pool of an `unoswap*` route is refused there. The providers quote on the new chains by default: pass `enabledChains` to serve fewer, and `rpcUrls` for each chain Classic Swap executes on. `scripts/record-fixtures.mjs` takes `--only REGEX`. No swap has been made with funds on the four new chains yet.
