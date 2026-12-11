#ifndef REJOURNEY_ANDROID_GZIP_FRAMES_H
#define REJOURNEY_ANDROID_GZIP_FRAMES_H

#include <stdbool.h>
#include "RejourneyRustGzip.h"

typedef struct AndroidFrameEncoder AndroidFrameEncoder;

AndroidFrameEncoder *rejourney_rust_frame_encoder_new(void);
bool rejourney_rust_frame_encoder_push(AndroidFrameEncoder *encoder, const uint8_t *data, size_t len, uint64_t offset_ms);
// Both operations consume the encoder. Use free to abandon an incomplete archive.
RejourneyGzipBytes rejourney_rust_frame_encoder_finish(AndroidFrameEncoder *encoder);
void rejourney_rust_frame_encoder_free(AndroidFrameEncoder *encoder);

#endif
