---
'@anywalletkit/bunker': patch
---

`sealability` knows two more spellings of an address that hides its key. Both read as `unknown-address-type` before, which was safe but wrong:

- a SegWit v0 address in uppercase (`BC1Q…`, `TB1Q…`), as a QR code carries it;
- a Zcash testnet script address (`t2…`).

Base58 prefixes stay case-sensitive. Reported by lalilulel0x on pull request 82.
