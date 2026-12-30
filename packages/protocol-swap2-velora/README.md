# @anywalletkit/protocol-swap2-velora

Velora (formerly ParaSwap) as a same-chain swap2 provider. Velora's Market API prices a route through on-chain
liquidity (`GET /prices`) and encodes one transaction to Augustus v6.2 (`POST /transactions`). The account approves
Augustus for the exact input and sends that transaction. No intents, no solvers: the swap runs in the account's own
transaction and reverts under its minimum. The API needs no key, so the provider can run in the app.

**What to know when comparing routes.** By default Velora takes 1 bp of the output, already out of the quote shown, and
the user keeps any output above the quote. With a `partner` set there is no fee, but Velora keeps the output above its
quote, up to 1 % of it: the user carries the downside to the minimum and gets no upside until that cap. The quote's
`fees` say which one applies.

Status: unreleased (`private`). Checked against Augustus v6.2's verified source and 22 live answers of the API on the
five chains (11 paid to the sender, 2026-12-14; 11 paid to another address, 2026-12-30). No swap has been sent with funds yet.

| Chain | Augustus v6.2 | Code hash |
|---|---|---|
| Ethereum | `0x6A000F20005980200259B80c5102003040001068` | `0x4cab3b67…ea60e` |
| BNB Chain | same | `0xdea5e0e8…e2841` |
| Polygon | same | `0x70eae094…e25d3` |
| Base | same | `0xf426dc70…ede26` |
| Arbitrum | same | `0xb202e295…0a381` |

Augustus is verified on Sourcify on each chain (AugustusV6, solc 0.8.22, full match). Its code hash, read from two RPC
operators per chain, is pinned and read again before an execution. It is also the spender. It is a diamond: its owner
can add facets, so only exact approvals are made. `watch.json` follows it on the five chains.

## Use

```ts
import {veloraProvider} from '@anywalletkit/protocol-swap2-velora/provider'
const velora = veloraProvider({rpcUrls: {1: [RPC_ETH], 56: [RPC_BNB], 137: [RPC_POLYGON], 8453: [RPC_BASE], 42161: [RPC_ARB]}})
```

Behind a backend: `remoteProvider({name: 'velora', baseUrl, ...veloraPins})` from `/router`. A Velora partner key
(`apiKey`, sent as `x-api-key`) is optional and belongs on a server.

## Velora's fee

Augustus checks the minimum before it takes its fee, so the fee is held here to the two forms Velora's API encodes:

- **Default (no `partner`):** Velora's anonymous partner takes 1 bp of the output (`maxFeeBps`, default 1). Any output
  above the quote stays with the user. The quote shows the output after the fee, with the fee as its own line.
- **With `partner` set:** the request names it with `partnerFeeBps=0`. No fee, but Velora keeps the output above its quote,
  at most 1 % of the quote. The quote says so in a fee line.

Any other partner, fee or flag (take surplus, referral, direct transfer, skip blacklist) is refused. The minimum the
module holds is what the account is paid after the fee and the 1 wei Augustus keeps.

## How a transaction is checked

`checkVeloraTransaction` decodes the calldata and refuses it unless:

- it calls Augustus v6.2's generic `swapExactAmountIn`, in its canonical ABI encoding;
- it sells exactly the input, buys the requested token, and pays the recipient (`beneficiary`, or the sender when zero);
- it carries no permit, and the native value is the input for a native sale and zero otherwise;
- its fee is one of the two forms above, its minimum pays at least the slippage floor after the fee, and its quote is
  not under the one shown;
- after the arguments there is nothing, or one ERC-8021 attribution suffix (Velora appends `bc_…` on Base).

Augustus pulls exactly the input to the executor the API names and reverts when its own balance of the output token is
under the minimum, so the executor can only spend the input. Requests ask for `swapExactAmountIn` only. RFQ market makers
are out by default (`rfq: "exclude"`, as KyberSwap's module): `excludeRFQ=true` is sent and a route naming a market-maker
venue (Dexalot, Bebop, Hashflow, Native, Velora's own pools) is refused. `rfq: "include"` lets them in.
The direct pool entry points (`swapExactAmountInOn*`), the exact-output and the RFQ entry points are refused by name.

`swapExactAmountIn` has no deadline: a transaction left unsent can still execute later, at no less than its minimum.

An execution quote is simulated from the account (with the exact approval in the same simulated block when it is
missing) before any approval, and again right before signing.

## Tests

`pnpm test`:

- `router.test.ts`: the live answers (`tests/fixtures/swaps.json` and `swaps-receiver.json`, recorder in
  `scripts/record-fixtures.mjs`) accepted on the five chains, and refusals for every changed field, each fee flag, a
  foreign partner, a permit, unknown trailing bytes and refused entry points.
- `provider.test.ts`: the API requests, the RFQ setting, the partner.
- `verify-quote.test.ts`: `veloraVerifyQuote`, the app's check of a backend's quote.
- `execution.test.ts`: the code hash (against Augustus's real code on Base), the simulation before the approval and the
  preflight, over a stubbed RPC.
- `conformance.test.ts`: `describeProtocolModule` and `describeProtocolBehaviour` from `@anywalletkit/conformance`.
