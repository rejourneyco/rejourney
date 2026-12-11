mod archive;
mod attention;
mod attention_grid;
mod attention_hotspots;
mod attention_raster;
mod clock_scan;
mod event_summary;
mod feature_grid;
mod geoip;
mod hierarchy_alignment;
mod hierarchy_summary;
mod journey_flows;
mod journey_graph;
mod json_projection;
mod network_rollup;
mod research_archive;
mod research_identifiers;
mod research_jpeg;
mod research_screen_versions;
mod session_csv;
mod timeline_rage;
mod web_attention_grid;

pub use attention::compute_mobile_attention_touch_scores;
pub use attention_grid::score_mobile_attention_grid;
pub use attention_hotspots::select_mobile_attention_hotspots;
pub use attention_raster::rasterize_mobile_attention_areas;
pub use hierarchy_alignment::summarize_hierarchy_alignment;
pub use journey_flows::aggregate_journey_flows;
pub use journey_graph::aggregate_positioned_journey;
pub use research_identifiers::hash_research_identifiers;
pub use research_screen_versions::build_research_screen_versions;
pub use session_csv::encode_session_csv;
pub use timeline_rage::infer_timeline_rage_taps;
pub use web_attention_grid::accumulate_web_attention;

use flate2::Compression;

use napi::{
    Env, Error, Result, Task,
    bindgen_prelude::{AsyncTask, Buffer},
};
use napi_derive::napi;

#[napi(object)]
pub struct GeoIpLookup {
    pub country_code: Option<String>,
    pub city: Option<String>,
    pub region: Option<String>,
    pub latitude: Option<f64>,
    pub longitude: Option<f64>,
    pub timezone: Option<String>,
}

pub struct LookupGeoIp {
    database_path: String,
    ip: String,
}

impl Task for LookupGeoIp {
    type Output = Option<GeoIpLookup>;
    type JsValue = Option<GeoIpLookup>;

    fn compute(&mut self) -> Result<Self::Output> {
        geoip::lookup(std::path::Path::new(&self.database_path), &self.ip)
            .map_err(|error| Error::from_reason(error.to_string()))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn lookup_geo_ip(database_path: String, ip: String) -> AsyncTask<LookupGeoIp> {
    AsyncTask::new(LookupGeoIp { database_path, ip })
}

pub struct ProjectArtifactJson(Buffer, fn(&[u8]) -> Option<String>);

impl Task for ProjectArtifactJson {
    type Output = Option<String>;
    type JsValue = Option<String>;

    fn compute(&mut self) -> Result<Self::Output> {
        Ok((self.1)(&self.0))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn project_web_attention(input: Buffer) -> AsyncTask<ProjectArtifactJson> {
    AsyncTask::new(ProjectArtifactJson(
        input,
        json_projection::project_web_attention,
    ))
}

#[napi]
pub fn project_sdk_events(input: Buffer) -> AsyncTask<ProjectArtifactJson> {
    AsyncTask::new(ProjectArtifactJson(
        input,
        json_projection::project_sdk_events,
    ))
}

#[napi]
pub fn project_research_dom(input: Buffer) -> AsyncTask<ProjectArtifactJson> {
    AsyncTask::new(ProjectArtifactJson(
        input,
        json_projection::project_research_dom,
    ))
}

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
pub struct BinaryScreenshotSummary {
    pub frame_count: u32,
    pub first_offset: f64,
    pub last_offset: f64,
    pub decoded_bytes: u32,
}

pub struct SummarizeBinaryScreenshotArchive {
    input: Buffer,
    limit: u32,
}

impl Task for SummarizeBinaryScreenshotArchive {
    type Output = Option<BinaryScreenshotSummary>;
    type JsValue = Option<BinaryScreenshotSummary>;

    fn compute(&mut self) -> Result<Self::Output> {
        Ok(
            archive::summarize_binary(&self.input, self.limit).map(|summary| {
                BinaryScreenshotSummary {
                    frame_count: summary.count,
                    first_offset: summary.first_offset,
                    last_offset: summary.last_offset,
                    decoded_bytes: summary.decoded_bytes,
                }
            }),
        )
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn summarize_binary_screenshot_archive(
    input: Buffer,
    limit: u32,
) -> AsyncTask<SummarizeBinaryScreenshotArchive> {
    AsyncTask::new(SummarizeBinaryScreenshotArchive { input, limit })
}

pub struct SelectScreenshotThumbnail {
    input: Buffer,
    limit: u32,
    session_start: f64,
    target: Option<f64>,
    include_tar: bool,
}

impl Task for SelectScreenshotThumbnail {
    type Output = Option<Vec<u8>>;
    type JsValue = Option<Buffer>;

    fn compute(&mut self) -> Result<Self::Output> {
        let select = if self.include_tar {
            archive::select_screenshot_thumbnail
        } else {
            archive::select_binary_thumbnail
        };
        Ok(select(
            &self.input,
            self.limit,
            self.session_start,
            self.target,
        ))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output.map(Buffer::from))
    }
}

#[napi]
pub fn select_binary_screenshot_thumbnail(
    input: Buffer,
    limit: u32,
    session_start: f64,
    target: Option<f64>,
) -> AsyncTask<SelectScreenshotThumbnail> {
    AsyncTask::new(SelectScreenshotThumbnail {
        input,
        limit,
        session_start,
        target,
        include_tar: false,
    })
}

#[napi]
pub fn select_screenshot_thumbnail(
    input: Buffer,
    limit: u32,
    session_start: f64,
    target: Option<f64>,
) -> AsyncTask<SelectScreenshotThumbnail> {
    AsyncTask::new(SelectScreenshotThumbnail {
        input,
        limit,
        session_start,
        target,
        include_tar: true,
    })
}

#[napi(object)]
pub struct NumericEventSummary {
    pub event_count: u32,
    pub start_time: Option<f64>,
    pub end_time: Option<f64>,
}

#[napi(object)]
pub struct HierarchySummary {
    pub node_count: u32,
    pub root_type: String,
}

#[napi(object)]
pub struct InspectedJsonArtifact {
    pub inflated: Option<Buffer>,
    pub decoded_bytes: u32,
    pub may_have_future_timestamp: bool,
    pub rrweb_event_count: Option<u32>,
    pub event_summary: Option<NumericEventSummary>,
    pub hierarchy_summary: Option<HierarchySummary>,
}

pub struct InspectJsonArtifact {
    input: Buffer,
    maximum_output: u32,
    future_threshold: Option<f64>,
    verification: Option<u32>,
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
        let bytes = inflated.as_deref().unwrap_or(&self.input);
        let may_have_future_timestamp = self
            .future_threshold
            .is_some_and(|threshold| clock_scan::may_contain_future_timestamp(bytes, threshold));
        let verification = if may_have_future_timestamp {
            None
        } else {
            self.verification
        };
        let rrweb_event_count = if verification == Some(1) {
            event_summary::rrweb_event_count(bytes)
        } else {
            None
        };
        let event_summary = if verification == Some(2) {
            event_summary::summarize_numeric_events(bytes).map(|s| NumericEventSummary {
                event_count: s.count,
                start_time: s.start,
                end_time: s.end,
            })
        } else {
            None
        };
        let hierarchy_summary = if verification == Some(3) {
            hierarchy_summary::verify(bytes).map(|(node_count, root_type)| HierarchySummary {
                node_count,
                root_type,
            })
        } else {
            None
        };
        let decoded_bytes = u32::try_from(bytes.len())
            .map_err(|_| Error::from_reason("Artifact exceeds native inspection size"))?;
        Ok(InspectedJsonArtifact {
            decoded_bytes,
            inflated: if rrweb_event_count.is_none()
                && event_summary.is_none()
                && hierarchy_summary.is_none()
            {
                inflated.map(Buffer::from)
            } else {
                None
            },
            may_have_future_timestamp,
            rrweb_event_count,
            event_summary,
            hierarchy_summary,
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
    verification: Option<u32>,
) -> AsyncTask<InspectJsonArtifact> {
    AsyncTask::new(InspectJsonArtifact {
        input,
        maximum_output,
        future_threshold,
        verification,
    })
}

#[napi(object)]
pub struct NetworkRollupRow {
    pub index: u32,
    pub timestamp: f64,
    pub method: String,
    pub path: String,
    pub status_code: f64,
    pub duration: f64,
    pub is_error: bool,
}

#[napi(object)]
pub struct NetworkRollup {
    pub event_count: u32,
    pub start_time: f64,
    pub end_time: f64,
    pub total_count: u32,
    pub success_count: u32,
    pub error_count: u32,
    pub duration_count: u32,
    pub total_duration: f64,
    pub device_info: Option<String>,
    pub remaining_events: Option<String>,
    pub rows: Vec<NetworkRollupRow>,
}

pub struct SummarizeNetworkArtifact(Buffer);

impl Task for SummarizeNetworkArtifact {
    type Output = Option<NetworkRollup>;
    type JsValue = Option<NetworkRollup>;

    fn compute(&mut self) -> Result<Self::Output> {
        Ok(network_rollup::summarize(&self.0))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn summarize_network_artifact(input: Buffer) -> AsyncTask<SummarizeNetworkArtifact> {
    AsyncTask::new(SummarizeNetworkArtifact(input))
}

#[napi(object)]
pub struct ResearchZipFile {
    pub name: String,
    pub buffer: Buffer,
}

#[napi(object)]
pub struct ChunkedResearchZipFile {
    pub name: String,
    pub chunks: Vec<Buffer>,
}

pub struct BuildResearchZip {
    files: Vec<ChunkedResearchZipFile>,
    store: bool,
}

impl Task for BuildResearchZip {
    type Output = Buffer;
    type JsValue = Buffer;

    fn compute(&mut self) -> Result<Self::Output> {
        let files = self
            .files
            .iter()
            .map(|file| (file.name.as_str(), file.chunks.iter().map(Buffer::as_ref)));
        research_archive::create_zip(files, self.store)
            .map(Buffer::from)
            .map_err(|err| Error::from_reason(err.to_string()))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn build_research_zip(files: Vec<ResearchZipFile>, store: bool) -> AsyncTask<BuildResearchZip> {
    let files = files
        .into_iter()
        .map(|file| ChunkedResearchZipFile {
            name: file.name,
            chunks: vec![file.buffer],
        })
        .collect();
    build_chunked_research_zip(files, store)
}

#[napi]
pub fn build_chunked_research_zip(
    files: Vec<ChunkedResearchZipFile>,
    store: bool,
) -> AsyncTask<BuildResearchZip> {
    AsyncTask::new(BuildResearchZip { files, store })
}

#[napi(object)]
pub struct ResearchArchives {
    pub zip: Buffer,
    pub gzips: Vec<Buffer>,
}

pub struct BuildResearchArchives {
    files: Vec<ChunkedResearchZipFile>,
    gzip_names: Vec<String>,
}

impl Task for BuildResearchArchives {
    type Output = (Vec<u8>, Vec<Vec<u8>>);
    type JsValue = ResearchArchives;

    fn compute(&mut self) -> Result<Self::Output> {
        let files = self
            .files
            .iter()
            .map(|file| (file.name.as_str(), file.chunks.iter().map(Buffer::as_ref)));
        let zip = research_archive::create_zip(files, false)
            .map_err(|err| Error::from_reason(err.to_string()))?;
        let gzips = research_archive::gzip_zip_entries(&zip, &self.gzip_names)
            .map_err(|err| Error::from_reason(err.to_string()))?;
        Ok((zip, gzips))
    }

    fn resolve(&mut self, _env: Env, (zip, gzips): Self::Output) -> Result<Self::JsValue> {
        Ok(ResearchArchives {
            zip: Buffer::from(zip),
            gzips: gzips.into_iter().map(Buffer::from).collect(),
        })
    }
}

#[napi]
pub fn build_research_archives(
    files: Vec<ChunkedResearchZipFile>,
    gzip_names: Vec<String>,
) -> AsyncTask<BuildResearchArchives> {
    AsyncTask::new(BuildResearchArchives { files, gzip_names })
}

pub struct CompressGzip(Vec<Buffer>, Compression);

impl Task for CompressGzip {
    type Output = Buffer;
    type JsValue = Buffer;

    fn compute(&mut self) -> Result<Self::Output> {
        archive::gzip_chunks(self.0.iter().map(Buffer::as_ref), self.1)
            .map(Buffer::from)
            .map_err(|err| Error::from_reason(err.to_string()))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn compress_research_gzip(input: Buffer) -> AsyncTask<CompressGzip> {
    compress_research_gzip_chunks(vec![input])
}

#[napi]
pub fn compress_research_gzip_chunks(input: Vec<Buffer>) -> AsyncTask<CompressGzip> {
    AsyncTask::new(CompressGzip(input, Compression::default()))
}

#[napi]
pub fn compress_artifact_gzip(input: Buffer) -> AsyncTask<CompressGzip> {
    AsyncTask::new(CompressGzip(vec![input], Compression::best()))
}

#[napi(object)]
pub struct ArtifactTarFile {
    pub name: String,
    pub data: Buffer,
}

pub struct WriteArtifactTar(Vec<ArtifactTarFile>);

impl Task for WriteArtifactTar {
    type Output = Buffer;
    type JsValue = Buffer;

    fn compute(&mut self) -> Result<Self::Output> {
        archive::gzip_tar(
            self.0
                .iter()
                .map(|file| (file.name.as_str(), file.data.as_ref())),
        )
        .map(Buffer::from)
        .map_err(|error| Error::from_reason(error.to_string()))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn gzip_artifact_tar(files: Vec<ArtifactTarFile>) -> AsyncTask<WriteArtifactTar> {
    AsyncTask::new(WriteArtifactTar(files))
}

pub struct ResearchFeatureGrid {
    pixels: Buffer,
    width: u32,
    height: u32,
    columns: u32,
    rows: u32,
}

impl Task for ResearchFeatureGrid {
    type Output = Vec<u8>;
    type JsValue = Buffer;

    fn compute(&mut self) -> Result<Self::Output> {
        feature_grid::sample_rgb(
            &self.pixels,
            self.width as usize,
            self.height as usize,
            self.columns as usize,
            self.rows as usize,
        )
        .map_err(|error| Error::from_reason(error.to_string()))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(Buffer::from(output))
    }
}

#[napi]
pub fn sample_research_feature_grid(
    pixels: Buffer,
    width: u32,
    height: u32,
    columns: u32,
    rows: u32,
) -> AsyncTask<ResearchFeatureGrid> {
    AsyncTask::new(ResearchFeatureGrid {
        pixels,
        width,
        height,
        columns,
        rows,
    })
}

pub struct ResearchJpegFeatureGrid {
    jpeg: Buffer,
    width: usize,
    height: usize,
    columns: usize,
    rows: usize,
}

impl Task for ResearchJpegFeatureGrid {
    type Output = Option<Vec<u8>>;
    type JsValue = Option<Buffer>;

    fn compute(&mut self) -> Result<Self::Output> {
        let Some(image) = research_jpeg::decode(&self.jpeg, self.width, self.height) else {
            return Ok(None);
        };
        feature_grid::sample_pixels(self.width, self.height, self.columns, self.rows, |x, y| {
            image.rgb(x, y)
        })
        .map(Some)
        .map_err(|error| Error::from_reason(error.to_string()))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output.map(Buffer::from))
    }
}

#[napi]
pub fn decode_research_jpeg_feature_grid(
    jpeg: Buffer,
    width: u32,
    height: u32,
    columns: u32,
    rows: u32,
) -> AsyncTask<ResearchJpegFeatureGrid> {
    AsyncTask::new(ResearchJpegFeatureGrid {
        jpeg,
        width: width as usize,
        height: height as usize,
        columns: columns as usize,
        rows: rows as usize,
    })
}
