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
    DomEnvelope,
    DomEvents,
    DomEvent,
    DomEventData,
    DomAdds,
    DomAdd,
    DomNodes,
    DomNode,
    DomAttributes,
    ArrayLength,
}

enum Field {
    Raw,
    CursorPositions,
    Project(Shape),
    AttributePresence,
    KeyOnly,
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
            (Self::EventData, "positions") => Some(Field::CursorPositions),
            (
                Self::EventData,
                "source" | "type" | "x" | "y" | "width" | "height" | "payload" | "href" | "url"
                | "location" | "route" | "screen" | "screenName",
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
            (Self::DomEnvelope, "events") => Some(Field::Project(Self::DomEvents)),
            (Self::DomEnvelope, "page" | "viewport") => Some(Field::Raw),
            (Self::DomEvent, "timestamp" | "type") => Some(Field::Raw),
            (Self::DomEvent, "data") => Some(Field::Project(Self::DomEventData)),
            (Self::DomEventData, "source" | "width" | "height") => Some(Field::Raw),
            (Self::DomEventData | Self::DomAdd, "node") => Some(Field::Project(Self::DomNode)),
            (Self::DomEventData, "adds") => Some(Field::Project(Self::DomAdds)),
            (Self::DomEventData, "removes" | "texts" | "attributes") => {
                Some(Field::Project(Self::ArrayLength))
            }
            // The export hashes the event-data keys, including fields it never reads.
            (Self::DomEventData, _) => Some(Field::KeyOnly),
            (Self::DomNode, "type" | "tagName") => Some(Field::Raw),
            (Self::DomNode, "childNodes") => Some(Field::Project(Self::DomNodes)),
            (Self::DomNode, "attributes") => Some(Field::Project(Self::DomAttributes)),
            (Self::DomAttributes, "class") => Some(Field::Raw),
            (
                Self::DomAttributes,
                "value" | "placeholder" | "src" | "srcset" | "poster" | "href" | "xlink:href"
                | "data" | "rr_dataURL" | "alt" | "title" | "aria-label",
            ) => Some(Field::AttributePresence),
            (
                Self::DomAttributes,
                "data-rj-mask"
                | "data-rejourney-mask"
                | "data-private"
                | "data-rj-mask-media"
                | "data-rejourney-mask-media",
            ) => Some(Field::KeyOnly),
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
            Shape::Events | Shape::SdkEvents | Shape::DomEvents => de.deserialize_seq(self),
            Shape::Envelope
            | Shape::Event
            | Shape::SdkEnvelope
            | Shape::SdkEvent
            | Shape::DomEnvelope => de.deserialize_map(self),
            _ => de.deserialize_option(self),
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
        match self.shape {
            Shape::DomAdds | Shape::DomNodes | Shape::ArrayLength => de.deserialize_seq(self),
            _ => de.deserialize_map(self),
        }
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
            if matches!(field, Field::KeyOnly) {
                let encoded = serde_json::to_string(&key).map_err(serde::de::Error::custom)?;
                self.output.push_str(&encoded);
                self.output.push(':');
            } else {
                self.output.push('"');
                self.output.push_str(&key);
                self.output.push_str("\":");
            }
            match field {
                Field::Raw => self.output.push_str(map.next_value::<&RawValue>()?.get()),
                Field::CursorPositions => {
                    let positions = map.next_value::<&RawValue>()?.get();
                    if let Some(last) = numeric_cursor_tail(positions) {
                        self.output.push('[');
                        self.output.push_str(last);
                        self.output.push(']');
                    } else {
                        self.output.push_str(positions);
                    }
                }
                Field::KeyOnly => {
                    map.next_value::<IgnoredAny>()?;
                    self.output.push_str("null");
                }
                Field::AttributePresence => {
                    let value = map.next_value::<&RawValue>()?.get();
                    // Only nonempty strings and the exact mask marker affect these flags.
                    // An escaped three-character mask can occupy up to twenty bytes.
                    let projected = match value.as_bytes().first() {
                        Some(b'"') if value.len() > 20 => "\"x\"",
                        Some(b'"') => value,
                        _ => "null",
                    };
                    self.output.push_str(projected);
                }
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
        let element_shape = match self.shape {
            Shape::SdkEvents => Shape::SdkEvent,
            Shape::DomEvents => Shape::DomEvent,
            Shape::DomAdds => Shape::DomAdd,
            Shape::DomNodes => Shape::DomNode,
            Shape::ArrayLength => {
                while events.next_element::<IgnoredAny>()?.is_some() {
                    if self.output.len() != array_start {
                        self.output.push(',');
                    }
                    self.output.push_str("null");
                }
                self.output.push(']');
                return Ok(());
            }
            _ => Shape::Event,
        };
        loop {
            let previous_len = self.output.len();
            if previous_len != array_start {
                self.output.push(',');
            }
            let event = Project {
                shape: element_shape,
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

fn numeric_cursor_tail(positions: &str) -> Option<&str> {
    #[derive(Deserialize)]
    struct Coordinates {
        x: f64,
        y: f64,
    }

    // RawValue already validates the JSON. Only accept a complete object after
    // a comma that also ends the array. A nested object leaves a closing delimiter,
    // and a legacy coordinate that needs JavaScript coercion fails to deserialize.
    let contents = positions.strip_prefix('[')?.strip_suffix(']')?.trim_end();
    let (earlier, object) = contents.split_at(contents.rfind('{')?);
    earlier.trim_end().strip_suffix(',')?;
    let coordinates: Coordinates = serde_json::from_str(object).ok()?;
    (coordinates.x.is_finite() && coordinates.y.is_finite()).then_some(object)
}

pub fn project_web_attention(input: &[u8]) -> Option<String> {
    project(input, Shape::Envelope, Shape::Events)
}

pub fn project_sdk_events(input: &[u8]) -> Option<String> {
    project(input, Shape::SdkEnvelope, Shape::SdkEvents)
}

pub fn project_research_dom(input: &[u8]) -> Option<String> {
    project(input, Shape::DomEnvelope, Shape::DomEvents)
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
    use super::{
        numeric_cursor_tail, project_research_dom, project_sdk_events,
        project_web_attention as project,
    };

    #[test]
    fn reduces_only_paths_with_an_unambiguous_numeric_tail() {
        let input = r#"[{"x":1,"y":2}, {"x":-1.25,"y":2e3,"id":7,"timeOffset":0} ]"#;
        assert_eq!(
            numeric_cursor_tail(input),
            Some(r#"{"x":-1.25,"y":2e3,"id":7,"timeOffset":0}"#)
        );
        for raw in [
            r#"[{"x":1,"y":2}]"#,
            r#"[{"x":1,"y":2},{"x":"3","y":4}]"#,
            r#"[{"x":1,"y":2},{"x":null,"y":4}]"#,
            r#"[{"x":1,"y":2},{"y":4}]"#,
            r#"[{"x":1,"y":2},{"x":3,"y":4,"x":"invalid"}]"#,
            r#"[{"x":1,"y":2},{"x":1e400,"y":4}]"#,
            r#"[{"x":1,"y":2},{"extra":0,"inner":{"x":3,"y":4}}]"#,
            r#"[{"x":1,"y":2},[0,{"x":3,"y":4}]]"#,
            r#"[{"x":1,"y":2},",{\"x\":3,\"y\":4}"]"#,
            r#"[{"x":1,"y":2},{"x":3,"y":4},null]"#,
        ] {
            assert_eq!(numeric_cursor_tail(raw), None, "{raw}");
        }
    }

    #[test]
    fn preserves_dom_paths_and_mask_comparisons_while_discarding_unused_values() {
        let raw = br#"{"events":[null,{"type":"3","timestamp":5,"data":{"source":"0",
            "adds":[null,{"node":{"type":2,"tagName":"img","attributes":{
                "src":"\u002a\u002a\u002a","alt":"something much longer than the mask marker",
                "title":123,"data-private":false,"style":"omit style"},"childNodes":[null,
                {"type":3,"textContent":"omit text"}]}}],
            "attributes":[{"key":"omit value"}],"changed\u0022key":true,"texts":null}}]}"#;
        let projected = project_research_dom(raw).unwrap();
        let actual: serde_json::Value = serde_json::from_str(&projected).unwrap();
        assert_eq!(
            actual,
            serde_json::json!({"events":[null,{"type":"3","timestamp":5,"data":{
            "source":"0","adds":[null,{"node":{"type":2,"tagName":"img","attributes":{
                "src":"***","alt":"x","title":null,"data-private":null},"childNodes":[null,{"type":3}]}}],
            "attributes":[null],"changed\"key":null,"texts":null}}]})
        );
        assert_eq!(
            project_research_dom(br#"[{"data":{"adds":"legacy"}}]"#),
            None
        );
    }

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
