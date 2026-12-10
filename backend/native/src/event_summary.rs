use serde::{
    Deserialize, Deserializer,
    de::{self, IgnoredAny, MapAccess, SeqAccess, Visitor},
};
use std::fmt;

struct Event {
    timestamp: Option<f64>,
}

#[derive(Deserialize)]
#[serde(field_identifier, rename_all = "snake_case")]
enum EventField {
    Timestamp,
    #[serde(other)]
    Other,
}

impl<'de> Deserialize<'de> for Event {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct EventObject;

        impl<'de> Visitor<'de> for EventObject {
            type Value = Event;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("an event object with a numeric or null timestamp")
            }

            fn visit_map<M: MapAccess<'de>>(self, mut fields: M) -> Result<Event, M::Error> {
                let mut timestamp = None;
                let mut seen_timestamp = false;
                while let Some(field) = fields.next_key()? {
                    match field {
                        EventField::Timestamp => {
                            if seen_timestamp {
                                return Err(de::Error::duplicate_field("timestamp"));
                            }
                            seen_timestamp = true;
                            timestamp = fields.next_value()?;
                        }
                        EventField::Other => {
                            fields.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                Ok(Event { timestamp })
            }
        }

        deserializer.deserialize_map(EventObject)
    }
}

pub(crate) struct EventSummary {
    pub count: u32,
    pub start: Option<f64>,
    pub end: Option<f64>,
}

struct EventList {
    summary: EventSummary,
    all_timestamps_numeric: bool,
}

impl<'de> Deserialize<'de> for EventList {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Events;

        impl<'de> Visitor<'de> for Events {
            type Value = EventList;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("an array of event objects")
            }

            fn visit_seq<S: SeqAccess<'de>>(self, mut events: S) -> Result<EventList, S::Error> {
                let mut summary = EventSummary {
                    count: 0,
                    start: None,
                    end: None,
                };
                let mut all_timestamps_numeric = true;
                while let Some(event) = events.next_element::<Event>()? {
                    summary.count = summary
                        .count
                        .checked_add(1)
                        .ok_or_else(|| de::Error::custom("too many events to verify"))?;
                    let Some(timestamp) = event.timestamp.filter(|time| time.is_finite()) else {
                        all_timestamps_numeric = false;
                        continue;
                    };
                    if timestamp <= 0.0 {
                        continue;
                    }
                    let ms = if timestamp < 10_000_000_000.0 {
                        timestamp * 1000.0
                    } else {
                        timestamp
                    };
                    // JavaScript Date TimeClip includes truncating fractional units.
                    if ms <= 8_640_000_000_000_000.0 {
                        let time = ms.trunc();
                        summary.start =
                            Some(summary.start.map_or(time, |current| current.min(time)));
                        summary.end = Some(summary.end.map_or(time, |current| current.max(time)));
                    }
                }
                Ok(EventList {
                    summary,
                    all_timestamps_numeric,
                })
            }
        }

        deserializer.deserialize_seq(Events)
    }
}

#[derive(Deserialize)]
struct ReplayEnvelope<'a> {
    format: Option<&'a str>,
    events: EventList,
}

fn read_events(input: &[u8], require_rrweb: bool) -> Option<EventList> {
    let first = input.iter().find(|byte| !byte.is_ascii_whitespace())?;
    match first {
        b'[' => serde_json::from_slice::<EventList>(input).ok(),
        b'{' => {
            let envelope = serde_json::from_slice::<ReplayEnvelope<'_>>(input).ok()?;
            if require_rrweb && envelope.format != Some("rrweb") {
                return None;
            }
            Some(envelope.events)
        }
        _ => None,
    }
}

/// Prove the canonical numeric-timestamp shape. Other valid historical
/// shapes (including numeric strings) are handled by the existing validator.
pub(crate) fn rrweb_event_count(input: &[u8]) -> Option<u32> {
    let events = read_events(input, true)?;
    (events.summary.count > 0 && events.all_timestamps_numeric).then_some(events.summary.count)
}

pub(crate) fn summarize_numeric_events(input: &[u8]) -> Option<EventSummary> {
    Some(read_events(input, false)?.summary)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rrweb_proves_only_valid_object_events_with_numeric_timestamps() {
        assert_eq!(
            rrweb_event_count(br#"[{"timestamp":1.5,"data":[{},false]}]"#),
            Some(1)
        );
        assert_eq!(
            rrweb_event_count(
                br#"{"format":"rrweb","events":[{"timestamp":1},{"timestamp":2e3}]}"#
            ),
            Some(2)
        );
        for input in [
            br#"[{"timestamp":"1"}]"#.as_slice(),
            br#"[{"timestamp":1,"timestamp":2}]"#,
            br#"{"format":"other","events":[{"timestamp":300}]}"#,
            br#"{"events":[{"timestamp":2}]}"#,
            br#"[{"timestamp":2},null]"#,
            br#"[[1]]"#,
            br#"[{"timestamp":null}]"#,
            br#"[{"timestamp":2}] trailing"#,
            br#"[]"#,
        ] {
            assert_eq!(rrweb_event_count(input), None, "{:?}", input);
        }
    }

    #[test]
    fn event_summary_matches_numeric_date_conversion_and_leaves_string_dates_to_js() {
        let input = br#"{"events":[{"timestamp":1700000000.25},{"timestamp":1700000000112.8},{"timestamp":0.00001},{"timestamp":null},{}]}"#;
        let result = summarize_numeric_events(input).unwrap();
        assert_eq!(result.count, 5);
        assert_eq!(result.start, Some(0.0));
        assert_eq!(result.end, Some(1700000000250.0));
        assert!(summarize_numeric_events(br#"[{"timestamp":"2025-01-01"}]"#).is_none());
    }
}
