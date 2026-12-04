/*
 * leanSPHINCS in portable C99: Keccak-f[1600] and the scheme, in one file. See lean_sphincs.h.
 *
 * Written from the TypeScript implementation in @anywalletkit/pq-hash (src/lean-sphincs.ts), which
 * follows the specification (leanEthereum/leanVM, doc/lean_sphincs). The two must agree byte for
 * byte; tests/host checks that they do.
 *
 *   hash                Keccak-256 (padding 0x01), outputs truncated to n = 16 bytes
 *   tweakable hash      Keccak-256(PK.seed (16) || address (32) || payload)
 *   one-time signature  WOTS+C: 64 chains of 2 bits, digit sum fixed at 128, a 4-byte counter
 *   hypertree           3 layers of heights 8, 8, 10
 *   few-time signature  FORS, 24 trees of height 10
 *
 * Secrets. SK.seed, SK.prf, the chain values and FORS secrets a signature does not reveal, and the
 * Keccak state while any of them is being hashed. They live in one work area per call, which is
 * wiped before the call returns. Nothing below branches on a secret or indexes memory with one:
 * the FORS indexes, the hypertree index, the WOTS+C digits and the counter all follow from the
 * signature and the public key. The values a signature reveals are still picked with masks.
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

#define N 16                /* hash output, bytes */
#define CHAINS 64           /* WOTS+C chains */
#define CHAIN_VALUES 4      /* values on one chain: the PRF output and three steps */
#define TARGET_SUM 128      /* required sum of the 64 two-bit digits */
#define FORS_TREES 24
#define FORS_HEIGHT 10
#define FORS_LEAVES 1024
#define LAYERS 3
#define TOP_LAYER 2
#define TOP_HEIGHT 10
#define LOWER_HEIGHT 8
#define RATE 136            /* Keccak-256 rate, bytes */
#define PAYLOAD 48          /* PK.seed (16) and the address (32) come first */
#define NAME_BYTES 11
#define SCRATCH_BYTES 93    /* the longest of the three inputs built outside the tweakable hash */
#define SCRUB_MARGIN 2048   /* frames of the helpers below a work area */

/* Address types of the tweakable hash. */
#define T_CHAIN 0
#define T_WOTS_PK 1
#define T_TREE 2
#define T_FORS_TREE 3
#define T_FORS_ROOTS 4
#define T_WOTS_PRF 5
#define T_FORS_PRF 6
#define T_ENCODE 7

static const uint8_t NAME[NAME_BYTES] = {'l', 'e', 'a', 'n', 'S', 'P', 'H', 'I', 'N', 'C', 'S'};
static const uint8_t HEIGHTS[LAYERS] = {LOWER_HEIGHT, LOWER_HEIGHT, TOP_HEIGHT};

/* Sizes that must hold for the layout below. A wrong one fails to compile. */
typedef char ls_check_signature[(LEAN_SPHINCS_SIGNATURE_BYTES ==
    N + FORS_TREES * (1 + FORS_HEIGHT) * N + LAYERS * (4 + CHAINS * N) + (LOWER_HEIGHT + LOWER_HEIGHT + TOP_HEIGHT) * N) ? 1 : -1];
typedef char ls_check_top_tree[(LEAN_SPHINCS_TOP_TREE_BYTES == ((2 << TOP_HEIGHT) - 1) * N) ? 1 : -1];
typedef char ls_check_public_key[(LEAN_SPHINCS_PUBLIC_KEY_BYTES == 2 * N) ? 1 : -1];
typedef char ls_check_fors[(FORS_LEAVES == (1 << FORS_HEIGHT)) ? 1 : -1];

#ifdef LEAN_SPHINCS_TEST_HOOKS
/*
 * Fault injection for tests/host only; never defined in a build that ships. Called with the
 * leaves of every tree before the rows above them are hashed.
 */
void (*lean_sphincs_test_leaves_hook)(unsigned layer, uint8_t *leaves, size_t count) = NULL;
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

/* One Keccak state and the input buffers, reused for every hash of a call. */
typedef struct {
    uint64_t state[25];
    uint8_t block[RATE];                 /* the last, padded block */
    uint8_t buf[PAYLOAD + CHAINS * N];   /* PK.seed (16) || address (32) || payload */
    uint8_t scratch[SCRATCH_BYTES];
    uint8_t sk_seed[32];
    uint8_t sk_prf[32];
    uint8_t value[N];                    /* the chain value being walked */
    uint8_t ends[CHAINS * N];            /* the last value of every chain */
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

/* Keccak-256 of in[0..len), the first out_len (at most 32) bytes into out. */
static void ls_keccak(ls_ctx *c, const uint8_t *in, size_t len, uint8_t *out, size_t out_len)
{
    uint64_t *s = c->state;
    size_t i;

    memset(s, 0, sizeof c->state);
    while (len >= RATE) {
        for (i = 0; i < RATE / 8; i++) s[i] ^= load64_le(in + 8 * i);
        keccak_f1600(s);
        in += RATE;
        len -= RATE;
    }
    memcpy(c->block, in, len);
    memset(c->block + len, 0, RATE - len);
    c->block[len] ^= 0x01;
    c->block[RATE - 1] ^= 0x80;
    for (i = 0; i < RATE / 8; i++) s[i] ^= load64_le(c->block + 8 * i);
    keccak_f1600(s);
    for (i = 0; i < out_len; i++) out[i] = (uint8_t)(s[i >> 3] >> (8 * (i & 7)));
}

static void ls_address(ls_ctx *c, uint32_t layer, uint32_t tree, uint32_t type, uint32_t a, uint32_t b, uint32_t d)
{
    uint8_t *p = c->buf + N;
    store32_be(p, layer);
    store32_be(p + 4, 0);
    store32_be(p + 8, 0);
    store32_be(p + 12, tree);
    store32_be(p + 16, type);
    store32_be(p + 20, a);
    store32_be(p + 24, b);
    store32_be(p + 28, d);
}

/* The tweakable hash: n bytes of Keccak-256(PK.seed || address || payload). */
static void ls_th(ls_ctx *c, size_t payload_len, uint8_t *out)
{
    ls_keccak(c, c->buf, PAYLOAD + payload_len, out, N);
}

/* SK.prf and PK.seed are hashes of SK.seed, so the 32-byte seed is the whole secret key. */
static void ls_expand(ls_ctx *c, const uint8_t *secret_seed)
{
    uint8_t *tmp = c->scratch;

    memcpy(c->sk_seed, secret_seed, 32);
    memcpy(tmp, NAME, NAME_BYTES);
    memcpy(tmp + NAME_BYTES, secret_seed, 32);
    tmp[NAME_BYTES + 32] = 1;
    ls_keccak(c, tmp, NAME_BYTES + 33, c->sk_prf, 32);
    tmp[NAME_BYTES + 32] = 0;
    ls_keccak(c, tmp, NAME_BYTES + 33, c->buf, N); /* PK.seed, where every tweakable hash reads it */
}

/* Where row z of a tree of the given height starts in its flat layout. */
static size_t level_offset(unsigned height, unsigned z)
{
    return (((size_t)2 << height) - ((size_t)2 << (height - z))) * N;
}

/* Which tree, and which leaf in it, the 26-bit index selects at `layer`. */
static void ls_position(uint32_t index, unsigned layer, uint32_t *tree, uint32_t *leaf)
{
    if (layer == 0) {
        *tree = index >> 8;
        *leaf = index & 255;
    } else if (layer == 1) {
        *tree = index >> 16;
        *leaf = (index >> 8) & 255;
    } else {
        *tree = 0;
        *leaf = index >> 16;
    }
}

/*
 * The leaf (compressed one-time public key) of WOTS+C key `leaf` in tree (`layer`, `tree`).
 * With `keep`, every chain value is stored as well (4 per chain): what signing reveals from.
 */
static void ls_wots_leaf(ls_ctx *c, uint32_t layer, uint32_t tree, uint32_t leaf, uint8_t *out, uint8_t *keep)
{
    uint32_t i, step;

    for (i = 0; i < CHAINS; i++) {
        ls_address(c, layer, tree, T_WOTS_PRF, leaf, i, 0);
        memcpy(c->buf + PAYLOAD, c->sk_seed, 32);
        ls_th(c, 32, c->value);
        if (keep != NULL) memcpy(keep + (size_t)i * CHAIN_VALUES * N, c->value, N);
        for (step = 0; step < CHAIN_VALUES - 1; step++) {
            ls_address(c, layer, tree, T_CHAIN, leaf, i, step);
            memcpy(c->buf + PAYLOAD, c->value, N);
            ls_th(c, N, c->value);
            if (keep != NULL) memcpy(keep + ((size_t)i * CHAIN_VALUES + step + 1) * N, c->value, N);
        }
        memcpy(c->ends + (size_t)i * N, c->value, N);
    }
    ls_address(c, layer, tree, T_WOTS_PK, leaf, 0, 0);
    memcpy(c->buf + PAYLOAD, c->ends, CHAINS * N);
    ls_th(c, CHAINS * N, out);
}

/* All rows of tree (`layer`, `tree`) into `levels`: the leaves, then each row above, then the root. */
static void ls_build_tree(ls_ctx *c, uint32_t layer, uint32_t tree, uint8_t *levels)
{
    const unsigned height = HEIGHTS[layer];
    uint32_t leaf, j;
    unsigned z;

    for (leaf = 0; leaf < ((uint32_t)1 << height); leaf++) ls_wots_leaf(c, layer, tree, leaf, levels + (size_t)leaf * N, NULL);
#ifdef LEAN_SPHINCS_TEST_HOOKS
    if (lean_sphincs_test_leaves_hook != NULL) lean_sphincs_test_leaves_hook(layer, levels, (size_t)1 << height);
#endif
    for (z = 1; z <= height; z++) {
        const uint8_t *below = levels + level_offset(height, z - 1);
        uint8_t *row = levels + level_offset(height, z);
        for (j = 0; j < ((uint32_t)1 << (height - z)); j++) {
            ls_address(c, layer, tree, T_TREE, 0, z, j);
            memcpy(c->buf + PAYLOAD, below + (size_t)2 * j * N, 2 * N);
            ls_th(c, 2 * N, row + (size_t)j * N);
        }
    }
}

/*
 * WOTS+C encoding: hash the message with a counter and read 64 two-bit digits. Valid only when the
 * digits sum to TARGET_SUM, which is what makes a checksum unnecessary.
 */
static int ls_encode(ls_ctx *c, uint32_t layer, uint32_t tree, uint32_t leaf, const uint8_t *message, uint32_t counter, uint8_t *digits)
{
    uint8_t d[N];
    unsigned i, sum = 0;

    ls_address(c, layer, tree, T_ENCODE, leaf, 0, 0);
    memcpy(c->buf + PAYLOAD, message, N);
    store32_be(c->buf + PAYLOAD + N, counter);
    ls_th(c, N + 4, d);
    for (i = 0; i < CHAINS; i++) {
        const uint8_t digit = (uint8_t)((d[i >> 2] >> (6 - 2 * (i & 3))) & 3);
        digits[i] = digit;
        sum += digit;
    }
    return sum == TARGET_SUM;
}

/* H_msg: the 24 FORS indexes (10 bits each) and the 26-bit hypertree leaf index. */
static void ls_message_digest(ls_ctx *c, const uint8_t *r, const uint8_t *pk_root, const uint8_t *message, uint32_t *fors, uint32_t *index)
{
    uint8_t *input = c->scratch;
    uint8_t out[64];
    unsigned i;

    memcpy(input, r, N);
    memcpy(input + 16, c->buf, N);
    memcpy(input + 32, pk_root, N);
    memcpy(input + 48, message, 32);
    memset(input + 80, 0, 4);
    ls_keccak(c, input, 84, out, 32);
    input[83] = 1;
    ls_keccak(c, input, 84, out + 32, 32);
    for (i = 0; i < FORS_TREES; i++) {
        const unsigned bit = i * FORS_HEIGHT;
        const unsigned byte = bit >> 3;
        const uint32_t window = ((uint32_t)out[byte] << 16) | ((uint32_t)out[byte + 1] << 8) | (uint32_t)out[byte + 2];
        fors[i] = (window >> (14 - (bit & 7))) & 1023;
    }
    *index = (((((uint32_t)out[30] << 16) | ((uint32_t)out[31] << 8) | (uint32_t)out[32]) & 0x3ffff) << 8) | (uint32_t)out[33];
}

/* 0xff when a == b, 0x00 otherwise, without a branch. Both below 2^31. */
static uint8_t ls_equal_mask(uint32_t a, uint32_t b)
{
    return (uint8_t)(0u - (((a ^ b) - 1u) >> 31));
}

/* ---------------------------------------------------------------------------------------------
 * Key generation
 * ------------------------------------------------------------------------------------------ */

/*
 * Overwrite the stack the call that just returned ran on: its work area and the frames of the
 * helpers below it. The size is what that call is known to have used, so this reaches no deeper.
 */
LS_NOINLINE static void scrub_keygen(void)
{
    uint8_t pad[sizeof(ls_ctx) + SCRUB_MARGIN];
    lean_sphincs_wipe(pad, sizeof pad);
}

LS_NOINLINE static void scrub_keygen_and_top(void)
{
    uint8_t pad[sizeof(ls_ctx) + LEAN_SPHINCS_TOP_TREE_BYTES + SCRUB_MARGIN];
    lean_sphincs_wipe(pad, sizeof pad);
}

LS_NOINLINE static void keygen_into(const uint8_t *secret_seed, uint8_t *public_key, uint8_t *top_tree)
{
    ls_ctx c;

    ls_expand(&c, secret_seed);
    ls_build_tree(&c, TOP_LAYER, 0, top_tree);
    memcpy(public_key, c.buf, N);
    memcpy(public_key + N, top_tree + level_offset(TOP_HEIGHT, TOP_HEIGHT), N);
    lean_sphincs_wipe(&c, sizeof c);
}

LS_NOINLINE static void keygen_with_own_top(const uint8_t *secret_seed, uint8_t *public_key)
{
    struct {
        ls_ctx c;
        uint8_t top[LEAN_SPHINCS_TOP_TREE_BYTES];
    } f;

    ls_expand(&f.c, secret_seed);
    ls_build_tree(&f.c, TOP_LAYER, 0, f.top);
    memcpy(public_key, f.c.buf, N);
    memcpy(public_key + N, f.top + level_offset(TOP_HEIGHT, TOP_HEIGHT), N);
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
    uint8_t rows[FORS_LEAVES * N];             /* one FORS tree, folded in place; then one lower tree */
    uint8_t chains[CHAINS * CHAIN_VALUES * N]; /* every value of the 64 chains of one WOTS+C key */
    uint8_t roots[FORS_TREES * N];
    uint8_t secret[N];
    uint8_t node[N];
    uint8_t leaf[N];
    uint8_t digits[CHAINS];
    uint32_t fors[FORS_TREES];
} ls_sign_work;

typedef char ls_check_rows[(FORS_LEAVES * N >= ((2 << LOWER_HEIGHT) - 1) * N) ? 1 : -1];

static int ls_sign(ls_sign_work *w, const uint8_t *message, const uint8_t *top, uint8_t *sig)
{
    ls_ctx *c = &w->c;
    const uint8_t *pk_root = top + level_offset(TOP_HEIGHT, TOP_HEIGHT);
    uint8_t *p = sig;
    uint8_t *prf = c->scratch;
    uint32_t index, fors_tree, fors_leaf, tree, leaf, t, j, counter;
    unsigned layer, z, i, k;

    memset(sig, 0, LEAN_SPHINCS_SIGNATURE_BYTES);

    /* R = PRF(SK.prf, PK.seed, message): the per-message randomizer. */
    memcpy(prf, c->sk_prf, 32);
    memcpy(prf + 32, c->buf, N);
    prf[48] = 0;
    prf[49] = NAME_BYTES;
    memcpy(prf + 50, NAME, NAME_BYTES);
    memcpy(prf + 50 + NAME_BYTES, message, 32);
    ls_keccak(c, prf, 50 + NAME_BYTES + 32, p, N);
    p += N;

    ls_message_digest(c, sig, pk_root, message, w->fors, &index);

    /* FORS: one revealed secret and its authentication path per tree. */
    ls_position(index, 0, &fors_tree, &fors_leaf);
    for (t = 0; t < FORS_TREES; t++) {
        const uint32_t chosen = w->fors[t];
        for (j = 0; j < FORS_LEAVES; j++) {
            const uint8_t mask = ls_equal_mask(j, chosen);
            ls_address(c, 0, fors_tree, T_FORS_PRF, fors_leaf, 0, t * FORS_LEAVES + j);
            memcpy(c->buf + PAYLOAD, c->sk_seed, 32);
            ls_th(c, 32, w->secret);
            for (k = 0; k < N; k++) p[k] = (uint8_t)(p[k] | (w->secret[k] & mask));
            ls_address(c, 0, fors_tree, T_FORS_TREE, fors_leaf, 0, t * FORS_LEAVES + j);
            memcpy(c->buf + PAYLOAD, w->secret, N);
            ls_th(c, N, w->rows + (size_t)j * N);
        }
        p += N;
        for (z = 0; z < FORS_HEIGHT; z++) {
            const uint32_t sibling = (chosen >> z) ^ 1;
            const uint32_t width = (uint32_t)1 << (FORS_HEIGHT - z - 1);
            memcpy(p, w->rows + (size_t)sibling * N, N);
            p += N;
            /* The row above, over the first half of this one: node j is read before it is written. */
            for (j = 0; j < width; j++) {
                ls_address(c, 0, fors_tree, T_FORS_TREE, fors_leaf, z + 1, t * width + j);
                memcpy(c->buf + PAYLOAD, w->rows + (size_t)2 * j * N, 2 * N);
                ls_th(c, 2 * N, w->rows + (size_t)j * N);
            }
        }
        memcpy(w->roots + (size_t)t * N, w->rows, N);
    }
    ls_address(c, 0, fors_tree, T_FORS_ROOTS, fors_leaf, 0, 0);
    memcpy(c->buf + PAYLOAD, w->roots, FORS_TREES * N);
    ls_th(c, FORS_TREES * N, w->node);

    /* Hypertree: each layer signs the root below it with one WOTS+C key. */
    for (layer = 0; layer < LAYERS; layer++) {
        const unsigned height = HEIGHTS[layer];
        const uint8_t *levels;

        ls_position(index, layer, &tree, &leaf);
        for (counter = 0; !ls_encode(c, layer, tree, leaf, w->node, counter, w->digits); counter++) {
            if (counter == 0xffffffffu) return LEAN_SPHINCS_ERR_COUNTER;
        }
        store32_be(p, counter);
        p += 4;
        ls_wots_leaf(c, layer, tree, leaf, w->leaf, w->chains);
        for (i = 0; i < CHAINS; i++) {
            for (j = 0; j < CHAIN_VALUES; j++) {
                const uint8_t mask = ls_equal_mask(j, w->digits[i]);
                const uint8_t *from = w->chains + ((size_t)i * CHAIN_VALUES + j) * N;
                for (k = 0; k < N; k++) p[k] = (uint8_t)(p[k] | (from[k] & mask));
            }
            p += N;
        }
        if (layer == TOP_LAYER) {
            levels = top;
        } else {
            ls_build_tree(c, layer, tree, w->rows);
            levels = w->rows;
        }
        for (z = 0; z < height; z++) {
            const uint32_t sibling = (leaf >> z) ^ 1;
            memcpy(p, levels + level_offset(height, z) + (size_t)sibling * N, N);
            p += N;
        }
        memcpy(w->node, levels + level_offset(height, height), N);
    }
    return LEAN_SPHINCS_OK;
}

LS_NOINLINE static void scrub_sign(void)
{
    uint8_t pad[sizeof(ls_sign_work) + SCRUB_MARGIN];
    lean_sphincs_wipe(pad, sizeof pad);
}

LS_NOINLINE static void scrub_sign_and_top(void)
{
    uint8_t pad[sizeof(ls_sign_work) + LEAN_SPHINCS_TOP_TREE_BYTES + SCRUB_MARGIN];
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
    struct {
        ls_sign_work w;
        uint8_t top[LEAN_SPHINCS_TOP_TREE_BYTES];
    } f;
    int result;

    ls_expand(&f.w.c, secret_seed);
    ls_build_tree(&f.w.c, TOP_LAYER, 0, f.top);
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
        memcpy(c->buf + PAYLOAD, sibling, N);
        memcpy(c->buf + PAYLOAD + N, node, N);
    } else {
        memcpy(c->buf + PAYLOAD, node, N);
        memcpy(c->buf + PAYLOAD + N, sibling, N);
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
    ls_message_digest(&c, signature, pk_root, message, fors, &index);
    p = signature + N;

    ls_position(index, 0, &fors_tree, &fors_leaf);
    for (t = 0; t < FORS_TREES; t++) {
        const uint32_t chosen = fors[t];
        ls_address(&c, 0, fors_tree, T_FORS_TREE, fors_leaf, 0, t * FORS_LEAVES + chosen);
        memcpy(c.buf + PAYLOAD, p, N);
        ls_th(&c, N, node);
        p += N;
        for (z = 0; z < FORS_HEIGHT; z++) {
            ls_address(&c, 0, fors_tree, T_FORS_TREE, fors_leaf, z + 1, t * ((uint32_t)1 << (FORS_HEIGHT - z - 1)) + (chosen >> (z + 1)));
            ls_merge(&c, node, p, (chosen >> z) & 1);
            p += N;
        }
        memcpy(roots + (size_t)t * N, node, N);
    }
    ls_address(&c, 0, fors_tree, T_FORS_ROOTS, fors_leaf, 0, 0);
    memcpy(c.buf + PAYLOAD, roots, FORS_TREES * N);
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
            for (step = digits[i]; step < CHAIN_VALUES - 1; step++) {
                ls_address(&c, layer, tree, T_CHAIN, leaf, i, step);
                memcpy(c.buf + PAYLOAD, c.value, N);
                ls_th(&c, N, c.value);
            }
            memcpy(c.ends + (size_t)i * N, c.value, N);
        }
        ls_address(&c, layer, tree, T_WOTS_PK, leaf, 0, 0);
        memcpy(c.buf + PAYLOAD, c.ends, CHAINS * N);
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
