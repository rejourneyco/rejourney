use std::{io::Write, ptr, slice};

use flate2::{Compression, write::GzEncoder};

#[repr(C)]
pub struct RejourneyGzipBytes {
    pub data: *mut u8,
    pub len: usize,
}

impl RejourneyGzipBytes {
    const EMPTY: Self = Self {
        data: ptr::null_mut(),
        len: 0,
    };

    fn from_vec(encoded: Vec<u8>) -> Self {
        let boxed = encoded.into_boxed_slice();
        Self {
            len: boxed.len(),
            data: Box::into_raw(boxed).cast(),
        }
    }
}

fn encode(input: &[u8]) -> std::io::Result<Vec<u8>> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::best());
    encoder.write_all(input)?;
    encoder.finish()
}

/// # Safety
/// `data` must be readable for `len` bytes until this call returns. A null
/// pointer is allowed for an empty input. Release a successful result exactly
/// once with `rejourney_rust_gzip_free` using the returned pointer and length.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rejourney_rust_gzip(data: *const u8, len: usize) -> RejourneyGzipBytes {
    if len > isize::MAX as usize || (data.is_null() && len != 0) {
        return RejourneyGzipBytes::EMPTY;
    }
    let input = if len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(data, len) }
    };
    let Ok(encoded) = encode(input) else {
        return RejourneyGzipBytes::EMPTY;
    };
    RejourneyGzipBytes::from_vec(encoded)
}

/// # Safety
/// `data` and `len` must be returned together by `rejourney_rust_gzip`,
/// and the buffer must not have been freed. A null pointer is ignored.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rejourney_rust_gzip_free(data: *mut u8, len: usize) {
    if !data.is_null() {
        unsafe { drop(Box::from_raw(ptr::slice_from_raw_parts_mut(data, len))) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::read::GzDecoder;
    use std::io::Read;

    #[test]
    fn gzip_round_trip_owns_the_buffer_until_the_caller_releases_it() {
        for input in [
            vec![],
            br#"{"kind":"hierarchy","payload":[42,15,7]}"#.repeat(2000),
            (0..=255).collect(),
        ] {
            let compressed = unsafe { rejourney_rust_gzip(input.as_ptr(), input.len()) };
            assert!(!compressed.data.is_null());
            let bytes = unsafe { slice::from_raw_parts(compressed.data, compressed.len) };
            assert_eq!(&bytes[..2], &[0x1f, 0x8b]);
            let mut decoded = Vec::new();
            GzDecoder::new(bytes).read_to_end(&mut decoded).unwrap();
            assert_eq!(decoded, input);
            unsafe { rejourney_rust_gzip_free(compressed.data, compressed.len) };
        }
    }

    #[test]
    fn accepts_a_null_empty_input_and_rejects_a_null_nonempty_input() {
        let empty = unsafe { rejourney_rust_gzip(ptr::null(), 0) };
        assert!(!empty.data.is_null());
        unsafe { rejourney_rust_gzip_free(empty.data, empty.len) };
        let invalid = unsafe { rejourney_rust_gzip(ptr::null(), 1) };
        assert!(invalid.data.is_null());
        assert_eq!(invalid.len, 0);
        unsafe { rejourney_rust_gzip_free(invalid.data, invalid.len) };
    }
}

mod frames;
mod telemetry;
