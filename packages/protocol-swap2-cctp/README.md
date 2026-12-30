# @anywalletkit/protocol-swap2-cctp

[![npm](https://img.shields.io/npm/v/@anywalletkit/protocol-swap2-cctp?label=npm)](https://www.npmjs.com/package/@anywalletkit/protocol-swap2-cctp)

[Circle CCTP V2](https://developers.circle.com/cctp) as a swap2 provider:
native USDC between EVM chains and Solana by **burn-and-mint** — no spread, no
aggregator fee, no liquidity limit; Fast Transfer costs the fee Circle
publishes per pair (around 1 bps), Standard is free and waits for source
finality. Solana routes need a Solana RPC (see [Solana](#solana)).

## Install

```sh
npm install @anywalletkit/protocol-swap2-cctp @anywalletkit/core
# or: pnpm add @anywalletkit/protocol-swap2-cctp @anywalletkit/core  ·  yarn add @anywalletkit/protocol-swap2-cctp @anywalletkit/core
```

On npm: [@anywalletkit/protocol-swap2-cctp](https://www.npmjs.com/package/@anywalletkit/protocol-swap2-cctp), published from the [release workflow](https://github.com/ultratestbro/anywalletkit/blob/main/RELEASING.md) with provenance.

CCTP is **two-phase**. `depositForBurn` on the source chain burns the USDC;
Circle's attestation service signs the message; `receiveMessage(message,
attestation)` on the destination mints — and that second transaction is the
user's own, paid in the destination chain's gas. The swap2 engine learned
this with the package:

```ts
import {cctpProvider} from "@anywalletkit/protocol-swap2-cctp/provider";
import {RouterSwap2Protocol} from "@anywalletkit/protocol-swap2-router/swap2/router";

const swap2 = new RouterSwap2Protocol(baseAccount, {fromChain: "eip155:8453", providers: [cctpProvider({rpcUrls})]});
const res = await swap2.swap2({fromToken: "USDC", toToken: "USDC", toChain: 42161, fromTokenAmount: 10_000_000n, minAmountOut: 9_998_570n});
// … poll …
const status = await swap2.getSwap2Status(res.id);   // "pending" → "action-required" once Circle attested
if (status.status === "action-required") {
  const claimed = await swap2.claimSwap2(res.id, arbitrumAccount);   // receiveMessage on Arbitrum, signed there
  await swap2.getSwap2Status(claimed.id);   // this id carries the claim hash and, once the account saw it succeed, "completed" even without an Arbitrum RPC
}
```

`claimSwap2(id, destinationAccount)` is on every swap2 protocol (router or
single-provider); providers opt in with `buildClaim(ref)`, which returns the
destination transaction or `null` while the attestation is pending.
`IntentStatus.claim = {chain, ready}` tells the app which chain the claim
lives on. The remote provider forwards it as the `claim` action.

The engine sends a claim only to a contract the provider declares for that chain
(`claimTargets`; CCTP: its MessageTransmitter) and refuses calldata that moves the
account's tokens or grants an allowance. A remote stub takes the list from the app,
never from the server:

```ts
remoteProvider({name: "cctp", baseUrl, ...cctpPins})   // cctpPins from this package: TokenMessenger + MessageTransmitter
```

`cctpPins` also pins the burn: the TokenMessenger is the only contract the source leg may call
and approve, and `cctpVerifyQuote` decodes the server's `depositForBurn` on the device — the input
amount, the destination domain, the recipient as `mintRecipient`, the source USDC, no destination
caller, and a `maxFee` that leaves the quoted minimum. Without the pins the engine refuses the stub's
EVM routes.

## What the provider does

- **Two routes**, `routeId: "fast"` and `"standard"`. Fast costs Circle's fee
  and lands in seconds to minutes; Standard is free and waits for the source's
  hard finality. `getQuotes` returns both where the pair has both, so a route
  list (the router's `getQuotes`, an app's picker) shows the free, slower one
  next to the fast one; with the router's default tie band the fee (about
  1 bps) leaves both at the same price, so Fast stays the pick and Standard is
  the user's choice. A picked route is quoted or refused, never swapped (a
  `"fast"` request with the Fast allowance used up is refused, not sent as
  Standard). Through a server: `remoteProvider({name: "cctp", baseUrl,
  multiQuotes: true, ...cctpPins})`; `cctpVerifyQuote` refuses a quote whose
  `routeId` is not its burn's threshold.
- **How long Standard takes** (Circle's published averages, the ETA uses the
  upper end plus the claim): Ethereum, Arbitrum, Base, OP Mainnet, Unichain,
  World Chain, Plume and X Layer 15–19 min; Ink and Morph ~30 min; Linea
  6–32 h; Avalanche, Polygon PoS, Sonic, Monad, Sei, HyperEVM, Plasma and Arc a
  few seconds (these offer no Fast Transfer as a source, so Standard is their
  only route and costs nothing).
- **Mode** `auto` (default) offers both routes and, without a `routeId`, takes
  Fast when the pair offers it and Circle's Fast allowance covers the amount,
  else Standard; `fast` / `standard` keep one route only. Fees come from
  `GET /v2/burn/USDC/fees/{src}/{dst}` (bps), the allowance from
  `GET /v2/fastBurn/USDC/allowance`.
- **Output is guaranteed**: `maxFee` in the calldata = published fee + a 10 %
  buffer (`feeBufferPct`), and Circle can deduct at most `maxFee`; the quote's
  `minDestAmount` is `amount − maxFee`. The unused buffer is never charged.
- **Calldata is sealed in the quote** (recipient, native USDC of the source
  domain, destination domain, `maxFee`, finality threshold) and the engine
  executes exactly that; `approvalAddress` is the TokenMessengerV2.
- **Preflight with an RPC** (`rpcUrls`): the TokenMessengerV2 the calldata
  targets must point at the expected MessageTransmitterV2, whose
  `localDomain()` must be the source domain, and `getMinFeeAmount(amount)`
  must fit `maxFee`. Without an RPC the on-chain check is skipped.
- **Tracking**: `GET /v2/messages/{src}?transactionHash=` → `pending` while
  confirmations accrue, `action-required` once `status: complete` with the
  attestation, `completed` once the destination's `usedNonces(nonce)` is set.
  Without the destination chain in `rpcUrls`, `completed` comes from the id
  `claimSwap2` returns when the destination account's `waitForTransaction`
  saw the claim succeed (`destTxConfirmed`: a successful `receiveMessage` is
  the mint, since it reverts once the nonce is used); a bare claim hash stays
  `pending`, with the hash in `destTxHash`. A destination RPC that does not
  show the mint of a confirmed claim yet reads `pending`, not `action-required`.
- **Claim**: `receiveMessage(message, attestation)` on the destination
  MessageTransmitterV2; the attested message must belong to the route's
  domains. An expired Fast message (`expirationBlock` passed) is sent to
  `POST /v2/reattest/{nonce}` and reported not-ready until Circle re-signs.
- **Domains** (`config.ts`): 19 EVM chains — Ethereum (0), Avalanche (1), OP
  Mainnet (2), Arbitrum (3), Base (6), Polygon PoS (7), Unichain (10), Linea
  (11), Sonic (13), World Chain (14), Monad (15), Sei (16), HyperEVM (19), Ink
  (21), Plume (22), Arc (26), Morph (30), Plasma (33), X Layer (37) — with the
  same TokenMessengerV2 / MessageTransmitterV2 on all of them and each
  domain's **native** USDC; and **Solana (5)**: MessageTransmitterV2
  `CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC`, TokenMessengerMinterV2
  `CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe`, USDC
  `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`. Chains whose catalog USDC
  is not Circle's (BSC, Gnosis USDC.e) are refused.

## Solana

Pass a Solana RPC and the provider offers USDC between Solana (`solana:mainnet`) and every EVM domain, both ways,
Fast and Standard as two routes like between EVM chains:

```ts
const cctp = cctpProvider({rpcUrls: {"eip155:8453": baseRpc, "solana:mainnet": solanaRpc}});
```

Without `rpcUrls["solana:mainnet"]` no Solana route is offered: every Solana leg reads the chain (the burn's blockhash,
the recipient check, CCTP's state, the claim's simulation, the used-nonce status). The Solana transactions are built
here from Circle's program source and IDL (`solana.ts`, no Anchor client); a fresh `@anywalletkit/protocol-swap2-cctp/solana`
entry exports the encoders, the PDAs and the device checks.

**EVM → Solana.** The burn is the usual `depositForBurn` on the source chain, to domain 5, with `mintRecipient` = the
recipient's **USDC associated token account** (Circle: a Solana `mintRecipient` is a USDC token account that must exist
when `receiveMessage` runs), derived here from the wallet address the user gives. The recipient must be a wallet: an
address that is a token account, a program or another program's account is refused (`recipient_mismatch`).
`destinationCaller` stays zero, so any Solana wallet can pay the claim — the recipient's own, or another one when the
recipient was pasted as an address; the USDC goes to the recipient's account whoever claims. Once Circle attested, the
status is `action-required` with `claim.chain: "solana:mainnet"`, and `claimSwap2(id, solanaAccount)` sends:

- compute budget (300 000 units, priority `solanaComputeUnitPrice`, default 100 000 µlamports per unit);
- `CreateIdempotent` of the recipient's USDC ATA, paid by the claiming account;
- `receive_message` on MessageTransmitterV2 into TokenMessengerMinterV2, with the attested message and attestation.

It is a version 0 transaction compressed with a **frozen** lookup table (`42DPcYD22qXSQCe3a9Sq61oop5HzgEtUgdeDRsPzjKB5`,
no authority: its entries can never change; pinned in full in `solana.ts`), because the message and attestation alone
take over 500 bytes and the legacy form is over Solana's 1 232-byte limit. Before it is returned the provider simulates it:
the recipient's USDC account must be credited with the amount less Circle's fee. The claiming account pays at most the
rent of the used-nonce account (9 bytes) and, when the recipient has none yet, of the USDC account (165 bytes) —
0.000353 + 0.000754 SOL on mainnet on 2026-12-19, at most 0.003 SOL at the highest rate Solana has charged — plus the
network fee. `claimSwap2` hands the account `maxValueOut = claimNativeAllowance` (engine config, default 3 000 000
lamports), and the account's simulation refuses anything more or any token leaving it. "Completed" is the used-nonce
PDA existing. An expired Fast message (`expirationBlock`, a Solana slot here) goes to `POST /v2/reattest/{nonce}`.
wallet-solana returns a claim at broadcast, so its id usually carries the hash unconfirmed. The status then reads the
signature: a claim that succeeded (the mint read lagging), or one still inside the blockhash life of the claim this
provider built, stays `pending`; a failed one, or an unknown one past that life, is offered again (`action-required`).
A claim built by another process has no known life here, so an unknown signature is offered again at once; a second
claim mints nothing twice (the used-nonce account refuses it) and costs at most its network fee. A claim of a message
that was received already (by this wallet, another one or an earlier attempt) is refused with a `Swap2StatusError`
saying so, instead of being built. The compute budget is fixed: 120 000 units for a burn, 300 000 for a claim, at
`solanaComputeUnitPrice` (default 100 000 micro-lamports per unit); the device's checks refuse more units than that and
a price above 2 000 000 micro-lamports, so a backend cannot raise the fee the user pays.

**Solana → EVM.** The burn is `deposit_for_burn` on TokenMessengerMinterV2, built by the provider for the execution
quote (`QuoteParams.sender` is the burner, fee payer and event-rent payer), from the sender's USDC ATA, to the EVM
recipient (left-padded) on the destination domain, no destination caller. CCTP V2 writes the message into a fresh
**event account** that must sign the burn: the provider generates the key, signs, and drops it; the account then adds
its own signature (`sendSerializedTransaction`, wallet-solana's `sendSerialized` keeps signatures already present).
The quote's transaction carries a recent blockhash, so its quote lives at most 45 s. The engine hands the account
`source = {USDC mint, the input}` and its default SOL ceiling (`serializedNativeAllowance`, 0.02 SOL): the event
account's rent — 428 bytes, 0.0014317 SOL on 2026-12-19, at most 0.0039 SOL — fits in it. That rent is refundable:
`reclaim_event_account` returns it to the sender once the burn is **5 days** old (Circle's window). It is not a step of
the swap; `reclaimEventAccount({payee, eventAccount, attestation, destinationMessage})` in `/solana` builds the
instruction, and the quote's `providerData.eventAccount` names the account. Status is read from
`GET /v2/messages/5?transactionHash=<signature>`; the claim is the usual `receiveMessage` on the EVM destination.

**Checks.** Every claim of a Solana route is held to its burn: the intent id of these routes names the recipient and
the amount (`cctp:<src>:<dst>:<threshold>:<recipient>:<amount>`; EVM ↔ EVM ids keep their four parts), and
`cctpVerifyClaim` (the provider's `verifyClaim`, and `cctpPins.verifyClaim` for a remote stub) decodes the claim: the
message's domains, the two TokenMessengers, no destination caller, the route's finality, the source USDC, the
recipient (its USDC ATA on Solana), the amount, no hook data; on Solana also exactly the four instructions above, with
the accounts this package derives (the fee recipient's account is pinned by the program itself), paid by the claiming
account alone. The engine checks on its own that every instruction calls a program `claimTargets("solana:mainnet")`
names (MessageTransmitterV2, TokenMessengerMinterV2, Associated Token, System, Compute Budget), none is an SPL token
move or a System instruction, the claiming account alone signs and pays, and the account is on Solana mainnet.
`cctpVerifyQuote` decodes a remote quote's Solana burn the same way (the sender's accounts and signature slot, the event
account's valid signature, amount, domain, recipient, `maxFee`, finality).

**Large amounts.** Fast is quoted only while Circle's Fast allowance (`GET /v2/fastBurn/USDC/allowance`, whole USDC,
54.7 M on 2026-12-19) covers the amount; above it a picked `fast` route is refused (`insufficient_liquidity`) and
`auto` takes Standard. A burn from Solana is capped by CCTP's per-message limit on Solana (`burn_limit_per_message`,
10 000 000 USDC on 2026-12-19, read before each quote: above it `amount_too_large`); the program's on-chain minimum fee
(0 on 2026-12-19) raises `maxFee` when it is above Circle's published one.

| Route | Fast (fee, ETA) | Standard (fee, ETA) |
| --- | --- | --- |
| Base / Ethereum / L2 → Solana | Circle's published fee (Base → Solana 1.3 bps), ~45 s (Ethereum ~3 min) | free, the source's finality (15–19 min from Ethereum and its L2s) |
| Solana → EVM | 1 bps (Solana → Base, Ethereum), ~41 s: attestation in ~0.5 s + the claim | free, ~57 s: 32 blocks (~17 s) + the claim |

Sources: Circle's fee API (`/v2/burn/USDC/fees/{src}/{dst}`, 2026-12-19) and developers.circle.com/cctp/required-block-confirmations
(Solana as a source: Fast "2-3 blocks, ~0.4-0.6 seconds", Standard "32 blocks, ~17 seconds"). The ETA adds 40 s for
the user's claim. From Solana, Standard is nearly as fast as Fast and free, so the route list shows both.

## Gas estimate

Quotes carry no `gasEstimate`: `depositForBurn` is built on the device and Circle's API (fees, attestations) names
no gas for it. `txRequest.gasLimit` is a fixed bound of 200 000 (a `depositForBurn` runs ~110 000–150 000), not an
estimate.

## Tests

`pnpm test` — provider tests over a fake Circle API + fake JSON-RPC (fee
maths, calldata binding, mode fallbacks, preflight refusals, the whole
pending → action-required → completed lifecycle, claim building, expiry /
re-attestation) and the conformance suite; the engine's `claimSwap2` has its
own tests in `protocol-swap2-core`. `pnpm verify:live` quotes USDC Base →
Arbitrum $10 in both modes against the live API and preflights on Base.

Solana: `solana-codec` (the IDL's discriminators recomputed, the PDAs read on mainnet, and our encoders against a real
mainnet `deposit_for_burn` and `receive_message`: same data, same accounts), `solana-routes` (both directions over fake
Circle / EVM / Solana RPCs: quotes, refusals, both lifecycles, re-attestation, `cctpVerifyQuote` / `cctpVerifyClaim`
against tampered burns and claims, the engine's `claimSwap2`), `solana-wallet` (the burn and the claim through a real
wallet-solana account: the event signature kept, the SOL and USDC bounds), `solana-remote` (a claim through a backend:
the claimer on the wire, a server claim paying someone else refused on the device). Read-only against mainnet, opt-in:
`CCTP_LIVE=1 pnpm vitest run tests/solana-live.test.ts` (public RPC, or `SOLANA_RPC_URL`) — the programs, the state
PDAs and token pairs, the frozen lookup table, a provider-built `deposit_for_burn` simulated from a large USDC holder,
and a claim of a received message reaching the used-nonce account.

## Status

2026-10-10: built, tests green, live quote + preflight verified. No funded
transfer yet (plan: $10 USDC Base → Arbitrum, Fast and Standard, with the
claim from the phone).

2026-12-19: Solana both ways — tests green, the burn simulated on mainnet, the claim's accounts and data checked
against mainnet transactions. No funded Solana transfer yet.

## Activity

`describeActivity(tx, ctx)` (on the provider; the protocol class and the router
delegate to it) recognizes both halves of a CCTP V2 transfer on every domain in
`config.ts`, by contract + 4-byte selector, and on Solana by program + Anchor instruction discriminator:

| Call | Contract | Kind | Title |
| --- | --- | --- | --- |
| `depositForBurn(uint256,uint32,bytes32,address,bytes32,uint256,uint32)` `0x8e0250ee` | TokenMessengerV2 | `bridge` | "Bridged USDC" |
| `receiveMessage(bytes,bytes)` `0x57ecfd28` | MessageTransmitterV2 | `bridge` | "Received USDC via CCTP" |
| `deposit_for_burn` `d73c3d2e723780b0` | TokenMessengerMinterV2 (Solana) | `bridge` | "Bridged USDC" |
| `receive_message` `26907fe11fe1ee19` | MessageTransmitterV2 (Solana) | `bridge` | "Received USDC via CCTP" |

Assets come from the owner's net transfers (the burn leaves the wallet; the
mint lands on the `mintRecipient` even when a relayer paid the claim).
Subtitle `CCTP · <chain>` (`CCTP · Solana`), counterparty = the contract or program called. The other leg's
hash is only known through the kit's intent journal / Circle's attestation API,
so `related` stays empty. The programs' other instructions (`reclaim_event_account` among them) are not described.
Fixtures in `fixtures/activity/` are public Ethereum transactions (two burns, two claims) and Solana transactions (a
burn and a claim, captured through wallet-solana's history), plus negatives (a LI.FI bridge, a THORChain deposit, a
Jupiter swap); the conformance suite runs them through `describeActivity`.

## `blockNumber`

`QuoteParams.blockNumber` (one block for a comparison round) is not supported: the fee comes from Circle's API, so the quote names no block (`Quote.blockNumber` absent).
