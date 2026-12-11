use super::{
    MAX_ARCHIVE_ENTRIES, TAR_BLOCK_BYTES, ThumbnailRank, discard_jpeg_bytes, parse_tar_size,
};
use std::io::{self, BufRead};

const DAY_MS: f64 = 86_400_000.0;
const EPOCH_MS_FLOOR: f64 = 1_000_000_000_000.0;

fn numeric_part(value: &str) -> Option<f64> {
    let number = value.parse::<u64>().ok()?;
    (value.bytes().all(|byte| byte.is_ascii_digit()) && number < (1 << 53)).then_some(number as f64)
}

fn frame_timestamp(name: &str, session_start: f64) -> Option<f64> {
    let base = name.rsplit('/').next()?;
    let stem = base
        .strip_suffix(".jpeg")
        .or_else(|| base.strip_suffix(".jpg"))?;
    let mut fields = stem.split('_');
    let first = fields.next()?;
    let Some(sequence) = fields.next() else {
        return if first.len() >= 13 {
            numeric_part(first)
        } else {
            None
        };
    };
    let epoch = numeric_part(first)?;
    if sequence.is_empty() || !sequence.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let frame = numeric_part(fields.next()?)?;
    if fields.next().is_some() {
        return None;
    }
    let normalized_start = (session_start > EPOCH_MS_FLOOR).then(|| session_start.floor());
    if epoch > EPOCH_MS_FLOOR && frame < epoch {
        return Some(normalized_start.unwrap_or(epoch) + frame);
    }
    if let Some(start) = normalized_start {
        let offset = frame - epoch;
        if epoch > EPOCH_MS_FLOOR
            && frame > EPOCH_MS_FLOOR
            && start != epoch
            && (0.0..DAY_MS).contains(&offset)
        {
            return Some(start + offset);
        }
    }
    Some(frame)
}

pub(super) fn select(
    mut reader: impl BufRead,
    limit: u32,
    session_start: f64,
    target: Option<f64>,
) -> Option<Vec<u8>> {
    let mut jpeg = Vec::new();
    let mut rank = ThumbnailRank::new(target);
    let mut decoded = 0_usize;
    let limit = limit as usize;
    let mut entries = 0;
    while !reader.fill_buf().ok()?.is_empty() {
        let mut header = [0; TAR_BLOCK_BYTES];
        reader.read_exact(&mut header).ok()?;
        decoded = decoded.checked_add(header.len())?;
        if decoded > limit {
            return None;
        }
        if header.iter().all(|&byte| byte == 0) {
            // Reading the remainder validates gzip trailers even if the TAR
            // end marker arrives before the compressed stream ends.
            let tail = io::copy(&mut reader, &mut io::sink()).ok()? as usize;
            if decoded.checked_add(tail)? > limit {
                return None;
            }
            break;
        }
        if entries == MAX_ARCHIVE_ENTRIES {
            return None;
        }
        entries += 1;
        let size = parse_tar_size(&header[124..136]);
        let padded = size
            .div_ceil(TAR_BLOCK_BYTES)
            .checked_mul(TAR_BLOCK_BYTES)?;
        decoded = decoded.checked_add(padded)?;
        if decoded > limit {
            return None;
        }
        if size > 0 && matches!(header[156], 0 | b'0') {
            let name_end = header[..100].iter().position(|&byte| byte == 0);
            let name_end = name_end.filter(|end| *end != 0).unwrap_or(100);
            let name = std::str::from_utf8(&header[..name_end]).ok()?;
            if !name.is_ascii() {
                return None;
            }
            let name = name.trim_matches(|ch| matches!(ch, '\t'..='\r' | ' '));
            if name.ends_with(".jpeg") || name.ends_with(".jpg") {
                // The full parser handles older names outside the SDK's
                // canonical relative, absolute and bare epoch formats.
                let timestamp = frame_timestamp(name, session_start)?;
                if rank.accept(timestamp) {
                    jpeg.resize(size, 0);
                    reader.read_exact(&mut jpeg).ok()?;
                    discard_jpeg_bytes(&mut reader, padded - size)?;
                    continue;
                }
            }
        }
        discard_jpeg_bytes(&mut reader, padded)?;
    }
    (!jpeg.is_empty()).then_some(jpeg)
}

#[cfg(test)]
mod tests {
    use super::super::{gzip_tar, inflate_gzip, select_screenshot_thumbnail};

    #[test]
    fn selects_legacy_frames_and_checks_the_complete_gzip_stream() {
        let session_start = 1_790_000_000_000.0;
        let archive = gzip_tar([
            ("1900000000000_1_1900000000300.jpeg", b"later".as_slice()),
            ("dir/1900000000000_1_100.jpg", b"first".as_slice()),
            ("1900000000000_1_100.jpeg", b"duplicate".as_slice()),
            ("notes.txt", b"not a frame".as_slice()),
        ])
        .unwrap();
        let limit = inflate_gzip(&archive, 14_000).unwrap().len() as u32;
        for (target, expected) in [
            (None, b"first".as_slice()),
            (Some(session_start + 200.0), b"first".as_slice()),
            (Some(session_start + 280.0), b"later".as_slice()),
        ] {
            let selected = select_screenshot_thumbnail(&archive, limit, session_start, target);
            assert_eq!(selected.as_deref(), Some(expected));
        }
        assert!(select_screenshot_thumbnail(&archive, limit - 1, session_start, None).is_none());
        let mut corrupt = archive;
        let checksum = corrupt.len() - 8;
        corrupt[checksum] ^= 0x80;
        assert!(select_screenshot_thumbnail(&corrupt, limit, session_start, None).is_none());
    }
}
