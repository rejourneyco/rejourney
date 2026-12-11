#include <jni.h>
#include <limits.h>
#include "RejourneyRustGzip.h"

JNIEXPORT jbyteArray JNICALL Java_com_rejourney_utility_NativeGzip_compress(JNIEnv *env, jclass type, jbyteArray input) {
    (void)type;
    if (!input) return NULL;
    jsize size = (*env)->GetArrayLength(env, input);
    jbyte *source = (*env)->GetByteArrayElements(env, input, NULL);
    if (!source) return NULL;
    RejourneyGzipBytes encoded = rejourney_rust_gzip((uint8_t *)source, (size_t)size);
    (*env)->ReleaseByteArrayElements(env, input, source, JNI_ABORT);
    if (!encoded.data) return NULL;
    jbyteArray output = NULL;
    if (encoded.len <= INT_MAX) {
        output = (*env)->NewByteArray(env, (jsize)encoded.len);
        if (output) (*env)->SetByteArrayRegion(env, output, 0, (jsize)encoded.len, (const jbyte *)encoded.data);
    }
    rejourney_rust_gzip_free(encoded.data, encoded.len);
    return output;
}
