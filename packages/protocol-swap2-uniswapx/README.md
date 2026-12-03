# @anywalletkit/protocol-swap2-uniswapx

UniswapX as a same-chain swap2 provider: gasless orders filled by UniswapX fillers, priced by an auction, quoted
through the Uniswap Trading API. The account approves Permit2 once and signs one Permit2 `PermitWitnessTransferFrom`
whose witness is the order; the filler pays the gas.

Status: **private, unreleased** (issue #78). Checked against `@uniswap/uniswapx-sdk` vectors, the reactor sources and
the live Trading API (read-only, 2026-12-04, below); no order submitted yet.

| Chain | Order types | Reactors |
|---|---|---|
| Ethereum | Dutch V2, Dutch V3 | `0x00000011F84B9aa48e5f8aA8B9897600006289Be`, `0x0000000015757c461808EA25Eb309638B62681cf` |
| Base | Dutch V3, Priority | `0x000000008a8330B5d1F43A62Bf4C673A49f27ba0`, `0x000000001Ec5656dcdB24D90DFa42742738De729` |
| BNB Chain | Dutch V3 | `0x00000000a55e50C71b70Db3C8B58749cd1E18eB2` |
| Polygon | Dutch V3 | `0x00000000bAB6E234db8AD638B6A6395b7c499Bc4` (the API serves no UniswapX here yet: refused as `unsupported_pair`) |
| Robinhood Chain | Dutch V3 | `0x000000007A1C8e570011EeDF86A2A35593013cBA` |

Addresses from the SDK's `REACTOR_ADDRESS_MAPPING` and UniswapX's `deployments.md`, each with code on its chain
(the V3 reactors share one bytecode). Permit2 is `0x000000000022D473030F116dDEE9F6B43aC78BA3` everywhere.
`watch.json` follows them.

## Use

The Trading API needs a key (`x-api-key`). Keep it on a server: under React Native `uniswapXProvider` throws when given one.

```ts
// server (createSwap2Handler from protocol-swap2-core/server)
import {uniswapXProvider} from '@anywalletkit/protocol-swap2-uniswapx/provider'
const uniswapx = uniswapXProvider({apiKey: () => process.env.UNISWAP_API_KEY})

// app: every order the backend builds is decoded and checked on the device before it is signed
import {remoteProvider} from '@anywalletkit/protocol-swap2-core/remote'
import {uniswapXPins} from '@anywalletkit/protocol-swap2-uniswapx/provider'
const provider = remoteProvider({name: 'uniswapx', baseUrl: `${API}/swap2`, ...uniswapXPins})
```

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
  - the reactor is the one pinned for that chain and order type, the swapper is the signing account, and there is no
    additional validation contract;
  - the deadline is in the future and at most 10 minutes away;
  - the input is the request's token and exactly its amount at every bound: V2 start = end, V3 start = `maxAmount` with
    no input curve, Priority `amount`. So neither the cosigner, nor a V3 gas adjustment, nor a decay can pull more;
  - there is exactly one output: the requested token (the zero address for the native coin), paid to the recipient.
    A fee output or a second payee is refused;
  - the output's floor is at least the minimum (and within the user's slippage of the quote): V2 `endAmount`, V3
    `minAmount`, Priority `amount`. The cosigner can only raise outputs, so this is the least the recipient gets.
- The payload the account signs is rebuilt on the device from the decoded order. The engine checks its money side
  again before the approval (`readPermit2WitnessOrder` in `protocol-swap2-core`): the Permit2 domain on the source
  chain, the token, exactly the amount, the reactor as spender, a deadline at most an hour away, and an `OrderInfo`
  naming the same reactor, this account and the permit's nonce and deadline.
- The only allowance is an exact one to Permit2. `registerSignedOrder` posts the order to `POST /order` only when the
  signature recovers to the swapper; `GET /orders?orderId=` tracks it (`filled` → completed, with the fill's hash).
- Behind a backend, `uniswapXVerifyBuild` reads the order back from the typed data (which must be exactly the payload
  this module would build for it) and runs the same check against the app's own request.
- Not supported: selling the native coin (Permit2 moves ERC-20s), exact-output swaps, integrator fees.

## Live check (read-only, 2026-12-04)

`UNISWAP_API_KEY=… node scripts/verify-live.mjs [--record]` (nothing is signed or sent): an execution quote, the build
and `uniswapXVerifyBuild` per pair, and the digest of the payload this module signs against the API's own `permitData`.

- Ethereum is served Dutch V2, Base, BNB Chain and Robinhood Chain Dutch V3, each through the pinned reactor; Polygon
  answers `UniswapXNotSupportedOnChainError`; the API returned no Priority order on Base.
- Every order: one output, to the recipient, no fee output; the input exact at every bound; the floor exactly the
  user's slippage under the auction's start (the API's `output.amount` estimate sits a few bps above the start, so the
  start is what the quote shows as expected); a 300 s deadline.
- The digest of the rebuilt payload equals the API's `permitData` digest on every chain.
- Every reactor's `permit2()` is the canonical Permit2.

`fixtures/quotes/` keeps those answers (no key, no headers); `tests/fixtures.test.ts` replays them.

## Tests

`tests/vectors/sdk-orders.json` was built with `@uniswap/uniswapx-sdk` (`scripts/sdk-vectors.cjs`): the module
re-encodes each order type byte for byte and reproduces the SDK's order hash and the Permit2 signing digest.
