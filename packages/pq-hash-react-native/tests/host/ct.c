/*
 * A dudect-style timing check of lean_sphincs_keygen, driven by tests/host/constant-time.mjs. Not
 * part of the module that ships.
 *
 *   ct keygen <measurements> <seed: 16 hex digits>
 *   ct control <measurements> <seed: 16 hex digits>
 *
 * keygen: each measurement times one key generation (no top tree out) with either one fixed secret
 * seed or a fresh random one, the class drawn at random, so drift of the machine hits both classes
 * alike.
 *
 * control: the same with lean_sphincs_verify of one signature, either as it is or with a layer
 * counter changed, which verification refuses after a fraction of its work. A difference the
 * check must see: it shows the measurement can tell.
 *
 * Prints the times as JSON: {"fixed": [ns...], "random": [ns...]}. The statistics are computed by
 * constant-time.mjs (Welch's t-test, as dudect does, on the whole set and on cropped sets).
 *
 * Key generation reads nothing but the secret seed, so any difference between the classes is a
 * difference the seed makes.
 */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "../../cpp/lean_sphincs.h"

static uint64_t prng;

static uint64_t next(void)
{
    uint64_t z = (prng += 0x9e3779b97f4a7c15u);
    z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9u;
    z = (z ^ (z >> 27)) * 0x94d049bb133111ebu;
    return z ^ (z >> 31);
}

static void random_bytes(uint8_t *out, size_t length)
{
    size_t i;
    for (i = 0; i < length; i++) out[i] = (uint8_t)next();
}

static uint64_t now_ns(void)
{
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (uint64_t)t.tv_sec * 1000000000u + (uint64_t)t.tv_nsec;
}

static void fail(const char *what)
{
    fprintf(stderr, "ct: %s\n", what);
    exit(2);
}

int main(int argc, char **argv)
{
    static uint8_t signature[LEAN_SPHINCS_SIGNATURE_BYTES], broken[LEAN_SPHINCS_SIGNATURE_BYTES];
    uint8_t fixed[LEAN_SPHINCS_SEED_BYTES], seed[LEAN_SPHINCS_SEED_BYTES], public_key[LEAN_SPHINCS_PUBLIC_KEY_BYTES], message[LEAN_SPHINCS_MESSAGE_BYTES];
    unsigned long n, i;
    uint64_t *times;
    int *classes, first, control;
    char *end;

    if (argc != 4 || (strcmp(argv[1], "keygen") != 0 && strcmp(argv[1], "control") != 0)) fail("usage: ct keygen|control <measurements> <seed: 16 hex digits>");
    control = strcmp(argv[1], "control") == 0;
    n = strtoul(argv[2], &end, 10);
    if (*end != '\0' || n == 0) fail("bad measurement count");
    prng = strtoull(argv[3], &end, 16);
    if (*end != '\0' || strlen(argv[3]) != 16) fail("bad seed");
    times = malloc(n * sizeof *times);
    classes = malloc(n * sizeof *classes);
    if (times == NULL || classes == NULL) fail("out of memory");

    random_bytes(fixed, sizeof fixed);
    if (control) {
        random_bytes(message, sizeof message);
        if (lean_sphincs_keygen(fixed, public_key, NULL) != LEAN_SPHINCS_OK) fail("keygen failed");
        if (lean_sphincs_sign(fixed, message, NULL, signature) != LEAN_SPHINCS_OK) fail("sign failed");
        memcpy(broken, signature, sizeof broken);
        /* The counter of the top layer: the last layer starts 4 + 36 n + 18 n bytes before the end. */
        broken[LEAN_SPHINCS_SIGNATURE_BYTES - (4 + 54 * LEAN_SPHINCS_HASH_BYTES) + 3] ^= 1;
        if (lean_sphincs_verify(public_key, message, signature, sizeof signature) != 1) fail("the signature does not verify");
        if (lean_sphincs_verify(public_key, message, broken, sizeof broken) != 0) fail("the changed signature verifies");
    }
    for (i = 0; i < 3 && !control; i++) {
        if (lean_sphincs_keygen(fixed, public_key, NULL) != LEAN_SPHINCS_OK) fail("keygen failed");
    }
    for (i = 0; i < n; i++) {
        uint64_t t0, t1;
        classes[i] = (int)(next() & 1);
        if (control) {
            const uint8_t *candidate = classes[i] == 0 ? signature : broken;
            t0 = now_ns();
            (void)lean_sphincs_verify(public_key, message, candidate, LEAN_SPHINCS_SIGNATURE_BYTES);
            t1 = now_ns();
            times[i] = t1 - t0;
            continue;
        }
        if (classes[i] == 0) memcpy(seed, fixed, sizeof seed);
        else random_bytes(seed, sizeof seed);
        t0 = now_ns();
        if (lean_sphincs_keygen(seed, public_key, NULL) != LEAN_SPHINCS_OK) fail("keygen failed");
        t1 = now_ns();
        times[i] = t1 - t0;
    }

    printf("{\"fixed\":[");
    for (i = 0, first = 1; i < n; i++) {
        if (classes[i] != 0) continue;
        printf("%s%llu", first ? "" : ",", (unsigned long long)times[i]);
        first = 0;
    }
    printf("],\"random\":[");
    for (i = 0, first = 1; i < n; i++) {
        if (classes[i] == 0) continue;
        printf("%s%llu", first ? "" : ",", (unsigned long long)times[i]);
        first = 0;
    }
    printf("]}\n");
    free(times);
    free(classes);
    return 0;
}
