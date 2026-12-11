use super::RejourneyGzipBytes;
use flate2::{Compression, write::GzEncoder};
use std::{io::Write, ptr, slice};

pub struct AndroidFrameEncoder(GzEncoder<Vec<u8>>);

const EMPTY: RejourneyGzipBytes = RejourneyGzipBytes {
    data: ptr::null_mut(),
    len: 0,
};

#[unsafe(no_mangle)]
pub extern "C" fn rejourney_rust_frame_encoder_new() -> *mut AndroidFrameEncoder {
    Box::into_raw(Box::new(AndroidFrameEncoder(GzEncoder::new(
        Vec::new(),
        Compression::best(),
    ))))
}

/// # Safety
/// The caller must exclusively own `encoder`. A nonempty `data` must be
/// readable for `len` bytes until this call returns.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rejourney_rust_frame_encoder_push(
    encoder: *mut AndroidFrameEncoder,
    data: *const u8,
    len: usize,
    offset_ms: u64,
) -> bool {
    let Some(encoder) = (unsafe { encoder.as_mut() }) else {
        return false;
    };
    let Ok(frame_size) = u32::try_from(len) else {
        return false;
    };
    if len > isize::MAX as usize || (data.is_null() && len != 0) {
        return false;
    }
    let frame = if len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(data, len) }
    };

    let mut header = [0; 12];
    header[..8].copy_from_slice(&offset_ms.to_be_bytes());
    header[8..].copy_from_slice(&frame_size.to_be_bytes());
    encoder.0.write_all(&header).is_ok() && encoder.0.write_all(frame).is_ok()
}

/// # Safety
/// Consumes the exclusively owned encoder. Free successful output with
/// `rejourney_rust_gzip_free`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rejourney_rust_frame_encoder_finish(
    encoder: *mut AndroidFrameEncoder,
) -> RejourneyGzipBytes {
    if encoder.is_null() {
        return EMPTY;
    }
    let encoder = unsafe { Box::from_raw(encoder) };
    let Ok(encoded) = encoder.0.finish() else {
        return EMPTY;
    };
    let boxed = encoded.into_boxed_slice();
    RejourneyGzipBytes {
        len: boxed.len(),
        data: Box::into_raw(boxed).cast(),
    }
}

/// # Safety
/// Discards the exclusively owned encoder. A null pointer is ignored.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rejourney_rust_frame_encoder_free(encoder: *mut AndroidFrameEncoder) {
    if !encoder.is_null() {
        drop(unsafe { Box::from_raw(encoder) });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rejourney_rust_gzip_free;
    use flate2::read::GzDecoder;
    use std::io::Read;

    #[test]
    fn preserves_big_endian_frame_headers_and_payloads() {
        let encoder = rejourney_rust_frame_encoder_new();
        let jpeg = [0xff, 0xd8, 0xff, 9];
        let offset = 0x102030405060708_u64;
        assert!(unsafe {
            rejourney_rust_frame_encoder_push(encoder, jpeg.as_ptr(), jpeg.len(), offset)
        });
        assert!(unsafe { rejourney_rust_frame_encoder_push(encoder, ptr::null(), 0, 17) });
        let compressed = unsafe { rejourney_rust_frame_encoder_finish(encoder) };
        assert!(!compressed.data.is_null());
        let mut bytes = Vec::new();
        GzDecoder::new(unsafe { slice::from_raw_parts(compressed.data, compressed.len) })
            .read_to_end(&mut bytes)
            .unwrap();
        unsafe { rejourney_rust_gzip_free(compressed.data, compressed.len) };
        let expected = [
            offset.to_be_bytes().as_slice(),
            4_u32.to_be_bytes().as_slice(),
            &jpeg,
            17_u64.to_be_bytes().as_slice(),
            &[0; 4],
        ]
        .concat();
        assert_eq!(bytes, expected);
    }
}
