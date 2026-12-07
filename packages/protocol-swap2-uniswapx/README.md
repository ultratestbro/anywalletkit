# @anywalletkit/protocol-swap2-uniswapx

UniswapX as a same-chain swap2 provider: gasless orders filled by UniswapX fillers, priced by an auction, quoted
through the Uniswap Trading API. The account approves Permit2 once and signs one Permit2 `PermitWitnessTransferFrom`
whose witness is the order; the filler pays the gas.

Status: released in 0.1.0 (issue #78). Checked against `@uniswap/uniswapx-sdk` vectors, the reactor sources and
the live Trading API: read-only (2026-12-04, below), and through the swap2 engine up to the signature on live quotes
(2026-12-07: 18 pairs on the five chains, with the provider and behind a backend; the signed digest equals the digest
of the API's own `permitData`). No order has been placed with funds yet: the Trading API quotes a UniswapX order only
above about 300 to 400 USD of input, whatever the token.

Avalanche and Arc came after that release. Their pins are read from the chain (2026-12-07,
[below](#on-chain-check-of-avalanche-and-arc-2026-12-07)) and the API answers `DUTCH_V3` on both (2026-12-08). The
read-only live check of their orders (`scripts/verify-live.mjs 43114,5042`, 2026-12-08) passed on five pairs: USDC
into AVAX and into USDT on Avalanche; USDC into EURC and into WETH, and EURC into USDC, on Arc. Every order names the
pinned reactor and the pinned cosigner, has one output, passes `uniswapXVerifyBuild`, and the digest this module signs
equals the digest of the API's own `permitData`. A native-coin output on Arc is refused before the API is asked. No
order has been placed with funds on these two chains.

| Chain | Order type the API serves | Reactors pinned |
|---|---|---|
| Ethereum | Dutch V2 | `0x00000011F84B9aa48e5f8aA8B9897600006289Be` (V2), `0x0000000015757c461808EA25Eb309638B62681cf` (V3) |
| Base | Dutch V3 | `0x000000008a8330B5d1F43A62Bf4C673A49f27ba0` |
| Arbitrum | Dutch V3 | `0xB274d5F4b833b61B340b654d600A864fB604a87c` |
| BNB Chain | Dutch V3 | `0x00000000a55e50C71b70Db3C8B58749cd1E18eB2` |
| Robinhood Chain | Dutch V3 | `0x000000007A1C8e570011EeDF86A2A35593013cBA` |
| Avalanche | Dutch V3 | `0x00000000862cCF095823fc7576Fa6C7e6b7385ef` |
| Arc | Dutch V3 | `0x0000000015134054eA82AE0bb9fda66b36402C36` |

Addresses from the SDK's `REACTOR_ADDRESS_MAPPING` and UniswapX's `deployments.md`. Each has code on its chain, and
its `permit2()` returns the canonical Permit2, `0x000000000022D473030F116dDEE9F6B43aC78BA3`. The Ethereum, Base,
BNB Chain, Avalanche and Arc V3 reactors share one bytecode. Robinhood Chain's is the later Orbit build, which reads
`arbBlockNumber()`. The cosigner is pinned per chain: `0x4449Cd34d1eb1FEDCF02A1Be3834FfDe8E6A6180` (Uniswap Labs) on
every chain here. On the first five chains it is the cosigner of the API's own orders (the live checks below); on
Avalanche and Arc it is the cosigner of the orders filled through the pinned reactor on chain. `watch.json` follows
the reactors and Permit2.

On Arc the native coin is USDC, and an order never pays it: ask for USDC as its ERC-20,
`0x3600000000000000000000000000000000000000` ([below](#how-an-order-is-checked)).

Not shipped:
- **Priority orders.** The API returned none.
- **Polygon.** The API answers `UniswapXNotSupportedOnChainError` there (2026-12-03 and 2026-12-04). Its V3 reactor
  `0x00000000bAB6E234db8AD638B6A6395b7c499Bc4` is noted in `src/reactors.ts`.
- **Unichain, Monad, Ink.** Uniswap's documentation lists Dutch V3 there and the SDK's map has their reactors, but no
  order of theirs has been read: no keyed quote, and no fill through those reactors in what was read of the chains on
  2026-12-07 (two days on Unichain and Ink, nine hours on Monad).

## Use

The Trading API needs a key (`x-api-key`). Keep it on a server: under React Native `uniswapXProvider` throws when given one.

Where the quotes are shown, the Uniswap API Terms (§2.5) require a "Powered by Uniswap Labs" attribution.

```ts
// server (createSwap2Handler from protocol-swap2-core/server)
import {uniswapXProvider} from '@anywalletkit/protocol-swap2-uniswapx/provider'
const uniswapx = uniswapXProvider({apiKey: () => process.env.UNISWAP_API_KEY})

// app: every order the backend builds is decoded and checked on the device before it is signed
import {remoteProvider} from '@anywalletkit/protocol-swap2-core/remote'
import {uniswapXPins} from '@anywalletkit/protocol-swap2-uniswapx/provider'
const provider = remoteProvider({name: 'uniswapx', baseUrl: `${API}/swap2`, ...uniswapXPins})
```

The provider keeps each order in memory from the quote until a while after its deadline. So the quote, the build
and the registration must reach the same server process. On a serverless backend, route a user's calls to one
instance, or run the provider where that holds. The allowance target counts the open orders that process sent.

The status and the cancellation need no memory. The swap id carries the order's hash, deadline and nonce
(`uniswapx:<chainId>:<orderHash>:<deadline>:<nonce>`), so any instance, or a restarted one, reports an order
`expired` after its deadline and builds its cancellation. That also covers an order whose registration never
reached the backend.

Standalone (Node, key in the process): `new UniswapXSwap2Protocol(account, {fromChain: 'eip155:8453', apiKey})`.
The account needs `signTypedData`.

| Option | Default | |
|---|---|---|
| `apiKey` | — | Trading API key, a string or a getter. Without one the provider is disabled |
| `enabledChains` | all of `UNISWAPX_REACTORS` | |
| `baseUrl` | `https://trade-api.gateway.uniswap.org/v1` | https only (http for localhost): the key is sent to it. Redirects are refused |
| `timeoutMs` | 10 000 | |

## How an order is checked

- `POST /quote` asks for UniswapX routing only (`protocols: ["UNISWAPX_LATEST"]`, the chain's own order type; the API
  takes one UniswapX protocol per request), exact input, the user's slippage. Any other routing (classic, wrap) is
  refused.
- The API's `encodedOrder` is decoded as the routed type (canonical ABI encoding only), and its EIP-712 hash must be
  the API's `orderId`. `checkUniswapXOrder` then refuses unless:
  - the reactor is the one pinned for that chain and order type, the cosigner is the one pinned for the chain, the
    swapper is the signing account, and there is no additional validation contract;
  - the deadline is in the future and at most 10 minutes away;
  - the input is the request's token and exactly its amount at every bound: V2 start = end, V3 start = `maxAmount` with
    no input curve. So neither the cosigner, nor a V3 gas adjustment, nor a decay can pull more;
  - there is exactly one output: the requested token (the zero address for the native coin), paid to the recipient.
    A fee output or a second payee is refused;
  - the swap does not ask for the native coin on Arc (`unsupported_pair`). Arc's coin is USDC: the chain counts it in
    18 decimals (`eth_getBalance`, `msg.value`) and in 6 through its ERC-20 at
    `0x3600000000000000000000000000000000000000`, the token the catalog lists and Permit2 moves. A zero-address
    output would be paid in 18-decimal units against a swap whose amounts are 6-decimal ones. The provider refuses
    the request before the API is asked and `supportsRoute` is false for it; behind a backend, `uniswapXVerifyBuild`
    and `uniswapXVerifyPermit2Order` refuse an order built for it (`UNISWAPX_NO_NATIVE_OUTPUT`,
    `uniswapXNativeOutputRefused`);
  - the output's floor is at least the minimum (and within the user's slippage of the quote): V2 `endAmount`, V3
    `minAmount`. The cosigner can only raise outputs, so this is the least the recipient gets. What the quote shows
    as expected is where the auction starts, a value of the order itself.
- Before any approval, the engine checks the money side of the payload (`readPermit2WitnessOrder` in
  `protocol-swap2-core`): the Permit2 domain on the source chain, the token, exactly the amount, a reactor from
  `uniswapXPermit2OrderSpenders` as spender, a deadline at most an hour away, and an `OrderInfo` naming the same
  reactor, this account and the permit's nonce and deadline. It then calls `uniswapXVerifyPermit2Order`, which runs
  the check above against the swap and returns the witness rebuilt from this module's types. The account signs that.
- The allowance goes to Permit2 only, and other apps, 0x swaps and other open orders use it too. When this provider
  has placed other unexpired orders of the same token for the account, the build asks for their inputs plus this one
  (`approvalAmount`). The engine leaves an allowance that already covers that alone. If the order is not placed, it
  restores the previous value, not 0. Behind a backend that target is the backend's word (the app does not know the
  account's other open orders): it is an allowance to Permit2, which moves nothing without a signature, and the
  review shows it.
- `registerSignedOrder` posts the order to `POST /order` only when the signature recovers to the swapper.
  `GET /orders?orderId=` tracks it (`filled` → completed, with the fill's hash; `insufficient-funds` stays pending,
  the order service keeps checking it). An order the API cannot report on is `expired` 2 minutes after its
  deadline, which is read from the swap id.
- `POST /order` without an answer, or with a 5xx: the provider asks `GET /orders?orderId=` once. If the order is not
  there it may still be live, so the app gets `Swap2MaybeSentError` with the order's id (behind a backend too), the
  allowance stays, and the order still counts, expires and can be cancelled. A 4xx is a refusal whatever its text
  says (the error is marked `answered`, so the API's own "timed out" is not read as a lost answer): the previous
  allowance is put back.
- Cancel: `cancelSwap2(id, account, {onchain: true})` sends Permit2's `invalidateUnorderedNonces` for the order's
  nonce (UniswapX has no off-chain cancellation). Behind a backend, the stub asks the backend's `cancel` action, and
  the engine sends the result only to Permit2 (`uniswapXPins.cancelTargets`). The cancellation is built from the
  swap id alone, so it is there for an order that was only maybe placed, and when the provider is switched off or
  has no key. It spends a nonce of the account that sends it and nothing else.
- Behind a backend, `uniswapXVerifyBuild` reads the order back from the typed data (which must be exactly the payload
  this module would build for it) and runs the same check against the app's own request, signing account included.
  The order must be the quoted one: its hash, deadline and nonce are the ones in the quote's id, and the expected
  amount the quote showed is where its auction starts. `uniswapXVerifyPermit2Order` holds the same, so a backend
  cannot quote one order and have another signed, even one with the same input, recipient and floor.
  The pins carry the witness hook and the reactors, so the app decides the spender, not the backend.
- Signing policies: `uniswapXKnownSpenders(chainId)` labels the reactors (`knownSpenders`). A kit allowlist needs the
  reactor next to Permit2 and the token, because the policies read an order as a grant of the input to the reactor.
- History: `describeActivity` names a filler's fill through a pinned reactor that moved the account's tokens.
- Not supported: selling the native coin (Permit2 moves ERC-20s), a native-coin output on Arc, exact-output swaps,
  integrator fees.

## Live check (read-only, 2026-12-04)

`UNISWAP_API_KEY=… node scripts/verify-live.mjs` (nothing is signed or sent, and no answer is written down): per pair,
an execution quote, the build, `uniswapXVerifyBuild`, and the digest of the payload this module signs compared
with the API's own `permitData`. Each line names the routing, the reactor and the cosigner of the API's own order
next to the pins, and the last lines say what each chain's orders named. A list of chain ids runs only their pairs
(`node scripts/verify-live.mjs 43114,5042`).

- Ethereum gets Dutch V2. Base, Arbitrum, BNB Chain and Robinhood Chain get Dutch V3. Each order goes through the
  pinned reactor and names the pinned cosigner. Polygon answers `UniswapXNotSupportedOnChainError`.
- Every order has one output, to the recipient, and no fee output. The input is exact at every bound. The floor is
  exactly the user's slippage under where the auction starts. The API's `output.amount` estimate is a few bps above
  that start. The deadline is 300 s away.
- On every chain, the digest of the rebuilt payload equals the API's `permitData` digest.
- Every reactor's `permit2()` is the canonical Permit2.

The script also carries the pairs of Avalanche (USDC to AVAX, USDC to USDT) and Arc (USDC to EURC, USDC to WETH, EURC
to USDC: ERC-20 outputs), and a native-coin output on Arc that must be refused before any request. Their run is not
recorded here yet.

## On-chain check of Avalanche and Arc (2026-12-07)

Read from public RPC endpoints, without a key:

- `eth_chainId` is 43114 and 5042. Each reactor holds 17,206 bytes of code whose hash is that of Ethereum's V3 reactor
  (`0x8bdf6c7344be9e7a346fa45575b360362562d85575a3cecbc409cf5cd57c4e30`), and its `permit2()` returns the canonical
  Permit2. Permit2 has code there, and its `DOMAIN_SEPARATOR()` is the chain's own `Permit2` domain.
- Every `Fill` event of the reactors in the days before: 14 on Avalanche since 2026-12-05, 5 on Arc since 2026-12-03.
  Each filled order was cut out of its fill transaction, decoded with this module, and hashed to the order hash of
  its `Fill` event. All 19 name the pinned cosigner, with a cosignature that recovers to it, one output to the
  swapper and no validation contract. For example Avalanche
  `0x25d0795fa962b7b10047a9e61c878f8023395fb3dd956ae4a5ce75e7c4180c92` and Arc
  `0xd19a70abc6ef01cc5d1b0d37f404da5fa073980b9b87d8cbc76ce61eb150126e`.
- On Avalanche 9 of the 14 orders pay AVAX (a zero-address output). On Arc none pays the coin: three pay USDC as the
  ERC-20 `0x3600…0000`, and two sell it through Permit2.

The tests keep no API answer, per the Trading API Terms §2.4(g). `tests/vectors/sdk-quotes.json` holds `/quote`
answers built with the SDK in the same shape (`scripts/sdk-vectors.cjs quotes`), and `tests/quotes.test.ts` runs them
through the provider. They cover the first five chains. The Avalanche and Arc answers of `tests/chains.test.ts` are
built with this module's own encoder, not with the SDK.

## Tests

`tests/vectors/sdk-orders.json` was built with `@uniswap/uniswapx-sdk` 3.2.0 (`scripts/sdk-vectors.cjs`). For each
order type, the module re-encodes it byte for byte and reproduces the SDK's order hash and Permit2 signing digest.
