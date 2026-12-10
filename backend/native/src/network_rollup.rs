use serde::Deserialize;
use serde_json::value::RawValue;

use crate::{NetworkRollup, NetworkRollupRow};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Artifact<'a> {
    #[serde(borrow)]
    events: Vec<Event<'a>>,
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
struct Event<'a> {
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

pub fn summarize(input: &[u8]) -> Option<NetworkRollup> {
    let artifact: Artifact<'_> = serde_json::from_slice(input).ok()?;
    if artifact.events.is_empty() {
        return None;
    }
    let mut summary = NetworkRollup {
        event_count: u32::try_from(artifact.events.len()).ok()?,
        start_time: f64::INFINITY,
        end_time: 0.0,
        total_count: 0,
        success_count: 0,
        error_count: 0,
        duration_count: 0,
        total_duration: 0.0,
        device_info: artifact.device_info.map(|raw| raw.get().to_owned()),
        rows: Vec::with_capacity(artifact.events.len()),
    };

    for (index, event) in artifact.events.into_iter().enumerate() {
        if event.name.is_some_and(|name| !name.is_empty())
            || event
                .gesture_type
                .is_some_and(|gesture| !gesture.is_empty())
        {
            return None;
        }

        let time = if event.timestamp >= 10_000_000_000.0 {
            event.timestamp
        } else {
            event.timestamp * 1_000.0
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
            continue;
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
                index: index as u32,
                timestamp: time,
                method: method.to_owned(),
                path: path.to_owned(),
                status_code: status,
                duration,
                is_error,
            });
        }
    }

    Some(summary)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summarizes_network_requests_and_keeps_original_row_indices() {
        let summary = summarize(br#"{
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
            assert!(summarize(format!(r#"{{"events":[{event}]}}"#).as_bytes()).is_none());
        }
    }
}
