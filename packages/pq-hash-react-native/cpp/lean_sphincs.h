/*
 * leanSPHINCS: Lean Ethereum's stateless hash-based signature scheme, on Keccak-256 only.
 * Key generation, signing and verification in portable C99.
 *
 * The parameter set is the one pinned by @anywalletkit/pq-hash as LEAN_SPHINCS_VERSION. This file
 * and the TypeScript implementation there must agree byte for byte: tests/host proves it against
 * the known-answer vectors and on random seeds and messages.
 *
 *   secret seed   32 bytes (the whole secret key)
 *   public key    32 bytes (PK.seed || PK.root)
 *   message       exactly 32 bytes
 *   signature     7,740 bytes, deterministic
 *
 * EXPERIMENTAL and unaudited. Testnets only.
 *
 * No heap: every buffer is on the stack, and the size is fixed. A call needs up to
 * LEAN_SPHINCS_STACK_BYTES of stack. Buffers passed to one call must not overlap.
 */
#ifndef ANYWALLETKIT_LEAN_SPHINCS_H
#define ANYWALLETKIT_LEAN_SPHINCS_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Scheme, format version and the EthLib commit of the vectors. */
#define LEAN_SPHINCS_VERSION "lean-sphincs/v0+c4474ed"

#define LEAN_SPHINCS_SEED_BYTES 32
#define LEAN_SPHINCS_PUBLIC_KEY_BYTES 32
#define LEAN_SPHINCS_MESSAGE_BYTES 32
#define LEAN_SPHINCS_SIGNATURE_BYTES 7740

/*
 * The top hypertree layer of one key: its 11 rows one after another, leaves first (1024 nodes,
 * then 512, ... then the root), 16 bytes per node. Public values only. Building it is the whole
 * cost of key generation and about half the cost of a signature, so a caller may keep it.
 */
#define LEAN_SPHINCS_TOP_TREE_BYTES 32752

/*
 * Upper bound of the stack one call uses. tests/host measures it and fails above this number:
 * 66,440 bytes at most on arm64 (clang, -O0 to -O3), for lean_sphincs_sign_checked without a top tree.
 */
#define LEAN_SPHINCS_STACK_BYTES 81920

#define LEAN_SPHINCS_OK 0
/* A required pointer is NULL. */
#define LEAN_SPHINCS_ERR_ARGUMENT (-1)
/* No WOTS+C counter below 2^32 gave a valid encoding. Not reachable in practice. */
#define LEAN_SPHINCS_ERR_COUNTER (-2)
/* lean_sphincs_sign_checked: the two computations of one signature differ. */
#define LEAN_SPHINCS_ERR_FAULT (-3)

/* LEAN_SPHINCS_VERSION, for callers that cannot read the macro. */
const char *lean_sphincs_version(void);

/*
 * The public key of `secret_seed` (32 bytes) into `public_key` (32 bytes). When `top_tree` is not
 * NULL it receives the top tree (LEAN_SPHINCS_TOP_TREE_BYTES).
 */
int lean_sphincs_keygen(const uint8_t *secret_seed, uint8_t *public_key, uint8_t *top_tree);

/*
 * Sign the 32-byte `message` into `signature` (LEAN_SPHINCS_SIGNATURE_BYTES). Deterministic: the
 * same seed and message give the same bytes.
 *
 * `top_tree` is NULL, or the top tree lean_sphincs_keygen gave for this very seed. It changes the
 * cost and never the signature. It MUST come from a place an attacker cannot write to: a tree
 * with another root makes the signer open FORS leaves it would never open for this message, and
 * a verifier that was handed the matching wrong public key would accept the result.
 *
 * leanSPHINCS verification checks no context string. The 32 bytes must already bind the chain, the
 * account and a nonce.
 *
 * On any error `signature` is all zeros.
 */
int lean_sphincs_sign(const uint8_t *secret_seed, const uint8_t *message, const uint8_t *top_tree, uint8_t *signature);

/*
 * lean_sphincs_sign, computed twice and compared. A computation that went wrong below the top
 * layer still gives a signature that verifies, and it makes a one-time key sign a second value, so
 * a verifier cannot catch it; a second computation can. Costs two signatures.
 *
 * LEAN_SPHINCS_ERR_FAULT when the two differ; `signature` is then all zeros.
 */
int lean_sphincs_sign_checked(const uint8_t *secret_seed, const uint8_t *message, const uint8_t *top_tree, uint8_t *signature);

/*
 * 1 when `signature` is a leanSPHINCS signature of the 32-byte `message` under the 32-byte
 * `public_key`, 0 otherwise (a NULL pointer and a wrong length included). 515 Keccak-f permutations.
 */
int lean_sphincs_verify(const uint8_t *public_key, const uint8_t *message, const uint8_t *signature, size_t signature_length);

/* Overwrite `length` bytes with zeros in a way the compiler does not remove. */
void lean_sphincs_wipe(void *buffer, size_t length);

#ifdef __cplusplus
}
#endif

#endif
