use flate2::{
    Compression,
    bufread::{GzDecoder, MultiGzDecoder},
    write::GzEncoder,
};
use std::io::{self, BufRead, BufReader, Read, Write};

mod tar_thumbnail;

const MAX_JPEG_BYTES: usize = 10 * 1024 * 1024;
const FRAME_HEADER_BYTES: usize = 12;
const TAR_BLOCK_BYTES: usize = 512;
const MAX_ARCHIVE_ENTRIES: usize = 32_768;

pub(crate) struct Entry {
    pub name: Option<String>,
    pub timestamp_offset: Option<f64>,
    pub start: u32,
    pub end: u32,
}

pub(crate) struct Archive {
    pub inflated: Option<Vec<u8>>,
    pub binary: bool,
    pub entries: Vec<Entry>,
}

pub(crate) fn gzip_chunks<'a>(
    chunks: impl IntoIterator<Item = &'a [u8]>,
    compression: Compression,
) -> io::Result<Vec<u8>> {
    let mut encoder = GzEncoder::new(Vec::new(), compression);
    for chunk in chunks {
        encoder.write_all(chunk)?;
    }
    encoder.finish()
}

pub(crate) fn gzip_tar<'a>(
    files: impl IntoIterator<Item = (&'a str, &'a [u8])>,
) -> io::Result<Vec<u8>> {
    let mut gzip = GzEncoder::new(Vec::new(), Compression::best());
    let zero = [0_u8; 2 * TAR_BLOCK_BYTES];
    for (name, bytes) in files {
        if name.len() > 100 || name.contains('\0') {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Unsupported TAR entry name",
            ));
        }

        let mut header = [0_u8; TAR_BLOCK_BYTES];
        header[..name.len()].copy_from_slice(name.as_bytes());
        header[100..108].copy_from_slice(b"0000644\0");
        header[108..116].copy_from_slice(b"0000000\0");
        header[116..124].copy_from_slice(b"0000000\0");
        let octal_size = format!("{:011o}", bytes.len());
        if octal_size.len() != 11 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Unsupported TAR entry size",
            ));
        }
        header[124..135].copy_from_slice(octal_size.as_bytes());
        header[136..148].copy_from_slice(b"00000000000\0");
        header[148..156].fill(b' ');
        header[156] = b'0';
        let checksum: u32 = header.iter().map(|byte| u32::from(*byte)).sum();
        header[148..156].copy_from_slice(format!("{checksum:06o}\0 ").as_bytes());

        gzip.write_all(&header)?;
        gzip.write_all(bytes)?;
        let padding = (TAR_BLOCK_BYTES - bytes.len() % TAR_BLOCK_BYTES) % TAR_BLOCK_BYTES;
        gzip.write_all(&zero[..padding])?;
    }
    gzip.write_all(&zero)?;
    gzip.finish()
}

pub(crate) fn inflate_gzip(mut input: &[u8], limit: u32) -> io::Result<Vec<u8>> {
    // The last gzip member advertises its decoded size modulo 2^32. Treat it
    // only as a bounded reservation hint and still validate the actual length.
    let advertised_size = input
        .last_chunk()
        .map_or(0, |size| u32::from_le_bytes(*size) as usize);
    let reserve_limit = input.len().saturating_mul(8).min(2 * 1024 * 1024);
    let capacity = input.len().max(advertised_size.min(reserve_limit));
    let mut output = Vec::with_capacity(capacity.min(limit as usize));
    let limit = u64::from(limit);
    loop {
        let mut decoder = GzDecoder::new(input);
        // Read one extra byte to distinguish an exact-size file from overflow.
        let room = limit + 1 - output.len() as u64;
        decoder.by_ref().take(room).read_to_end(&mut output)?;
        if output.len() as u64 > limit {
            return Err(io::Error::other(
                "Compressed data exceeds native output budget",
            ));
        }
        input = decoder.into_inner();
        // Node's gunzip accepts zero padding after the final gzip member.
        if input.is_empty() || input[0] == 0 {
            return Ok(output);
        }
    }
}

fn looks_binary(bytes: &[u8]) -> bool {
    bytes.len() >= 16
        && bytes[12..].starts_with(&[0xff, 0xd8, 0xff])
        && (1..bytes.len())
            .contains(&(u32::from_be_bytes(bytes[8..12].try_into().unwrap()) as usize))
}

fn binary_frame_metadata(header: &[u8; FRAME_HEADER_BYTES]) -> (f64, usize) {
    let timestamp = u64::from_be_bytes(*header.first_chunk().unwrap()) as f64;
    let size = u32::from_be_bytes(*header.last_chunk().unwrap()) as usize;
    (timestamp, size)
}

pub(super) struct BinarySummary {
    pub count: u32,
    pub first_offset: f64,
    pub last_offset: f64,
    pub decoded_bytes: u32,
}

fn scan_binary_frames<R: BufRead>(
    mut reader: R,
    limit: u32,
    mut read_frame: impl FnMut(&mut R, f64, &[u8; 3], usize) -> Option<()>,
) -> Option<BinarySummary> {
    let mut summary = BinarySummary {
        count: 0,
        first_offset: f64::INFINITY,
        last_offset: f64::NEG_INFINITY,
        decoded_bytes: 0,
    };
    while !reader.fill_buf().ok()?.is_empty() {
        if summary.count as usize == MAX_ARCHIVE_ENTRIES {
            return None;
        }
        let mut header = [0; FRAME_HEADER_BYTES];
        reader.read_exact(&mut header).ok()?;
        let (timestamp, size) = binary_frame_metadata(&header);
        // Allow the full parser to handle legacy, ambiguous and truncated files.
        if !(4..=MAX_JPEG_BYTES).contains(&size) {
            return None;
        }
        let decoded_bytes = summary
            .decoded_bytes
            .checked_add((FRAME_HEADER_BYTES + size) as u32)?;
        if decoded_bytes > limit {
            return None;
        }
        let mut magic = [0; 3];
        reader.read_exact(&mut magic).ok()?;
        if magic != [0xff, 0xd8, 0xff] {
            return None;
        }
        read_frame(&mut reader, timestamp, &magic, size - magic.len())?;
        summary.count += 1;
        summary.first_offset = summary.first_offset.min(timestamp);
        summary.last_offset = summary.last_offset.max(timestamp);
        summary.decoded_bytes = decoded_bytes;
    }
    (summary.count != 0).then_some(summary)
}

fn discard_jpeg_bytes(mut reader: impl BufRead, mut remaining: usize) -> Option<()> {
    while remaining > 0 {
        let consumed = reader.fill_buf().ok()?.len().min(remaining);
        if consumed == 0 {
            return None;
        }
        reader.consume(consumed);
        remaining -= consumed;
    }
    Some(())
}

fn screenshot_reader(input: &[u8], limit: u32) -> impl BufRead + '_ {
    let decoder = MultiGzDecoder::new(input).take(u64::from(limit) + 1);
    BufReader::with_capacity(64 * 1024, decoder)
}

/// Verify the current binary format with a fixed-size buffer. No JPEG bytes
/// are retained past the next block, and reading to EOF validates gzip CRCs.
pub(super) fn summarize_binary(input: &[u8], limit: u32) -> Option<BinarySummary> {
    if input.starts_with(&[0x1f, 0x8b]) {
        scan_binary_frames(
            screenshot_reader(input, limit),
            limit,
            |reader, _, _, len| discard_jpeg_bytes(reader, len),
        )
    } else {
        scan_binary_frames(input, limit, |reader, _, _, len| {
            discard_jpeg_bytes(reader, len)
        })
    }
}

struct ThumbnailRank {
    target: Option<f64>,
    timestamp: f64,
    distance: f64,
}

impl ThumbnailRank {
    fn new(target: Option<f64>) -> Self {
        Self {
            target,
            timestamp: f64::INFINITY,
            distance: f64::INFINITY,
        }
    }

    fn accept(&mut self, timestamp: f64) -> bool {
        let distance = self
            .target
            .map_or(timestamp, |target| (timestamp - target).abs());
        // The full parser orders frames chronologically and keeps the first exact tie.
        if distance < self.distance || (distance == self.distance && timestamp < self.timestamp) {
            self.timestamp = timestamp;
            self.distance = distance;
            true
        } else {
            false
        }
    }
}

fn select_binary_frame(
    reader: impl BufRead,
    limit: u32,
    session_start: f64,
    target: Option<f64>,
) -> Option<Vec<u8>> {
    let mut jpeg = Vec::new();
    let mut rank = ThumbnailRank::new(target);
    scan_binary_frames(reader, limit, |reader, offset, magic, len| {
        if rank.accept(session_start + offset) {
            jpeg.resize(magic.len() + len, 0);
            jpeg[..magic.len()].copy_from_slice(magic);
            reader.read_exact(&mut jpeg[magic.len()..]).ok()
        } else {
            discard_jpeg_bytes(reader, len)
        }
    })?;
    Some(jpeg)
}

/// Keep the selected JPEG while validating the entire gzip stream.
pub(super) fn select_binary_thumbnail(
    input: &[u8],
    limit: u32,
    session_start: f64,
    target: Option<f64>,
) -> Option<Vec<u8>> {
    select_binary_frame(
        screenshot_reader(input, limit),
        limit,
        session_start,
        target,
    )
}

pub(super) fn select_screenshot_thumbnail(
    input: &[u8],
    limit: u32,
    session_start: f64,
    target: Option<f64>,
) -> Option<Vec<u8>> {
    let mut reader = screenshot_reader(input, limit);
    let prefix = reader.fill_buf().ok()?;
    if prefix.get(12..15) == Some(&[0xff, 0xd8, 0xff]) {
        select_binary_frame(reader, limit, session_start, target)
    } else {
        tar_thumbnail::select(reader, limit, session_start, target)
    }
}

fn binary_entries(bytes: &[u8]) -> io::Result<Vec<Entry>> {
    let mut entries = Vec::new();
    let mut offset = 0;
    while let Some(header) = bytes.get(offset..).and_then(|rest| rest.first_chunk()) {
        let start = offset + FRAME_HEADER_BYTES;
        let (timestamp, size) = binary_frame_metadata(header);
        if size == 0 || size > MAX_JPEG_BYTES {
            break;
        }
        let end = start + size;
        if !bytes
            .get(start..end)
            .is_some_and(|data| data.starts_with(&[0xff, 0xd8]))
        {
            break;
        }
        if entries.len() == MAX_ARCHIVE_ENTRIES {
            return Err(io::Error::other(
                "Screenshot archive contains too many frames",
            ));
        }
        entries.push(Entry {
            name: None,
            timestamp_offset: Some(timestamp),
            start: start as u32,
            end: end as u32,
        });
        offset = end;
    }
    Ok(entries)
}

fn parse_tar_size(field: &[u8]) -> usize {
    let field = String::from_utf8_lossy(field);
    let field = field.trim_start_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}');
    let field = field.strip_prefix('+').unwrap_or(field);
    field
        .bytes()
        .take_while(|byte| matches!(byte, b'0'..=b'7'))
        .fold(0_usize, |size, digit| size * 8 + (digit - b'0') as usize)
}

fn tar_entries(bytes: &[u8]) -> io::Result<Vec<Entry>> {
    let mut entries = Vec::new();
    let mut offset = 0;
    while offset + TAR_BLOCK_BYTES < bytes.len() {
        let header = &bytes[offset..offset + TAR_BLOCK_BYTES];
        if header.iter().all(|byte| *byte == 0) {
            break;
        }
        let start = offset + TAR_BLOCK_BYTES;
        let size = parse_tar_size(&header[124..136]);
        if size > 0 && matches!(header[156], 0 | b'0') {
            if entries.len() == MAX_ARCHIVE_ENTRIES {
                return Err(io::Error::other(
                    "Screenshot archive contains too many files",
                ));
            }
            let name_end = header[..100].iter().position(|byte| *byte == 0);
            let name_end = name_end.filter(|end| *end != 0).unwrap_or(100);
            entries.push(Entry {
                name: Some(
                    String::from_utf8_lossy(&header[..name_end])
                        .trim_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}')
                        .to_owned(),
                ),
                timestamp_offset: None,
                start: start as u32,
                end: (start + size).min(bytes.len()) as u32,
            });
        }
        offset = start + size.div_ceil(TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
    }
    Ok(entries)
}

pub(crate) fn decode(input: &[u8], limit: u32) -> io::Result<Archive> {
    let inflated = input
        .starts_with(&[0x1f, 0x8b])
        .then(|| inflate_gzip(input, limit))
        .transpose()?;
    let bytes = inflated.as_deref().unwrap_or(input);
    if bytes.len() > limit as usize {
        return Err(io::Error::other(
            "Compressed data exceeds native output budget",
        ));
    }
    let mut binary = looks_binary(bytes);
    let mut entries = if binary {
        binary_entries(bytes)?
    } else {
        tar_entries(bytes)?
    };
    if !binary && entries.is_empty() && bytes.len() > FRAME_HEADER_BYTES {
        entries = binary_entries(bytes)?;
        binary = !entries.is_empty();
    }
    Ok(Archive {
        inflated,
        binary,
        entries,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gzip(bytes: &[u8]) -> Vec<u8> {
        gzip_chunks([bytes], Compression::fast()).unwrap()
    }

    #[test]
    fn streams_tar_headers_and_frame_bytes() {
        let name = "réplay.jpeg";
        let frame = [0xff, 0xd8, 0xff, 9];
        let compressed = gzip_tar([(name, frame.as_slice())]).unwrap();
        let archive = decode(&compressed, 4096).unwrap();
        let bytes = archive.inflated.unwrap();
        let entry = &archive.entries[0];
        assert_eq!(entry.name.as_deref(), Some(name));
        assert_eq!(&bytes[entry.start as usize..entry.end as usize], frame);
        let long_name = "a".repeat(101);
        assert!(gzip_tar([(long_name.as_str(), frame.as_slice())]).is_err());
    }

    #[test]
    fn preserves_chunked_bytes_at_research_and_artifact_compression_levels() {
        let input = b"synthetic replay artifact contents".repeat(8192);
        for level in [Compression::default(), Compression::best()] {
            let compressed = gzip_chunks(input.chunks(1024), level).unwrap();
            let mut decoded = Vec::new();
            flate2::read::GzDecoder::new(compressed.as_slice())
                .read_to_end(&mut decoded)
                .unwrap();
            assert_eq!(decoded, input);
        }
    }

    #[test]
    fn accepts_multiple_gzip_members_and_trailing_padding_at_exact_limit() {
        let mut input = gzip(b"first");
        input.extend(gzip(b"second"));
        input.extend([0; 2]);
        assert_eq!(inflate_gzip(&input, 11).unwrap(), b"firstsecond");
        assert!(inflate_gzip(&input, 10).is_err());
        input[12] ^= 1;
        assert!(inflate_gzip(&input, 11).is_err());
    }

    #[test]
    fn rejects_an_incorrect_gzip_length_trailer() {
        let raw = vec![42; 8192];
        let mut input = gzip(&raw);
        assert_eq!(inflate_gzip(&input, raw.len() as u32).unwrap(), raw);
        let trailer = input.last_chunk_mut::<4>().unwrap();
        *trailer = u32::MAX.to_le_bytes();
        assert!(inflate_gzip(&input, raw.len() as u32).is_err());
    }

    #[test]
    fn reports_frame_ranges_without_copying_raw_media() {
        let mut input = vec![];
        input.extend(42_u64.to_be_bytes());
        input.extend(5_u32.to_be_bytes());
        input.extend([0xff, 0xd8, 0xff, 4, 5]);
        input.extend([0; 12]); // A truncated/invalid frame leaves earlier frames intact.
        let output = decode(&input, input.len() as u32).unwrap();
        assert!(output.inflated.is_none());
        assert!(output.binary);
        assert_eq!(output.entries.len(), 1);
        let entry = &output.entries[0];
        assert_eq!(entry.timestamp_offset, Some(42.0));
        assert_eq!(
            &input[entry.start as usize..entry.end as usize],
            &[0xff, 0xd8, 0xff, 4, 5]
        );
    }

    #[test]
    fn selects_first_or_nearest_binary_jpeg_and_validates_gzip() {
        let mut raw = Vec::new();
        for (timestamp, label) in [(30_u64, 1), (10, 2), (20, 3), (10, 4)] {
            raw.extend(timestamp.to_be_bytes());
            raw.extend(4_u32.to_be_bytes());
            raw.extend([0xff, 0xd8, 0xff, label]);
        }
        let size = raw.len() as u32;
        let compressed = gzip(&raw);
        for (target, label) in [(None, 2), (Some(115.0), 2), (Some(128.0), 1)] {
            assert_eq!(
                select_binary_thumbnail(&compressed, size, 100.0, target).unwrap(),
                [0xff, 0xd8, 0xff, label]
            );
        }
        assert!(select_binary_thumbnail(&compressed, size - 1, 100.0, None).is_none());
        let mut damaged = compressed;
        let crc = damaged.len() - 8;
        damaged[crc] ^= 1;
        assert!(select_binary_thumbnail(&damaged, size, 100.0, None).is_none());
    }

    #[test]
    fn streams_current_binary_bundles_and_defers_ambiguous_ones() {
        let mut raw = Vec::new();
        for timestamp in [410_u64, 7, 160] {
            raw.extend(timestamp.to_be_bytes());
            raw.extend(8_u32.to_be_bytes());
            raw.extend([0xff, 0xd8, 0xff, 4, 5, 6, 7, 8]);
        }
        let size = raw.len() as u32;
        let mut concatenated = gzip(&raw[..27]);
        concatenated.extend(gzip(&raw[27..]));
        for input in [&raw, &gzip(&raw), &concatenated] {
            let summary = summarize_binary(input, size).unwrap();
            assert_eq!(summary.count, 3);
            assert_eq!(summary.first_offset, 7.0);
            assert_eq!(summary.last_offset, 410.0);
            assert_eq!(summary.decoded_bytes, size);
            assert!(summarize_binary(input, size - 1).is_none());
        }
        assert!(summarize_binary(&raw[..raw.len() - 1], size).is_none());
        let mut corrupt = gzip(&raw);
        let crc_offset = corrupt.len() - 8;
        corrupt[crc_offset] ^= 1;
        assert!(summarize_binary(&corrupt, size).is_none());
        assert!(summarize_binary(&[0; 512], 512).is_none());
    }
}
