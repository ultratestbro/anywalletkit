---
"@anywalletkit/conformance": minor
---

`describeProtocolBehaviour` holds a Permit2 witness order (a typed order whose primary type is `PermitWitnessTransferFrom`) to canonical Permit2's domain, exactly the input of the source token, and a spender among the fixture's `callTargets`, and checks that the account signs exactly the reviewed order and sends only its approvals. `createMockAccount` takes `signTypedData` as a function (a real key's signature) and `allowance` (adds `getAllowance`).
