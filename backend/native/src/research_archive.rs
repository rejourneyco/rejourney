use std::io::{self, Cursor, Write};
use zip::{
    CompressionMethod, ZipArchive, ZipWriter,
    result::{ZipError, ZipResult},
    write::SimpleFileOptions,
};

pub(crate) fn create_zip<'a, Chunks>(
    files: impl IntoIterator<Item = (&'a str, Chunks)>,
    store: bool,
) -> ZipResult<Vec<u8>>
where
    Chunks: IntoIterator<Item = &'a [u8]>,
{
    let mut archive = ZipWriter::new(Cursor::new(Vec::new()));
    let options = if store {
        SimpleFileOptions::default().compression_method(CompressionMethod::Stored)
    } else {
        SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .compression_level(Some(6))
    };

    for (name, chunks) in files {
        archive.start_file(name, options)?;
        for chunk in chunks {
            archive.write_all(chunk)?;
        }
    }
    Ok(archive.finish()?.into_inner())
}

/// Wrap the DEFLATE payload of each requested ZIP entry as one GZIP member.
pub(crate) fn gzip_zip_entries(zip: &[u8], names: &[String]) -> ZipResult<Vec<Vec<u8>>> {
    // Default DEFLATE, no optional fields, no timestamp, and unknown OS.
    const HEADER: [u8; 10] = [0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255];
    let mut archive = ZipArchive::new(Cursor::new(zip))?;
    let mut gzip_files = Vec::with_capacity(names.len());
    for name in names {
        let index = archive.index_for_name(name).ok_or(ZipError::FileNotFound)?;
        let entry = archive.by_index_raw(index)?;
        if entry.compression() != CompressionMethod::Deflated || entry.encrypted() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "ZIP entry is not plain DEFLATE",
            )
            .into());
        }
        let Some(deflate) = entry
            .data_start()
            .and_then(|offset| usize::try_from(offset).ok())
            .zip(usize::try_from(entry.compressed_size()).ok())
            .and_then(|(start, size)| zip.get(start..start.checked_add(size)?))
        else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "ZIP entry data is out of range",
            )
            .into());
        };
        let size = u32::try_from(entry.size()).map_err(|_| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "ZIP entry exceeds GZIP size budget",
            )
        })?;
        let mut gzip = Vec::with_capacity(HEADER.len() + deflate.len() + 8);
        gzip.extend_from_slice(&HEADER);
        gzip.extend_from_slice(deflate);
        gzip.extend_from_slice(&entry.crc32().to_le_bytes());
        gzip.extend_from_slice(&size.to_le_bytes());
        gzip_files.push(gzip);
    }
    Ok(gzip_files)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    #[test]
    fn wraps_deflated_entries_in_requested_order_with_valid_gzip_trailers() {
        let data = b"replay entry with UTF-8: \xF0\x9F\x8E\xAE".repeat(1000);
        let other = b"another entry";
        let zip = create_zip(
            [
                ("data.jsonl", data.chunks(4096)),
                ("other.jsonl", other.chunks(4096)),
            ],
            false,
        )
        .unwrap();
        let names = ["other.jsonl".to_owned(), "data.jsonl".to_owned()];
        let gzips = gzip_zip_entries(&zip, &names).unwrap();
        assert_eq!(gzips.len(), 2);
        for (gzip, expected) in gzips.iter().zip([other.as_slice(), &data]) {
            assert_eq!(
                crate::archive::inflate_gzip(gzip, expected.len() as u32).unwrap(),
                expected
            );
        }
        assert!(gzip_zip_entries(&zip, &["missing.jsonl".to_owned()]).is_err());
    }

    #[test]
    fn preserves_archive_entry_bytes() {
        let file = b"synthetic research contents".repeat(8192);
        for store in [true, false] {
            let output = create_zip(
                [
                    ("frames/sample.jpg", file.chunks(1024)),
                    ("manifest.json", b"{}".chunks(1024)),
                ],
                store,
            )
            .unwrap();
            let mut zip = ZipArchive::new(Cursor::new(output)).unwrap();
            assert_eq!(zip.len(), 2);
            let mut entry = zip.by_name("frames/sample.jpg").unwrap();
            assert_eq!(
                entry.compression(),
                if store {
                    CompressionMethod::Stored
                } else {
                    CompressionMethod::Deflated
                }
            );
            let mut bytes = Vec::new();
            entry.read_to_end(&mut bytes).unwrap();
            assert_eq!(bytes, file);
        }
    }
}
