# @anywalletkit/protocol-swap2-nordstern

[Nordstern](https://nordstern.finance) as a same-chain swap2 provider: exact-input swaps routed by Nordstern's keyless
API and settled through its router on 26 EVM chains — Ethereum, Base, Arbitrum, Optimism, BNB Smart Chain, Polygon,
Avalanche, Linea, Scroll, Gnosis, Unichain, Sonic, Berachain, Mantle, Celo, HyperEVM, Monad, Plasma, World Chain, Sei,
Ink, Morph, Katana, Flare, Robinhood Chain and Elysium.

No key. No integrator fee is ever asked for, and an answer that carries one is refused.

**Status: off until `enabled: true`.** Every chain was checked read-only on 2026-12-09 (pins on chain, 50 live swaps
simulated for throwaway addresses); no swap has been sent with funds yet. Read [What this module trusts](#what-this-module-trusts)
before you turn it on.

## Use

```ts
import {nordsternProvider} from '@anywalletkit/protocol-swap2-nordstern'

const nordstern = nordsternProvider({
  enabled: true,                                       // off by default
  rpcUrls: {8453: ['https://…'], 1: ['https://…']},    // required to execute: code hash, simulation, receipts
  enabledChains: [8453, 1],                            // default: every chain in NORDSTERN_CHAINS
  referer: 'https://your-wallet.example',              // optional; see "Referer"
})
// in the router, next to other providers: new RouterSwap2Protocol(account, {fromChain, providers: [nordstern, …]})
```

Standalone: `new NordsternSwap2Protocol(account, {fromChain: 'eip155:8453', enabled: true, rpcUrls})`. On its own the
module has no second opinion on the price: give every swap a `minAmountOut` from a source you trust.

Behind a backend: `remoteProvider({name: 'nordstern', baseUrl, ...nordsternRemotePins({rpcUrls})})` in the app. Every
quote the backend returns is then checked on the device against the pinned router and the app's own request, and the
device reads the router's code hash and the executor's code over its own RPCs before a build is approved or signed.
`nordsternPins` is the same without any chain read (address, calldata and spender checks only), for an app that has no
RPC at hand.

| Option | Default | |
|---|---|---|
| `enabled` | `false` | the provider answers nothing until this is `true` |
| `rpcUrls` | — | per chain id; without one, execution quotes on that chain are refused (`no-rpc`) |
| `enabledChains` | all of `NORDSTERN_CHAINS` | |
| `referer` | — | sent as the `Referer` header when set; the module never sends one on its own |
| `baseUrl` | `https://api.nordstern.finance` | your own proxy |
| `defaultSlippageBps` | 50 | used when the request names none; 0 to 5000 |
| `quoteTtlMs` | 30 000 | how long a quote stays executable (the review fits; an approval mined meanwhile gets one re-quote) |
| `timeoutMs` | 10 000 | per API request |

## What this module trusts

Read this part before anything else.

- **The router, by its code.** The transaction goes to one contract per chain, pinned here by address and by the hash
  of its runtime code ([Pins](#pins)). It is 60 lines, has no owner, no roles, no pause, no storage and is not a proxy.
  It pulls the input from the caller only, calls an executor, and reverts unless the recipient's balance of the
  output token grew by the minimum the calldata names. That is the whole on-chain guarantee, and the module holds
  everything else to it: the calldata's amount, tokens, recipient and minimum are compared with the request before
  anything is approved or signed.
- **The price is only as honest as the comparison with other providers' quotes.** The module checks that the
  transaction guarantees the minimum the answer states, and that this minimum is within the slippage you asked for *of
  the output the same answer states*. It cannot check that this output is the market's. An API that answers a low
  `toAmount` passes every check here, and the route program — which the module cannot read — may send the difference
  anywhere. The defences are outside this module: other providers' quotes in the router's auction, the caller's
  `minAmountOut` (the engine refuses to execute a swap without one, and the calldata's minimum is held to it), and
  the app's bad-value warning. Example of what a single quote can be worth: on 2026-12-09 the API
  answered 10.12 USDT for 20 USDC on Celo.
- **The executor is closed.** The contract that runs the route is named in the calldata by the API, per quote. No
  source is published for any of them (twelve addresses with nine different codes were seen on the 26 chains on
  2026-12-09), and the API can name a new one at any time, with no notice. The module does not pin it. It requires
  that it is a contract (not an address without code, not an EIP-7702 delegated account) and that it is not the router,
  a token of the swap or the recipient. The router's minimum check holds whatever the executor does; within the
  minimum the executor decides where value goes.
- **There is no audit.** None is published for the router or for any executor, and the docs name none. The router's
  source is public and its on-chain code was rebuilt from that source for this module ([Pins](#pins)); that is a
  reading of 60 lines, not an audit.
- **The operator keeps positive slippage.** By Nordstern's own description the wallet receives the quoted `toAmount`
  when a swap executes better than quoted, and Nordstern keeps what is above it. In the recordings the recipient got
  0 to 0.4 bps *under* the quote a block later, and in two of fourteen a few units over it — so the quote is not a
  hard ceiling either. The module never shows more than the quote.
- **Nobody is named behind it.** Nordstern's docs (as read on 2026-12-09) name no legal entity, no terms of use and
  no privacy policy; the router's entry function is `IceCreamSwap()`, after the product it came from. The API sees
  every quote's tokens, amount and recipient, and the caller's IP address.
- **Without the API there is no swap.** The route is a program in an undocumented format; nothing can be built from
  the chain alone, and the module refuses when the API is down.

What cannot happen, given the pinned code: an approval left on the router cannot be spent by anyone but its owner's
own swap (the router pulls from `msg.sender` only), nobody can pause or upgrade the router, and it holds no funds
between transactions.

## How a swap is checked

A quote is one `GET /aggregator/{chainId}?src&dst&amount&recipient&slippage`. The module sends nothing else — never
`convenienceFee`, `convenienceFeeRecipient`, `from`, `gasPrice` or `minimumBlock`.

**Every quote** (dry or for execution):

- the answer echoes the request's input token, output token and amount (`echo-src`, `echo-dst`, `echo-amount`);
- it has no field whose name contains "fee" (`fee-field`): the module asks for no fee and accepts none;
- `toAmount` is positive and `minToAmount` is at or under it (`response-amounts`), is not zero (`minimum-zero`), allows
  no more slippage than asked — `minToAmount ≥ ceil(toAmount × (10000 − bps) / 10000)`, the API's own documented
  rounding (`minimum-slippage`) — and is at or above the caller's `minAmountOut` (`minimum-floor`).

A dry quote stops here and carries no transaction. A dry quote without a recipient is priced for a placeholder
address (the API requires one) and can never be built.

**An execution quote** (the engine's, `dry: false`) then takes the answer's transaction and trusts none of it.
`checkNordsternTransaction` reads the packed header and refuses unless:

| Check | Refusal |
|---|---|
| `tx.to` is the chain's pinned router | `router-mismatch` |
| the calldata is hex, at least the 139-byte header and at most 64 KB | `calldata-malformed`, `calldata-length` |
| the selector is `IceCreamSwap()` `0x3f0bde25` — any other selector reaches the router's payable fallback, which keeps a native input and does nothing | `selector` |
| the header's `amountIn` is the request's amount | `amount-in` |
| `tokenIn` and `tokenOut` are the request's (the native coin as `0xEeee…EEeE`) | `token-in`, `token-out` |
| `recipient` is the request's — and is not the zero address, the router or the executor | `recipient`, `recipient-zero`, `recipient-is-router`, `recipient-is-executor` |
| the executor is not the zero address, the router or a token of the swap | `executor-alias` |
| `minAmountOut` is above zero, within the requested slippage, at or above the caller's floor, and exactly the answer's `minToAmount` | `minimum-zero`, `minimum-slippage`, `minimum-floor`, `minimum-mismatch` |
| native input: `value` equals `amountIn`, and the first receiver is the executor (the router requires it) | `native-value`, `native-receiver` |
| token input: `value` is zero (the router would forward it to the executor) | `token-value` |

Then, over the app's own RPC:

- the code at the router hashes to the chain's pinned build (`router-code`), and the executor has contract code
  (`executor-code`);
- the swap is simulated from the signing account before the user pays for anything. A native input runs as
  `eth_call` with the sender funded for the run. A token input runs with its approval as one simulated block
  (`eth_simulateV1`: an exact `approve` to the pinned router, then the swap), or as the plain call when the allowance
  is already there — so a route that reverts never asks for an approval. A revert refuses the quote
  (`simulation-minimum` when it is the router's own "Insufficient output", else `simulation-reverted`), as does an
  output under the minimum (`simulation-output`). A wallet without the input, or an RPC without `eth_simulateV1`,
  skips this early check for a token input (`providerData.simulated: "none"`).

The quote's `destAmount` is what the simulation paid when that is under the quoted output, never more than the quote.
The transaction the engine gets names the **pinned** router as its target and as the approval spender — the constant
from this package, not the address in the answer.

**Right before signing** (`preflightDeposit`, after any approval): the transaction must be the quoted one byte for
byte (`tx-mismatch`), to the pinned router, with the quote's minimum and the right value; the router's code hash and
the executor's code are read again; and the exact call is simulated from the account at the latest block, with the
wallet's own balance and allowance. A revert, an output under the minimum, or no RPC answering refuses the swap
(`simulation-input` names a missing balance or an approval not visible yet). Nothing is sent unsimulated.

A token input approves exactly the amount, to the pinned router, spent in the same swap (the engine's default). The
router has no owner and pulls from the sender alone, so the provider does not force that default
(`exactAllowanceOnly` is false on every pinned chain): an app that sets `allowanceReuse` gets it.

Every refusal is a `NordsternRefusal`: `nordstern: <what> [<code>]`, with `code` (the check, above) and `reason`
(the engine's class: `vault_mismatch`, `recipient_mismatch`, `price_check_failed`, `policy_refused`,
`simulation_failed`, `unsupported_pair`, `amount_too_large`, `no_route`, `insufficient_liquidity`, `rate_limited`,
`upstream_unavailable`). The API's errors are classified too: 422 is `no_route` (`api-no-route`), or
`unsupported_pair` for a token without liquidity, `insufficient_liquidity` for an amount over the pools' capacity,
`simulation_failed` when Nordstern's own simulation reverted; 404 is a chain it does not serve; 429 is `rate_limited`;
5xx is `upstream_unavailable`.

## Pins

`NORDSTERN_CHAINS` (in `./pins`): one router per chain. The same address is a router on one chain and an executor on
another (`0x603206D6…3346` is Robinhood Chain's router and Optimism's executor), so a router is only ever looked up
by chain id.

| Router | Build | Chains |
|---|---|---|
| `0xa929c559E5e6537359680F39CB4E3708E1a14dd1` | B | Ethereum |
| `0xC87De04e2EC1F4282dFF2933A2D58199f688fC3d` | A | Base, Flare, Gnosis, World Chain, Sei, Morph, Ink, Scroll, Katana |
| `0xC87De04e2EC1F4282dFF2933A2D58199f688fC3d` | A2 | Monad, Plasma |
| `0xa575f37e869e6887564F87c07e2885e08D542C4a` | A | Optimism, Avalanche |
| `0x3FFc2315A992b01dc4B3f79C8EEa1921091Ee24f` | A | Unichain, Mantle, Berachain |
| `0x2fF506ed9729580EF8Bf04429614beB1baE5F76D` | A | HyperEVM, Linea |
| `0x1a3304cBef66de00FbE1548CC4C6585aD22FbCFf` | A | BNB Smart Chain |
| `0x99bA7d569EA69671B399A7cC488b687515F7EC23` | A | Polygon |
| `0x57f96440f1b1cAD53B40A8924BD540b1279A491c` | A | Arbitrum |
| `0x0a354845411CC1212cfb33Acc6A52Fcd4A80e3Ae` | A | Sonic |
| `0x911a744ab8eccB504173fBCAbBD7C34648F2A773` | A | Celo |
| `0x603206D6105217DD972E4Ab30676A220CA393346` | C | Robinhood Chain |
| `0x6af335771d1DdF7dD1501eCC89e978455Fe5c6Dd` | C | Elysium |

| Build | Code hash | Size | Source |
|---|---|---|---|
| A | `0x82283131…f38ece8d` | 1 852 B | `AggregatorGuard` calling the input token through OpenZeppelin `IERC20`; solc 0.8.26, 1,000,000 optimizer runs, EVM paris |
| A2 | `0x10508111…6ad7487d` | 1 852 B | the same code as A; only the compiler's metadata hash at the end differs |
| B | `0x881d4fee…a68624c7` | 1 305 B | `AggregatorGuard` calling the input token through `IERC20Unsafe` (no return value read); solc 0.8.26, 200 runs |
| C | `0x5c9dd55a…7ec4d30f` | 1 775 B | the B source compiled with 1,000,000 runs, EVM paris |

How each pin was verified, on 2026-12-09: the address is the one Nordstern's `/chains` names for the chain; its
runtime code was read over public RPCs of two operators (one for Elysium, which has one public RPC); the code before
the compiler's metadata trailer is byte for byte what solc 0.8.26 produces from the published source with the
settings above (compiled offline for this module; the source is the one verified on Sourcify for Ethereum, Base and
Robinhood Chain); the EIP-1967 slots and storage slots 0–3 are empty and the code has no `DELEGATECALL`, `CALLCODE`,
`SELFDESTRUCT`, `CREATE`, `CREATE2`, `SSTORE` or `SLOAD` opcode; and on one chain per build the rules above were run
against live quotes for a throwaway address (a doubled minimum reverts, a changed recipient is paid, a wrong value
reverts, another selector keeps the coin).

One difference between the builds matters to a user. On builds A and A2 the router expects a `bool` back from the
input token's `transferFrom`, so selling a token that returns nothing there reverts; the simulation refuses it. Where
the RPC has no `eth_simulateV1` that refusal comes only before signing, after the approval was paid for. On Ethereum
(build B) USDT, which returns nothing, sells normally.

Not served by Nordstern on 2026-12-09, though in the swap catalog: X Layer, zkSync Era, MegaETH, Arc, Plume.

`NORDSTERN_EXECUTORS_OBSERVED` records the executor each chain's answers named that day, with its code hash. It is
not a pin. `scripts/verify-live.mjs` prints a warning when the API names another one, and `watch.json` has each
router (as code, severity high), each recorded executor and the API's `/chains` list.

## Referer

Nordstern's docs ask callers to send a `Referer` header naming their project, to attribute traffic, and say there
is "no fixed rate limit"; its throttling answer (HTTP 429) tells callers without the header to add one. The limit
itself is not published (a request without the header was answered with `x-ratelimit-limit: 10000` on 2026-12-09).
The module sends a `Referer` only when the app sets `referer`, an http(s) URL of its own. There is no default, and
nothing else in a request names the app. A browser page cannot set this header (the browser sends the page's own origin); React
Native and Node send what is set.

A 429 is a `rate_limited` refusal and the router carries on without Nordstern. The 429 body is text addressed to the
caller; none of it is passed on. Dry quotes for the same request are reused for 5 seconds.

## Gas

Every quote carries `gasEstimate` = the answer's `gasEstimate`, `gasEstimateSource: "venue"`: Nordstern's own figure
for the call, there to compare routes. An execution quote carries the same figure as `txRequest.venueGas` and no gas
limit: right before the broadcast the engine dry-runs the exact call from the account (`ownGasEstimate`) and sends it
with `max(the account's estimate, venueGas) × 1.3 + 100 000` (at most 10,000,000; 30,000,000 on Monad).

Measured on the recordings (2026-12-09): the eight token sales used 1.04 to 1.16 times the API's figure (median
1.09) in their simulated block, and `eth_estimateGas` of the four native-in swaps was 1.18 to 1.28 times it. The
figure runs low, so it is a floor and never a limit. The 24-leg split route states 6,458,482.

## Limits

- Exact input only; same chain only; native ↔ wrapped is the Wrap provider's (Nordstern would route it, with a
  slippage a wrap does not need).
- On Celo the native coin is refused (the catalog lists CELO through its ERC-20 only, and the API has no route for the
  native sentinel there); swap the ERC-20.
- Amounts above 2¹²⁸ − 1 are refused (the header's fields are 128 bits).
- Routes through oracle-priced pools (`metric_pmm_v2`) execute only while their on-chain price is seconds old. The
  early token check therefore dates its simulated block one second after the head, not a node's default twelve. A
  swap that lands after such a price went stale reverts on-chain; a reverted swap costs its gas and nothing else.
- Fee-on-transfer and rebasing tokens are measured correctly by the router (a balance delta), but the quoted output
  may not be what arrives; the minimum still holds.
- `QuoteParams.blockNumber` is not supported: the price comes from the API, so the quote names no block. The answer's
  own `simulationBlock` is in `providerData`; it is not checked against the app's RPC.
- Tracking: `completed` needs a successful receipt that carries the router's `AggregatedTrade` event.

## Activity

`describeNordsternActivity` labels an `IceCreamSwap()` call sent straight to the chain's pinned router as a swap,
from the owner's own transfers ("Swapped USDT → POL", "Nordstern · Polygon"). A swap that reaches the router through
another protocol's contract (LI.FI, Relay, CoW) is that protocol's transaction; the approval before a swap, another
selector, and the same address on a chain where it is not the router are not Nordstern's.

## Scripts

All read-only: nothing is signed or sent, no key, no `Referer`, throwaway addresses, at most one API request per
1.2 seconds.

- `node scripts/verify-live.mjs [--only REGEX]` — `/chains` against the pins; every router's code hash and
  EIP-1967 slots; then per chain a live swap each way through the provider and `nordsternVerifyQuote`. The native-in
  swap is simulated by the provider (`eth_call`, funded sender). The token sale is simulated for a second throwaway
  recipient: as one `eth_simulateV1` block (the sender given the token by a storage override, an exact approval, the
  swap) with the recipient's balance read before and after, or — without `eth_simulateV1` — by `eth_call` with the
  token's balance and allowance slots overridden. What the recipient got is compared with the quote. It runs daily in
  the module canary.
  - **It proves**, for one small swap each way per chain at the time of the run: the pins still hold on chain; the
    API's answer passes every check of the module; the swap would execute at the latest block for an account that
    holds the input, paying the named recipient at least the minimum and within a few basis points of the quote
    (2026-12-09, three full runs: 26 chains, 50 swaps each — 24 native-in, 26 token sales — from 4.5 bps under the
    quote to 1.3 bps over it).
  - **It does not prove**: that the quote is a fair price; that other tokens, sizes or routes behave the same; that a
    transaction sent later lands (a moved price, a stale oracle pool, gas); that tomorrow's executor is today's; or
    anything about a real wallet's signature, nonce or approval transaction. The RPCs that ran the simulations are
    public endpoints and are trusted for their answers.
- `node scripts/record-fixtures.mjs` and `node scripts/record-activity.mjs <chainId> <txHash> <name>` — record what
  the tests replay (`fixtures/`).
- `node scripts/check-mutations.mjs` — offline: removes each check in turn (the condition of every refusal line,
  and the on-chain reads and simulations) and requires a failing test for every one.

## Tests

`pnpm test`: the header decoder against 14 recorded real answers (native in, token → native and token → token on
each router build) and against the router's own event on 9 public mainnet transactions; every check with a tampered
answer refused by its code and reason; the API's recorded errors; the conformance suites (module, activity,
behaviour); the provider behind a backend through the engine with both pin sets.

## Not done yet

A swap with funds. The smallest useful set: 0.0003 ETH → USDC and 1 USDC → ETH on Base (the allowance must be 0
afterwards), and 1 USDT → ETH on Ethereum (build B, a token that returns no bool).
