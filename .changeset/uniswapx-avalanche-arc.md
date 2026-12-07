---
"@anywalletkit/protocol-swap2-uniswapx": minor
---

UniswapX on Avalanche and Arc (Dutch V3). The reactors, `0x00000000862cCF095823fc7576Fa6C7e6b7385ef` on Avalanche and `0x0000000015134054eA82AE0bb9fda66b36402C36` on Arc, are those of the SDK's `REACTOR_ADDRESS_MAPPING` and UniswapX's `deployments.md`; each holds the bytecode of Ethereum's V3 reactor and its `permit2()` returns the canonical Permit2 (read on chain, 2026-12-07). The cosigner pinned for both is the one of the other chains: every order filled through those reactors in the days before named it, with a cosignature that recovers to it (14 fills on Avalanche, 5 on Arc). The Trading API answers `DUTCH_V3` on both (2026-12-08). The keyed read-only check of their orders is still to be run: `scripts/verify-live.mjs` has their pairs and now prints the reactor and the cosigner the API's own orders name; an order that names another reactor or cosigner is refused.

On Arc the native coin is USDC, counted in 18 decimals natively and in 6 through its ERC-20 at `0x3600000000000000000000000000000000000000`. An order never pays the coin there: the provider refuses the request before the API is asked (`unsupported_pair`), `supportsRoute` is false for it, and `checkUniswapXOrder`, `uniswapXVerifyBuild` and `uniswapXVerifyPermit2Order` refuse an order built for it. Ask for the ERC-20. New exports: `UNISWAPX_NO_NATIVE_OUTPUT`, `uniswapXNativeOutputRefused`.

A backend on this release quotes the two chains by default (`enabledChains` is every pinned chain). An app on an earlier release has no pins for them and refuses their orders, so update the app with the backend, or keep `enabledChains` to the earlier five until it is.
