/*
 * Mutation fuzzing of lean_sphincs_verify, driven by tests/host/fuzz.mjs. Not part of the module
 * that ships.
 *
 *   fuzz <cases> <seed: 16 hex digits> <stream> [dump]
 *
 * Makes KEYS keys from `seed` and signs MESSAGES messages with each, then verifies `cases` mutated
 * copies of those triples, drawn from `seed` and `stream`: bits and bytes changed, runs overwritten
 * or filled, parts of other signatures put in at the same place or spliced on, the layer counters
 * and the randomizer changed, layers, FORS trees and WOTS chains swapped, bytes shifted, the
 * signature made shorter or longer, another public key or message. One to three mutations a case.
 *
 * Every input of lean_sphincs_verify sits in a heap buffer of exactly its length, so a sanitized
 * build reports any read past its end. A case that verifies fails the run unless it is, byte for
 * byte, one of the signed triples; a signed triple that does not verify fails it too.
 *
 * Prints one JSON line: the cases, the cases per kind of mutation, the cases equal to a signed
 * triple. On a failure prints the case as hex to stderr and exits 1. With `dump`, every case comes
 * first, one line each: the answer of lean_sphincs_verify (1 or 0), the public key, the message and
 * the signature in hex ("-" when it is empty), for fuzz.mjs to verify again in TypeScript.
 */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "../../cpp/lean_sphincs.h"

#define PK LEAN_SPHINCS_PUBLIC_KEY_BYTES
#define MSG LEAN_SPHINCS_MESSAGE_BYTES
#define SIG LEAN_SPHINCS_SIGNATURE_BYTES
#define N LEAN_SPHINCS_HASH_BYTES

/* The layout of a signature: R, the FORS trees, then per layer a counter, the WOTS chains, the path. */
#if defined(LEAN_SPHINCS_SET_160_V1)
#define FORS_TREES 17
#define WOTS_CHAINS 40
static const size_t heights[] = {5, 5, 20};
#else
#define FORS_TREES 16
#define WOTS_CHAINS 36
static const size_t heights[] = {5, 5, 18};
#endif
#define FORS_HEIGHT 10
#define LAYERS 3
#define FORS_TREE_BYTES ((FORS_HEIGHT + 1) * N)
#define FORS_START N
#define LAYERS_START (FORS_START + FORS_TREES * FORS_TREE_BYTES)

#define KEYS 3
#define MESSAGES 3
#define TRIPLES (KEYS * MESSAGES)
/* The most bytes a case adds to a signature. */
#define MAX_EXTRA 96

static size_t layer_start[LAYERS];
static size_t layer_bytes[LAYERS];

static uint8_t keys[KEYS][PK];
static uint8_t messages[TRIPLES][MSG];
static uint8_t signatures[TRIPLES][SIG];

/* ------------------------------------------------------------------------------------------- */

static uint64_t prng;

static uint64_t next(void)
{
    uint64_t z = (prng += 0x9e3779b97f4a7c15u);
    z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9u;
    z = (z ^ (z >> 27)) * 0x94d049bb133111ebu;
    return z ^ (z >> 31);
}

/* A number below `n` (n > 0). */
static size_t below(size_t n)
{
    return (size_t)(next() % (uint64_t)n);
}

static void random_bytes(uint8_t *out, size_t length)
{
    size_t i;
    for (i = 0; i < length; i++) out[i] = (uint8_t)next();
}

static void fail(const char *what)
{
    fprintf(stderr, "fuzz: %s\n", what);
    exit(2);
}

static void put_hex(FILE *to, const uint8_t *bytes, size_t length)
{
    static const char digits[] = "0123456789abcdef";
    static char text[2 * (SIG + MAX_EXTRA)];
    size_t i;
    if (length == 0) {
        fputc('-', to);
        return;
    }
    for (i = 0; i < length; i++) {
        text[2 * i] = digits[bytes[i] >> 4];
        text[2 * i + 1] = digits[bytes[i] & 15];
    }
    fwrite(text, 1, 2 * length, to);
}

/* ------------------------------------------------------------------------------------------- */

enum {
    BIT,
    BYTE,
    RUN,
    FILL,
    SAME_PLACE,
    SPLICE,
    COUNTER,
    RANDOMIZER,
    SWAP_LAYERS,
    SWAP_FORS,
    SWAP_CHAINS,
    SHIFT,
    PUBLIC_KEY,
    MESSAGE,
    LENGTH,
    KINDS
};

static const char *const names[KINDS] = {
    "bit", "byte", "run", "fill", "samePlace", "splice", "counter", "randomizer",
    "swapLayers", "swapFors", "swapChains", "shift", "publicKey", "message", "length",
};

/* The case being built. `sig` has room for SIG + MAX_EXTRA bytes; `length` is its length. */
static uint8_t pk[PK], msg[MSG], sig[SIG + MAX_EXTRA];
static size_t length;

static void swap(size_t a, size_t b, size_t count)
{
    uint8_t t[SIG];
    memcpy(t, sig + a, count);
    memmove(sig + a, sig + b, count);
    memcpy(sig + b, t, count);
}

/* Applies one mutation of `kind`. `base` is the triple the case started from. */
static void mutate(int kind, size_t base)
{
    const size_t other = below(TRIPLES);
    switch (kind) {
    case BIT:
        sig[below(length)] ^= (uint8_t)(1u << below(8));
        break;
    case BYTE:
        sig[below(length)] = (uint8_t)next();
        break;
    case RUN: {
        const size_t at = below(length), count = 2 + below(63);
        random_bytes(sig + at, at + count > length ? length - at : count);
        break;
    }
    case FILL: {
        const size_t at = below(length), count = 1 + below(256);
        memset(sig + at, below(2) ? 0x00 : 0xff, at + count > length ? length - at : count);
        break;
    }
    case SAME_PLACE: {
        const size_t at = below(SIG), count = 1 + below(200);
        memcpy(sig + at, signatures[other] + at, at + count > SIG ? SIG - at : count);
        break;
    }
    case SPLICE: {
        const size_t cut = 1 + below(SIG - 1);
        memcpy(sig + cut, signatures[other] + cut, SIG - cut);
        break;
    }
    case COUNTER: {
        uint8_t *c = sig + layer_start[below(LAYERS)];
        switch (below(5)) {
        case 0: random_bytes(c, 4); break;
        case 1: memset(c, 0x00, 4); break;
        case 2: memset(c, 0xff, 4); break;
        case 3: c[0] ^= 1; break;
        default: c[3] ^= 1; break;
        }
        break;
    }
    case RANDOMIZER:
        switch (below(3)) {
        case 0: random_bytes(sig, N); break;
        case 1: memcpy(sig, signatures[other], N); break;
        default: sig[below(N)] ^= (uint8_t)(1u << below(8)); break;
        }
        break;
    case SWAP_LAYERS:
        /* The two lower layers have the same height in both sets. */
        swap(layer_start[0], layer_start[1], layer_bytes[0]);
        break;
    case SWAP_FORS: {
        const size_t a = below(FORS_TREES), b = (a + 1 + below(FORS_TREES - 1)) % FORS_TREES;
        swap(FORS_START + a * FORS_TREE_BYTES, FORS_START + b * FORS_TREE_BYTES, FORS_TREE_BYTES);
        break;
    }
    case SWAP_CHAINS: {
        const size_t layer = below(LAYERS);
        const size_t a = below(WOTS_CHAINS), b = (a + 1 + below(WOTS_CHAINS - 1)) % WOTS_CHAINS;
        const size_t chains = layer_start[layer] + 4;
        swap(chains + a * N, chains + b * N, N);
        break;
    }
    case SHIFT: {
        const size_t at = below(length - 1);
        if (below(2)) {
            memmove(sig + at, sig + at + 1, length - at - 1);
            sig[length - 1] = (uint8_t)next();
        } else {
            memmove(sig + at + 1, sig + at, length - at - 1);
            sig[at] = (uint8_t)next();
        }
        break;
    }
    case PUBLIC_KEY:
        switch (below(3)) {
        case 0: pk[below(PK)] ^= (uint8_t)(1u << below(8)); break;
        case 1: memcpy(pk, keys[(base / MESSAGES + 1 + below(KEYS - 1)) % KEYS], PK); break;
        default: random_bytes(pk, PK); break;
        }
        break;
    case MESSAGE:
        switch (below(3)) {
        case 0: msg[below(MSG)] ^= (uint8_t)(1u << below(8)); break;
        case 1: memcpy(msg, messages[other], MSG); break;
        default: random_bytes(msg, MSG); break;
        }
        break;
    case LENGTH:
        switch (below(4)) {
        case 0: length = below(SIG); break;
        case 1: length = SIG - 1 - below(N); break;
        case 2: {
            const size_t extra = 1 + below(MAX_EXTRA);
            random_bytes(sig + SIG, extra);
            length = SIG + extra;
            break;
        }
        default: length = 0; break;
        }
        break;
    default:
        fail("unknown mutation");
    }
}

/* 1 when the case is byte for byte one of the signed triples. */
static int signed_triple(void)
{
    size_t t;
    if (length != SIG) return 0;
    for (t = 0; t < TRIPLES; t++) {
        if (memcmp(pk, keys[t / MESSAGES], PK) == 0 && memcmp(msg, messages[t], MSG) == 0 && memcmp(sig, signatures[t], SIG) == 0) return 1;
    }
    return 0;
}

/* lean_sphincs_verify on copies of the case in heap buffers of exactly their lengths. */
static int verify_exact(void)
{
    uint8_t *p = malloc(PK), *m = malloc(MSG), *s = malloc(length > 0 ? length : 1);
    int ok;
    if (p == NULL || m == NULL || s == NULL) fail("out of memory");
    memcpy(p, pk, PK);
    memcpy(m, msg, MSG);
    memcpy(s, sig, length);
    ok = lean_sphincs_verify(p, m, s, length);
    free(p);
    free(m);
    free(s);
    return ok;
}

/* ------------------------------------------------------------------------------------------- */

int main(int argc, char **argv)
{
    static uint8_t top_tree[LEAN_SPHINCS_TOP_TREE_BYTES];
    unsigned long long cases, seed, stream, i, equal = 0, per_kind[KINDS] = {0};
    size_t k, t, at = LAYERS_START;
    char *end;
    int dump;

    if (argc != 4 && !(argc == 5 && strcmp(argv[4], "dump") == 0)) fail("usage: fuzz <cases> <seed: 16 hex digits> <stream> [dump]");
    dump = argc == 5;
    cases = strtoull(argv[1], &end, 10);
    if (*end != '\0') fail("bad case count");
    seed = strtoull(argv[2], &end, 16);
    if (*end != '\0' || strlen(argv[2]) != 16) fail("bad seed");
    stream = strtoull(argv[3], &end, 10);
    if (*end != '\0') fail("bad stream");

    for (k = 0; k < LAYERS; k++) {
        layer_start[k] = at;
        layer_bytes[k] = 4 + WOTS_CHAINS * N + heights[k] * N;
        at += layer_bytes[k];
    }
    if (at != SIG) fail("the signature layout does not add up to LEAN_SPHINCS_SIGNATURE_BYTES");

    /* The same keys and messages in every stream of one seed. */
    prng = seed;
    for (k = 0; k < KEYS; k++) {
        uint8_t secret[LEAN_SPHINCS_SEED_BYTES];
        random_bytes(secret, sizeof secret);
        if (lean_sphincs_keygen(secret, keys[k], top_tree) != LEAN_SPHINCS_OK) fail("keygen failed");
        for (t = k * MESSAGES; t < (k + 1) * MESSAGES; t++) {
            random_bytes(messages[t], MSG);
            if (lean_sphincs_sign(secret, messages[t], top_tree, signatures[t]) != LEAN_SPHINCS_OK) fail("sign failed");
            if (lean_sphincs_verify(keys[k], messages[t], signatures[t], SIG) != 1) fail("a signed triple does not verify");
        }
        lean_sphincs_wipe(secret, sizeof secret);
    }

    prng = seed ^ (0xd1b54a32d192ed03u * (stream + 1));
    for (i = 0; i < cases; i++) {
        const size_t base = below(TRIPLES);
        int kinds[3], count = 1 + (int)(below(4) == 0 ? 2 : below(2)), j, ok, expected;

        memcpy(pk, keys[base / MESSAGES], PK);
        memcpy(msg, messages[base], MSG);
        memcpy(sig, signatures[base], SIG);
        length = SIG;
        for (j = 0; j < count; j++) kinds[j] = (int)below(KINDS);
        /* A change of length goes last: the other mutations assume the whole signature. */
        for (j = 0; j < count; j++) {
            if (kinds[j] != LENGTH) mutate(kinds[j], base);
        }
        for (j = 0; j < count; j++) {
            if (kinds[j] == LENGTH) mutate(LENGTH, base);
            per_kind[kinds[j]]++;
        }

        expected = signed_triple();
        equal += (unsigned long long)expected;
        ok = verify_exact();
        if (ok != expected) {
            fprintf(stderr, "fuzz: case %llu of stream %llu (seed %s): verify gave %d, expected %d; mutations", i, stream, argv[2], ok, expected);
            for (j = 0; j < count; j++) fprintf(stderr, " %s", names[kinds[j]]);
            fprintf(stderr, "\npk  ");
            put_hex(stderr, pk, PK);
            fprintf(stderr, "\nmsg ");
            put_hex(stderr, msg, MSG);
            fprintf(stderr, "\nsig ");
            put_hex(stderr, sig, length);
            fprintf(stderr, "\n");
            return 1;
        }
        if (dump) {
            printf("%d ", ok);
            put_hex(stdout, pk, PK);
            putchar(' ');
            put_hex(stdout, msg, MSG);
            putchar(' ');
            put_hex(stdout, sig, length);
            putchar('\n');
        }
    }

    printf("{\"cases\":%llu,\"equalToSigned\":%llu,\"kinds\":{", cases, equal);
    for (k = 0; k < KINDS; k++) printf("%s\"%s\":%llu", k ? "," : "", names[k], per_kind[k]);
    printf("}}\n");
    return 0;
}
