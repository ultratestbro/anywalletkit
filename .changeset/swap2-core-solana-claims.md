---
"@anywalletkit/protocol-swap2-core": minor
---

`claimSwap2` executes claims on Solana: a serialized transaction that only the claiming account signs and pays, whose
every instruction calls a program the provider declares (`claimTargets`), with no SPL token move and no System
instruction, checked by the provider's new optional `verifyClaim(ref, tx)` (required for a Solana claim, run on EVM
claims when present), on an account bound to the same Solana cluster; the account proves it through
`sendSerializedTransaction` with `maxValueOut` = the new `claimNativeAllowance` engine option (default 3 000 000
lamports: the rent a claim may create). `IntentRef.claimer` carries the claiming account to the provider (set for a
Solana destination account; the swap2 server passes it through). `remoteProvider` takes the app's `verifyClaim`
(`RemotePins.verifyClaim`). `decodeSolanaWire` and `base58Encode` are exported. Only an on-chain failure while the account confirms the claim
(`code: "reverted"`, "reverted", an `InstructionError` or custom program error) is an execution error; a transport error
returns the hash unconfirmed for the status to read.
