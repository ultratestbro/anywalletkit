/*
 * JNI over cpp/lean_sphincs.c for tech.anywallet.pqhash.LeanSphincsNative.
 *
 * The secret seed is copied out of the Java array into a buffer on this stack
 * (GetByteArrayRegion: one copy, at a known place) and that buffer is wiped before every return.
 * Each function returns the status of the C core; results go into arrays the caller allocated.
 */
#include <jni.h>
#include <stdint.h>

#include "lean_sphincs.h"

/* The VM could not pin or copy an array. */
#define PQ_JNI_ERR_MEMORY (-100)

static int has_length(JNIEnv *env, jbyteArray array, jsize length)
{
    return array != NULL && (*env)->GetArrayLength(env, array) == length;
}

JNIEXPORT jstring JNICALL Java_tech_anywallet_pqhash_LeanSphincsNative_version(JNIEnv *env, jclass type)
{
    (void)type;
    return (*env)->NewStringUTF(env, lean_sphincs_version());
}

/* out: the public key (36 bytes) followed by the kept top tree (36,846 bytes). */
JNIEXPORT jint JNICALL Java_tech_anywallet_pqhash_LeanSphincsNative_keygen(JNIEnv *env, jclass type, jbyteArray secretSeed, jbyteArray out)
{
    uint8_t seed[LEAN_SPHINCS_SEED_BYTES];
    uint8_t result[LEAN_SPHINCS_PUBLIC_KEY_BYTES + LEAN_SPHINCS_TOP_TREE_BYTES];
    int status;

    (void)type;
    if (!has_length(env, secretSeed, LEAN_SPHINCS_SEED_BYTES) || !has_length(env, out, (jsize)sizeof result)) return LEAN_SPHINCS_ERR_ARGUMENT;
    (*env)->GetByteArrayRegion(env, secretSeed, 0, LEAN_SPHINCS_SEED_BYTES, (jbyte *)seed);
    status = lean_sphincs_keygen(seed, result, result + LEAN_SPHINCS_PUBLIC_KEY_BYTES);
    lean_sphincs_wipe(seed, sizeof seed);
    if (status == LEAN_SPHINCS_OK) (*env)->SetByteArrayRegion(env, out, 0, (jsize)sizeof result, (const jbyte *)result);
    return status;
}

/* topTree: NULL to rebuild it, or the 36,846 bytes keygen gave for this seed. out: 5,646 bytes. */
JNIEXPORT jint JNICALL Java_tech_anywallet_pqhash_LeanSphincsNative_sign(JNIEnv *env, jclass type, jbyteArray secretSeed, jbyteArray message, jbyteArray topTree,
                                                                         jboolean checked, jbyteArray out)
{
    uint8_t seed[LEAN_SPHINCS_SEED_BYTES];
    uint8_t digest[LEAN_SPHINCS_MESSAGE_BYTES];
    uint8_t signature[LEAN_SPHINCS_SIGNATURE_BYTES];
    jbyte *top = NULL;
    int status;

    (void)type;
    if (!has_length(env, secretSeed, LEAN_SPHINCS_SEED_BYTES) || !has_length(env, message, LEAN_SPHINCS_MESSAGE_BYTES) ||
        !has_length(env, out, LEAN_SPHINCS_SIGNATURE_BYTES) || (topTree != NULL && !has_length(env, topTree, LEAN_SPHINCS_TOP_TREE_BYTES))) {
        return LEAN_SPHINCS_ERR_ARGUMENT;
    }
    if (topTree != NULL) {
        /* Public values: the VM may hand out its own copy. */
        top = (*env)->GetByteArrayElements(env, topTree, NULL);
        if (top == NULL) return PQ_JNI_ERR_MEMORY;
    }
    (*env)->GetByteArrayRegion(env, secretSeed, 0, LEAN_SPHINCS_SEED_BYTES, (jbyte *)seed);
    (*env)->GetByteArrayRegion(env, message, 0, LEAN_SPHINCS_MESSAGE_BYTES, (jbyte *)digest);
    status = checked ? lean_sphincs_sign_checked(seed, digest, (const uint8_t *)top, signature) : lean_sphincs_sign(seed, digest, (const uint8_t *)top, signature);
    lean_sphincs_wipe(seed, sizeof seed);
    if (top != NULL) (*env)->ReleaseByteArrayElements(env, topTree, top, JNI_ABORT);
    if (status == LEAN_SPHINCS_OK) (*env)->SetByteArrayRegion(env, out, 0, LEAN_SPHINCS_SIGNATURE_BYTES, (const jbyte *)signature);
    return status;
}
