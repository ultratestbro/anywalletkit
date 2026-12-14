# @anywalletkit/protocol-swap2-1inch-fusion-plus

1inch Fusion+ as a cross-chain swap2 provider, EVM to EVM. The account approves the 1inch router for the exact input
and signs one Limit Order Protocol v4 order (EIP-712). A whitelisted resolver fills it into a source escrow and funds a
destination escrow for the receiver. The order's secret then opens both: the receiver is paid, the resolver takes the
input. The resolver pays the gas on both chains.

Status: unreleased (`private`, issue #90). The design is under review with the maintainers. Checked against
`@1inch/cross-chain-sdk` 2.2.4 vectors (orders, extensions, order hashes, timelocks, escrow addresses). No order has
been placed with funds yet.

| Chain | Escrow factory | Confirmations before the secret leaves |
|---|---|---|
| Ethereum | `0x03a25b3215A0e5c15cF23AC4D2e5Cf86C0ff7EfA` | 3 |
| BNB Chain | same | 15 |
| Polygon | same | 32 |
| Base | same | 20 |
| Arbitrum | same | 20 |

Implementations: `EscrowSrc` `0x30476B0Bf2f73F78A75488742920Da7Ff76c0Ca0`, `EscrowDst`
`0x5cD822f1C70469C36898aA98516A48F4aa04c73A`. Read on 2026-12-12 from two RPC operators per chain: the factory's code
is the same on every chain, its `ESCROW_SRC_IMPLEMENTATION()` and `ESCROW_DST_IMPLEMENTATION()` return these, and the
router `0x111111125421cA6dc452d289314280a0f8842A65` is in its code. Sourcify records the factory on Ethereum, Base and
Arbitrum (cross-chain-swap, solc 0.8.23). `watch.json` follows the factory and both implementations.

First version: an ERC-20 source (no native-coin sale), one fill (no partial fills, one secret), no integrator fee.

## Use

The secret must live where the order is signed, so the provider runs on the device. The 1inch key stays on your
backend, behind a proxy that forwards only the five Fusion+ requests:

```ts
// server
import {oneInchFusionPlusProxy} from '@anywalletkit/protocol-swap2-1inch-fusion-plus/server'
const proxy = oneInchFusionPlusProxy({apiKey: () => process.env.ONEINCH_API_KEY})
// route GET|POST /1inch/fusion-plus/* → const {status, body} = await proxy(req.method, pathWithSearch, rawBody)
```

```ts
// app
import {oneInchFusionPlusProvider} from '@anywalletkit/protocol-swap2-1inch-fusion-plus/provider'
const fusionPlus = oneInchFusionPlusProvider({
  baseUrl: `${API}/1inch`,
  rpcUrls: {1: [RPC_ETH], 56: [RPC_BNB], 137: [RPC_POLYGON], 8453: [RPC_BASE], 42161: [RPC_ARB]},
  store: secureOrderStore,              // save / load / clear by order hash, over the app's secure storage
})
```

`store` keeps each placed order with its secret until the swap is final. Under React Native an execution quote is
refused without one: the swap must survive the app being closed. Keep polling `getSwap2Status` (or `trackIntent`)
until the state is final, after a restart too: the secret is handed out from there.

## How an order is checked

Before the account signs, the order is rebuilt from the quote on the device and checked
(`checkFusionPlusOrder`):

- the extension names the pinned escrow factory of the source chain, and the salt commits to the extension;
- the destination chain, token and amount, the receiver and the hashlock are in the extension's escrow data; the
  hashlock is the keccak of a secret drawn on the device;
- the maker is the account, the input is exact, the minimum is within the slippage, the order fills once;
- no predicate, permit, pre-interaction or chained call: the post-interaction ends with the escrow data;
- the timelocks rise stage by stage, and the input can be returned to the maker within `maxLockSeconds` (default 24 h);
- the resolver fee is at most `maxResolverFeeBps` (default 1 %), the integrator fee is zero.

## Before the secret leaves

When the relayer says a fill is ready, the device proves it over its own RPCs (`checkFusionPlusEscrows`):

- the source transaction is deep enough and the pinned factory emitted `SrcEscrowCreated` for this order and hashlock,
  with the maker's input, the order's deposit and timelocks, and a promise of the destination token on the
  destination chain to the receiver, at least the minimum after fees;
- the destination transaction is deep enough and the pinned factory emitted `DstEscrowCreated` for this hashlock at
  the address derived from the promise (CREATE2 over the immutables' hash);
- both escrows have code and hold the amounts and the safety deposits;
- the destination cancellation is more than 60 s away.

Anything else and the secret stays on the device; `onDisclosureRefused(orderHash, reason)` says why (never the
secret). The maker has no call on the escrows: when no resolver completes the swap, the resolver cancels the source
escrow and the input goes back to the maker, or anyone with 1inch's access token does after the public cancellation
stage. The quote's `providerData.refundAfterSeconds` is that stage.

## Tests

`pnpm test`: the SDK vectors (`tests/vectors/sdk-orders.json`, generator next to it), order and escrow refusals on a
mocked chain, the provider's life cycle (the secret stored before the order leaves, handed out after a restart only
when both escrows are proven, kept from an underfunded escrow), the backend proxy, and the shared swap2 behaviour
suite.
