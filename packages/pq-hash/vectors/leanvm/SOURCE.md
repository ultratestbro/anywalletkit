# leanVM known answers (lean_sphincs, n = 18)

Copied byte for byte from [leanEthereum/leanVM](https://github.com/leanEthereum/leanVM) at tag `bindings-v0.23.0`
(commit `549c90a78fec7eb4a74efc0d5b986fc7f69eac06`, 2026-12-11), directory `crates/lean_sphincs/tests/lean_sphincs/`.
Apache-2.0. Downloaded 2026-12-21.

| File | Git blob | SHA-256 |
|---|---|---|
| `known_answer.hex` | `cb08e95d1c8cca5641e411d1cc84703a9bc33dcc` | `0a74b0ba492a2f158146ff23e907eccb3a83d1f8a46331f355f1d541c5fe2ad9` |
| `known_answer_rejects.hex` | `772d09c61a3cb96044bfb3f2b0ebaa0975fb253e` | `0ab03addfab46c24b4f25390f05145c27e5961a92375d0675882b3e4c138762c` |

What they are, as leanVM's `crates/lean_sphincs/src/scheme.rs` (tests `known_answer` and `known_answer_rejects`)
reads them:

- `known_answer.hex`: line 1 is the public key (36 bytes) of the seed `S[i] = 37 i + 11` (32 bytes), standard
  profile; line 2 is its signature (5,646 bytes) of the message `m[i] = 7 i + 3` (36 bytes).
- `known_answer_rejects.hex`: 21 lines, each a name, then a public key, a message and a signature in hex, all of
  which `verify` must refuse. 15 cases flip one bit of the known answer (the public key's two values, the message,
  the randomizer, a FORS secret and path node, and each layer's counter, last chain value and last path node);
  6 `digit_sum` cases keep the key and message and give one layer a counter whose digits sum to 339 or 341, every
  chain opened at its digit, so that only the target-sum check refuses them.

The set is leanVM's at that tag: context `leanSPHINCS:n18:h5.5.18:k16a10w16v36T340`, the parameters of
`lean-sphincs/e03316d`. leanVM `main` moved to the 160-bit set on 2026-12-15 (#1182); its later known answers are
not these files.
