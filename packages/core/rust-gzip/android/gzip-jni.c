#include <jni.h>
#include <limits.h>
#include "RejourneyRustGzip.h"

static jbyteArray copy_gzip_result(JNIEnv *env, RejourneyGzipBytes encoded) {
    if (!encoded.data) return NULL;
    jbyteArray output = NULL;
    if (encoded.len <= INT_MAX) {
        output = (*env)->NewByteArray(env, (jsize)encoded.len);
        if (output) (*env)->SetByteArrayRegion(env, output, 0, (jsize)encoded.len, (const jbyte *)encoded.data);
    }
    rejourney_rust_gzip_free(encoded.data, encoded.len);
    return output;
}

JNIEXPORT jbyteArray JNICALL Java_com_rejourney_utility_NativeGzip_compress(JNIEnv *env, jclass type, jbyteArray input) {
    (void)type;
    if (!input) return NULL;
    jsize size = (*env)->GetArrayLength(env, input);
    jbyte *source = (*env)->GetByteArrayElements(env, input, NULL);
    if (!source) return NULL;
    RejourneyGzipBytes encoded = rejourney_rust_gzip((uint8_t *)source, (size_t)size);
    (*env)->ReleaseByteArrayElements(env, input, source, JNI_ABORT);
    return copy_gzip_result(env, encoded);
}

JNIEXPORT jbyteArray JNICALL Java_com_rejourney_utility_NativeGzip_compressFrames(
    JNIEnv *env, jclass type, jobjectArray frames, jlongArray offsets
) {
    (void)type;
    if (!frames || !offsets) return NULL;
    jsize count = (*env)->GetArrayLength(env, frames);
    if (count != (*env)->GetArrayLength(env, offsets) || count == 0) return NULL;
    jlong *timestamps = (*env)->GetLongArrayElements(env, offsets, NULL);
    if (!timestamps) return NULL;

    FrameEncoder *encoder = rejourney_rust_frame_encoder_new();
    bool complete = true;
    for (jsize index = 0; index < count; index++) {
        jbyteArray frame = (jbyteArray)(*env)->GetObjectArrayElement(env, frames, index);
        if (!frame) {
            complete = false;
            break;
        }
        jsize size = (*env)->GetArrayLength(env, frame);
        jbyte *bytes = size ? (*env)->GetByteArrayElements(env, frame, NULL) : NULL;
        complete = (!size || bytes) && rejourney_rust_frame_encoder_push(
            encoder, (const uint8_t *)bytes, (size_t)size, (uint64_t)timestamps[index]
        );
        if (bytes) (*env)->ReleaseByteArrayElements(env, frame, bytes, JNI_ABORT);
        (*env)->DeleteLocalRef(env, frame);
        if (!complete) break;
    }
    (*env)->ReleaseLongArrayElements(env, offsets, timestamps, JNI_ABORT);

    if (!complete) {
        rejourney_rust_frame_encoder_free(encoder);
        return NULL;
    }
    return copy_gzip_result(env, rejourney_rust_frame_encoder_finish(encoder));
}

JNIEXPORT jbyteArray JNICALL Java_com_rejourney_utility_NativeGzip_compressTelemetry(
    JNIEnv *env, jclass type, jobjectArray events, jbyteArray device_info
) {
    (void)type;
    if (!events || !device_info) return NULL;
    TelemetryEncoder *encoder = rejourney_rust_telemetry_encoder_new();
    if (!encoder) return NULL;

    jsize count = (*env)->GetArrayLength(env, events);
    for (jsize index = 0; index < count; index++) {
        jbyteArray event = (jbyteArray)(*env)->GetObjectArrayElement(env, events, index);
        if (!event) {
            rejourney_rust_telemetry_encoder_free(encoder);
            return NULL;
        }
        jsize size = (*env)->GetArrayLength(env, event);
        jbyte *bytes = (*env)->GetByteArrayElements(env, event, NULL);
        bool accepted = bytes && rejourney_rust_telemetry_encoder_push(
            encoder, (const uint8_t *)bytes, (size_t)size
        );
        if (bytes) (*env)->ReleaseByteArrayElements(env, event, bytes, JNI_ABORT);
        (*env)->DeleteLocalRef(env, event);
        if (!accepted) {
            rejourney_rust_telemetry_encoder_free(encoder);
            return NULL;
        }
    }

    jsize info_size = (*env)->GetArrayLength(env, device_info);
    jbyte *info = (*env)->GetByteArrayElements(env, device_info, NULL);
    if (!info) {
        rejourney_rust_telemetry_encoder_free(encoder);
        return NULL;
    }
    RejourneyGzipBytes encoded = rejourney_rust_telemetry_encoder_finish(
        encoder, (const uint8_t *)info, (size_t)info_size
    );
    (*env)->ReleaseByteArrayElements(env, device_info, info, JNI_ABORT);
    return copy_gzip_result(env, encoded);
}
