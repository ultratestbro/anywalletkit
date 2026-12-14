---
"@anywalletkit/protocol-swap2-1inch": patch
---

1inch Classic quotes again: the check accepts the 8-byte tag 1inch's API now appends to the calldata, and still only an exact tail length.

Since about 2026-12-09 1inch's Swap API appends 8 bytes after the ABI encoding of the router call instead of 4: four bytes that differ on every answer, then the four fixed per API key that used to be the whole tag. `checkOneInchTransaction` accepted exactly 4 trailing bytes, so every Classic quote was refused as "not a canonical router swap() encoding" (`policy_refused`) on every chain. Read-only on 2026-12-14: 30 of 30 answers carried 8 bytes (fifteen chains, API v6.0 and v6.1, any sender or parameters), and so did 106 of 111 recent `swap()` / `unoswap*` calls to the router on Ethereum, Base and Arbitrum, from many integrators; 1inch does not document the tag.

- **Accepted tails: exactly 0, 4 or 8 bytes**, whatever their value (`ONEINCH_TAG_LENGTHS`), for `swap()` and `unoswap*` alike. Any other length is refused, a whole extra ABI word included. The verified AggregationRouterV6 source never reads bytes past the arguments on these paths (no `msg.data` or `calldatasize`; `swap()` hands the executor `data` by its own offset and length), so the tail cannot change who is paid, the tokens, the amount or the minimum.
- The refusal now says what is accepted: "not a canonical router swap() encoding (plus nothing, or the API's 4- or 8-byte tag)".
- `ONEINCH_TAG_BYTES` (4) stays exported and is deprecated.
- Nothing else changed: the router pins, the selectors, the strict decode and re-encode, the tokens, amount, receiver, minimum, `flags == 0`, the pool proofs for `unoswap*`, the refused entry points, the simulation, `ownGasEstimate`, `exactAllowanceOnly` and Fusion. `oneInchPins`, `oneInchRemotePins` and `verifyBuild` run the same check, so an app behind a backend accepts what the backend's provider accepts.
