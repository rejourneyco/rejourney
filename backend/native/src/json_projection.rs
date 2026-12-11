use std::{borrow::Cow, fmt};

use serde::{
    Deserialize, Deserializer,
    de::{DeserializeSeed, IgnoredAny, MapAccess, SeqAccess, Visitor},
};
use serde_json::value::RawValue;

#[derive(Deserialize)]
struct Key<'a>(#[serde(borrow)] Cow<'a, str>);

#[derive(Clone, Copy)]
enum Shape {
    Envelope,
    Events,
    Event,
    EventData,
    SdkEnvelope,
    SdkEvents,
    SdkEvent,
    SdkEventMetadata,
}

enum Field {
    Raw,
    Project(Shape),
}

impl Shape {
    // Keep every field read by the attention heatmap and leave DOM snapshots
    // and mutations in storage. Raw values preserve JavaScript's coercion rules.
    fn field(self, key: &str) -> Option<Field> {
        match (self, key) {
            (Self::Envelope, "events") => Some(Field::Project(Self::Events)),
            (Self::Envelope, "page" | "viewport") => Some(Field::Raw),
            (Self::Event, "data") => Some(Field::Project(Self::EventData)),
            (
                Self::Event,
                "timestamp" | "type" | "href" | "url" | "route" | "screen" | "screenName",
            ) => Some(Field::Raw),
            (
                Self::EventData,
                "source" | "type" | "x" | "y" | "width" | "height" | "positions" | "payload"
                | "href" | "url" | "location" | "route" | "screen" | "screenName",
            ) => Some(Field::Raw),
            (Self::SdkEnvelope, "events") => Some(Field::Project(Self::SdkEvents)),
            (Self::SdkEnvelope, "deviceInfo" | "device_info") => Some(Field::Raw),
            (Self::SdkEvent, "payload" | "properties") => {
                Some(Field::Project(Self::SdkEventMetadata))
            }
            // Keep the fields read by the SDK timeline and its compatibility helpers.
            (
                Self::SdkEvent,
                "type"
                | "state"
                | "frustrationKind"
                | "gestureType"
                | "timestamp"
                | "startTimestamp"
                | "ts"
                | "endTimestamp"
                | "x"
                | "y"
                | "touches"
                | "label"
                | "targetLabel"
                | "name"
                | "count"
                | "direction"
                | "scale"
                | "angle"
                | "screen"
                | "screenName"
                | "entering"
                | "viewId"
                | "totalBackgroundTime"
                | "durationMs"
                | "duration"
                | "backgroundDuration"
                | "scheme"
                | "redacted"
                | "keyPressCount"
                | "method"
                | "url"
                | "urlHost"
                | "urlPath"
                | "statusCode"
                | "status"
                | "success"
                | "errorMessage"
                | "requestBodySize"
                | "responseBodySize"
                | "level"
                | "phase"
                | "continued"
                | "outcome"
                | "gameplayId",
            ) => Some(Field::Raw),
            (
                Self::SdkEventMetadata,
                "gestureType" | "frustrationKind" | "timestamp" | "label" | "targetLabel"
                | "target" | "x" | "y" | "touches" | "gameplayId",
            ) => Some(Field::Raw),
            _ => None,
        }
    }
}

struct Project<'a> {
    shape: Shape,
    output: &'a mut String,
}

impl<'de> DeserializeSeed<'de> for Project<'_> {
    type Value = ();

    fn deserialize<D: Deserializer<'de>>(self, de: D) -> Result<(), D::Error> {
        match self.shape {
            Shape::Events | Shape::SdkEvents => de.deserialize_seq(self),
            Shape::Envelope | Shape::Event | Shape::SdkEnvelope | Shape::SdkEvent => {
                de.deserialize_map(self)
            }
            Shape::EventData | Shape::SdkEventMetadata => de.deserialize_option(self),
        }
    }
}

impl<'de> Visitor<'de> for Project<'_> {
    type Value = ();

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a replay envelope, event array or event object")
    }

    fn visit_none<E: serde::de::Error>(self) -> Result<(), E> {
        self.output.push_str("null");
        Ok(())
    }

    fn visit_some<D: Deserializer<'de>>(self, de: D) -> Result<(), D::Error> {
        de.deserialize_map(self)
    }

    fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<(), M::Error> {
        self.output.push('{');
        let mut first = true;
        while let Some(Key(key)) = map.next_key()? {
            let Some(field) = self.shape.field(&key) else {
                map.next_value::<IgnoredAny>()?;
                continue;
            };
            if !first {
                self.output.push(',');
            }
            first = false;
            // Only literal keys listed in Shape::field reach the output.
            self.output.push('"');
            self.output.push_str(&key);
            self.output.push_str("\":");
            match field {
                Field::Raw => self.output.push_str(map.next_value::<&RawValue>()?.get()),
                Field::Project(shape) => map.next_value_seed(Project {
                    shape,
                    output: self.output,
                })?,
            }
        }
        self.output.push('}');
        Ok(())
    }

    fn visit_seq<S: SeqAccess<'de>>(self, mut events: S) -> Result<(), S::Error> {
        self.output.push('[');
        let array_start = self.output.len();
        let event_shape = if matches!(self.shape, Shape::SdkEvents) {
            Shape::SdkEvent
        } else {
            Shape::Event
        };
        loop {
            let previous_len = self.output.len();
            if previous_len != array_start {
                self.output.push(',');
            }
            let event = Project {
                shape: event_shape,
                output: self.output,
            };
            if events.next_element_seed(event)?.is_none() {
                self.output.truncate(previous_len);
                break;
            }
        }
        self.output.push(']');
        Ok(())
    }
}

pub fn project_web_attention(input: &[u8]) -> Option<String> {
    project(input, Shape::Envelope, Shape::Events)
}

pub fn project_sdk_events(input: &[u8]) -> Option<String> {
    project(input, Shape::SdkEnvelope, Shape::SdkEvents)
}

fn project(input: &[u8], envelope: Shape, events: Shape) -> Option<String> {
    let shape = match input.iter().find(|byte| !byte.is_ascii_whitespace())? {
        b'{' => envelope,
        b'[' => events,
        _ => return None,
    };
    let mut output = String::with_capacity(4096);
    let mut de = serde_json::Deserializer::from_slice(input);
    Project {
        shape,
        output: &mut output,
    }
    .deserialize(&mut de)
    .ok()?;
    de.end().ok()?;
    Some(output)
}

#[cfg(test)]
mod tests {
    use super::{project_sdk_events, project_web_attention as project};

    #[test]
    fn keeps_sdk_metadata_aliases_and_drops_unused_event_details() {
        let input = br#"{"sdk":"sdk-name","events":[
            {"type":"touch","name":"Tap","payload":{"gameplayId":"g","timestamp":"123","secret":"skip"},"touches":[{"x":3,"y":4}],"properties":{"target":"UIView","label":null}},
            {"type":"network_request","url":"https://example.test/","statusCode":"503","success":false,"responseBody":{"skip":true}},
            {"type":"gesture","frustrationKind":"legacy","frustrationKind":"dead_tap","properties":null}
        ],"device_info":{"width":320,"height":480}}"#;
        assert_eq!(
            project_sdk_events(input).as_deref(),
            Some(concat!(
                r#"{"events":[{"type":"touch","name":"Tap","payload":{"gameplayId":"g","timestamp":"123"},"touches":[{"x":3,"y":4}],"properties":{"target":"UIView","label":null}},"#,
                r#"{"type":"network_request","url":"https://example.test/","statusCode":"503","success":false},"#,
                r#"{"type":"gesture","frustrationKind":"legacy","frustrationKind":"dead_tap","properties":null}],"device_info":{"width":320,"height":480}}"#,
            ))
        );
        assert!(project_sdk_events(br#"[{"type":"touch","properties":["legacy"]}]"#).is_none());
        assert!(project_sdk_events(br#"[{"type":"log","message":{]} }]"#).is_none());
    }

    #[test]
    fn projects_dom_events_and_preserves_nulls_and_duplicate_keys() {
        let input = br#"{"format":"rrweb","events":[
            {"type":2,"timestamp":2,"data":{"node":{"childNodes":[{"id":7}]},"payload":{"screenName":"/cart"}}},
            {"type":3,"timestamp":null,"timestamp":"2","data":{"source":"3","x":null,"y":"7","adds":[{"id":8}]}}
        ],"viewport":{"height":800},"page":null}"#;
        assert_eq!(
            project(input).as_deref(),
            Some(concat!(
                r#"{"events":[{"type":2,"timestamp":2,"data":{"payload":{"screenName":"/cart"}}},"#,
                r#"{"type":3,"timestamp":null,"timestamp":"2","data":{"source":"3","x":null,"y":"7"}}],"viewport":{"height":800},"page":null}"#,
            ))
        );
        assert_eq!(
            project(br#"[{"t\u0079pe":4,"data":null}]"#).as_deref(),
            Some(r#"[{"type":4,"data":null}]"#)
        );
    }

    #[test]
    fn defers_legacy_shapes_and_malformed_dom_data_to_the_full_parser() {
        for input in [
            br#"{"events":null}"#.as_slice(),
            br#"[{"data":["legacy"]}]"#,
            br#"[{"type":2,"data":{"node":{"value":}}}]"#,
            br#"[{"type":2,"data":{"node":"\u0ZZZ"}}]"#,
            br#"[{"type":2}] trailing"#,
        ] {
            assert!(project(input).is_none(), "{input:?}");
        }
    }
}
