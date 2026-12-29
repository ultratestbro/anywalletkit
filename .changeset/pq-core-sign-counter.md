---
"@anywalletkit/core": minor
---

Post-quantum signers count their signatures (RFC 0001, experimental).

A key of a hash-based scheme such as leanSPHINCS keeps its security level for a fixed number of signatures, and the scheme keeps no state: whoever signs counts.

- **New: `pqSignCounter(options)`**, a `PqSignCounter` over storage the app provides (`PqSignCounterStorage`; in memory without one). `reserve()` counts a request and stores the new count before it resolves, so a signature always comes after its count (write-ahead). Past `floor(limit × refuseAt)` it refuses with **`PqLimitError`** (a `SignerError`, with the key's `status`); `refuseAt` is a share of the limit, 0.5 by default. A count that cannot be read or stored refuses the request. Requests of one key are counted one after another.
- **Known or not.** A count is `known` only for a key made on this device from a fresh secret (`fresh(key)`). Any other key, a restored phrase or a lost count, is not known: `onUnknown(key, status)` is called before each of its requests, to warn or to refuse. `restore(key, count)` takes a backup and never lowers a count. `pqSignKeyId(version, publicKey)` names a key: `<version>:<public key in hex>`.
- **Breaking: `PqSigner.lifetime` (bigint) is now `limit` (number)**, with an optional `profile`. `externalPqSigner` takes a required `counter` and `requestsPerSignature` (1 by default, also for a backend that computes each signature twice to catch faults: a deterministic scheme gives the same bytes), and counts every request before the backend is asked. `onSign` is removed: the counter does its job.
