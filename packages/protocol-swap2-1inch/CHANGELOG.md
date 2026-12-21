# @anywalletkit/protocol-swap2-1inch

## 0.3.4

### Patch Changes

- Updated dependencies [3545261]
  - @anywalletkit/protocol-swap2-core@0.22.0
  - @anywalletkit/protocol-swap2-wrap@0.5.6

## 0.3.3

### Patch Changes

- 55571f0: 1inch Classic quotes again: the check accepts the 8-byte tag 1inch's API now appends to the calldata, and still only an exact tail length.
  
  Since about 2026-12-09 1inch's Swap API appends 8 bytes after the ABI encoding of the router call instead of 4: four bytes that differ on every answer, then the four fixed per API key that used to be the whole tag. `checkOneInchTransaction` accepted exactly 4 trailing bytes, so every Classic quote was refused as "not a canonical router swap() encoding" (`policy_refused`) on every chain. Read-only on 2026-12-14: 30 of 30 answers carried 8 bytes (fifteen chains, API v6.0 and v6.1, any sender or parameters), and so did 106 of 111 recent `swap()` / `unoswap*` calls to the router on Ethereum, Base and Arbitrum, from many integrators; 1inch does not document the tag.
  
  - **Accepted tails: exactly 0, 4 or 8 bytes**, whatever their value (`ONEINCH_TAG_LENGTHS`), for `swap()` and `unoswap*` alike. Any other length is refused, a whole extra ABI word included. The verified AggregationRouterV6 source never reads bytes past the arguments on these paths (no `msg.data` or `calldatasize`; `swap()` hands the executor `data` by its own offset and length), so the tail cannot change who is paid, the tokens, the amount or the minimum.
  - The refusal now says what is accepted: "not a canonical router swap() encoding (plus nothing, or the API's 4- or 8-byte tag)".
  - `ONEINCH_TAG_BYTES` (4) stays exported and is deprecated.
  - Nothing else changed: the router pins, the selectors, the strict decode and re-encode, the tokens, amount, receiver, minimum, `flags == 0`, the pool proofs for `unoswap*`, the refused entry points, the simulation, `ownGasEstimate`, `exactAllowanceOnly` and Fusion. `oneInchPins`, `oneInchRemotePins` and `verifyBuild` run the same check, so an app behind a backend accepts what the backend's provider accepts.

## 0.3.2

### Patch Changes

- 606585d: Fusion asks the quoter for the slippage the caller chose; the minimum is held to it, where it sat 10 bps tighter or at the quoter's own spread.
  
  `oneInchFusionProvider` asked the Fusion quoter for 10 bps less than the request's slippage from 1.1 %, and for nothing under 1.1 %, where the quoter chose its own spread. A Fusion quote's `minDestAmount` (the auction's end) was therefore tighter than the caller asked: 8 to 10 bps tighter from 1.1 %, and almost at the quote on a stablecoin pair under 1.1 % (the quoter's own spread there is 0 to 2 bps). In a router that ranks by the guaranteed minimum that is a head start over routes that quote more, and an order more likely to expire unfilled. Where the quoter's own spread was wider than the request (Ethereum, 1,000 USDC → WETH at 50 bps: 52.14 bps), the module's floor check refused it and there was no Fusion quote at all.
  
  - **The quoter is asked for exactly the request's slippage**, at every value the module accepts (1 to 1999 bps), in percent to a hundredth: 5 bps → `slippage=0.05`, 150 bps → `1.5` (`fusionQuoterSlippage`). Measured on 2026-12-10 (read-only, 180 answers: Ethereum, Base, Arbitrum, BNB Chain, Polygon; USDC → USDT at 1,000 and 200,000, USDC → WETH at 1,000, WETH → USDC at 0.5; 0.05 % to 5 %): the quoter honours a slippage from 0.05 % up, and its auction ended within 0.1 bp of it in 129 answers and within 1 bp in 16 more.
  - **An answer that ends further than asked is never returned; the quoter is asked again.** In the other 35 answers the end was 1 to 11.84 bps further, by the order's gas: a steady 2.15 to 2.81 bps for 1,000 USDC → WETH on Ethereum, 2.4 to 11.8 bps from one request to the next on Arbitrum, about nothing at 200,000. When the end is past the engine's floor for the request's slippage (`slippageFloor`, which leaves one basis point for a venue's rounding), the next request is the request's slippage less what that answer overshot, rounded up to a whole basis point (`fusionTighterSlippageBps`): 2.5 bps over at 50 bps → `0.47`. No margin is added: rounding up and the floor's own basis point leave one to two basis points for the overshoot to move. At most three requests for one quote (`FUSION_QUOTER_TRIES`), one after the other under the one `timeoutMs`; then the quote is refused with the figures ("the auction ends 52 bps under the quote, beyond the 50 bps slippage (the quoter was asked for 0.5 %, then 0.47 %, then 0.44 %)"). A request that fails, a 429 included, ends the quote and is not repeated. Replayed over the 180 answers: 145 quotes from one request, 30 from two, 4 from three, one refused; 220 requests in all.
  - **The minimum is never tighter than needed.** The first request is always the caller's own slippage, and a retry is only as tight as the overshoot it answers. A retried minimum sits under one basis point tighter than asked when the overshoot is steady.
  - **A request that names no slippage is unchanged**: nothing is sent, the quoter chooses its own spread, the end is held to `defaultSlippageBps` (`FUSION_DEFAULT_SLIPPAGE_BPS`, 1 %), in one request.
  - **`oneInchFusionRemotePins({defaultSlippageBps})`** for an app behind a backend whose provider runs another `defaultSlippageBps`. `oneInchFusionVerifyQuote` and `oneInchFusionVerifyBuild` held a request without a slippage to `FUSION_DEFAULT_SLIPPAGE_BPS` whatever the backend's default, so with a wider default on the backend the app refused the backend's own quotes as "more slippage than requested". Both take the default as an option now; `oneInchFusionPins` is unchanged (1 %), and a request that names a slippage is held to it either way.
  - A Fusion quote's `minDestAmount` is lower than 0.3.1 showed for the same request: by about 10 bps from 1.1 %, and by up to the whole slippage on a stablecoin pair under 1.1 %. A minimum kept from an older quote and passed as `minAmountOut` to a later execution can be refused once as "under the caller's floor"; a fresh quote passes.
  - Nothing else changed: the settlement pin, the whitelist check, the integrator-fee refusal, the caller's `minAmountOut` floor, the order and its check, the registration. Every answer, a retry's too, passes the same checks before its amounts are read. `timeoutMs` now bounds a whole quote, its retries included.
  - Not measured: slippages under 0.05 %, slippages that are not a multiple of 0.05 % (a retry asks for those, `0.47`), the other ten chains under 1 %, and the module's own request shape (`enableEstimate=true`; the measurement asked with `false`). `scripts/verify-fusion-slippage.mjs` reads each of them live with a key (read-only: it calls the quoter only; `--every-chain` for all ten chains).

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
