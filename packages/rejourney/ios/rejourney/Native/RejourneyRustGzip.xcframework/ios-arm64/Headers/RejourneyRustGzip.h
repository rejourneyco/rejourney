#ifndef REJOURNEY_RUST_GZIP_H
#define REJOURNEY_RUST_GZIP_H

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

#ifdef __cplusplus
}
#endif

#endif
