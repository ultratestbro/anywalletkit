/*
 * Host harness for cpp/lean_sphincs.c. Built by build.mjs, driven by run.mjs and module.ts; not part
 * of the module that ships.
 *
 *   harness batch     commands on stdin, one per line, one answer line each (hex):
 *                       K <seed>              public key, a space, the top tree
 *                       S <seed> <message>    signature, top tree rebuilt
 *                       C <seed> <message>    signature, with the top tree of that seed
 *                       X <seed> <message>    signature, computed twice and compared
 *                       V <pk> <message> <signature>   1 or 0 (0 for a message of another length)
 *   harness bench <n> timings of n runs each, as JSON
 *   harness stack     stack use of every entry point and what is left on it afterwards, as JSON
 *   harness residue <seed> <message> <needle>...   looks for the needles on the dead stack
 *   harness fault <seed> <message>                 fault injection (built with LEAN_SPHINCS_TEST_HOOKS)
 *   harness perms <seed> <message>                 Keccak-f calls per operation (built with LEAN_SPHINCS_TEST_HOOKS)
 *   harness module    the calls of the native module on stdin, one per line (see module() below)
 */
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "../../cpp/lean_sphincs.h"

#define NOINLINE __attribute__((noinline))
#define LINE_BYTES (2 * (LEAN_SPHINCS_SIGNATURE_BYTES + 200) + 64)
#define PK LEAN_SPHINCS_PUBLIC_KEY_BYTES
#define MSG LEAN_SPHINCS_MESSAGE_BYTES

static int hex_value(int c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

/* Parses exactly `length` bytes of hex; 0 on anything else. */
static int from_hex(const char *text, uint8_t *out, size_t length)
{
    size_t i;
    if (text == NULL || strlen(text) != 2 * length) return 0;
    for (i = 0; i < length; i++) {
        const int hi = hex_value((unsigned char)text[2 * i]);
        const int lo = hex_value((unsigned char)text[2 * i + 1]);
        if (hi < 0 || lo < 0) return 0;
        out[i] = (uint8_t)(hi * 16 + lo);
    }
    return 1;
}

static void put_hex(const uint8_t *bytes, size_t length)
{
    static const char digits[] = "0123456789abcdef";
    size_t i;
    for (i = 0; i < length; i++) {
        putchar(digits[bytes[i] >> 4]);
        putchar(digits[bytes[i] & 15]);
    }
}

static void fail(const char *what)
{
    fprintf(stderr, "harness: %s\n", what);
    exit(2);
}

/* ------------------------------------------------------------------------------------------- */

static uint8_t top_tree[LEAN_SPHINCS_TOP_TREE_BYTES];
static uint8_t signature[LEAN_SPHINCS_SIGNATURE_BYTES];

static int batch(void)
{
    char *line = malloc(LINE_BYTES);
    uint8_t seed[32], message[MSG], public_key[PK];
    long count = 0;

    if (line == NULL) fail("out of memory");
    while (fgets(line, LINE_BYTES, stdin) != NULL) {
        char *command = strtok(line, " \r\n");
        char *a = strtok(NULL, " \r\n");
        char *b = strtok(NULL, " \r\n");
        char *c = strtok(NULL, " \r\n");
        int result;

        if (command == NULL) continue;
        count++;
        if (strcmp(command, "K") == 0) {
            if (!from_hex(a, seed, 32)) fail("K: bad seed");
            if (lean_sphincs_keygen(seed, public_key, top_tree) != LEAN_SPHINCS_OK) fail("K: keygen failed");
            put_hex(public_key, PK);
            putchar(' ');
            put_hex(top_tree, sizeof top_tree);
        } else if (strcmp(command, "S") == 0 || strcmp(command, "C") == 0 || strcmp(command, "X") == 0) {
            if (!from_hex(a, seed, 32) || !from_hex(b, message, MSG)) fail("sign: bad input");
            if (command[0] == 'S') {
                result = lean_sphincs_sign(seed, message, NULL, signature);
            } else if (command[0] == 'C') {
                if (lean_sphincs_keygen(seed, public_key, top_tree) != LEAN_SPHINCS_OK) fail("C: keygen failed");
                result = lean_sphincs_sign(seed, message, top_tree, signature);
            } else {
                result = lean_sphincs_sign_checked(seed, message, NULL, signature);
            }
            if (result != LEAN_SPHINCS_OK) fail("sign failed");
            put_hex(signature, sizeof signature);
        } else if (strcmp(command, "V") == 0) {
            const size_t length = c != NULL ? strlen(c) / 2 : 0;
            uint8_t *candidate = malloc(length + 1);
            if (candidate == NULL) fail("out of memory");
            if (!from_hex(a, public_key, PK) || !from_hex(c, candidate, length)) fail("V: bad input");
            /* A message of another length is no message of this set: refused, as a wrong signature length is. */
            if (!from_hex(b, message, MSG)) putchar('0');
            else putchar(lean_sphincs_verify(public_key, message, candidate, length) ? '1' : '0');
            free(candidate);
        } else {
            fail("unknown command");
        }
        putchar('\n');
        fflush(stdout);
    }
    free(line);
    fprintf(stderr, "harness: %ld commands\n", count);
    return 0;
}

/* ------------------------------------------------------------------------------------------- */

static double now_ms(void)
{
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (double)t.tv_sec * 1e3 + (double)t.tv_nsec / 1e6;
}

static int compare_double(const void *a, const void *b)
{
    const double x = *(const double *)a, y = *(const double *)b;
    return (x > y) - (x < y);
}

static void report(const char *name, double *samples, int n, int last)
{
    qsort(samples, (size_t)n, sizeof *samples, compare_double);
    printf("  \"%s\": { \"min\": %.3f, \"median\": %.3f, \"max\": %.3f }%s\n", name, samples[0], samples[n / 2], samples[n - 1], last ? "" : ",");
}

static int bench(int n)
{
    double *samples = malloc((size_t)n * sizeof *samples);
    uint8_t seed[32], message[MSG], public_key[PK];
    int i, ok = 1;

    if (samples == NULL) fail("out of memory");
    for (i = 0; i < 32; i++) seed[i] = (uint8_t)(i * 7 + 1);
    for (i = 0; i < MSG; i++) message[i] = (uint8_t)(i * 13 + 5);
    printf("{\n  \"runs\": %d,\n", n);
    for (i = 0; i < n; i++) {
        const double t = now_ms();
        seed[0] = (uint8_t)i;
        ok &= lean_sphincs_keygen(seed, public_key, top_tree) == LEAN_SPHINCS_OK;
        samples[i] = now_ms() - t;
    }
    report("keygen", samples, n, 0);
    for (i = 0; i < n; i++) {
        double t;
        message[0] = (uint8_t)i;
        t = now_ms();
        ok &= lean_sphincs_sign(seed, message, NULL, signature) == LEAN_SPHINCS_OK;
        samples[i] = now_ms() - t;
    }
    report("sign", samples, n, 0);
    for (i = 0; i < n; i++) {
        double t;
        message[0] = (uint8_t)i;
        t = now_ms();
        ok &= lean_sphincs_sign(seed, message, top_tree, signature) == LEAN_SPHINCS_OK;
        samples[i] = now_ms() - t;
    }
    report("signCached", samples, n, 0);
    for (i = 0; i < n; i++) {
        double t;
        message[0] = (uint8_t)i;
        t = now_ms();
        ok &= lean_sphincs_sign_checked(seed, message, top_tree, signature) == LEAN_SPHINCS_OK;
        samples[i] = now_ms() - t;
    }
    report("signCachedChecked", samples, n, 0);
    for (i = 0; i < n; i++) {
        double t;
        int j;
        t = now_ms();
        for (j = 0; j < 100; j++) ok &= lean_sphincs_verify(public_key, message, signature, sizeof signature);
        samples[i] = (now_ms() - t) / 100;
    }
    report("verify", samples, n, 1);
    printf("}\n");
    free(samples);
    return ok ? 0 : 1;
}

/* ------------------------------------------------------------------------------------------- */

/*
 * The stack below one function, painted before a call and read after it. Reading memory below the
 * stack pointer is outside the C standard; this is a test of one compiler on one machine.
 */
#define PROBE_BYTES (512 * 1024)
#define PAINT 0xa5

static volatile uintptr_t probe_low, probe_high;

NOINLINE static void stack_paint(void)
{
    volatile uint8_t pad[PROBE_BYTES];
    size_t i;
    for (i = 0; i < PROBE_BYTES; i++) pad[i] = PAINT;
    probe_low = (uintptr_t)&pad[0];
    probe_high = (uintptr_t)&pad[0] + PROBE_BYTES;
}

/* Bytes of stack the calls since stack_paint() wrote to. */
NOINLINE static size_t stack_used(void)
{
    const volatile uint8_t *p = (const volatile uint8_t *)probe_low;
    size_t i = 0;
    while (i < PROBE_BYTES && p[i] == PAINT) i++;
    return PROBE_BYTES - i;
}

/* Bytes of that stack which are neither untouched nor zero: what the calls left behind. */
NOINLINE static size_t stack_unclean(void)
{
    const volatile uint8_t *p = (const volatile uint8_t *)probe_low;
    size_t i, count = 0;
    for (i = 0; i < PROBE_BYTES; i++) count += p[i] != PAINT && p[i] != 0;
    return count;
}

/* 1 when any 8-byte window of the needle is in the painted area. */
NOINLINE static int stack_holds(const uint8_t *needle, size_t length)
{
    const volatile uint8_t *p = (const volatile uint8_t *)probe_low;
    size_t at, i, k;
    for (at = 0; at + 8 <= length; at++) {
        for (i = 0; i + 8 <= PROBE_BYTES; i++) {
            for (k = 0; k < 8 && p[i + k] == needle[at + k]; k++) {}
            if (k == 8) return 1;
        }
    }
    return 0;
}

static uint8_t g_seed[32], g_message[MSG], g_public_key[PK];
static int g_result;

NOINLINE static void call_keygen(void) { g_result = lean_sphincs_keygen(g_seed, g_public_key, top_tree); }
NOINLINE static void call_keygen_no_tree(void) { g_result = lean_sphincs_keygen(g_seed, g_public_key, NULL); }
NOINLINE static void call_sign(void) { g_result = lean_sphincs_sign(g_seed, g_message, NULL, signature); }
NOINLINE static void call_sign_cached(void) { g_result = lean_sphincs_sign(g_seed, g_message, top_tree, signature); }
NOINLINE static void call_sign_checked(void) { g_result = lean_sphincs_sign_checked(g_seed, g_message, NULL, signature); }
NOINLINE static void call_sign_cached_checked(void) { g_result = lean_sphincs_sign_checked(g_seed, g_message, top_tree, signature); }
NOINLINE static void call_verify(void) { g_result = lean_sphincs_verify(g_public_key, g_message, signature, sizeof signature) ? 0 : 1; }

/*
 * What a function that forgets to wipe leaves behind: the scanner must find it. The copy goes
 * through a volatile pointer so the array stays an array, 4 KB below the frame of the scanner.
 */
static void *(*const volatile opaque_copy)(void *, const void *, size_t) = memcpy;

NOINLINE static void call_leaky(void)
{
    uint8_t deep[4096];
    opaque_copy(deep, g_seed, 32);
    g_result = 0;
}

typedef void (*entry)(void);

static const struct {
    const char *name;
    entry call;
    int secret;
} ENTRIES[] = {
    {"keygen", call_keygen, 1},
    {"keygenNoTree", call_keygen_no_tree, 1},
    {"sign", call_sign, 1},
    {"signCached", call_sign_cached, 1},
    {"signChecked", call_sign_checked, 1},
    {"signCachedChecked", call_sign_cached_checked, 1},
    {"verify", call_verify, 0},
};
#define ENTRY_COUNT (sizeof ENTRIES / sizeof ENTRIES[0])

static void fill_inputs(void)
{
    int i;
    for (i = 0; i < 32; i++) g_seed[i] = (uint8_t)(0xc0 + i);
    for (i = 0; i < MSG; i++) g_message[i] = (uint8_t)(0x11 * (i % 15 + 1));
}

static int stack_report(void)
{
    size_t i;
    int ok = 1;

    fill_inputs();
    call_keygen();
    printf("{\n");
    for (i = 0; i < ENTRY_COUNT; i++) {
        size_t used, unclean;
        stack_paint();
        ENTRIES[i].call();
        used = stack_used();
        unclean = stack_unclean();
        ok &= g_result == 0;
        printf("  \"%s\": { \"used\": %zu, \"unclean\": %zu, \"secret\": %s }%s\n", ENTRIES[i].name, used, unclean, ENTRIES[i].secret ? "true" : "false",
               i + 1 < ENTRY_COUNT ? "," : "");
    }
    printf("}\n");
    return ok ? 0 : 1;
}

static int residue(int argc, char **argv)
{
    uint8_t needles[8][32];
    size_t lengths[8];
    int count = argc - 4, n;
    size_t i;
    int found = 0, control;

    if (argc < 5 || count > 8) fail("residue <seed> <message> <needle>... (up to 8)");
    if (!from_hex(argv[2], g_seed, 32) || !from_hex(argv[3], g_message, MSG)) fail("residue: bad input");
    for (n = 0; n < count; n++) {
        lengths[n] = strlen(argv[4 + n]) / 2;
        if (lengths[n] < 8 || lengths[n] > 32 || !from_hex(argv[4 + n], needles[n], lengths[n])) fail("residue: a needle is 8 to 32 bytes of hex");
    }

    stack_paint();
    call_leaky();
    control = stack_holds(g_seed, 32);

    call_keygen();
    printf("{\n  \"control\": %s,\n", control ? "true" : "false");
    for (i = 0; i < ENTRY_COUNT; i++) {
        int hit = 0;
        if (!ENTRIES[i].secret) continue;
        stack_paint();
        ENTRIES[i].call();
        for (n = 0; n < count; n++) hit |= stack_holds(needles[n], lengths[n]);
        found |= hit;
        printf("  \"%s\": %s,\n", ENTRIES[i].name, hit ? "true" : "false");
    }
    printf("  \"found\": %s\n}\n", found ? "true" : "false");
    return control && !found ? 0 : 1;
}

/* ------------------------------------------------------------------------------------------- */

/*
 * harness module: what the native module does (ios/PqHashModule.swift, android PqHashModule.kt),
 * over stdin and stdout. tests/host/module.ts wraps it as the NativePqHash the signer is given, so
 * the conformance suite runs on signatures this C core made. One command per line, one answer line
 * each, bytes as hex:
 *
 *   v                                          the version
 *   k <seed>                                   the public key followed by the top tree
 *   s <seed> <message> <0|1> <top tree | ->    the signature; 1: computed twice and compared;
 *                                              -: the top tree is rebuilt
 *   r <needle>...                              1 when a needle (up to four) is on the dead stack, 0 when none is
 *   l <seed>                                   leaves the seed on the stack on purpose: the control of r
 *
 * A refusal is "! <code> <reason>", with the codes and the reasons of the module.
 *
 * Like the module it keeps nothing between two calls: the seed it read is wiped before the answer
 * is written, and so is the line it came in. The stack is painted once, before the first command,
 * so r sees whatever any call since then left behind. (The buffers of stdio are outside this: they
 * hold the hex text of a line until the next one.)
 */
#define MODULE_LINE_BYTES (2 * LEAN_SPHINCS_TOP_TREE_BYTES + 1024)

static void refuse(const char *code, const char *reason)
{
    printf("! %s %s", code, reason);
}

static void refuse_status(int status)
{
    if (status == LEAN_SPHINCS_ERR_ARGUMENT) refuse("ERR_PQ_ARGUMENT", "The C core refused its arguments.");
    else if (status == LEAN_SPHINCS_ERR_FAULT) refuse("ERR_PQ_FAULT", "Two computations of one signature differ; nothing was returned.");
    else printf("! ERR_PQ_INTERNAL The leanSPHINCS core failed with status %d.", status);
}

static int module(void)
{
    static uint8_t made[LEAN_SPHINCS_PUBLIC_KEY_BYTES + LEAN_SPHINCS_TOP_TREE_BYTES];
    char *line = malloc(MODULE_LINE_BYTES);
    uint8_t seed[32], message[MSG], needle[32];

    if (line == NULL) fail("out of memory");
    stack_paint();
    while (fgets(line, MODULE_LINE_BYTES, stdin) != NULL) {
        char *command = strtok(line, " \r\n");
        char *a = strtok(NULL, " \r\n");
        char *b = strtok(NULL, " \r\n");
        char *c = strtok(NULL, " \r\n");
        char *d = strtok(NULL, " \r\n");
        int status;

        if (command == NULL) continue;
        if (strcmp(command, "v") == 0) {
            fputs(lean_sphincs_version(), stdout);
        } else if (strcmp(command, "k") == 0) {
            if (!from_hex(a, seed, 32)) {
                refuse("ERR_PQ_ARGUMENT", "The secret seed is 32 bytes.");
            } else {
                status = lean_sphincs_keygen(seed, made, made + LEAN_SPHINCS_PUBLIC_KEY_BYTES);
                if (status == LEAN_SPHINCS_OK) put_hex(made, sizeof made);
                else refuse_status(status);
            }
        } else if (strcmp(command, "s") == 0) {
            const int rebuild = d != NULL && strcmp(d, "-") == 0;
            const int checked = c != NULL && strcmp(c, "1") == 0;
            if (!from_hex(a, seed, 32)) {
                refuse("ERR_PQ_ARGUMENT", "The secret seed is 32 bytes.");
            } else if (!from_hex(b, message, MSG)) {
                printf("! ERR_PQ_ARGUMENT The message is %d bytes.", MSG);
            } else if (c == NULL || (!checked && strcmp(c, "0") != 0)) {
                refuse("ERR_PQ_ARGUMENT", "The checked flag is 0 or 1.");
            } else if (!rebuild && !from_hex(d, top_tree, sizeof top_tree)) {
                printf("! ERR_PQ_ARGUMENT The top tree is %d bytes, or empty.", LEAN_SPHINCS_TOP_TREE_BYTES);
            } else {
                status = checked ? lean_sphincs_sign_checked(seed, message, rebuild ? NULL : top_tree, signature)
                                 : lean_sphincs_sign(seed, message, rebuild ? NULL : top_tree, signature);
                if (status == LEAN_SPHINCS_OK) put_hex(signature, sizeof signature);
                else refuse_status(status);
            }
        } else if (strcmp(command, "r") == 0) {
            char *needles[4];
            int found = 0, n;
            needles[0] = a;
            needles[1] = b;
            needles[2] = c;
            needles[3] = d;
            if (a == NULL) fail("r: no needle");
            for (n = 0; n < 4 && needles[n] != NULL; n++) {
                const size_t length = strlen(needles[n]) / 2;
                if (length < 8 || length > sizeof needle || !from_hex(needles[n], needle, length)) fail("r: a needle is 8 to 32 bytes of hex");
                found |= stack_holds(needle, length);
            }
            putchar(found ? '1' : '0');
        } else if (strcmp(command, "l") == 0) {
            if (!from_hex(a, g_seed, 32)) fail("l: bad seed");
            call_leaky();
            lean_sphincs_wipe(g_seed, sizeof g_seed);
            putchar('1');
        } else {
            fail("unknown command");
        }
        lean_sphincs_wipe(seed, sizeof seed);
        lean_sphincs_wipe(needle, sizeof needle);
        lean_sphincs_wipe(line, MODULE_LINE_BYTES);
        putchar('\n');
        fflush(stdout);
    }
    free(line);
    return 0;
}

/* ------------------------------------------------------------------------------------------- */

#ifdef LEAN_SPHINCS_TEST_HOOKS
extern void (*lean_sphincs_test_leaves_hook)(unsigned layer, uint8_t *leaves, size_t count);

static int hook_calls, hook_fire_at;
static size_t hook_leaf;

/* One flipped bit in one leaf of a bottom tree, before the rows above it are hashed. */
static void flip_leaf(unsigned layer, uint8_t *leaves, size_t count)
{
    if (layer != 0 || hook_leaf >= count) return;
    if (hook_calls++ == hook_fire_at) leaves[hook_leaf * LEAN_SPHINCS_HASH_BYTES] ^= 1;
}

/*
 * 1. A fault while the bottom tree is built gives another signature. Unless the fault hit the very
 *    leaf that signs, that signature still verifies: the one-time key of the layer above has now
 *    signed two different roots. Leaves 0 and 1 are tried, so at least one is not the signing leaf.
 * 2. The same fault in the second computation of lean_sphincs_sign_checked is refused.
 */
static int fault(int argc, char **argv)
{
    uint8_t good[LEAN_SPHINCS_SIGNATURE_BYTES];
    size_t i, leaf;
    int differs = 1, verifies = 0, refused = 1, zeroed = 1, clean;

    if (argc != 4 || !from_hex(argv[2], g_seed, 32) || !from_hex(argv[3], g_message, MSG)) fail("fault <seed> <message>");
    if (lean_sphincs_keygen(g_seed, g_public_key, top_tree) != LEAN_SPHINCS_OK) fail("keygen failed");
    if (lean_sphincs_sign(g_seed, g_message, top_tree, good) != LEAN_SPHINCS_OK) fail("sign failed");

    printf("{\n  \"publicKey\": \"");
    put_hex(g_public_key, PK);
    printf("\",\n  \"faulted\": [\n");
    lean_sphincs_test_leaves_hook = flip_leaf;
    for (leaf = 0; leaf < 2; leaf++) {
        int accepted;
        hook_leaf = leaf;
        hook_calls = 0;
        hook_fire_at = 0; /* the first computation */
        if (lean_sphincs_sign(g_seed, g_message, top_tree, signature) != LEAN_SPHINCS_OK) fail("faulted sign failed");
        differs &= memcmp(good, signature, sizeof good) != 0;
        accepted = lean_sphincs_verify(g_public_key, g_message, signature, sizeof signature);
        verifies |= accepted;
        printf("    { \"leaf\": %zu, \"verifies\": %s, \"signature\": \"", leaf, accepted ? "true" : "false");
        put_hex(signature, sizeof signature);
        printf("\" }%s\n", leaf == 0 ? "," : "");

        hook_calls = 0;
        hook_fire_at = 1; /* the second computation */
        refused &= lean_sphincs_sign_checked(g_seed, g_message, top_tree, signature) == LEAN_SPHINCS_ERR_FAULT;
        for (i = 0; i < sizeof signature; i++) zeroed &= signature[i] == 0;
    }
    lean_sphincs_test_leaves_hook = NULL;
    clean = lean_sphincs_sign_checked(g_seed, g_message, top_tree, signature) == LEAN_SPHINCS_OK && memcmp(good, signature, sizeof good) == 0;

    printf("  ],\n  \"faultedDiffers\": %s,\n  \"faultedVerifies\": %s,\n  \"checkedRefuses\": %s,\n  \"refusedIsZeroed\": %s,\n  \"checkedMatchesWithoutFault\": %s\n}\n",
           differs ? "true" : "false", verifies ? "true" : "false", refused ? "true" : "false", zeroed ? "true" : "false", clean ? "true" : "false");
    return differs && verifies && refused && zeroed && clean ? 0 : 1;
}

extern unsigned long lean_sphincs_test_permutations;

/* Keccak-f calls of one key generation, one signature (top tree rebuilt and cached) and one verification. */
static int permutations(int argc, char **argv)
{
    unsigned long keygen, sign, cached, verify;
    int ok;

    if (argc != 4 || !from_hex(argv[2], g_seed, 32) || !from_hex(argv[3], g_message, MSG)) fail("perms <seed> <message>");
    lean_sphincs_test_permutations = 0;
    ok = lean_sphincs_keygen(g_seed, g_public_key, top_tree) == LEAN_SPHINCS_OK;
    keygen = lean_sphincs_test_permutations;
    lean_sphincs_test_permutations = 0;
    ok &= lean_sphincs_sign(g_seed, g_message, NULL, signature) == LEAN_SPHINCS_OK;
    sign = lean_sphincs_test_permutations;
    lean_sphincs_test_permutations = 0;
    ok &= lean_sphincs_sign(g_seed, g_message, top_tree, signature) == LEAN_SPHINCS_OK;
    cached = lean_sphincs_test_permutations;
    lean_sphincs_test_permutations = 0;
    ok &= lean_sphincs_verify(g_public_key, g_message, signature, sizeof signature);
    verify = lean_sphincs_test_permutations;
    printf("{ \"keygen\": %lu, \"sign\": %lu, \"signCached\": %lu, \"verify\": %lu, \"ok\": %s }\n", keygen, sign, cached, verify, ok ? "true" : "false");
    return ok ? 0 : 1;
}
#endif

int main(int argc, char **argv)
{
    if (argc >= 2 && strcmp(argv[1], "batch") == 0) return batch();
    if (argc >= 2 && strcmp(argv[1], "bench") == 0) return bench(argc >= 3 ? atoi(argv[2]) : 10);
    if (argc >= 2 && strcmp(argv[1], "stack") == 0) return stack_report();
    if (argc >= 2 && strcmp(argv[1], "residue") == 0) return residue(argc, argv);
    if (argc >= 2 && strcmp(argv[1], "module") == 0) return module();
    if (argc >= 2 && strcmp(argv[1], "version") == 0) {
        printf("%s\n", lean_sphincs_version());
        return 0;
    }
#ifdef LEAN_SPHINCS_TEST_HOOKS
    if (argc >= 2 && strcmp(argv[1], "fault") == 0) return fault(argc, argv);
    if (argc >= 2 && strcmp(argv[1], "perms") == 0) return permutations(argc, argv);
#endif
    fprintf(stderr, "usage: harness batch | bench <n> | stack | residue <seed> <message> <needle>... | module | version\n");
    return 2;
}
