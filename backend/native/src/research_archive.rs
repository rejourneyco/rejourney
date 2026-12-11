use std::io::{Cursor, Write};
use zip::{CompressionMethod, ZipWriter, result::ZipResult, write::SimpleFileOptions};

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

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use zip::ZipArchive;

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
