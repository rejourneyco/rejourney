mod archive;
mod clock_scan;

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

#[napi(object)]
pub struct InspectedJsonArtifact {
    pub inflated: Option<Buffer>,
    pub may_have_future_timestamp: bool,
}

pub struct InspectJsonArtifact {
    input: Buffer,
    maximum_output: u32,
    future_threshold: Option<f64>,
}

impl Task for InspectJsonArtifact {
    type Output = InspectedJsonArtifact;
    type JsValue = InspectedJsonArtifact;

    fn compute(&mut self) -> Result<Self::Output> {
        let inflated = self
            .input
            .starts_with(&[0x1f, 0x8b])
            .then(|| archive::inflate_gzip(&self.input, self.maximum_output))
            .transpose()
            .map_err(|error| Error::from_reason(error.to_string()))?;
        let may_have_future_timestamp = self.future_threshold.is_some_and(|threshold| {
            clock_scan::may_contain_future_timestamp(
                inflated.as_deref().unwrap_or(&self.input),
                threshold,
            )
        });
        Ok(InspectedJsonArtifact {
            inflated: inflated.map(Buffer::from),
            may_have_future_timestamp,
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn inspect_ingest_json_artifact(
    input: Buffer,
    maximum_output: u32,
    future_threshold: Option<f64>,
) -> AsyncTask<InspectJsonArtifact> {
    AsyncTask::new(InspectJsonArtifact {
        input,
        maximum_output,
        future_threshold,
    })
}
