#ifndef REJOURNEY_RUST_GZIP_H
#define REJOURNEY_RUST_GZIP_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    uint8_t *data;
    size_t len;
} RejourneyGzipBytes;

// The caller owns a successful result and must release it exactly once.
// A null data pointer in the result indicates compression failed.
RejourneyGzipBytes rejourney_rust_gzip(const uint8_t *data, size_t len);
void rejourney_rust_gzip_free(uint8_t *data, size_t len);

typedef struct FrameEncoder FrameEncoder;

// Push each frame in order. The encoder does not retain the input.
FrameEncoder *rejourney_rust_frame_encoder_new(void);
bool rejourney_rust_frame_encoder_push(FrameEncoder *encoder, const uint8_t *data, size_t len, uint64_t offset_ms);
// Both operations consume the encoder. Release a successful result with rejourney_rust_gzip_free.
RejourneyGzipBytes rejourney_rust_frame_encoder_finish(FrameEncoder *encoder);
void rejourney_rust_frame_encoder_free(FrameEncoder *encoder);

typedef struct TelemetryEncoder TelemetryEncoder;

// Events and deviceInfo must be JSON objects serialized by the caller.
// The encoder does not retain the input buffers.
TelemetryEncoder *rejourney_rust_telemetry_encoder_new(void);
bool rejourney_rust_telemetry_encoder_push(TelemetryEncoder *encoder, const uint8_t *data, size_t len);
// Both operations consume the encoder. Release a successful result with rejourney_rust_gzip_free.
RejourneyGzipBytes rejourney_rust_telemetry_encoder_finish(TelemetryEncoder *encoder, const uint8_t *device_info, size_t len);
void rejourney_rust_telemetry_encoder_free(TelemetryEncoder *encoder);

#ifdef __cplusplus
}
#endif

#endif
