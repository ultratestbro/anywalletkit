# @anywalletkit/protocol-swap2-stargate

## 0.1.11

### Patch Changes

- Updated dependencies [3545261]
  - @anywalletkit/protocol-swap2-core@0.22.0

## 0.1.10

### Patch Changes

- c828b8e: Compose: the destination swap has a default slippage of 50 bps when the request names none.
  
  `createStargateComposer` read a missing slippage as zero, so the Ethereum swap of a compose route (`routeId: "compose"`) was encoded with `minReturn` equal to its quoted output. That is not a guarantee the protocol gives: the swap runs minutes after the source transaction and fails on any move against the user, after which the LI.FI receiver pays the bridged USDC or USDT to the recipient instead of the requested token (`partial`). The client preflight refused the build for the same reason as soon as the price ticked down by one unit.
  
  - With no slippage named, `minReturn` is now `ceil(quoted output × 0.995)` (`STARGATE_COMPOSE_DEFAULT_SLIPPAGE_BPS`, 50: what the SDK's same-chain DEX modules take). A compose quote's `minDestAmount` is therefore 50 bps under its `destAmount` where it used to equal it. A caller's `minAmountOut` above that still wins.
  - A named slippage is used exactly as before, a named `0` included.
  - The bridge leg is unchanged and exact: `minAmountLD` is the quoted output, enforced on the source chain. Taxi is unchanged: with no slippage named its minimum is the quoted output.
  - The README says what happens when the destination swap misses its minimum: the receiver's fallback pays the whole bridged stablecoin to the recipient on Ethereum, nothing returns to the source chain, and the compose message is consumed.

## 0.1.9

### Patch Changes

- Updated dependencies [9f4c120]
  - @anywalletkit/core@0.12.0
  - @anywalletkit/protocol-swap2-core@0.21.1
  - @anywalletkit/swap2-assets@0.3.0

## 0.1.8

### Patch Changes

- Updated dependencies [4573a1b]
  - @anywalletkit/protocol-swap2-core@0.21.0

## 0.1.7

### Patch Changes

- Updated dependencies [958e5ed]
  - @anywalletkit/protocol-swap2-core@0.20.0
  - @anywalletkit/swap2-assets@0.3.0

## 0.1.6

### Patch Changes

- Updated dependencies [4f81475]
  - @anywalletkit/core@0.11.0
  - @anywalletkit/protocol-swap2-core@0.19.1
  - @anywalletkit/swap2-assets@0.3.0

## 0.1.5

### Patch Changes

- Updated dependencies [27f804e]
- Updated dependencies [27f804e]
  - @anywalletkit/core@0.10.0
  - @anywalletkit/protocol-swap2-core@0.19.0
  - @anywalletkit/swap2-assets@0.3.0

## 0.1.4

### Patch Changes

- 96e754d: README: `QuoteParams.blockNumber` is not supported by this provider (its price comes from an API, or is not a pool price compared across venues at one block); its quotes name no block. No code change.
- dce6a13: README: a "Gas estimate" section saying why these quotes carry no `Quote.gasEstimate` (protocol-swap2-core): no API or contract answer states the gas the source transaction uses, and none is guessed. Relay's deposit-step `gas` is `eth_estimateGas` × 1.3, a limit with a margin (measured on ten live quotes, 2026-11-28); Across, Stargate, USDT0, CCTP and Symbiosis read no gas figure at all. No code change.
- Updated dependencies [94fdfb0]
- Updated dependencies [dce6a13]
  - @anywalletkit/protocol-swap2-core@0.18.0

## 0.1.3

### Patch Changes

- Updated dependencies [6020956]
- Updated dependencies [ffe1564]
  - @anywalletkit/protocol-swap2-core@0.17.0

## 0.1.2

### Patch Changes

- Updated dependencies [ef9b9d7]
  - @anywalletkit/protocol-swap2-core@0.16.0

## 0.1.1

### Patch Changes

- Updated dependencies [90eebd0]
  - @anywalletkit/protocol-swap2-core@0.15.1

## 0.1.0

### Minor Changes

- 6c0c3c2: New provider: direct Stargate V2 Taxi transfers between 15 EVM chains (USDC, USDT, ETH and
  the pinned OFT assets). Quotes read the pinned pools; the client rebuilds and checks the
  `sendToken` calldata, re-quotes after review and proves delivery from finalized destination
  receipts. Cached-token and LayerZero message recovery are separate reviewed, paid actions;
  historical Bus transfers stay trackable. Off until `enabled: true`.
  
  Opt-in `compose` route: Taxi into the pinned Ethereum LI.FI receiver plus one locally
  encoded 1inch `unoswap2` swap through two canonical Uniswap V3 pools, with client preflight,
  `completed` / `partial` tracking and a gas-bounded `lzCompose` retry.

### Patch Changes

- Updated dependencies [a096145]
- Updated dependencies [eba96eb]
- Updated dependencies [0d51c25]
- Updated dependencies [fb01615]
  - @anywalletkit/protocol-swap2-core@0.15.0
  - @anywalletkit/core@0.9.0
  - @anywalletkit/swap2-assets@0.3.0
