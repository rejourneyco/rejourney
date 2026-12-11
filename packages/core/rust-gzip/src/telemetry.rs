use super::RejourneyGzipBytes;
use flate2::{Compression, write::GzEncoder};
use std::{io::Write, slice};

pub struct TelemetryEncoder {
    gzip: GzEncoder<Vec<u8>>,
    has_event: bool,
}

#[unsafe(no_mangle)]
pub extern "C" fn rejourney_rust_telemetry_encoder_new() -> *mut TelemetryEncoder {
    let mut gzip = GzEncoder::new(Vec::new(), Compression::best());
    if gzip.write_all(b"{\"events\":[").is_err() {
        return std::ptr::null_mut();
    }
    Box::into_raw(Box::new(TelemetryEncoder {
        gzip,
        has_event: false,
    }))
}

// Ring entries and device info come directly from the platform JSON encoders.
// Reject missing objects and trim the newline the event ring stores at the end.
unsafe fn serialized_object<'a>(data: *const u8, len: usize) -> Option<&'a [u8]> {
    if data.is_null() || !(2..=isize::MAX as usize).contains(&len) {
        return None;
    }
    let bytes = unsafe { slice::from_raw_parts(data, len) }.trim_ascii();
    (bytes.first() == Some(&b'{') && bytes.last() == Some(&b'}')).then_some(bytes)
}

/// # Safety
/// The caller must exclusively own the encoder and supply a valid JSON object
/// readable for the duration of this call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rejourney_rust_telemetry_encoder_push(
    encoder: *mut TelemetryEncoder,
    data: *const u8,
    len: usize,
) -> bool {
    let Some(encoder) = (unsafe { encoder.as_mut() }) else {
        return false;
    };
    let Some(event) = (unsafe { serialized_object(data, len) }) else {
        return false;
    };
    if encoder.has_event && encoder.gzip.write_all(b",").is_err() {
        return false;
    }
    encoder.has_event = true;
    encoder.gzip.write_all(event).is_ok()
}

/// # Safety
/// Consumes the exclusively owned encoder. Device info must be a valid JSON
/// object readable for the duration of this call. Free successful output with
/// rejourney_rust_gzip_free.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rejourney_rust_telemetry_encoder_finish(
    encoder: *mut TelemetryEncoder,
    device_info: *const u8,
    len: usize,
) -> RejourneyGzipBytes {
    if encoder.is_null() {
        return RejourneyGzipBytes::EMPTY;
    }
    let mut encoder = unsafe { Box::from_raw(encoder) };
    let Some(device_info) = (unsafe { serialized_object(device_info, len) }) else {
        return RejourneyGzipBytes::EMPTY;
    };
    let output = encoder
        .gzip
        .write_all(b"],\"deviceInfo\":")
        .and_then(|_| encoder.gzip.write_all(device_info))
        .and_then(|_| encoder.gzip.write_all(b"}"))
        .and_then(|_| encoder.gzip.finish());
    output.map_or(RejourneyGzipBytes::EMPTY, RejourneyGzipBytes::from_vec)
}

/// # Safety
/// Discards the exclusively owned encoder. A null pointer is ignored.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rejourney_rust_telemetry_encoder_free(encoder: *mut TelemetryEncoder) {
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
    fn streams_json_objects_in_order_with_device_info() {
        let encoder = rejourney_rust_telemetry_encoder_new();
        let events = [
            b"{\"type\":\"tap\",\"label\":\"first\"}\n".as_slice(),
            b"{\"type\":\"log\"}\r\n",
        ];
        for event in events {
            assert!(unsafe {
                rejourney_rust_telemetry_encoder_push(encoder, event.as_ptr(), event.len())
            });
        }
        let info = br#"{"platform":"android","screenWidth":390}"#;
        let gzip =
            unsafe { rejourney_rust_telemetry_encoder_finish(encoder, info.as_ptr(), info.len()) };
        assert!(!gzip.data.is_null());
        let mut decoded = Vec::new();
        GzDecoder::new(unsafe { slice::from_raw_parts(gzip.data, gzip.len) })
            .read_to_end(&mut decoded)
            .unwrap();
        unsafe { rejourney_rust_gzip_free(gzip.data, gzip.len) };
        assert_eq!(decoded, br#"{"events":[{"type":"tap","label":"first"},{"type":"log"}],"deviceInfo":{"platform":"android","screenWidth":390}}"#);
    }

    #[test]
    fn rejects_non_object_payloads_and_releases_the_encoder() {
        let encoder = rejourney_rust_telemetry_encoder_new();
        let invalid = b"null\n";
        assert!(!unsafe {
            rejourney_rust_telemetry_encoder_push(encoder, invalid.as_ptr(), invalid.len())
        });
        unsafe { rejourney_rust_telemetry_encoder_free(encoder) };

        let encoder = rejourney_rust_telemetry_encoder_new();
        let result = unsafe {
            rejourney_rust_telemetry_encoder_finish(encoder, invalid.as_ptr(), invalid.len())
        };
        assert!(result.data.is_null());
        assert_eq!(result.len, 0);
    }
}
