# @anywalletkit/protocol-swap2-nordstern

## 0.1.1

### Patch Changes

- Updated dependencies [3545261]
  - @anywalletkit/protocol-swap2-core@0.22.0
  - @anywalletkit/protocol-swap2-wrap@0.5.6

## 0.1.0

### Minor Changes

- 826ed7d: New module: Nordstern (nordstern.finance) same-chain swaps on 26 EVM chains, from its keyless API through its ownerless router, off until `enabled: true`. The router is pinned per chain by address and by the hash of its runtime code; the packed `IceCreamSwap()` calldata header is decoded and held to the request before anything is approved (router, selector, amount, tokens, recipient, a minimum within the slippage and at or above the caller's floor, value); the router's code hash and the executor's code are read over the app's RPC; the swap is simulated before any approval and again before signing. No integrator fee is ever sent and an answer with a fee field is refused; `referer` is sent as the `Referer` header only when the app sets it. Every refusal is a `NordsternRefusal` with a `code` and a refusal reason. `nordsternPins` / `nordsternRemotePins({rpcUrls})` for `remoteProvider`, `describeNordsternActivity` for the activity feed. The executor that runs a route is closed-source and chosen by the API, and the price can only be judged against other providers' quotes: see the package README, "What this module trusts".
