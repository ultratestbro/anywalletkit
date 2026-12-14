# @anywalletkit/protocol-swap2-okx

The OKX DEX aggregator as a same-chain swap2 provider. OKX's Trade API v6 finds a route through on-chain liquidity
(Uniswap, PancakeSwap, Curve, Aerodrome and others) and encodes one transaction to the OKX DexRouter. The account
approves OKX's `TokenApprove` for the exact input and sends that transaction. No intents, no solvers: the swap runs in
the account's own transaction and reverts under its minimum.

Status: unreleased (`private`). Checked against the router's source
([okxlabs/Web3-DEX-Router-EVM-V1](https://github.com/okxlabs/Web3-DEX-Router-EVM-V1), DexRouter v1.0.10) and 11 live
answers of the API on the five chains (2026-12-14). No swap has been sent with funds yet.

| Chain | DexRouter | TokenApprove (spender) |
|---|---|---|
| Ethereum | `0x8feab81D36e7576107D5De0758C1b839BE31B4F6` | `0x40aA958dd87FC8305b97f2BA922CDdCa374bcD7f` |
| BNB Chain | `0x5994814F2C4040B863A0125a45dE152A8C2A4dEC` | `0x2c34A2Fb1d0b4f55de51E1d0bDEfaDDce6b7cDD6` |
| Polygon | `0x3C4829196BfAdfF4394726B45159aeaaC6fcD41C` | `0x3B86917369B83a6892f553609F3c2F439C184e31` |
| Base | `0x67D03631FE51b741C0C00C4e16EB662aC84381DF` | `0x57df6092665eb6058DE53939612413ff4B09114E` |
| Arbitrum | `0x09f94B5FC68E227c323a6FbAe3Bd98c97FD8C849` | `0x70cBb871E8f30Fc8Ce23609E9E0Ea87B6b222F58` |

Read from two RPC operators per chain: each router answers `version()` "v1.0.10-rfq-anti-arbitrage" and its code hash is
pinned (an execution quote reads it again); the spender is the one the API names, its `tokenApproveProxy()` names a proxy
whose `tokenApprove()` is the spender and whose `allowedApprove(router)` is true. `watch.json` follows all three per
chain. OKX's `DEPLOYMENT.md` names the wrong TokenApproveProxy for Base.

## Use

The API needs three credentials from the OKX Developer Portal (Onchain OS): an API key, its secret key and the
passphrase set with it. Every request is signed with them. Keep them on a server: under React Native `okxProvider`
throws when given any of them.

```ts
// server (createSwap2Handler from protocol-swap2-core/server)
import {okxProvider} from '@anywalletkit/protocol-swap2-okx/provider'
const okx = okxProvider({
  apiKey: () => process.env.OKX_API_KEY, secretKey: () => process.env.OKX_SECRET_KEY, passphrase: () => process.env.OKX_PASSPHRASE,
  rpcUrls: {1: [RPC_ETH], 56: [RPC_BNB], 137: [RPC_POLYGON], 8453: [RPC_BASE], 42161: [RPC_ARB]},
})

// app
import {remoteProvider} from '@anywalletkit/protocol-swap2-core/remote'
import {okxPins} from '@anywalletkit/protocol-swap2-okx/router'
const okxRemote = remoteProvider({name: 'okx', baseUrl: `${API}/swap2`, ...okxPins})
```

A key starts on OKX's Trial tier: one request a second, valid for 60 days, then the Start-up tier on the portal.

## OKX's fee: the trim

On a key without a partner fee (this module never sets one), OKX keeps any output above its quote as its fee, at most
10 % of the output (OKX Trade API Fee: Trial and Start-up tiers). It is encoded as a "trim" after the router call's
arguments: the expected amount, the rate and OKX's address. `positiveSlippagePercent=0` is refused to such a key ("You
do not have access to the Positive Slippage feature"); Enterprise keys can set it (OKX BD).

The module accepts the trim only when it pays `0x7fc8fd8bb3192e2d62a3d8d97d9a7924d4bae58b` (every live answer), keeps
at most 10 %, and starts at or above the quote shown. So the user gets at least the quote when the swap gives that
much, never more, and at least the minimum always: the router checks the minimum after the trim. The quote's `fees`
carry a line saying so.

## How a transaction is checked

`checkOkxTransaction` decodes the calldata the API returned and refuses it unless:

- it calls the pinned router, with `dagSwapByOrderId`, `dagSwapTo`, `smartSwapByOrderId` or `smartSwapTo`, in its
  canonical ABI encoding;
- its `BaseRequest` sells exactly the input, buys the requested token, and names a minimum at or above the slippage
  floor and a deadline ahead (at most 24 h);
- it pays the recipient (the sender for the `…ByOrderId` entry points);
- the input is drawn with the plain approval (no Permit2, invest or direct mode), with no market-maker (PMM) leg;
- the native value is the input for a native sale and zero otherwise;
- after the arguments there is nothing, or exactly OKX's trim as above: no referrer commission, Permit2 data or refund
  address.

The router itself measures the receiver's balance of the output token before and after and reverts under the minimum,
so the adapters inside the route can only spend the input.

Refused by name: `uniswapV3SwapTo*` and `unxswap*` (they name pools, not the output token; the API returns
`uniswapV3SwapTo` for some simple pairs on Ethereum) and `swapWrap*`. Requests always carry `disableRFQ=true`.

An execution quote is then simulated from the account (with the exact approval in the same simulated block when it is
missing) before any approval, and again right before signing.

## Tests

`pnpm test`: the 11 live answers (`tests/fixtures/swaps.json`, recorder in `scripts/record-fixtures.mjs`) accepted on
the five chains, the Ethereum `uniswapV3SwapTo` answers refused, and refusals for every changed field, a foreign trim,
a commission, extra bytes, Permit2 mode and refused entry points.
