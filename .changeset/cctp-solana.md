---
"@anywalletkit/protocol-swap2-cctp": minor
---

Solana (CCTP domain 5) both ways, with `rpcUrls["solana:mainnet"]`. EVM → Solana: `depositForBurn` to domain 5 minting
to the recipient's USDC associated token account (the recipient must be a wallet), claimed on Solana through
`claimSwap2` with a Solana account: compute budget, the idempotent creation of that USDC account and `receive_message`,
a version 0 transaction compressed with a pinned frozen lookup table, simulated before it is returned. Solana → EVM:
`deposit_for_burn` built here and co-signed by a fresh event account, claimed with `receiveMessage` on EVM. Fast and
Standard as two routes; Fast only within Circle's Fast allowance; a burn from Solana within CCTP's per-message limit
there. The intent id of a Solana route names the recipient and the amount, and every claim of one is checked against
them: `cctpVerifyClaim` (the provider's new `verifyClaim`, and `cctpPins.verifyClaim` for a remote stub);
`cctpVerifyQuote` decodes the Solana burn. New `solanaComputeUnitPrice` option and `@anywalletkit/protocol-swap2-cctp/solana`
entry (encoders, PDAs, `reclaimEventAccount`, the device checks). README: Domains now list all 19 EVM chains and Solana.
A sent Solana claim stays `pending` while its signature succeeded or may still land, and is offered again once it
failed or its blockhash expired; a claim of a message already received is refused with a `Swap2StatusError`. The
device's checks hold a burn to 120 000 compute units and a claim to 300 000. `describeActivity` recognizes the Solana
burn and claim. EVM ↔ EVM routes are unchanged.
