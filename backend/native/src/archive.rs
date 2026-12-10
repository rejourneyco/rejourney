use flate2::bufread::GzDecoder;
use std::io::{self, Read};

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

pub(crate) fn inflate_gzip(mut input: &[u8], limit: u32) -> io::Result<Vec<u8>> {
    let mut output = Vec::with_capacity(input.len().min(limit as usize));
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

fn binary_entries(bytes: &[u8]) -> io::Result<Vec<Entry>> {
    let mut entries = Vec::new();
    let mut offset = 0;
    while let Some(header) = bytes.get(offset..offset + FRAME_HEADER_BYTES) {
        let start = offset + FRAME_HEADER_BYTES;
        let size = u32::from_be_bytes(header[8..].try_into().unwrap()) as usize;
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
            timestamp_offset: Some(u64::from_be_bytes(header[..8].try_into().unwrap()) as f64),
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
    use flate2::{Compression, write::GzEncoder};
    use std::io::Write;

    fn gzip(bytes: &[u8]) -> Vec<u8> {
        let mut enc = GzEncoder::new(Vec::new(), Compression::fast());
        enc.write_all(bytes).unwrap();
        enc.finish().unwrap()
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
}
