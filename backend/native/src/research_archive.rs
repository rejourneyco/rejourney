use flate2::{Compression, write::GzEncoder};
use std::io::{self, Cursor, Write};
use zip::{CompressionMethod, ZipWriter, result::ZipResult, write::SimpleFileOptions};

pub(crate) fn create_zip<'a>(
    files: impl IntoIterator<Item = (&'a str, &'a [u8])>,
    store: bool,
) -> ZipResult<Vec<u8>> {
    let mut archive = ZipWriter::new(Cursor::new(Vec::new()));
    let options = if store {
        SimpleFileOptions::default().compression_method(CompressionMethod::Stored)
    } else {
        SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .compression_level(Some(6))
    };

    for (name, bytes) in files {
        archive.start_file(name, options)?;
        archive.write_all(bytes)?;
    }
    Ok(archive.finish()?.into_inner())
}

pub(crate) fn gzip_bytes(bytes: &[u8]) -> io::Result<Vec<u8>> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::new(6));
    encoder.write_all(bytes)?;
    encoder.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::read::GzDecoder;
    use std::io::Read;
    use zip::ZipArchive;

    #[test]
    fn stores_and_compresses_archive_entries_without_changing_bytes() {
        let file = b"synthetic research contents".repeat(8192);
        for store in [true, false] {
            let output = create_zip(
                [
                    ("frames/sample.jpg", file.as_slice()),
                    ("manifest.json", b"{}"),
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
        let compressed = gzip_bytes(&file).unwrap();
        let mut bytes = Vec::new();
        GzDecoder::new(compressed.as_slice())
            .read_to_end(&mut bytes)
            .unwrap();
        assert_eq!(bytes, file);
    }
}
