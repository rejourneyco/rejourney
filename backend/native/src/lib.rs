mod archive;

use napi::{
    Env, Error, Result, Task,
    bindgen_prelude::{AsyncTask, Buffer},
};
use napi_derive::napi;

#[napi(object)]
pub struct ArchiveEntry {
    pub name: Option<String>,
    pub timestamp_offset: Option<f64>,
    pub start: u32,
    pub end: u32,
}

#[napi(object)]
pub struct DecodedArchive {
    pub inflated: Option<Buffer>,
    pub binary: bool,
    pub entries: Vec<ArchiveEntry>,
}

pub struct ExtractScreenshotArchive {
    input: Buffer,
    limit: u32,
}

impl Task for ExtractScreenshotArchive {
    type Output = DecodedArchive;
    type JsValue = DecodedArchive;

    fn compute(&mut self) -> Result<Self::Output> {
        let archive = archive::decode(&self.input, self.limit)
            .map_err(|error| Error::from_reason(error.to_string()))?;
        Ok(DecodedArchive {
            inflated: archive.inflated.map(Buffer::from),
            binary: archive.binary,
            entries: archive
                .entries
                .into_iter()
                .map(|entry| ArchiveEntry {
                    name: entry.name,
                    timestamp_offset: entry.timestamp_offset,
                    start: entry.start,
                    end: entry.end,
                })
                .collect(),
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn extract_screenshot_archive(
    input: Buffer,
    limit: u32,
) -> AsyncTask<ExtractScreenshotArchive> {
    AsyncTask::new(ExtractScreenshotArchive { input, limit })
}
