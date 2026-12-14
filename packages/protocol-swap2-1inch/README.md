# @anywalletkit/protocol-swap2-1inch

1inch Classic Swap (API v6.1) as a same-chain swap2 provider: exact-input swaps routed by 1inch and settled through
the pinned Aggregation Router V6 on Ethereum, Base, BNB Chain, Polygon, Arbitrum, Optimism, Gnosis, Linea, Avalanche,
Sonic, Unichain, Monad, HyperEVM, Arc and Robinhood Chain.

Status: released in 0.1.0 (issue #77). Classic Swap and Fusion (gasless Dutch-auction orders, below). Checked
read-only against the live API (2026-12-02/03 and 2026-12-07: Classic quotes and builds, Fusion quotes and orders built
on the device) and with funds on Base on 2026-12-07: a Classic swap of USDC into ETH and a Fusion order of USDC into
WETH, each with an exact approval that the swap used up.

Arbitrum, Optimism, Gnosis and Linea were added on 2026-12-08, Classic Swap and Fusion. Their pins were read that day
on-chain and on Sourcify ([below](#arbitrum-optimism-gnosis-and-linea-2026-12-08)), and the API names the pinned router
(`/approve/spender`) and the pinned settlement (the Fusion quoter) on each. No swap has been made with funds on these
four chains yet.

Avalanche, Sonic, Unichain, Monad, HyperEVM and Arc were added on 2026-12-08 too, Classic Swap and Fusion. Sourcify has
no record of the Fusion settlement on any of the six, nor of the router on Unichain, Monad and Arc, so each of those
contracts is proven instead, by two scripts anyone can run ([Proofs](#proofs)). The API names the pinned router and the
pinned settlement on each of the six. No swap has been made with funds on these six chains either.

## Use

The 1inch API needs a key. Keep it on a server: under React Native `oneInchProvider` throws when given one.

```ts
// server (createSwap2Handler from protocol-swap2-core/server)
import {oneInchProvider} from '@anywalletkit/protocol-swap2-1inch/provider'
const oneinch = oneInchProvider({
  apiKey: () => process.env.ONEINCH_API_KEY,          // a string or a getter, read on every request
  rpcUrls: {1: ['https://…'], 8453: ['https://…']},   // required to execute (simulation before signing) and for receipts
})

// app: every quote the backend returns is checked on the device against the pinned router and the app's own request
import {remoteProvider} from '@anywalletkit/protocol-swap2-core/remote'
import {oneInchPins} from '@anywalletkit/protocol-swap2-1inch/router'
const provider = remoteProvider({name: 'oneinch', baseUrl: `${API}/swap2`, ...oneInchPins})
```

Standalone (Node, key in the process): `new OneInchSwap2Protocol(account, {fromChain: 'eip155:8453', apiKey, rpcUrls})`.

| Option | Default | |
|---|---|---|
| `apiKey` | — | 1inch Business key (`Authorization: Bearer`). Without one the provider is disabled |
| `rpcUrls` | — | per chain id; without one, execution quotes on that chain are refused |
| `enabledChains` | all of `ONEINCH_CHAINS` | |
| `baseUrl` | `https://api.1inch.com` | https only (http for localhost): the key is sent to it. Redirects are refused |
| `defaultSlippageBps` | 50 | this module accepts under 2000 |
| `quoteTtlMs` | 30 000 | how long a quote stays executable |
| `excludePMMs` | `true` | private market makers quote for seconds only |
| `excludedProtocols` | — | 1inch liquidity-source ids |

## How a swap is checked

- Every quote, dry or for execution, is `GET /swap/v6.1/{chainId}/swap` with the sender, the recipient, the user's
  slippage, `disableEstimate=true` (the wallet simulates on its own RPC) and `allowPartialFill=false` — never `fee`,
  `referrer`, `permit` or `usePermit2` — and, in parallel, `GET /quote` for 1inch's own fee, which `/swap` does not
  state (a dry quote reuses the pair's fee percent read in the last 10 minutes; an execution quote reads it afresh). So the calldata is checked before a price is shown, and a dry quote carries no transaction: execution always
  quotes afresh.
- `checkOneInchTransaction` decodes the calldata strictly (re-encoded byte for byte) and refuses unless:
  - the target is the chain's pinned Aggregation Router V6 and the call is the generic `swap(executor, desc, data)`
    or one of `unoswap*` / `ethUnoswap*` (below);
    the calldata is the canonical ABI encoding plus nothing, or the tag the API appends: 8 bytes since December 2026,
    4 before (`ONEINCH_TAG_LENGTHS`: the router never reads it; any other trailing length is refused, see "The tag");
  - the input token and amount are the request's (a native input sends exactly the amount as value, a token input
    sends none), and so is the output token;
  - the router pays the request's recipient (`dstReceiver`, or the sender when it is the zero address);
  - the minimum is positive, at least the engine's slippage floor of the quoted output and the caller's floor, and not
    above the quoted output;
  - `flags` is 0: partial fill, extra native value and Permit2 are refused, as is any other bit.
- `swap()`: the router guarantees that `dstReceiver` gets at least `minReturnAmount` of `dstToken` (verified source,
  `GenericRouter.swap`), and all of these are named in the calldata.
- `unoswap*` / `ethUnoswap*` (one to three pools in a row, cheaper in gas) name no output token, and the router trusts
  the pools: for a UniswapV2 pool it trusts the reserves the pool reports and checks nothing after, for a UniswapV3 pool
  it checks the factory only where the user pays. So the calldata is checked word by word (receiver, input token,
  amount or `msg.value`, minimum, and per pool: protocol UniswapV2 or V3, direction, unwrap only on the last pool and
  only for a native output, no Permit2, no unknown bit), and then `verifyOneInchPools` proves on-chain, before the quote
  is shown: each pool's `token0()` / `token1()` (and `fee()`) give, with a pinned factory and its creation-code hash,
  exactly the pool's address (CREATE2), and the pools chain from the input (the wrapped native coin for `ethUnoswap*`)
  to the output. Pinned factories (`ONEINCH_CHAINS`, each checked on-chain): the router's own UniswapV3 factory, and
  Uniswap V2, SushiSwap, PancakeSwap V2 (BNB Chain) and QuickSwap V2 (Polygon); the table under [Routers](#routers)
  lists them per chain. Curve pools are refused (coins by index, no single factory). So is a UniswapV3 pool on every
  chain whose row there says "none" (Gnosis, Linea, Sonic, Unichain, Monad, HyperEVM, Arc, Robinhood Chain), where the
  address the router takes for its UniswapV3 factory is no factory (no code, or another contract); Robinhood Chain has
  no pinned UniswapV2 factory either, so every `unoswap*` is refused there. Behind a backend `oneInchPins` refuses
  `unoswap*` routes; `oneInchRemotePins({rpcUrls})` proves their pools with the app's own RPC (`verifyBuild`).
- Refused by name: `clipperSwap*` (the router hands the input to the `clipperExchange` the calldata names and checks
  nothing after), the Limit Order Protocol fills and `permitAndCall`.
- Every execution quote is simulated before the user pays for anything: a native input with a balance override; a token
  input with its approval and the swap as one simulated block (`eth_simulateV1`), or as the plain call when the
  allowance is already there. A wallet without the input, or an RPC without `eth_simulateV1`, skips that early check
  (`providerData.simulated: "none"`). Every swap is simulated again from the account right before signing
  (`preflightDeposit`); a revert (the router's `ReturnAmountIsNotEnough` is named as a price move) or no RPC answering
  refuses it. Gas is the account's own estimate of the exact call (`ownGasEstimate`, on `oneInchPins` and
  `oneInchRemotePins` too, so behind a backend as well); `tx.gas` from the API is only the
  quote's `gasEstimate` for comparing routes.
- Token inputs approve exactly the amount to the router, revoked when unspent, whatever the app's allowance settings
  (`exactAllowanceOnly`): the router is also the Limit Order Protocol v4, so an allowance left on it could be spent by
  any order the account signs for it.
- **1inch's fee is itemized.** 1inch takes its own fee from the input inside the swap (live 2026-12-03: 0.30 % on most
  pairs, 0.10 % stablecoin ↔ stablecoin), so `destAmount` is already net of it. Every quote carries it as
  `fees: [{type: "protocol", token: <input>, included: true}]` (`[]` when 1inch charges nothing) with `feeUsd: 0`, like
  0x: the routes compare on their output, the review shows the fee, and the engine holds it to the app's
  `maxProtocolFeeBps` (a 20 bps cap refuses a 0.30 % fee). Strict, as 0x: the fee token must be the input, the percent
  at most 3, the amount `floor(amount × percent)` to the unit (`oneInchFee`); a quote whose fee cannot be read is
  refused, never shown as free. Behind a backend, `oneInchVerifyQuote` requires the fee itemized the same way (its
  amount is the backend's word: only the key can read `/quote`).
- No partner fee is charged (`fee` / `referrer` are never sent).
- Behind a backend, a quote's minimum is held to the app's slippage, or to `ONEINCH_DEFAULT_SLIPPAGE_BPS` (0.5 %, the
  provider's own default) when the request names none. A backend that runs another default needs the app to pass its
  own slippage, or `oneInchRemotePins({rpcUrls, defaultSlippageBps})`.

## Routers

| Chain | Router | |
|---|---|---|
| Ethereum, Base, BNB Chain, Polygon, Arbitrum, Optimism, Gnosis, Linea, Avalanche, Sonic | `0x111111125421cA6dc452d289314280a0f8842A65` | canonical V6, verified source (Sourcify) |
| Unichain | `0x111111125421cA6dc452d289314280a0f8842A65` | canonical V6; no Sourcify record. Proven to be Optimism's verified build: the same code outside the immutables, and a metadata hash that is Optimism's verified metadata under the file name `contracts/AggregationRouterV6.unichain.sol` ([Proofs](#proofs)) |
| Monad | `0x111111125421cA6dc452d289314280a0f8842A65` | canonical V6, the solc 0.8.30 build; no Sourcify record. Proven to be HyperEVM's verified source with only the `_WETH` constant set to WMON ([Proofs](#proofs)) |
| HyperEVM | `0x5281602aDc446A94eb48D055f514A6d8D5bee176` | chain-specific V6 deployment, verified source (Sourcify, `AggregationRouterV6.hyperevm.sol`, solc 0.8.30): the API names it in `/approve/spender`, and the canonical address has no code on HyperEVM. Same `swap()` checks (written with `require`), `unoswap*` code and `dex` layout as the canonical build |
| Arc | `0xE08CAb0828a67291EC4Af1FB3e7f867e206A6bdA` | chain-specific V6 deployment; no Sourcify record. The API names it in `/approve/spender`, and the canonical address has no code on Arc. Proven to be HyperEVM's verified source with only the `_WETH` constant set to Arc's WUSDC ([Proofs](#proofs)) |
| Robinhood Chain | `0x5A705DE8982235a7fa45bB83dCaCf03a211389C7` | chain-specific V6 deployment: the API encodes swaps there and names it in `/approve/spender`; 1inch's help center lists it as the 1inch Router for chain 4663. Its own source is not published, but its code is **proven** to be the verified `AggregationRouterV6.robinhood.sol` (Sourcify, the canonical address on 4663, solc 0.8.30) with both `_PERMIT2` constants zeroed: compiled so, it matches byte for byte apart from the immutables (chain id, itself, the EIP-712 name and version, WETH) and the metadata hash. `scripts/verify-robinhood-router.mjs` reproduces it and asserts every immutable occurrence: chain id 4663, its own address, `ONEINCH_CHAINS[4663].wrappedNative`, and the EIP-712 domain "1inch Aggregation Router" / "6" for that address. Same `swap()` minimum check and `dex` layout as the other chains; every Permit2 path reverts there. The canonical address also has code on Robinhood Chain (another owner) and is refused there, also in the history |

The pool factories an `unoswap*` route may use, per chain:

| Chain | UniswapV3 (the router's own factory) | UniswapV2-style |
|---|---|---|
| Ethereum | `0x1F98431c8aD98523631AE4a59f267346ea31F984` | Uniswap V2, SushiSwap |
| Base | `0x33128a8fC17869897dcE68Ed026d694621f6FDfD` | Uniswap V2, SushiSwap |
| BNB Chain | `0xdB1d10011AD0Ff90774D0C6Bb92e5C5c8b4461F7` | PancakeSwap V2, Uniswap V2, SushiSwap |
| Polygon | `0x1F98431c8aD98523631AE4a59f267346ea31F984` | QuickSwap V2, SushiSwap, Uniswap V2 |
| Arbitrum | `0x1F98431c8aD98523631AE4a59f267346ea31F984` | Uniswap V2, SushiSwap |
| Optimism | `0x1F98431c8aD98523631AE4a59f267346ea31F984` | Uniswap V2, SushiSwap |
| Gnosis | none: no code at the router's factory address | SushiSwap |
| Linea | none: another contract (`Recover`) at the router's factory address | Uniswap V2, SushiSwap |
| Avalanche | `0x740b1c1de25031C31FF4fC9A62f554A55cdC1baD` | Uniswap V2, SushiSwap |
| Sonic | none: no code at the router's factory address | SushiSwap |
| Unichain | none: another contract at the router's factory address | Uniswap V2 |
| Monad | none: another contract at the router's factory address | Uniswap V2 |
| HyperEVM | none: another contract at the router's factory address | Uniswap V2 |
| Arc | none: another contract at the router's factory address | Uniswap V2 |
| Robinhood Chain | none: no code at the router's factory address | none |

`watch.json` follows each router's code and owner, each Fusion settlement's code and owner, the docs pages and the
Robinhood address page.

## Proofs

A router or a settlement is pinned only when Sourcify holds its source as an exact match on that chain, or its runtime
code is proven. Three scripts hold the proofs; each reads the pins from `dist`, reads the code from the chain (the two
new ones from two RPC operators that must agree, `RPC_<chainId>=url[,url]` to choose them), signs and sends nothing, and
exits non-zero unless every check holds.

| Contract | How it is verified |
|---|---|
| Router: Avalanche, Sonic, HyperEVM | Sourcify exact match; `verify-twins.mjs` holds the code on the chain to the record and checks its immutables |
| Router: Unichain | twin of Optimism's exact match (`verify-twins.mjs`): the same bytes outside the immutables and the 32-byte metadata hash, and that hash is the hash of Optimism's verified metadata with the source file named `contracts/AggregationRouterV6.unichain.sol` — the same source text and settings under another file name |
| Router: Monad, Arc | compiled (`verify-builds.mjs`, solc 0.8.30): HyperEVM's verified source with only the `_WETH` constant set to the chain's wrapped native coin, the same bytes apart from the immutables and the metadata hash. The script first compiles the source as published and requires HyperEVM's router exactly, metadata hash included |
| Router: Robinhood Chain | compiled (`verify-robinhood-router.mjs`, solc 0.8.30), see [Routers](#routers) |
| Settlement: Sonic, Unichain, Monad, HyperEVM | twin of Base's exact match (`verify-twins.mjs`): the same bytes outside the three immutables, metadata hash included |
| Settlement: Avalanche | twin of Linea's exact match (`verify-twins.mjs`): the same bytes outside the immutables and the metadata hash, and that hash is the hash of the verified metadata with `evmVersion` "paris" — the same sources and settings for another EVM version |
| Settlement: Arc | compiled (`verify-builds.mjs`): the verified `SimpleSettlement` sources with only their `pragma solidity 0.8.23;` lines moved to 0.8.30 (as 1inch's fusion-protocol repository did), the record's own settings; the same bytes outside the immutables, metadata hash included |

In every proof each immutable must hold exactly the word expected on its chain, in its own place: for a router the
chain id, its own address, the EIP-712 name and version, the cached domain separator and the wrapped native coin; for
a settlement the pinned router, the wrapped native coin and the access token. The access token is 1inch's KycNFT
(`0xAccE55…C507`) on Avalanche, Sonic and Unichain, as in 1inch's repository; on Monad, HyperEVM and Arc it is the
"Resolver Access Token" `0x826F…E533`, which the scripts show to be the same KycNFT code (outside the immutables and the
metadata hash). It is not a pinned contract: it only decides which takers outside an order's whitelist may fill.

```sh
pnpm build
node scripts/verify-twins.mjs                                    # no compiler
npm i --prefix /tmp/solc-0.8.30 solc@0.8.30
SOLC=/tmp/solc-0.8.30/node_modules/solc node scripts/verify-builds.mjs
```

All three passed on 2026-12-08. The other pinned contracts are exact matches on Sourcify.

## Live check (read-only, 2026-12-02)

`ONEINCH_API_KEY=… node scripts/verify-live.mjs` (nothing is signed or sent):

- every pinned router has code with `swap()`, is not paused, and is what `/approve/spender` names;
- 55 of 55 `/swap` answers (stablecoin ↔ native, stablecoin → other catalog tokens, $1 – $1,000, the five chains pinned
  then) were the generic `swap()` to the pinned router — none `unoswap*`, also with `protocols` narrowed to a single
  Uniswap V3 route, without `excludePMMs`, or with only the required parameters; each minimum was exactly
  `floor(dstAmount × (1 − slippage))`. With this key 1inch charged its fee on every pair, which only the executor of
  `swap()` can take: a key without 1inch's fee may well be answered with `unoswap*`, which this module accepts
  once its pools are proven (above);
- every answer carried the same 4-byte tag `c6d1a0e9` after the ABI encoding (8 bytes since December 2026: "The tag");
- `unoswap*` from other integrators on-chain (2026-12-03, 23 recent calls on Ethereum and Polygon): 18 accepted, every
  pool proven (Uniswap V3, Uniswap V2, SushiSwap, QuickSwap V2, chains of two pools); refused: 4 with an 8-byte tag
  (then another integrator's, not in this API's answers; since about 2026-12-09 the API sends 8 bytes to this key too,
  accepted from 0.3.3), 1 through a pair of an unpinned 6-pair fork;
- execution quotes through the provider pass `checkOneInchTransaction`, `oneInchVerifyQuote` and the simulation on
  those five chains, both directions.

### Arbitrum, Optimism, Gnosis and Linea (2026-12-08)

Read without a key on 2026-12-08, from two RPC operators per chain and from Sourcify:

- the router at the canonical address has code with `swap()`, is not paused, and answers `eip712Domain()` with "1inch
  Aggregation Router" / "6", its own address and the chain's id; its source is an exact match on Sourcify
  (`AggregationRouterV6`, solc 0.8.23), built with the chain's wrapped native coin (WETH on Arbitrum, Optimism and Linea,
  WXDAI on Gnosis);
- the factories: on Arbitrum and Optimism the router's UniswapV3 factory holds the four wrapped-native / USDC pools
  (fees 0.01 %, 0.05 %, 0.3 %, 1 %) at their CREATE2 addresses; for every pinned UniswapV2-style factory the first and
  the last pair of `allPairs` are its CREATE2 children with the pinned creation-code hash;
- the Fusion settlement `0x2Ad5…1Ef5` is an exact match on Sourcify as `SimpleSettlement`, built with the canonical
  router and the chain's wrapped native coin, with `postInteraction` and both amount getters in its code.

With the key, the same day (`scripts/verify-live.mjs`, read-only):

- `/approve/spender` names the canonical router and the Fusion quoter names `0x2Ad5…1Ef5` on all four;
- `/swap` for 44 requests (three sizes of USDC into the native coin and two other tokens, and the native coin into
  USDC): 41 answers, every one `swap()` to the pinned router with a minimum equal to the plain floor at the asked
  slippage; the other three were refused by 1inch for liquidity (USDC into WBTC on Optimism);
- execution quotes through the provider, both ways on each chain, eight of eight accepted by `oneInchVerifyQuote`. A
  native-coin input is simulated on all four. A token input (approval and swap as one block) is simulated on Arbitrum;
  the public endpoints used for Optimism, Gnosis and Linea do not answer `eth_simulateV1`, so there the quote says
  `simulated: "none"` and the engine's own dry run before signing is the check;
- 1inch's fee read 0.30 % on Arbitrum, Optimism and Linea and 0.10 % on Gnosis.

No swap with funds was made on these four chains: the funded checks of 2026-12-07 ran on Base, through the same router
build and the same settlement contract.

### Avalanche, Sonic, Unichain, Monad, HyperEVM and Arc (2026-12-08)

Read without a key on 2026-12-08, from two RPC operators per chain and from Sourcify:

- the contracts: the [proofs](#proofs) above, for all six routers and all six settlements; every router has code with
  `swap()` and is not paused;
- the wrapped native coin of each router build: WAVAX, wS, WETH (Unichain), WMON, WHYPE, and on Arc WUSDC, an
  18-decimal wrapper of the gas coin;
- the factories: on Avalanche the router's UniswapV3 factory holds the four WAVAX / USDC pools (fees 0.01 %, 0.05 %,
  0.3 %, 1 %) at their CREATE2 addresses; on the other five the address the router takes for it is no factory. For
  every pinned UniswapV2-style factory (Uniswap's own from its deployments.json, SushiSwap's from its repository) the
  first and the last pair of `allPairs` are its CREATE2 children with the pinned creation-code hash.

With the key, the same day (`scripts/verify-live.mjs`, read-only):

- `/approve/spender` names the pinned router on each of the six (the canonical address on Avalanche, Sonic, Unichain
  and Monad, the chain's own on HyperEVM and Arc), and the Fusion quoter names the pinned settlement (`0x2Ad5…1Ef5` on
  Avalanche, Sonic and Unichain, `0x6549…B30F` on Monad, HyperEVM and Arc);
- `/swap` for 61 requests (three sizes of USDC into the native coin and two other tokens, and the native coin into
  USDC; on Arc USDC into EURC and WETH): 61 answers, every one `swap()` to the pinned router with a minimum equal to
  the plain floor at the asked slippage;
- execution quotes through the provider, both ways on each chain (USDC and EURC on Arc), twelve of twelve accepted by
  `oneInchVerifyQuote`. A native-coin input is simulated on the five chains that have one. A token input says
  `simulated: "none"` on all six (the throwaway sender holds no tokens), so the script runs the quote's transaction
  itself, by `eth_call` with the token balance and an exact allowance to the router written by a state override: on
  each of the six the swap spent exactly the input and returned at least the quote's minimum. On Arc, USDC's balance is
  the account's native balance and its allowance an ordinary storage slot; both directions of USDC / EURC ran;
- the same run on all fifteen chains: 30 of 30 execution quotes accepted, every token input executed under the
  override (on Optimism, Gnosis, Linea and Robinhood Chain too, where it had not been simulated before);
- 1inch's fee read 0.30 % on all six;
- the Fusion quoter answered on all six and the provider built an order from each answer (the recordings in
  `fixtures/fusion`). On Avalanche, as on Ethereum, the quoter lowers the auction's end by the order's gas cost on top
  of the slippage it is asked for. For 100 USDC at 1.5 % it ended 1.61 % under the start and the provider refused it
  (kept in `fixtures/fusion-refused`); for 5,000 USDC it ended 1.41 % under. On Sonic, Unichain, Monad, HyperEVM and
  Arc the quoter priced no gas and ended about 1.40 % under. (The module then asked for 1.4 % at 1.5 %. Since 0.3.2 it
  asks for the slippage itself, and again, tighter, after such an answer: [Fusion](#fusion).)

Chain notes:

- **Arc.** Gas is paid in USDC, and the catalog lists no native coin there, only USDC's ERC-20 face
  (`0x3600…0000`, 6 decimals). So USDC on Arc is an ordinary token to this module, with an approval, and a request that
  names the native coin is refused before any API call, for Classic and for Fusion (the app's check of a backend's
  Fusion order refuses it too). The router build's wrapped coin there, WUSDC, counts 18 decimals and is no stand-in
  for USDC.
- **`eth_simulateV1`** (the approval and the swap as one block, before any approval is sent) was not answered by the
  public endpoints of Avalanche and Monad, nor by HyperEVM's and Arc's own; there a token-input quote says
  `simulated: "none"` and the engine's dry run before signing is the check. Every endpoint probed answered `eth_call`
  with a state override, which is how a native-coin input is simulated and how the live check runs a token input.
- **HyperEVM** produces small blocks (3,000,000 gas, read 2026-12-08) and, less often, large ones (30,000,000): a swap
  whose gas limit is above a small block does not fit one. Not met in a test yet.

No swap with funds was made on these six chains.

### The tag (read-only, 2026-12-14)

From about 2026-12-09 the API appends 8 bytes after the ABI encoding instead of 4, and up to 0.3.2 the module refused
every Classic quote as "not a canonical router swap() encoding". What was measured with the key, read-only:

- 30 of 30 `/swap` answers carried 8 bytes: all fifteen chains, the module's own request, three repeats of one request,
  five random senders, one-protocol and few-part routes, only the required parameters, `compatibility=true`, and API
  v6.0 as well as v6.1. Every answer was `swap()` (no `unoswap*`, as on 2026-12-02).
- The last four bytes are fixed per API key: `798ae8bc` for the key used here, which is also the `source` its Fusion
  quotes carry, and which the API sent alone as the 4-byte tag on 2026-12-07 and 12-08 (`c6d1a0e9` was another key's,
  2026-12-03). The first four differ on every answer (30 distinct of 30) and are no hash of the calldata tried
  (keccak, sha256 of the encoding, of the arguments, with the key's four): most likely a request id.
- On-chain the same day, the latest blocks of Ethereum (300), Base (900) and Arbitrum (1,500): 106 of 111 direct
  `swap()` / `unoswap*` calls to the router ended in 8 such bytes (89 `swap()`, 9 `unoswap*` on Ethereum alone), 4 in
  those 8 plus 4 more bytes of one integrator's own (refused here), 1 in nothing; none in 4 bytes alone. So the 8 bytes
  are the API's format for every integrator, `unoswap*` included.
- 1inch does not document the tag (its developer docs, 2026-12-14).

`ONEINCH_TAG_LENGTHS` accepts exactly 0, 4 or 8 trailing bytes, whatever their value, for `swap()` and `unoswap*`
alike; any other length, a whole extra ABI word included, is refused. The verified router source shows the tail is
never read: no function on these paths reads `msg.data` or `calldatasize`; `swap()` copies `data` into the executor's
call by its own offset and length, so the executor never sees the tail; `unoswap*` take fixed `uint256` words only,
and the raw calldata reads in `uniswapV3SwapCallback` read the pool's callback, not the wallet's call. The comment on
`ONEINCH_TAG_LENGTHS` has the details. Everything else the check holds is unchanged.

Live after the fix (read-only, the provider built from this tree, public RPCs): Ethereum 0.7 ETH → USDC and Base 1,000
USDC → ETH were quoted for execution with an 8-byte tag and passed `checkOneInchTransaction`, `oneInchVerifyQuote`,
`oneInchPins`, `oneInchRemotePins` (`verifyQuote` and `verifyBuild`) and the simulation: the provider's own for the
native input, and for the USDC input an `eth_call` under a balance and exact-allowance override that spent exactly the
input and returned more than the minimum. `fixtures/quotes/tag8-*.json` are those two requests, recorded the same day.

### Fusion slippage (read-only)

`ONEINCH_API_KEY=… node scripts/verify-fusion-slippage.mjs` (after `pnpm build`) calls only the Fusion quoter: no
order is built, signed or placed. For eight pairs (seven of the measured ones, and 100 USDC on Avalanche, where the
order's gas is about 0.2 %) and 1, 5, 10, 47, 50, 110 and 150 bps it does what the provider does, with the module's
own rule from `dist`, and prints each slippage sent, how far under the quote the answer ended, whether a retry was
needed, and where the returned minimum sits; a first row per pair sends no slippage and shows the quoter's own
spread. `--every-chain` adds one pair on each of the other nine pinned chains, `--only REGEX`, `--slippages 5,50` and
`--pace MS` narrow it. It exits 1 when a request failed. Two rows probe what the measurement did not cover: 1 bp
(0.05 % was the lowest slippage asked: if the quoter does not take 0.01 %, that row says so) and 47 bps (every
slippage asked was a multiple of 0.05 %, and a retry asks for values like 0.47 %).

## Tests

`tests/fixtures.test.ts` runs the module on real answers (`fixtures/quotes/*.json`: the request and the `/swap` and
`/quote` answers, verbatim, no key), on all fifteen chains: the provider must ask exactly the recorded request and accept
the answers. `tests/fusion-provider.test.ts` does the same with recorded Fusion quotes (`fixtures/fusion/*.json`), and
runs a Fusion swap through the swap2 engine with an account that signs with a real key. Each Fusion recording is
replayed for the caller whose slippage is the one the quoter was asked with (1.4 % in fourteen of them, none in
Base's), so the provider's first request is the recorded one. Two of them, Ethereum and Avalanche, end past the floor
for that slippage, and the test holds the provider to the tighter request it then makes (1.37 % and 1.38 %); no
recording answers that request, so the test answers it with the recorded auction ending higher by the tightening. A
real quoter answer far past its slippage is kept in `fixtures/fusion-refused` (Avalanche, 100 USDC: 160.86 bps under
the quote at 1.4 %): the provider must not return it, must ask for 1.19 %, and must refuse after three such answers.
The rule itself (the slippage sent, when a retry happens, by how much, how often) is tested on a fake quoter that
honours the slippage it is asked for. Re-record with
`ONEINCH_API_KEY=… node scripts/record-fixtures.mjs` (read-only; `--only 'avalanche|sonic'` records the cases whose
name or chain id matches and leaves the others). The recordings up to 2026-12-08 carry the API's old 4-byte tag; the
two `tag8-*` ones (2026-12-14) its 8-byte tag, so both formats are tested on real answers. `examples/hermes-smoke`
runs the key refusal, the calldata checks, the fee parsing and a CREATE2 pool proof in the Hermes VM.

## Activity

`describeOneInchActivity` labels any swap entry point of the router on a pinned chain (`swap`, `unoswap*`,
`ethUnoswap*`, `clipperSwap*`) as "Swapped A → B · 1inch · Base", also swaps the user made on 1inch elsewhere. Limit
Order Protocol fills are not labeled.

## API key and rate limits

An execution quote, and the first dry quote of a pair, is two requests (`/swap` and `/quote`, in parallel); later dry
quotes of the pair are one (`/swap`) for 10 minutes. 1inch's free Dev plan allows 60 requests a minute and 100,000 a
month (business.1inch.com/pricing, 2026-12), fine for development; production
belongs on a paid plan. Over a limit the API answers 429 (`X-RateLimit-Retry-After`), reported as `rate_limited` with
the wait when it is stated. Dry quotes for the same request are reused for 5 seconds.

A Fusion quote, dry or for execution, is one request to the quoter, and a second or a third when the answer ends
past the floor for the requested slippage ([Fusion](#fusion)): 220 requests for 180 quotes in the measurement of
2026-12-10, a sample of mostly small orders. The module does not pace its requests, for Classic or for Fusion. A
Fusion retry goes out when the answer before it has arrived; one that is answered 429 is reported as `rate_limited`
like any other request, and nothing is asked again for that quote.

## Fusion

`oneInchFusionProvider({apiKey})` (`/fusion-provider`) and `OneInchFusionSwap2Protocol`: a gasless order — the account
signs a Limit Order Protocol v4 order (EIP-712, the chain's router as the verifying contract) and approves the router
once; a whitelisted resolver fills it in a Dutch auction and pays the gas. Behind a backend:
`remoteProvider({name: "oneinch_fusion", baseUrl, ...oneInchFusionPins})` — the app signs only an order its own
`oneInchFusionVerifyBuild` accepted: its own account as the maker (never the backend's `providerData`), and the
minimum within its own slippage under the amount shown (`FUSION_DEFAULT_SLIPPAGE_BPS`, 1 %, when it names none). Like
Classic, Fusion approves exactly the input to the router whatever the app's allowance settings (`exactAllowanceOnly`):
the router is the Limit Order Protocol. `oneInchFusionVerifyQuote` (the stub's `verifyQuote`) drops a quote whose spread
is wider than the app allows before it is shown. Both checks hold the minimum to the bound the provider itself uses
(the engine's `slippageFloor` of the amount shown). A backend whose provider runs another `defaultSlippageBps` needs
the app to pass its own slippage, or `oneInchFusionRemotePins({defaultSlippageBps})` in place of `oneInchFusionPins`:
with a wider default on the backend and the plain pins, an app that names no slippage refuses the backend's quotes as
"more slippage than requested".

What a backend still chooses in a Fusion order: the resolver whitelist, the protocol fee recipient and the surplus
estimate. The app binds the minimum, so the user never gets less than it, but a compromised backend could keep what a
fill pays above it, by whitelisting only its own resolver or by taking the surplus itself. The loss is bounded by the
slippage. The surplus case is narrowed: an order with a surplus fee must estimate at least the amount shown (live quotes
carry no surplus fee, 2026-12-04).

An exact allowance on a gasless order stays on the router until a resolver fills it. Any later approval of the same
token to the router replaces it: a second Fusion order, or a Classic swap, which approves and spends exactly its own
amount. An earlier open order may then no longer fill (`not-enough-balance-or-allowance` → `failed`). An order that
expires unfilled leaves its allowance in place.

The provider keeps each order in process memory from the quote to its registration (at most 15 minutes, 1,000 orders).
On a serverless or multi-instance backend the build or the registration can reach another instance and fail with "not
one this provider built", the registration after the user approved and signed: run Fusion on one long-lived instance,
or route a user's calls to the same one.

- `GET /fusion/quoter/v2.0/{chain}/quote/receive` prices it (presets, settlement, resolver whitelist, fees). The order
  and its extension are built **on the device** exactly as 1inch's SDK builds them (`fusion.ts`; its reference vectors
  are this module's tests, also under Hermes) and checked by `checkFusionOrder` before the quote is shown.
- What the user is owed (the contracts, verified source): a resolver pays `takingAmount × (1 + rate bump)`, the bump
  falling to 0 at the auction's end, grossed up by the fees the settlement takes back; the protocol shares only the
  surplus above its estimate. So the receiver gets at least `takingAmount` — the auction's end amount, the quote's
  minimum — provided the receiver is the user (the order's `receiver`, or the extension's custom receiver behind the
  settlement), the salt commits to the extension, and the extension makes no other call.
- `checkFusionOrder` refuses unless: the settlement is pinned for the chain (`FUSION_SETTLEMENTS`: each verified on
  Sourcify as `SimpleSettlement`, or proven to be it ([Proofs](#proofs)), with the chain's router built in; Ethereum
  `0x3997…678e`, Base / BNB Chain / Polygon / Arbitrum / Optimism / Gnosis / Linea / Avalanche / Sonic / Unichain
  `0x2Ad5…1Ef5`, Monad / HyperEVM / Arc `0x6549…B30F`, Robinhood Chain `0xb55b…bd13`); the extension holds only the two
  equal amount getters and the post-interaction (no predicate, permit, pre-interaction, custom data or chained call)
  and re-encodes byte for byte;
  the salt's low 160 bits are its hash; maker, input token and amount are the request's; the taker asset is the output
  (the wrapped native coin, unwrapped, for a native output); the minimum is at least the floor; the maker traits set no
  sender restriction, Permit2, pre-interaction, epoch or series; the auction ends within 15 minutes and the order expires
  at most 60 s after it (the builder: 12 s), and behind a backend at the expiry the quote states; no integrator fee; the
  resolver fee at most 1 % (`maxResolverFeeBps`, live 0.30 %).
- The expected amount is the auction's start (1inch's amount net of its token fee, never above the market estimate);
  the minimum is its end.
- **The slippage asked of the quoter is the request's own**, at every value this module accepts (1 to 1999 bps),
  written as the API takes it, in percent to a hundredth: 5 bps → `slippage=0.05`, 150 bps → `1.5`. The quoter ends
  the auction that far under the quote, so the minimum sits the requested slippage under the amount shown, not
  tighter. (Until 0.3.1 the quoter was asked for 10 bps less from 1.1 %, and for nothing under 1.1 %, where it chose
  its own spread: almost none between stablecoins, about 0.5 % for USDC and WETH.)
- **When the answer ends further than asked**, the quoter is asked again. On a small order it lowers the end by the
  order's gas on top of the slippage: a few basis points on 1,000 USDC on Ethereum, about 0.2 % on 100 USDC on
  Avalanche. An answer whose end is past the engine's floor for the requested slippage (`slippageFloor`: the slippage
  plus one basis point for a venue's rounding) is never returned. The next request is the requested slippage less
  what that answer overshot, rounded up to a whole basis point and nothing more (`fusionTighterSlippageBps`): 2.5 bps
  over at 50 bps → `0.47`. Three requests at most for one quote (`FUSION_QUOTER_TRIES`), one after the other, under
  the one `timeoutMs`. A retried minimum sits under one basis point tighter than requested when the overshoot is
  steady. If the last answer is still past the floor, or the slippage it would take is under 0.01 %, the quote is
  refused with the figures: "the auction ends 52 bps under the quote, beyond the 50 bps slippage (the quoter was asked
  for 0.5 %, then 0.47 %, then 0.44 %)". A request that fails, a 429 included, ends the quote; it is not repeated.
- Measured on 2026-12-10 (read-only; Ethereum, Base, Arbitrum, BNB Chain and Polygon; USDC → USDT at 1,000 and
  200,000, USDC → WETH at 1,000, WETH → USDC at 0.5; slippage 0.05 % to 5 %; 180 answers): the quoter honours a
  slippage from 0.05 % up, and its end landed within 0.1 bp of it in 129 answers, within 1 bp in 16 more, and 1 to
  11.84 bps further in 35. The overshoot is about nothing at 200,000, a steady 2.15 to 2.81 bps for 1,000 USDC → WETH
  on Ethereum at every slippage, and between 2.4 and 11.8 bps from one request to the next for the same order on
  Arbitrum. Replayed over those answers in the order they came (each as a first request, the pair's next answers as
  its retries, the pair's last continuing with its first), the rule returns 145 quotes from one request, 30 from two
  and 4 from three, and refuses one: 220 requests for 180 quotes. A retried minimum sat a median 0.85 bps tighter than
  requested, and up to 7.6 bps on the Arbitrum pair, where the overshoot fell between two requests. Not measured:
  slippages under 0.05 %, slippages that are not a multiple of 0.05 % (a retry asks for those), the other ten chains
  under 1 %, and the module's own request shape (`enableEstimate=true`; the measurement asked with `false`).
  [`scripts/verify-fusion-slippage.mjs`](#fusion-slippage-read-only) reads each of them live (`--every-chain` for all
  ten chains).
- A request that names no slippage sends none, as before: the quoter chooses its own spread (2026-12-10: 0 to 2 bps
  between stablecoins, 50 to 54 bps for USDC and WETH) and the end is held to `defaultSlippageBps`
  (`FUSION_DEFAULT_SLIPPAGE_BPS`, 1 %), in one request: the quoter's end amount is never taken as is. A
  `defaultSlippageBps` is a bound only, never what the quoter is asked.
- `registerSignedOrder` submits to `POST /fusion/relayer/v2.0/{chain}/order/submit` only a signature that recovers to
  the maker; `GET /fusion/orders/v2.0/{chain}/order/status/{orderHash}` → `pending` / `completed` / `partial` (expired or
  cancelled after some fills) / `expired` / `cancelled` / `failed`.
- Not supported: selling the native coin (1inch's native order factory), a native-coin output on Arc (no native coin
  in the catalog there), cancelling an order (it expires by itself).

## Not supported (yet)

- Curve pools inside `unoswap*`, and pools of UniswapV2-style factories that are not pinned.
- `clipperSwap*`: the router hands the input to the `clipperExchange` the calldata names and checks nothing after, so
  it would need Clipper's contracts pinned per chain. 1inch lists Clipper only as Polygon's "Clipper Coves" and routed
  none of 24 Polygon quotes through it (2026-12-03).
- RFQ orders as a maker (a market maker's business, not a wallet's); PMM liquidity as a taker comes inside `swap()`
  with `excludePMMs: false`.
- `QuoteParams.blockNumber`: the price comes from an API; quotes name no block.
