/*
 * leanSPHINCS: Ethereum's stateless hash-based signature scheme (a variant of SLH-DSA, FIPS 205), on
 * Keccak-f[1600] only. Key generation, signing and verification in portable C99.
 *
 * The parameter set is the one @anywalletkit/pq-hash pins (LEAN_SPHINCS_PINNED): ethereum/lean-sphincs
 * at e03316d, the set the Hegota devnet verifies (hegota-devnet-0). This file and the TypeScript
 * implementation there must agree byte for byte: tests/host proves it against the known answers of
 * the Lean specification and on random seeds and messages.
 *
 *   secret seed   32 bytes (the whole secret key)
 *   public key    36 bytes (P || root)
 *   message       exactly 36 bytes; the scheme frames it with the set's context string
 *   signature     5,646 bytes, deterministic
 *   profile       standard: the signer keeps 2^10 of the 2^18 leaves of the top tree, and a key
 *                 keeps its security level for 340,000 signatures
 *
 * The scheme keeps no state and does not count signatures: whoever signs counts them
 * (PqSignCounter in @anywalletkit/core). Only the standard profile signs here. The automated
 * profile keeps the whole top tree (9.4 MB) and is meant for servers. Verification takes keys of
 * either profile: the profile is part of the public key.
 *
 * The EIP-8141 verifier of the Hegota devnet checks leansphincs_verify(pk, hash || 00000000, sig):
 * a signer that signs a 32-byte transaction hash passes the hash followed by four zero bytes.
 *
 * Built with LEAN_SPHINCS_SET_160_V1 defined, this file implements the set 160-v1 instead
 * (ethereum/lean-sphincs at b8baf1b, 20-byte hashes). That build is for tests/host, which checks it
 * against the known answers of that set. A module that ships is built for the pinned set.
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

#if defined(LEAN_SPHINCS_SET_160_V1)
#define LEAN_SPHINCS_VERSION "lean-sphincs/160-v1"
#define LEAN_SPHINCS_HASH_BYTES 20
#define LEAN_SPHINCS_PUBLIC_KEY_BYTES 40
#define LEAN_SPHINCS_MESSAGE_BYTES 40
#define LEAN_SPHINCS_SIGNATURE_BYTES 6772
#define LEAN_SPHINCS_TOP_TREE_BYTES 40940
#define LEAN_SPHINCS_SIGNATURE_LIMIT 130687
#else
/* The scheme and its parameter set, as @anywalletkit/pq-hash names them. */
#define LEAN_SPHINCS_VERSION "lean-sphincs/e03316d"
/* n: the bytes of one hash value. */
#define LEAN_SPHINCS_HASH_BYTES 18
#define LEAN_SPHINCS_PUBLIC_KEY_BYTES 36
#define LEAN_SPHINCS_MESSAGE_BYTES 36
#define LEAN_SPHINCS_SIGNATURE_BYTES 5646
/*
 * The kept part of the top hypertree layer of one key: its 11 rows one after another, leaves first
 * (1,024 nodes, then 512, ... then the kept root), 18 bytes per node. Public values only. Building
 * it is most of the cost of key generation and of a signature, so a caller may keep it.
 */
#define LEAN_SPHINCS_TOP_TREE_BYTES 36846
/* Signatures one key of the standard profile makes before its security level drops. */
#define LEAN_SPHINCS_SIGNATURE_LIMIT 340000
#endif

#define LEAN_SPHINCS_SEED_BYTES 32
/* The profile this build signs with. */
#define LEAN_SPHINCS_PROFILE "standard"

/*
 * Upper bound of the stack one call uses. tests/host measures it and fails above this number:
 * 65,896 bytes at most on arm64 (clang, -O0 to -O3 and -Os), for lean_sphincs_sign_checked
 * without a top tree; 73,576 in the 160-v1 build.
 */
#define LEAN_SPHINCS_STACK_BYTES 81920

#define LEAN_SPHINCS_OK 0
/* A required pointer is NULL. */
#define LEAN_SPHINCS_ERR_ARGUMENT (-1)
/* No randomizer or WOTS+C counter below 2^32 gave a valid signature. Not reachable in practice. */
#define LEAN_SPHINCS_ERR_COUNTER (-2)
/* lean_sphincs_sign_checked: the two computations of one signature differ. */
#define LEAN_SPHINCS_ERR_FAULT (-3)

/* LEAN_SPHINCS_VERSION, for callers that cannot read the macro. */
const char *lean_sphincs_version(void);

/*
 * The public key of `secret_seed` (32 bytes) into `public_key` (LEAN_SPHINCS_PUBLIC_KEY_BYTES).
 * When `top_tree` is not NULL it receives the kept top tree (LEAN_SPHINCS_TOP_TREE_BYTES).
 */
int lean_sphincs_keygen(const uint8_t *secret_seed, uint8_t *public_key, uint8_t *top_tree);

/*
 * Sign `message` (LEAN_SPHINCS_MESSAGE_BYTES) into `signature` (LEAN_SPHINCS_SIGNATURE_BYTES).
 * Deterministic: the same seed and message give the same bytes.
 *
 * `top_tree` is NULL, or the top tree lean_sphincs_keygen gave for this very seed. It changes the
 * cost and never the signature. It MUST come from a place an attacker cannot write to: a tree
 * with another root makes the signer open FORS leaves it would never open for this message, and
 * a verifier that was handed the matching wrong public key would accept the result.
 *
 * The context string binds the parameter set and nothing else. The message must already bind the
 * chain, the account and a nonce (an EIP-8141 signature hash does).
 *
 * On any error `signature` is all zeros.
 */
int lean_sphincs_sign(const uint8_t *secret_seed, const uint8_t *message, const uint8_t *top_tree, uint8_t *signature);

/*
 * lean_sphincs_sign, computed twice and compared. A computation that went wrong below the top
 * layer still gives a signature that verifies, and it makes a one-time key sign a second value, so
 * a verifier cannot catch it; a second computation can. Takes the time of two signatures, and
 * counts as one against the key's limit: signing is deterministic, so both computations sign the
 * same message and only one signature is released.
 *
 * LEAN_SPHINCS_ERR_FAULT when the two differ; `signature` is then all zeros.
 */
int lean_sphincs_sign_checked(const uint8_t *secret_seed, const uint8_t *message, const uint8_t *top_tree, uint8_t *signature);

/*
 * 1 when `signature` is a leanSPHINCS signature of `message` (LEAN_SPHINCS_MESSAGE_BYTES) under
 * `public_key` (LEAN_SPHINCS_PUBLIC_KEY_BYTES), of either profile; 0 otherwise (a NULL pointer and
 * a wrong length included). 829 Keccak-f permutations for a signature that verifies, in the
 * pinned set; fewer when an encoding check fails early. Public inputs only.
 */
int lean_sphincs_verify(const uint8_t *public_key, const uint8_t *message, const uint8_t *signature, size_t signature_length);

/* Overwrite `length` bytes with zeros in a way the compiler does not remove. */
void lean_sphincs_wipe(void *buffer, size_t length);

#ifdef __cplusplus
}
#endif

#endif
