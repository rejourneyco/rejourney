use serde::Deserialize;

#[derive(Deserialize)]
struct Event {
    timestamp: f64,
}

#[derive(Deserialize)]
struct RrwebEnvelope<'a> {
    format: &'a str,
    events: Vec<Event>,
}

/// Prove the canonical numeric-timestamp shape. Other valid historical
/// shapes (including numeric strings) are handled by the existing validator.
pub(crate) fn event_count(input: &[u8]) -> Option<u32> {
    let first = input.iter().find(|byte| !byte.is_ascii_whitespace());
    let events = if first == Some(&b'[') {
        serde_json::from_slice::<Vec<Event>>(input).ok()?
    } else {
        let envelope = serde_json::from_slice::<RrwebEnvelope<'_>>(input).ok()?;
        if envelope.format != "rrweb" {
            return None;
        }
        envelope.events
    };
    if events.is_empty() || events.iter().any(|event| !event.timestamp.is_finite()) {
        return None;
    }
    u32::try_from(events.len()).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proves_only_valid_documents_with_numeric_timestamps() {
        assert_eq!(
            event_count(br#"[{"timestamp":1.5,"data":[{},false]}]"#),
            Some(1)
        );
        assert_eq!(
            event_count(br#"{"format":"rrweb","events":[{"timestamp":1},{"timestamp":2e3}]}"#),
            Some(2)
        );
        for input in [
            br#"[{"timestamp":"1"}]"#.as_slice(),
            br#"[{"timestamp":1,"timestamp":2}]"#,
            br#"{"format":"other","events":[{"timestamp":300}]}"#,
            br#"{"events":[{"timestamp":2}]}"#,
            br#"[{"timestamp":2},null]"#,
            br#"[{"timestamp":2}] trailing"#,
            br#"[]"#,
        ] {
            assert_eq!(event_count(input), None, "{:?}", input);
        }
    }
}
