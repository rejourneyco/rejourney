use serde::Deserialize;
use serde_json::value::RawValue;

use crate::{NetworkRollup, NetworkRollupRow};

const LEGACY_BODY_PROBE_BYTES: usize = 32 * 1024;
const MIN_LEGACY_ARTIFACT_BYTES: usize = 128 * 1024;
const MAX_RETAINED_EVENT_BYTES: usize = 8 * 1024 * 1024;

struct JsonCursor<'a> {
    tail: &'a [u8],
}

impl<'a> JsonCursor<'a> {
    fn trim(&mut self) {
        let offset = self
            .tail
            .iter()
            .position(|byte| !matches!(byte, b' ' | b'\n' | b'\r' | b'\t'))
            .unwrap_or(self.tail.len());
        self.tail = &self.tail[offset..];
    }

    fn take(&mut self, byte: u8) -> bool {
        self.trim();
        if self.tail.first() != Some(&byte) {
            return false;
        }
        self.tail = &self.tail[1..];
        true
    }

    fn read<T: Deserialize<'a>>(&mut self) -> Option<(T, &'a [u8])> {
        self.trim();
        let mut stream = serde_json::Deserializer::from_slice(self.tail).into_iter::<T>();
        let value = stream.next()?.ok()?;
        let (raw, rest) = self.tail.split_at(stream.byte_offset());
        self.tail = rest;
        Some((value, raw))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NetworkArtifact<'a> {
    #[serde(borrow)]
    events: Vec<NetworkEvent<'a>>,
    #[serde(borrow)]
    device_info: Option<&'a RawValue>,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum NetworkEventKind {
    ApiCall,
    NetworkRequest,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NetworkEvent<'a> {
    #[serde(rename = "type")]
    _kind: NetworkEventKind,
    name: Option<&'a str>,
    gesture_type: Option<&'a str>,
    timestamp: f64,
    method: Option<&'a str>,
    url: Option<&'a str>,
    endpoint: Option<&'a str>,
    #[serde(rename = "urlHost")]
    _url_host: Option<&'a str>,
    status_code: Option<f64>,
    success: Option<bool>,
    duration: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MixedEvent<'a> {
    #[serde(rename = "type")]
    kind: Option<&'a str>,
    rage_eligible: Option<bool>,
    gameplay_id: Option<&'a str>,
    #[serde(borrow)]
    payload: Option<&'a RawValue>,
    #[serde(borrow)]
    properties: Option<&'a RawValue>,
    name: Option<&'a str>,
    gesture_type: Option<&'a str>,
    timestamp: Option<f64>,
    method: Option<&'a str>,
    url: Option<&'a str>,
    endpoint: Option<&'a str>,
    #[serde(rename = "urlHost")]
    _url_host: Option<&'a str>,
    status_code: Option<f64>,
    success: Option<bool>,
    duration: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GameplayContext<'a> {
    rage_eligible: Option<bool>,
    gameplay_id: Option<&'a str>,
}

fn preserves_tap_state(value: Option<&RawValue>) -> Option<bool> {
    let Some(object) = value.filter(|raw| raw.get().starts_with('{')) else {
        return Some(true);
    };
    let context: GameplayContext<'_> = serde_json::from_str(object.get()).ok()?;
    Some(context.rage_eligible != Some(false) && context.gameplay_id.is_none_or(str::is_empty))
}

// Handle URLs whose pathname is identical to the JavaScript URL parser's result.
// Ambiguous input, including ingest paths with installation-specific host rules,
// goes through the established processor.
fn analytics_path<'a>(raw_url: &'a str, method: &str) -> Result<Option<&'a str>, ()> {
    if !raw_url.is_ascii() || !method.is_ascii() {
        return Err(());
    }
    if contains_rejourney(raw_url) || contains_rejourney(method) {
        return Ok(None);
    }

    let path = if raw_url.is_empty() || raw_url.starts_with('/') {
        raw_url
    } else if let Some(absolute) = raw_url
        .strip_prefix("https://")
        .or_else(|| raw_url.strip_prefix("http://"))
    {
        let authority_end = absolute.find(['/', '?', '#']).unwrap_or(absolute.len());
        let authority = &absolute[..authority_end];
        let trailing = &absolute[authority_end..];
        // Leave ports, IPv6, credentials, IDN and numeric/legacy IPv4 to URL().
        if !authority.contains('.')
            || !authority
                .as_bytes()
                .last()
                .is_some_and(u8::is_ascii_alphabetic)
            || authority.split('.').any(|label| {
                label.is_empty()
                    || !label
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            })
            || trailing
                .bytes()
                .any(|b| b.is_ascii_control() || b == b'\\' || b == b' ')
        {
            return Err(());
        }
        if trailing.starts_with('/') {
            trailing.split(['?', '#']).next().unwrap_or("/")
        } else {
            "/"
        }
    } else {
        return Err(());
    };
    if !path
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || b"/._~-".contains(&byte))
        || path.split('/').any(|segment| matches!(segment, "." | ".."))
    {
        return Err(());
    }

    let lowered = path.to_ascii_lowercase();
    if lowered == "/api/ingest" || lowered.starts_with("/api/ingest/") {
        return Err(());
    }
    let static_asset = lowered.rsplit_once('.').is_some_and(|(_, extension)| {
        matches!(
            extension,
            "jpg"
                | "jpeg"
                | "png"
                | "gif"
                | "webp"
                | "avif"
                | "svg"
                | "ico"
                | "css"
                | "js"
                | "map"
                | "woff"
                | "woff2"
                | "ttf"
                | "otf"
                | "mp4"
                | "webm"
                | "mov"
                | "m4v"
                | "mp3"
                | "wav"
                | "pdf"
        )
    });
    if static_asset || lowered == "/upload/artifacts" || lowered.starts_with("/upload/artifacts/") {
        return Ok(None);
    }
    Ok(Some(path))
}

fn contains_rejourney(value: &str) -> bool {
    // The keyword is uncommon, so only compare windows that start with r/R.
    memchr::memchr2_iter(b'r', b'R', value.as_bytes()).any(|offset| {
        value
            .as_bytes()
            .get(offset..offset + 9)
            .is_some_and(|candidate| candidate.eq_ignore_ascii_case(b"rejourney"))
    })
}

fn empty_rollup() -> NetworkRollup {
    NetworkRollup {
        event_count: 0,
        start_time: f64::INFINITY,
        end_time: 0.0,
        total_count: 0,
        success_count: 0,
        error_count: 0,
        duration_count: 0,
        total_duration: 0.0,
        device_info: None,
        rows: Vec::new(),
        remaining_events: None,
    }
}

pub fn summarize(input: &[u8]) -> Option<NetworkRollup> {
    // Current SDKs record body sizes. Only attempt a mixed projection when the
    // start of a large legacy batch suggests network bodies worth skipping.
    if input.len() >= MIN_LEGACY_ARTIFACT_BYTES {
        let prefix = &input[..LEGACY_BODY_PROBE_BYTES];
        if memchr::memmem::find(prefix, br#""responseBody":"#).is_some()
            || memchr::memmem::find(prefix, br#""requestBody":"#).is_some()
        {
            return summarize_mixed(input);
        }
    }
    summarize_network_only(input)
}

fn summarize_network_only(input: &[u8]) -> Option<NetworkRollup> {
    let artifact: NetworkArtifact<'_> = serde_json::from_slice(input).ok()?;
    if artifact.events.is_empty() {
        return None;
    }
    let mut summary = empty_rollup();
    summary.event_count = u32::try_from(artifact.events.len()).ok()?;
    summary.device_info = artifact.device_info.map(|raw| raw.get().to_owned());
    summary.rows.reserve(artifact.events.len());
    for (index, event) in artifact.events.into_iter().enumerate() {
        append_network_row(&event, index as u32, &mut summary)?;
    }
    Some(summary)
}

fn summarize_mixed(input: &[u8]) -> Option<NetworkRollup> {
    let mut artifact = JsonCursor { tail: input };
    if !artifact.take(b'{') {
        return None;
    }

    let mut summary = empty_rollup();
    let mut remaining = String::new();
    let mut events_seen = false;
    let mut device_seen = false;
    while !artifact.take(b'}') {
        let (key, _) = artifact.read::<&str>()?;
        if !artifact.take(b':') {
            return None;
        }
        match key {
            "deviceInfo" if !device_seen => {
                device_seen = true;
                let (value, _) = artifact.read::<Option<&RawValue>>()?;
                summary.device_info = value.map(|raw| raw.get().to_owned());
            }
            "events" if !events_seen && artifact.take(b'[') => {
                events_seen = true;
                if !artifact.take(b']') {
                    loop {
                        let (event, raw) = artifact.read::<MixedEvent>()?;
                        process_mixed_event(event, raw, &mut summary, &mut remaining)?;
                        summary.event_count = summary.event_count.checked_add(1)?;
                        if artifact.take(b']') {
                            break;
                        }
                        if !artifact.take(b',') {
                            return None;
                        }
                    }
                }
            }
            "deviceInfo" | "events" => return None,
            _ => {
                artifact.read::<&RawValue>()?;
            }
        }
        if artifact.take(b',') {
            artifact.trim();
            if artifact.tail.first() == Some(&b'}') {
                return None;
            }
        } else if !artifact.take(b'}') {
            return None;
        } else {
            break;
        }
    }
    artifact.trim();
    if !summary.start_time.is_finite() || !artifact.tail.is_empty() {
        return None;
    }
    if !remaining.is_empty() {
        remaining.push(']');
        summary.remaining_events = Some(remaining);
    }
    Some(summary)
}

fn process_mixed_event(
    event: MixedEvent,
    raw: &[u8],
    summary: &mut NetworkRollup,
    remaining: &mut String,
) -> Option<()> {
    let kind = event.kind.unwrap_or_default();
    if !kind.is_ascii() {
        return None;
    }
    let kind = if kind.eq_ignore_ascii_case("network_request") {
        NetworkEventKind::NetworkRequest
    } else if kind.eq_ignore_ascii_case("api_call") {
        NetworkEventKind::ApiCall
    } else {
        if remaining.len().checked_add(raw.len())? >= MAX_RETAINED_EVENT_BYTES {
            return None;
        }
        remaining.push(if remaining.is_empty() { '[' } else { ',' });
        remaining.push_str(std::str::from_utf8(raw).ok()?);
        return Some(());
    };
    // A network event in the middle of a tap cluster can reset inference.
    // Leave the full stream to the worker if removing it would change state.
    if event.rage_eligible == Some(false)
        || event.gameplay_id.is_some_and(|id| !id.is_empty())
        || !preserves_tap_state(event.payload)?
        || !preserves_tap_state(event.properties)?
    {
        return None;
    }
    let network = NetworkEvent {
        _kind: kind,
        name: event.name,
        gesture_type: event.gesture_type,
        timestamp: event.timestamp?,
        method: event.method,
        url: event.url,
        endpoint: event.endpoint,
        _url_host: event._url_host,
        status_code: event.status_code,
        success: event.success,
        duration: event.duration,
    };
    append_network_row(&network, summary.event_count, summary)
}

#[inline]
fn append_network_row(
    event: &NetworkEvent<'_>,
    index: u32,
    summary: &mut NetworkRollup,
) -> Option<()> {
    if event.name.is_some_and(|name| !name.is_empty())
        || event
            .gesture_type
            .is_some_and(|gesture| !gesture.is_empty())
    {
        return None;
    }

    let timestamp = event.timestamp;
    let time = if timestamp >= 10_000_000_000.0 {
        timestamp
    } else {
        timestamp * 1_000.0
    }
    .trunc();
    if !(1.0..=8_640_000_000_000_000.0).contains(&time) {
        return None;
    }
    summary.start_time = summary.start_time.min(time);
    summary.end_time = summary.end_time.max(time);

    let method = event
        .method
        .filter(|method| !method.is_empty())
        .unwrap_or("GET");
    let raw_url = event
        .url
        .filter(|url| !url.is_empty())
        .or(event.endpoint)
        .unwrap_or("");
    let Some(path) = analytics_path(raw_url, method).ok()? else {
        return Some(());
    };

    let status = event.status_code.unwrap_or_default();
    let duration = event.duration.unwrap_or_default();
    let is_error = event.success == Some(false) || status >= 400.0;
    summary.total_count += 1;
    if event.success == Some(true) || (200.0..400.0).contains(&status) {
        summary.success_count += 1;
    } else if is_error {
        summary.error_count += 1;
    }
    if duration != 0.0 {
        summary.total_duration += duration;
        summary.duration_count += 1;
    }
    if !path.is_empty() {
        summary.rows.push(NetworkRollupRow {
            index,
            timestamp: time,
            method: method.to_owned(),
            path: path.to_owned(),
            status_code: status,
            duration,
            is_error,
        });
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summarizes_network_requests_and_keeps_original_row_indices() {
        let summary = summarize_network_only(br#"{
            "deviceInfo":{"networkType":"wifi"},
            "events":[
                {"type":"network_request","timestamp":1796940000000,"url":"https://api.example.com/v2/Asset.JPG?a=1","statusCode":200},
                {"type":"api_call","timestamp":1796940002,"url":"https://api.example.com/v2/items/123?color=red","method":"post","statusCode":503,"duration":12.25,"responseBody":{"ignored":[1,2]}},
                {"type":"network_request","timestamp":1796940003000,"endpoint":"/v2/cart","statusCode":302,"success":false,"duration":5},
                {"type":"network_request","timestamp":1796940004000,"url":"https://telemetry.rejourney.co/events"}
            ]
        }"#).unwrap();
        assert_eq!(summary.start_time, 1796940000000.0);
        assert_eq!(summary.end_time, 1796940004000.0);
        assert_eq!(
            (
                summary.event_count,
                summary.total_count,
                summary.success_count,
                summary.error_count
            ),
            (4, 2, 1, 1)
        );
        assert_eq!((summary.duration_count, summary.total_duration), (2, 17.25));
        assert_eq!(
            summary.device_info.as_deref(),
            Some(r#"{"networkType":"wifi"}"#)
        );
        assert_eq!(summary.rows[0].index, 1);
        assert_eq!(summary.rows[0].path, "/v2/items/123");
        assert!(summary.rows[1].is_error);
    }

    #[test]
    fn defers_mixed_and_legacy_events() {
        for event in [
            r#"{"type":"touch","timestamp":1796940000}"#,
            r#"{"type":"network_request","timestamp":"1796940000"}"#,
            r#"{"type":"network_request","timestamp":1796940000,"name":"$user_property"}"#,
            r#"{"type":"network_request","timestamp":1796940000,"gestureType":"tap"}"#,
            r#"{"type":"network_request","timestamp":1796940000,"url":"/api/ingest"}"#,
            r#"{"type":"network_request","timestamp":1796940000,"url":"https://api.example.com/a/../b"}"#,
        ] {
            assert!(
                summarize_network_only(format!(r#"{{"events":[{event}]}}"#).as_bytes()).is_none()
            );
        }
    }

    #[test]
    fn projects_safe_network_rows_from_mixed_artifacts() {
        let artifact = br#"{
            "deviceInfo":{"platform":"android"},
            "events":[
                {"type":"touch","timestamp":1796940000000,"payload":{"label":"line\n1"}},
                {"type":"api_call","timestamp":1796940001,"url":"https://api.example.com/products?sort=price","duration":17.5},
                {"type":"custom","name":"product_view","timestamp":1796940001100,"properties":{"items":[0,1]}}
            ]
        }"#;
        assert!(summarize_network_only(artifact).is_none());
        let result = summarize_mixed(artifact).unwrap();
        assert_eq!(result.event_count, 3);
        assert_eq!(result.start_time, 1796940001000.0);
        assert_eq!(result.end_time, 1796940001000.0);
        assert_eq!(result.total_count, 1);
        assert_eq!(result.rows[0].index, 1);
        assert_eq!(result.rows[0].path, "/products");
        let remaining: serde_json::Value =
            serde_json::from_str(result.remaining_events.as_deref().unwrap()).unwrap();
        assert_eq!(remaining[0]["timestamp"], 1796940000000_i64);
        assert_eq!(remaining[0]["payload"]["label"], "line\n1");
        assert_eq!(remaining[1]["name"], "product_view");
        assert_eq!(
            remaining[1]["properties"]["items"],
            serde_json::json!([0, 1])
        );
    }

    #[test]
    fn defers_streams_whose_removed_event_could_change_worker_state() {
        for metadata in [
            r#""gameplayId":"game-1""#,
            r#""rageEligible":false"#,
            r#""properties":{"rageEligible":false}"#,
            r#""payload":{"gameplayId":"game-1"}"#,
            r#""name":"$user_property""#,
            r#""gestureType":"tap""#,
            r#""statusCode":"200""#,
        ] {
            let artifact = format!(
                r#"{{"events":[{{"type":"touch"}},{{"type":"network_request","timestamp":1796940000,{metadata}}}]}}"#
            );
            assert!(summarize_mixed(artifact.as_bytes()).is_none(), "{metadata}");
        }
        for artifact in [
            r#"{"events":[{"type":"network_request","timestamp":1796940000}],"events":[]}"#,
            r#"{"events":[{"type":"network_request","timestamp":1796940000}],"deviceInfo":{},"deviceInfo":null}"#,
            r#"{"events":[{"type":"network_request","timestamp":1796940000},]}"#,
            r#"{"events":[{"type":"network_request","timestamp":1796940000}]}true"#,
        ] {
            assert!(summarize_mixed(artifact.as_bytes()).is_none(), "{artifact}");
        }
    }
}
