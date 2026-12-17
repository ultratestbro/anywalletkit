/*
 * leanSPHINCS in portable C99: Keccak-f[1600] and the scheme, in one file. See lean_sphincs.h.
 *
 * Written from the normative Lean 4 specification (ethereum/lean-sphincs, formal/Scheme/Spec.lean)
 * and from the TypeScript implementation of the same specification in @anywalletkit/pq-hash
 * (src/lean-sphincs.ts). The two must agree byte for byte; tests/host checks that they do, and
 * checks both sets this file can be built for against the known answers of the specification.
 *
 *   hash                Keccak-256 truncated to n = 18 bytes; secrets from SHAKE256
 *   tweakable hash      Keccak-256(P (n) || address (22) || payload), the first n bytes
 *   one-time signature  WOTS+C: 36 chains of 4 bits, digit sum fixed at 340, a 4-byte counter
 *   hypertree           3 layers of heights 5, 5, 18 (bottom first); the top one pruned to 2^10
 *                       kept leaves and 8 surrogate nodes (the standard profile)
 *   few-time signature  FORS, 16 trees of height 10
 *   message             36 bytes, framed with the set's context string (FIPS 205: 0 || len || ctx)
 *
 * Secrets. The seed, SK.prf, every SHAKE256 output (chain starts, FORS secrets, surrogates) a
 * signature does not reveal, and the Keccak states while any of them is hashed. They live in one
 * work area per call, which is wiped before the call returns. Nothing below branches on a secret or
 * indexes memory with one: the FORS indexes, the hypertree index, the WOTS+C digits and the counter
 * follow from the signature and the public key. The values a signature reveals are still picked
 * with masks, and every chain is walked to its end.
 *
 * One loop runs a number of times that depends on a secret: the randomizer search. R starts as a
 * hash of SK.prf and the message and is counted up until the hypertree index lands in the kept
 * leaves (256 tries on average). The final R is in the signature; the number of tries tells how
 * far below it the first hash was, which reveals nothing about SK.prf.
 *
 * What portable C cannot promise: registers and compiler spill slots. The stack below each call
 * is overwritten once on the way out (scrub_*), which covers them when the frames are laid out the
 * usual way. tests/host checks on the host compiler that no secret is left behind.
 */
#include "lean_sphincs.h"

#include <string.h>

#if defined(__GNUC__) || defined(__clang__)
#define LS_NOINLINE __attribute__((noinline))
#else
#define LS_NOINLINE
#endif

/* ---------------------------------------------------------------------------------------------
 * The parameter set: the data of formal/Scheme/Spec.lean. Every size below follows from it.
 * ------------------------------------------------------------------------------------------ */

#if defined(LEAN_SPHINCS_SET_160_V1)
#define N 20                /* hash output, bytes */
#define H_0 5               /* layer heights, the bottom layer first */
#define H_1 5
#define H_TOP 20
#define FORS_TREES 17       /* K */
#define FORS_HEIGHT 10      /* A */
#define CHAINS 40           /* V */
#define CHAIN_LENGTH 16     /* W */
#define DIGIT_BITS 4        /* log2 W */
#define TARGET_SUM 375      /* T */
#define CONTEXT "leanSPHINCS:160-v1"
#define KEPT 10             /* b of the standard profile: 2^b leaves of the top tree are kept */
#else
#define N 18
#define H_0 5
#define H_1 5
#define H_TOP 18
#define FORS_TREES 16
#define FORS_HEIGHT 10
#define CHAINS 36
#define CHAIN_LENGTH 16
#define DIGIT_BITS 4
#define TARGET_SUM 340
#define CONTEXT "leanSPHINCS:n18:h5.5.18:k16a10w16v36T340"
#define KEPT 10
#endif

#define MESSAGE LEAN_SPHINCS_MESSAGE_BYTES
#define LAYERS 3
#define TOP_LAYER 2
#define BELOW_TOP (H_0 + H_1)
#define TOTAL_HEIGHT (H_0 + H_1 + H_TOP)
#define LOWER_MAX (H_0 > H_1 ? H_0 : H_1)
#define SURROGATES (H_TOP - KEPT)
#define FORS_LEAVES (1u << FORS_HEIGHT)
#define RATE 136                                   /* Keccak-256 and SHAKE256 rate, bytes */
#define ADDRESS 22                                 /* FIPS 205 compressed address */
#define HEAD (N + ADDRESS)                         /* P and the address come before every payload */
#define TAG_BYTES 11
#define CONTEXT_BYTES (sizeof CONTEXT - 1)
#define FRAME_BYTES (2 + CONTEXT_BYTES)
#define FORS_BYTES ((FORS_TREES * FORS_HEIGHT + 7) / 8)
#define HIGH_BITS (TOTAL_HEIGHT - H_0)
#define HIGH_BYTES ((HIGH_BITS + 7) / 8)
#define MAX2(a, b) ((a) > (b) ? (a) : (b))
#define DIGEST_INPUT (3 * N + FRAME_BYTES + MESSAGE)
#define RANDOMIZER_INPUT (32 + N + FRAME_BYTES + MESSAGE)
#define EXPAND_INPUT (HEAD + 32)
#define SCRATCH_BYTES MAX2(MAX2(DIGEST_INPUT, RANDOMIZER_INPUT), EXPAND_INPUT)
#define PAYLOAD_BYTES MAX2(MAX2(CHAINS * N, FORS_TREES * N), MAX2(2 * N, 32))
#define SCRUB_MARGIN 2048   /* frames of the helpers below a work area */

/* Address types: 0 to 6 are FIPS 205's. */
#define T_CHAIN 0
#define T_WOTS_PK 1
#define T_TREE 2
#define T_FORS_TREE 3
#define T_FORS_ROOTS 4
#define T_WOTS_PRF 5
#define T_FORS_PRF 6
#define T_ENCODING 7
#define T_SURROGATE 8
#define T_KEYS 9

static const uint8_t TAG[TAG_BYTES] = {'l', 'e', 'a', 'n', 'S', 'P', 'H', 'I', 'N', 'C', 'S'};
static const char CONTEXT_TEXT[] = CONTEXT;
static const uint8_t HEIGHTS[LAYERS] = {H_0, H_1, H_TOP};

/* What must hold for the layout below. A wrong one fails to compile. */
#define LS_CHECK(name, condition) typedef char ls_check_##name[(condition) ? 1 : -1]
LS_CHECK(signature, LEAN_SPHINCS_SIGNATURE_BYTES ==
    N + FORS_TREES * (1 + FORS_HEIGHT) * N + 3 * (4 + CHAINS * N) + (H_0 + H_1 + H_TOP) * N);
LS_CHECK(top_tree, LEAN_SPHINCS_TOP_TREE_BYTES == ((2 << KEPT) - 1) * N);
LS_CHECK(public_key, LEAN_SPHINCS_PUBLIC_KEY_BYTES == 2 * N && LEAN_SPHINCS_HASH_BYTES == N);
LS_CHECK(digits, (1 << DIGIT_BITS) == CHAIN_LENGTH && CHAINS * DIGIT_BITS <= 256 && CHAIN_LENGTH <= 256);
LS_CHECK(digest, FORS_BYTES + HIGH_BYTES + 1 <= 32 && HIGH_BYTES <= 4 && FORS_HEIGHT <= 16);
LS_CHECK(index, TOTAL_HEIGHT <= 31);
LS_CHECK(kept, KEPT >= 1 && KEPT < H_TOP);
LS_CHECK(tag, TAG_BYTES < N && N <= 32);
LS_CHECK(context, CONTEXT_BYTES <= 255);
LS_CHECK(rows, FORS_LEAVES >= (2u << LOWER_MAX) - 1);

#ifdef LEAN_SPHINCS_TEST_HOOKS
/*
 * For tests/host only; never defined in a build that ships. The leaves hook is called with the
 * leaves of every tree before the rows above them are hashed; the count is of Keccak-f calls.
 */
void (*lean_sphincs_test_leaves_hook)(unsigned layer, uint8_t *leaves, size_t count) = NULL;
unsigned long lean_sphincs_test_permutations = 0;
#endif

/* ---------------------------------------------------------------------------------------------
 * Wiping
 * ------------------------------------------------------------------------------------------ */

/* Called through a volatile pointer, so the compiler cannot prove the call has no effect. */
static void *(*const volatile ls_memset)(void *, int, size_t) = memset;

void lean_sphincs_wipe(void *buffer, size_t length)
{
    if (buffer == NULL || length == 0) return;
    ls_memset(buffer, 0, length);
#if defined(__GNUC__) || defined(__clang__)
    __asm__ __volatile__("" : : "r"(buffer) : "memory");
#endif
}

/* ---------------------------------------------------------------------------------------------
 * Keccak-f[1600]
 * ------------------------------------------------------------------------------------------ */

static const uint64_t KECCAK_RC[24] = {
    0x0000000000000001ULL, 0x0000000000008082ULL, 0x800000000000808aULL, 0x8000000080008000ULL,
    0x000000000000808bULL, 0x0000000080000001ULL, 0x8000000080008081ULL, 0x8000000000008009ULL,
    0x000000000000008aULL, 0x0000000000000088ULL, 0x0000000080008009ULL, 0x000000008000000aULL,
    0x000000008000808bULL, 0x800000000000008bULL, 0x8000000000008089ULL, 0x8000000000008003ULL,
    0x8000000000008002ULL, 0x8000000000000080ULL, 0x000000000000800aULL, 0x800000008000000aULL,
    0x8000000080008081ULL, 0x8000000000008080ULL, 0x0000000080000001ULL, 0x8000000080008008ULL,
};

#define ROL(v, n) (((v) << (n)) | ((v) >> (64 - (n))))

/*
 * One round, from lanes A0..A24 to lanes E0..E24 (lane x + 5y), written out from FIPS 202:
 * theta (c, d), rho and pi (b), chi, and iota on lane 0. Row by row, so five b values are live.
 */
#define KECCAK_ROUND(A, E, rc)                                                                    \
    do {                                                                                          \
        c0 = A##0 ^ A##5 ^ A##10 ^ A##15 ^ A##20;                                                 \
        c1 = A##1 ^ A##6 ^ A##11 ^ A##16 ^ A##21;                                                 \
        c2 = A##2 ^ A##7 ^ A##12 ^ A##17 ^ A##22;                                                 \
        c3 = A##3 ^ A##8 ^ A##13 ^ A##18 ^ A##23;                                                 \
        c4 = A##4 ^ A##9 ^ A##14 ^ A##19 ^ A##24;                                                 \
        d0 = c4 ^ ROL(c1, 1);                                                                     \
        d1 = c0 ^ ROL(c2, 1);                                                                     \
        d2 = c1 ^ ROL(c3, 1);                                                                     \
        d3 = c2 ^ ROL(c4, 1);                                                                     \
        d4 = c3 ^ ROL(c0, 1);                                                                     \
                                                                                                  \
        b0 = A##0 ^ d0;                                                                           \
        b1 = ROL(A##6 ^ d1, 44);                                                                  \
        b2 = ROL(A##12 ^ d2, 43);                                                                 \
        b3 = ROL(A##18 ^ d3, 21);                                                                 \
        b4 = ROL(A##24 ^ d4, 14);                                                                 \
        E##0 = b0 ^ (~b1 & b2) ^ (rc);                                                            \
        E##1 = b1 ^ (~b2 & b3);                                                                   \
        E##2 = b2 ^ (~b3 & b4);                                                                   \
        E##3 = b3 ^ (~b4 & b0);                                                                   \
        E##4 = b4 ^ (~b0 & b1);                                                                   \
                                                                                                  \
        b0 = ROL(A##3 ^ d3, 28);                                                                  \
        b1 = ROL(A##9 ^ d4, 20);                                                                  \
        b2 = ROL(A##10 ^ d0, 3);                                                                  \
        b3 = ROL(A##16 ^ d1, 45);                                                                 \
        b4 = ROL(A##22 ^ d2, 61);                                                                 \
        E##5 = b0 ^ (~b1 & b2);                                                                   \
        E##6 = b1 ^ (~b2 & b3);                                                                   \
        E##7 = b2 ^ (~b3 & b4);                                                                   \
        E##8 = b3 ^ (~b4 & b0);                                                                   \
        E##9 = b4 ^ (~b0 & b1);                                                                   \
                                                                                                  \
        b0 = ROL(A##1 ^ d1, 1);                                                                   \
        b1 = ROL(A##7 ^ d2, 6);                                                                   \
        b2 = ROL(A##13 ^ d3, 25);                                                                 \
        b3 = ROL(A##19 ^ d4, 8);                                                                  \
        b4 = ROL(A##20 ^ d0, 18);                                                                 \
        E##10 = b0 ^ (~b1 & b2);                                                                  \
        E##11 = b1 ^ (~b2 & b3);                                                                  \
        E##12 = b2 ^ (~b3 & b4);                                                                  \
        E##13 = b3 ^ (~b4 & b0);                                                                  \
        E##14 = b4 ^ (~b0 & b1);                                                                  \
                                                                                                  \
        b0 = ROL(A##4 ^ d4, 27);                                                                  \
        b1 = ROL(A##5 ^ d0, 36);                                                                  \
        b2 = ROL(A##11 ^ d1, 10);                                                                 \
        b3 = ROL(A##17 ^ d2, 15);                                                                 \
        b4 = ROL(A##23 ^ d3, 56);                                                                 \
        E##15 = b0 ^ (~b1 & b2);                                                                  \
        E##16 = b1 ^ (~b2 & b3);                                                                  \
        E##17 = b2 ^ (~b3 & b4);                                                                  \
        E##18 = b3 ^ (~b4 & b0);                                                                  \
        E##19 = b4 ^ (~b0 & b1);                                                                  \
                                                                                                  \
        b0 = ROL(A##2 ^ d2, 62);                                                                  \
        b1 = ROL(A##8 ^ d3, 55);                                                                  \
        b2 = ROL(A##14 ^ d4, 39);                                                                 \
        b3 = ROL(A##15 ^ d0, 41);                                                                 \
        b4 = ROL(A##21 ^ d1, 2);                                                                  \
        E##20 = b0 ^ (~b1 & b2);                                                                  \
        E##21 = b1 ^ (~b2 & b3);                                                                  \
        E##22 = b2 ^ (~b3 & b4);                                                                  \
        E##23 = b3 ^ (~b4 & b0);                                                                  \
        E##24 = b4 ^ (~b0 & b1);                                                                  \
    } while (0)

static void keccak_f1600(uint64_t s[25])
{
    uint64_t a0 = s[0], a1 = s[1], a2 = s[2], a3 = s[3], a4 = s[4];
    uint64_t a5 = s[5], a6 = s[6], a7 = s[7], a8 = s[8], a9 = s[9];
    uint64_t a10 = s[10], a11 = s[11], a12 = s[12], a13 = s[13], a14 = s[14];
    uint64_t a15 = s[15], a16 = s[16], a17 = s[17], a18 = s[18], a19 = s[19];
    uint64_t a20 = s[20], a21 = s[21], a22 = s[22], a23 = s[23], a24 = s[24];
    uint64_t e0, e1, e2, e3, e4;
    uint64_t e5, e6, e7, e8, e9;
    uint64_t e10, e11, e12, e13, e14;
    uint64_t e15, e16, e17, e18, e19;
    uint64_t e20, e21, e22, e23, e24;
    uint64_t b0, b1, b2, b3, b4, c0, c1, c2, c3, c4, d0, d1, d2, d3, d4;
    unsigned round;

#ifdef LEAN_SPHINCS_TEST_HOOKS
    lean_sphincs_test_permutations++;
#endif
    for (round = 0; round < 24; round += 2) {
        KECCAK_ROUND(a, e, KECCAK_RC[round]);
        KECCAK_ROUND(e, a, KECCAK_RC[round + 1]);
    }

    s[0] = a0; s[1] = a1; s[2] = a2; s[3] = a3; s[4] = a4;
    s[5] = a5; s[6] = a6; s[7] = a7; s[8] = a8; s[9] = a9;
    s[10] = a10; s[11] = a11; s[12] = a12; s[13] = a13; s[14] = a14;
    s[15] = a15; s[16] = a16; s[17] = a17; s[18] = a18; s[19] = a19;
    s[20] = a20; s[21] = a21; s[22] = a22; s[23] = a23; s[24] = a24;
}


/* ---------------------------------------------------------------------------------------------
 * Hashing
 * ------------------------------------------------------------------------------------------ */

/* The Keccak states and the input buffers of one call, reused for every hash of it. */
typedef struct {
    uint64_t state[25];                   /* Keccak-256: the tweakable hash and the digests */
    uint64_t stream[25];                  /* SHAKE256 being read: secrets */
    size_t stream_at;                     /* bytes of the current SHAKE256 block already read */
    uint8_t block[RATE];                  /* the last, padded block */
    uint8_t buf[HEAD + PAYLOAD_BYTES];    /* P (n) || address (22) || payload */
    uint8_t scratch[SCRATCH_BYTES];       /* the inputs built outside the tweakable hash */
    uint8_t sk_seed[32];
    uint8_t sk_prf[32];
    uint8_t value[N];                     /* the chain value being walked */
    uint8_t ends[CHAINS * N];             /* the last value of every chain */
} ls_ctx;

static uint64_t load64_le(const uint8_t *p)
{
    return (uint64_t)p[0] | ((uint64_t)p[1] << 8) | ((uint64_t)p[2] << 16) | ((uint64_t)p[3] << 24) |
           ((uint64_t)p[4] << 32) | ((uint64_t)p[5] << 40) | ((uint64_t)p[6] << 48) | ((uint64_t)p[7] << 56);
}

static uint32_t load32_be(const uint8_t *p)
{
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | ((uint32_t)p[2] << 8) | (uint32_t)p[3];
}

static void store32_be(uint8_t *p, uint32_t v)
{
    p[0] = (uint8_t)(v >> 24);
    p[1] = (uint8_t)(v >> 16);
    p[2] = (uint8_t)(v >> 8);
    p[3] = (uint8_t)v;
}

static uint8_t state_byte(const uint64_t *s, size_t i)
{
    return (uint8_t)(s[i >> 3] >> (8 * (i & 7)));
}

/* Absorb in[0..len) into a zeroed state `s`, with the padding of `domain`, and permute. */
static void ls_absorb(ls_ctx *c, uint64_t *s, const uint8_t *in, size_t len, uint8_t domain)
{
    size_t i;

    memset(s, 0, 25 * sizeof *s);
    while (len >= RATE) {
        for (i = 0; i < RATE / 8; i++) s[i] ^= load64_le(in + 8 * i);
        keccak_f1600(s);
        in += RATE;
        len -= RATE;
    }
    memcpy(c->block, in, len);
    memset(c->block + len, 0, RATE - len);
    c->block[len] ^= domain;
    c->block[RATE - 1] ^= 0x80;
    for (i = 0; i < RATE / 8; i++) s[i] ^= load64_le(c->block + 8 * i);
    keccak_f1600(s);
}

/* Keccak-256 of in[0..len), the first out_len (at most 32) bytes into out. */
static void ls_keccak(ls_ctx *c, const uint8_t *in, size_t len, uint8_t *out, size_t out_len)
{
    size_t i;

    ls_absorb(c, c->state, in, len, 0x01);
    for (i = 0; i < out_len; i++) out[i] = state_byte(c->state, i);
}

/* Start SHAKE256 over in[0..len); ls_shake_read reads it. */
static void ls_shake(ls_ctx *c, const uint8_t *in, size_t len)
{
    ls_absorb(c, c->stream, in, len, 0x1f);
    c->stream_at = 0;
}

/* The next `len` bytes of the SHAKE256 output started by ls_shake. */
static void ls_shake_read(ls_ctx *c, uint8_t *out, size_t len)
{
    size_t i;

    for (i = 0; i < len; i++) {
        if (c->stream_at == RATE) {
            keccak_f1600(c->stream);
            c->stream_at = 0;
        }
        out[i] = state_byte(c->stream, c->stream_at++);
    }
}

/*
 * FIPS 205's 22-byte compressed address: layer (1), tree (8), type (1), key pair, word 2 and word 3
 * (4 each), big-endian. A tree index is below 2^26 in both sets, so its high half is 0.
 */
static void ls_address(ls_ctx *c, uint32_t layer, uint32_t tree, uint32_t type, uint32_t keypair, uint32_t word2, uint32_t word3)
{
    uint8_t *p = c->buf + N;

    p[0] = (uint8_t)layer;
    store32_be(p + 1, 0);
    store32_be(p + 5, tree);
    p[9] = (uint8_t)type;
    store32_be(p + 10, keypair);
    store32_be(p + 14, word2);
    store32_be(p + 18, word3);
}

/* The tweakable hash: the first n bytes of Keccak-256(P || address || payload). */
static void ls_th(ls_ctx *c, size_t payload_len, uint8_t *out)
{
    ls_keccak(c, c->buf, HEAD + payload_len, out, N);
}

/* Start the secrets of the address just set: SHAKE256(P || address || seed), read n bytes at a time. */
static void ls_secrets(ls_ctx *c)
{
    memcpy(c->buf + HEAD, c->sk_seed, 32);
    ls_shake(c, c->buf, HEAD + 32);
}

/*
 * P and SK.prf: the first n + 32 bytes of SHAKE256(tag || 0... || b (n bytes) || address of type 9
 * || seed). The profile's b is in the input, so a key of each profile has its own P.
 */
static void ls_expand(ls_ctx *c, const uint8_t *secret_seed)
{
    uint8_t *in = c->scratch;

    memset(in, 0, EXPAND_INPUT);
    memcpy(in, TAG, TAG_BYTES);
    in[N - 1] = KEPT;
    in[N + 9] = T_KEYS;
    memcpy(in + HEAD, secret_seed, 32);
    memcpy(c->sk_seed, secret_seed, 32);
    ls_shake(c, in, EXPAND_INPUT);
    lean_sphincs_wipe(in, EXPAND_INPUT);
    ls_shake_read(c, c->buf, N); /* P, where every tweakable hash reads it */
    ls_shake_read(c, c->sk_prf, 32);
}

/* Where row z of a tree of the given height starts in its flat layout (leaves first). */
static size_t level_offset(unsigned height, unsigned z)
{
    return (((size_t)2 << height) - ((size_t)2 << (height - z))) * N;
}

/* Which tree, and which leaf in it, the hypertree index selects at `layer`. */
static void ls_position(uint32_t index, unsigned layer, uint32_t *tree, uint32_t *leaf)
{
    unsigned below = 0, i;

    for (i = 0; i < layer; i++) below += HEIGHTS[i];
    *tree = (index >> below) >> HEIGHTS[layer];
    *leaf = (index >> below) & ((1u << HEIGHTS[layer]) - 1u);
}

/* `width` bits of `bytes` from bit `offset` on, the most significant first. */
static uint32_t bits_at(const uint8_t *bytes, unsigned offset, unsigned width)
{
    uint32_t v = 0;
    unsigned i;

    for (i = 0; i < width; i++) {
        const unsigned bit = offset + i;
        v = (v << 1) | ((uint32_t)(bytes[bit >> 3] >> (7 - (bit & 7))) & 1u);
    }
    return v;
}

/* 0xff when a == b, 0x00 otherwise, without a branch. Both below 2^31. */
static uint8_t ls_equal_mask(uint32_t a, uint32_t b)
{
    return (uint8_t)(0u - (((a ^ b) - 1u) >> 31));
}

/* The one-time public key (a tree leaf) of WOTS+C key `leaf` in tree (`layer`, `tree`). */
static void ls_wots_pk(ls_ctx *c, uint32_t layer, uint32_t tree, uint32_t leaf, uint8_t *out)
{
    uint32_t i, step;

    ls_address(c, layer, tree, T_WOTS_PRF, leaf, 0, 0);
    ls_secrets(c);
    for (i = 0; i < CHAINS; i++) {
        ls_shake_read(c, c->value, N);
        for (step = 0; step < CHAIN_LENGTH - 1; step++) {
            ls_address(c, layer, tree, T_CHAIN, leaf, i, step);
            memcpy(c->buf + HEAD, c->value, N);
            ls_th(c, N, c->value);
        }
        memcpy(c->ends + (size_t)i * N, c->value, N);
    }
    ls_address(c, layer, tree, T_WOTS_PK, leaf, 0, 0);
    memcpy(c->buf + HEAD, c->ends, CHAINS * N);
    ls_th(c, CHAINS * N, out);
}

/*
 * The one-time signature of key `leaf` over the digits: for chain i, the value at position
 * digits[i], OR-ed into `out` (zero before). Every chain is walked to its end and each value is
 * picked with a mask.
 */
static void ls_wots_sign(ls_ctx *c, uint32_t layer, uint32_t tree, uint32_t leaf, const uint8_t *digits, uint8_t *out)
{
    uint32_t i, step;
    unsigned k;

    ls_address(c, layer, tree, T_WOTS_PRF, leaf, 0, 0);
    ls_secrets(c);
    for (i = 0; i < CHAINS; i++) {
        uint8_t *to = out + (size_t)i * N;
        ls_shake_read(c, c->value, N);
        for (step = 0; step < CHAIN_LENGTH; step++) {
            const uint8_t mask = ls_equal_mask(step, digits[i]);
            for (k = 0; k < N; k++) to[k] = (uint8_t)(to[k] | (c->value[k] & mask));
            if (step + 1 == CHAIN_LENGTH) break;
            ls_address(c, layer, tree, T_CHAIN, leaf, i, step);
            memcpy(c->buf + HEAD, c->value, N);
            ls_th(c, N, c->value);
        }
    }
}

/* Every row of tree (`layer`, `tree`) of `height` into `levels`: the leaves, each row above, the root. */
static void ls_build_tree(ls_ctx *c, uint32_t layer, uint32_t tree, unsigned height, uint8_t *levels)
{
    uint32_t leaf, j;
    unsigned z;

    for (leaf = 0; leaf < ((uint32_t)1 << height); leaf++) ls_wots_pk(c, layer, tree, leaf, levels + (size_t)leaf * N);
#ifdef LEAN_SPHINCS_TEST_HOOKS
    if (lean_sphincs_test_leaves_hook != NULL) lean_sphincs_test_leaves_hook(layer, levels, (size_t)1 << height);
#endif
    for (z = 1; z <= height; z++) {
        const uint8_t *below = levels + level_offset(height, z - 1);
        uint8_t *row = levels + level_offset(height, z);
        for (j = 0; j < ((uint32_t)1 << (height - z)); j++) {
            ls_address(c, layer, tree, T_TREE, 0, z, j);
            memcpy(c->buf + HEAD, below + (size_t)2 * j * N, 2 * N);
            ls_th(c, 2 * N, row + (size_t)j * N);
        }
    }
}

/*
 * The root of the top tree: the kept root hashed with the surrogates, the stand-ins for the nodes
 * of the leaves that are not kept. The surrogates are secrets of the seed until a signature
 * reveals them; every signature does.
 */
static void ls_top_root(ls_ctx *c, const uint8_t *kept_root, uint8_t *surrogates, uint8_t *root)
{
    unsigned j;

    ls_address(c, TOP_LAYER, 0, T_SURROGATE, 0, 0, 0);
    ls_secrets(c);
    ls_shake_read(c, surrogates, SURROGATES * N);
    memcpy(root, kept_root, N);
    for (j = 0; j < SURROGATES; j++) {
        ls_address(c, TOP_LAYER, 0, T_TREE, 0, KEPT + j + 1, 0);
        memcpy(c->buf + HEAD, root, N);
        memcpy(c->buf + HEAD + N, surrogates + (size_t)j * N, N);
        ls_th(c, 2 * N, root);
    }
}

/*
 * WOTS+C encoding: hash the signed node with a counter and read the digits. Valid only when they
 * sum to TARGET_SUM, which is what makes a checksum unnecessary.
 */
static int ls_encode(ls_ctx *c, uint32_t layer, uint32_t tree, uint32_t leaf, const uint8_t *node, uint32_t counter, uint8_t *digits)
{
    uint8_t d[32];
    unsigned i, sum = 0;

    ls_address(c, layer, tree, T_ENCODING, leaf, 0, 0);
    memcpy(c->buf + HEAD, node, N);
    store32_be(c->buf + HEAD + N, counter);
    ls_keccak(c, c->buf, HEAD + N + 4, d, 32);
    for (i = 0; i < CHAINS; i++) {
        digits[i] = (uint8_t)bits_at(d, i * DIGIT_BITS, DIGIT_BITS);
        sum += digits[i];
    }
    return sum == TARGET_SUM;
}

/* FIPS 205's frame of the set's context: 0x00 || len(context) || context. */
static void ls_frame(uint8_t *out)
{
    out[0] = 0;
    out[1] = (uint8_t)CONTEXT_BYTES;
    memcpy(out + 2, CONTEXT_TEXT, CONTEXT_BYTES);
}

/*
 * H_msg: Keccak-256(R || P || root || frame || message). The first FORS_BYTES give the FORS
 * indexes, FORS_HEIGHT bits each from the top; the next bytes the hypertree index above the bottom
 * layer, and the byte after them the leaf in the bottom layer.
 */
static void ls_digest(ls_ctx *c, const uint8_t *r, const uint8_t *pk_seed, const uint8_t *pk_root, const uint8_t *message, uint32_t *fors, uint32_t *index)
{
    uint8_t *in = c->scratch;
    uint8_t d[32];
    uint32_t high = 0;
    unsigned i;

    memcpy(in, r, N);
    memcpy(in + N, pk_seed, N);
    memcpy(in + 2 * N, pk_root, N);
    ls_frame(in + 3 * N);
    memcpy(in + 3 * N + FRAME_BYTES, message, MESSAGE);
    ls_keccak(c, in, DIGEST_INPUT, d, 32);
    for (i = 0; i < FORS_TREES; i++) fors[i] = bits_at(d, i * FORS_HEIGHT, FORS_HEIGHT);
    for (i = 0; i < HIGH_BYTES; i++) high = (high << 8) | d[FORS_BYTES + i];
    high &= (1u << HIGH_BITS) - 1u;
    *index = (high << H_0) | ((uint32_t)d[FORS_BYTES + HIGH_BYTES] & ((1u << H_0) - 1u));
}

/* ---------------------------------------------------------------------------------------------
 * Key generation
 * ------------------------------------------------------------------------------------------ */

typedef struct {
    ls_ctx c;
    uint8_t surrogates[SURROGATES * N];
} ls_keygen_work;

typedef struct {
    ls_keygen_work w;
    uint8_t top[LEAN_SPHINCS_TOP_TREE_BYTES];
} ls_keygen_own_top;

/*
 * Overwrite the stack the call that just returned ran on: its work area and the frames of the
 * helpers below it. The size is what that call is known to have used, so this reaches no deeper.
 */
LS_NOINLINE static void scrub_keygen(void)
{
    uint8_t pad[sizeof(ls_keygen_work) + SCRUB_MARGIN];
    lean_sphincs_wipe(pad, sizeof pad);
}

LS_NOINLINE static void scrub_keygen_and_top(void)
{
    uint8_t pad[sizeof(ls_keygen_own_top) + SCRUB_MARGIN];
    lean_sphincs_wipe(pad, sizeof pad);
}

static void ls_keygen(ls_keygen_work *w, const uint8_t *secret_seed, uint8_t *public_key, uint8_t *top)
{
    ls_expand(&w->c, secret_seed);
    ls_build_tree(&w->c, TOP_LAYER, 0, KEPT, top);
    memcpy(public_key, w->c.buf, N);
    ls_top_root(&w->c, top + level_offset(KEPT, KEPT), w->surrogates, public_key + N);
}

LS_NOINLINE static void keygen_into(const uint8_t *secret_seed, uint8_t *public_key, uint8_t *top_tree)
{
    ls_keygen_work w;

    ls_keygen(&w, secret_seed, public_key, top_tree);
    lean_sphincs_wipe(&w, sizeof w);
}

LS_NOINLINE static void keygen_with_own_top(const uint8_t *secret_seed, uint8_t *public_key)
{
    ls_keygen_own_top f;

    ls_keygen(&f.w, secret_seed, public_key, f.top);
    lean_sphincs_wipe(&f, sizeof f);
}

int lean_sphincs_keygen(const uint8_t *secret_seed, uint8_t *public_key, uint8_t *top_tree)
{
    if (secret_seed == NULL || public_key == NULL) return LEAN_SPHINCS_ERR_ARGUMENT;
    if (top_tree != NULL) {
        keygen_into(secret_seed, public_key, top_tree);
        scrub_keygen();
    } else {
        keygen_with_own_top(secret_seed, public_key);
        scrub_keygen_and_top();
    }
    return LEAN_SPHINCS_OK;
}

/* ---------------------------------------------------------------------------------------------
 * Signing
 * ------------------------------------------------------------------------------------------ */

typedef struct {
    ls_ctx c;
    uint8_t rows[FORS_LEAVES * N];        /* one FORS tree, folded in place; then one lower tree */
    uint8_t roots[FORS_TREES * N];
    uint8_t surrogates[SURROGATES * N];
    uint8_t root[N];                      /* the root in the public key */
    uint8_t secret[N];
    uint8_t node[N];
    uint8_t digits[CHAINS];
    uint32_t fors[FORS_TREES];
} ls_sign_work;

typedef struct {
    ls_sign_work w;
    uint8_t top[LEAN_SPHINCS_TOP_TREE_BYTES];
} ls_sign_own_top;

static int ls_sign(ls_sign_work *w, const uint8_t *message, const uint8_t *top, uint8_t *sig)
{
    ls_ctx *c = &w->c;
    uint8_t *p = sig;
    uint32_t index = 0, attempt, fors_tree, fors_leaf, tree, leaf, t, j, counter;
    unsigned layer, z, i, k;
    int found = 0;

    memset(sig, 0, LEAN_SPHINCS_SIGNATURE_BYTES);
    ls_top_root(c, top + level_offset(KEPT, KEPT), w->surrogates, w->root);

    /*
     * R: the first n bytes of Keccak-256(SK.prf || P || frame || message), counted up as an n-byte
     * big-endian number until the hypertree index lands in a kept leaf of the top tree.
     */
    memcpy(c->scratch, c->sk_prf, 32);
    memcpy(c->scratch + 32, c->buf, N);
    ls_frame(c->scratch + 32 + N);
    memcpy(c->scratch + 32 + N + FRAME_BYTES, message, MESSAGE);
    ls_keccak(c, c->scratch, RANDOMIZER_INPUT, p, N);
    lean_sphincs_wipe(c->scratch, RANDOMIZER_INPUT);
    for (attempt = 0;; attempt++) {
        ls_digest(c, p, c->buf, w->root, message, w->fors, &index);
        if ((index >> BELOW_TOP) < (1u << KEPT)) {
            found = 1;
            break;
        }
        if (attempt == 0xffffffffu) break;
        for (i = N; i-- > 0;) {
            p[i] = (uint8_t)(p[i] + 1);
            if (p[i] != 0) break;
        }
    }
    if (!found) return LEAN_SPHINCS_ERR_COUNTER;
    p += N;

    /* FORS: one revealed secret and its authentication path per tree. */
    ls_position(index, 0, &fors_tree, &fors_leaf);
    for (t = 0; t < FORS_TREES; t++) {
        const uint32_t chosen = w->fors[t];
        ls_address(c, 0, fors_tree, T_FORS_PRF, fors_leaf, 0, t * FORS_LEAVES);
        ls_secrets(c);
        for (j = 0; j < FORS_LEAVES; j++) {
            const uint8_t mask = ls_equal_mask(j, chosen);
            ls_shake_read(c, w->secret, N);
            for (k = 0; k < N; k++) p[k] = (uint8_t)(p[k] | (w->secret[k] & mask));
            ls_address(c, 0, fors_tree, T_FORS_TREE, fors_leaf, 0, t * FORS_LEAVES + j);
            memcpy(c->buf + HEAD, w->secret, N);
            ls_th(c, N, w->rows + (size_t)j * N);
        }
        p += N;
        for (z = 0; z < FORS_HEIGHT; z++) {
            const uint32_t sibling = (chosen >> z) ^ 1;
            const uint32_t width = FORS_LEAVES >> (z + 1);
            memcpy(p, w->rows + (size_t)sibling * N, N);
            p += N;
            /* The row above, over the first half of this one: node j is read before it is written. */
            for (j = 0; j < width; j++) {
                ls_address(c, 0, fors_tree, T_FORS_TREE, fors_leaf, z + 1, t * width + j);
                memcpy(c->buf + HEAD, w->rows + (size_t)2 * j * N, 2 * N);
                ls_th(c, 2 * N, w->rows + (size_t)j * N);
            }
        }
        memcpy(w->roots + (size_t)t * N, w->rows, N);
    }
    ls_address(c, 0, fors_tree, T_FORS_ROOTS, fors_leaf, 0, 0);
    memcpy(c->buf + HEAD, w->roots, FORS_TREES * N);
    ls_th(c, FORS_TREES * N, w->node);

    /* Hypertree: each layer's one-time key signs the root below it. */
    for (layer = 0; layer < LAYERS; layer++) {
        const unsigned height = HEIGHTS[layer];

        ls_position(index, layer, &tree, &leaf);
        for (counter = 0; !ls_encode(c, layer, tree, leaf, w->node, counter, w->digits); counter++) {
            if (counter == 0xffffffffu) return LEAN_SPHINCS_ERR_COUNTER;
        }
        store32_be(p, counter);
        p += 4;
        ls_wots_sign(c, layer, tree, leaf, w->digits, p);
        p += CHAINS * N;
        if (layer == TOP_LAYER) {
            /* The leaf is a kept one: the randomizer search made sure of it. */
            for (z = 0; z < KEPT; z++) {
                const uint32_t sibling = (leaf >> z) ^ 1;
                memcpy(p, top + level_offset(KEPT, z) + (size_t)sibling * N, N);
                p += N;
            }
            memcpy(p, w->surrogates, SURROGATES * N);
            p += SURROGATES * N;
        } else {
            ls_build_tree(c, layer, tree, height, w->rows);
            for (z = 0; z < height; z++) {
                const uint32_t sibling = (leaf >> z) ^ 1;
                memcpy(p, w->rows + level_offset(height, z) + (size_t)sibling * N, N);
                p += N;
            }
            memcpy(w->node, w->rows + level_offset(height, height), N);
        }
    }
    return p == sig + LEAN_SPHINCS_SIGNATURE_BYTES ? LEAN_SPHINCS_OK : LEAN_SPHINCS_ERR_ARGUMENT;
}

LS_NOINLINE static void scrub_sign(void)
{
    uint8_t pad[sizeof(ls_sign_work) + SCRUB_MARGIN];
    lean_sphincs_wipe(pad, sizeof pad);
}

LS_NOINLINE static void scrub_sign_and_top(void)
{
    uint8_t pad[sizeof(ls_sign_own_top) + SCRUB_MARGIN];
    lean_sphincs_wipe(pad, sizeof pad);
}

LS_NOINLINE static int sign_with_top(const uint8_t *secret_seed, const uint8_t *message, const uint8_t *top_tree, uint8_t *signature)
{
    ls_sign_work w;
    int result;

    ls_expand(&w.c, secret_seed);
    result = ls_sign(&w, message, top_tree, signature);
    lean_sphincs_wipe(&w, sizeof w);
    return result;
}

LS_NOINLINE static int sign_building_top(const uint8_t *secret_seed, const uint8_t *message, uint8_t *signature)
{
    ls_sign_own_top f;
    int result;

    ls_expand(&f.w.c, secret_seed);
    ls_build_tree(&f.w.c, TOP_LAYER, 0, KEPT, f.top);
    result = ls_sign(&f.w, message, f.top, signature);
    lean_sphincs_wipe(&f, sizeof f);
    return result;
}

int lean_sphincs_sign(const uint8_t *secret_seed, const uint8_t *message, const uint8_t *top_tree, uint8_t *signature)
{
    int result;

    if (signature == NULL) return LEAN_SPHINCS_ERR_ARGUMENT;
    if (secret_seed == NULL || message == NULL) {
        memset(signature, 0, LEAN_SPHINCS_SIGNATURE_BYTES);
        return LEAN_SPHINCS_ERR_ARGUMENT;
    }
    if (top_tree != NULL) {
        result = sign_with_top(secret_seed, message, top_tree, signature);
        scrub_sign();
    } else {
        result = sign_building_top(secret_seed, message, signature);
        scrub_sign_and_top();
    }
    if (result != LEAN_SPHINCS_OK) lean_sphincs_wipe(signature, LEAN_SPHINCS_SIGNATURE_BYTES);
    return result;
}

int lean_sphincs_sign_checked(const uint8_t *secret_seed, const uint8_t *message, const uint8_t *top_tree, uint8_t *signature)
{
    uint8_t again[LEAN_SPHINCS_SIGNATURE_BYTES];
    int result;
    size_t i;
    uint8_t differ = 0;

    result = lean_sphincs_sign(secret_seed, message, top_tree, signature);
    if (result != LEAN_SPHINCS_OK) return result;
    result = lean_sphincs_sign(secret_seed, message, top_tree, again);
    if (result == LEAN_SPHINCS_OK) {
        for (i = 0; i < LEAN_SPHINCS_SIGNATURE_BYTES; i++) differ = (uint8_t)(differ | (signature[i] ^ again[i]));
        if (differ != 0) result = LEAN_SPHINCS_ERR_FAULT;
    }
    lean_sphincs_wipe(again, sizeof again);
    if (result != LEAN_SPHINCS_OK) lean_sphincs_wipe(signature, LEAN_SPHINCS_SIGNATURE_BYTES);
    return result;
}

/* ---------------------------------------------------------------------------------------------
 * Verification (public values only: nothing to wipe)
 * ------------------------------------------------------------------------------------------ */

/* node = H(left || right) at the address already set; the path node goes right when `bit` is 1. */
static void ls_merge(ls_ctx *c, uint8_t *node, const uint8_t *sibling, uint32_t bit)
{
    if (bit) {
        memcpy(c->buf + HEAD, sibling, N);
        memcpy(c->buf + HEAD + N, node, N);
    } else {
        memcpy(c->buf + HEAD, node, N);
        memcpy(c->buf + HEAD + N, sibling, N);
    }
    ls_th(c, 2 * N, node);
}

int lean_sphincs_verify(const uint8_t *public_key, const uint8_t *message, const uint8_t *signature, size_t signature_length)
{
    ls_ctx c;
    uint8_t roots[FORS_TREES * N];
    uint8_t node[N];
    uint8_t current[N];
    uint8_t digits[CHAINS];
    uint32_t fors[FORS_TREES];
    const uint8_t *pk_root;
    const uint8_t *p;
    uint32_t index, fors_tree, fors_leaf, tree, leaf, t, i, step;
    unsigned layer, z;
    uint8_t differ = 0;

    if (public_key == NULL || message == NULL || signature == NULL) return 0;
    if (signature_length != LEAN_SPHINCS_SIGNATURE_BYTES) return 0;

    pk_root = public_key + N;
    memcpy(c.buf, public_key, N);
    ls_digest(&c, signature, public_key, pk_root, message, fors, &index);
    p = signature + N;

    ls_position(index, 0, &fors_tree, &fors_leaf);
    for (t = 0; t < FORS_TREES; t++) {
        const uint32_t chosen = fors[t];
        ls_address(&c, 0, fors_tree, T_FORS_TREE, fors_leaf, 0, t * FORS_LEAVES + chosen);
        memcpy(c.buf + HEAD, p, N);
        ls_th(&c, N, node);
        p += N;
        for (z = 0; z < FORS_HEIGHT; z++) {
            ls_address(&c, 0, fors_tree, T_FORS_TREE, fors_leaf, z + 1, t * (FORS_LEAVES >> (z + 1)) + (chosen >> (z + 1)));
            ls_merge(&c, node, p, (chosen >> z) & 1);
            p += N;
        }
        memcpy(roots + (size_t)t * N, node, N);
    }
    ls_address(&c, 0, fors_tree, T_FORS_ROOTS, fors_leaf, 0, 0);
    memcpy(c.buf + HEAD, roots, FORS_TREES * N);
    ls_th(&c, FORS_TREES * N, current);

    for (layer = 0; layer < LAYERS; layer++) {
        uint32_t counter;

        ls_position(index, layer, &tree, &leaf);
        counter = load32_be(p);
        p += 4;
        if (!ls_encode(&c, layer, tree, leaf, current, counter, digits)) return 0;
        for (i = 0; i < CHAINS; i++) {
            memcpy(c.value, p, N);
            p += N;
            for (step = digits[i]; step < CHAIN_LENGTH - 1; step++) {
                ls_address(&c, layer, tree, T_CHAIN, leaf, i, step);
                memcpy(c.buf + HEAD, c.value, N);
                ls_th(&c, N, c.value);
            }
            memcpy(c.ends + (size_t)i * N, c.value, N);
        }
        ls_address(&c, layer, tree, T_WOTS_PK, leaf, 0, 0);
        memcpy(c.buf + HEAD, c.ends, CHAINS * N);
        ls_th(&c, CHAINS * N, node);
        for (z = 0; z < HEIGHTS[layer]; z++) {
            ls_address(&c, layer, tree, T_TREE, 0, z + 1, leaf >> (z + 1));
            ls_merge(&c, node, p, (leaf >> z) & 1);
            p += N;
        }
        memcpy(current, node, N);
    }
    for (i = 0; i < N; i++) differ = (uint8_t)(differ | (current[i] ^ pk_root[i]));
    return differ == 0;
}

const char *lean_sphincs_version(void)
{
    return LEAN_SPHINCS_VERSION;
}
