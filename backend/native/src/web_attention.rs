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
            Shape::Events => de.deserialize_seq(self),
            Shape::Envelope | Shape::Event => de.deserialize_map(self),
            Shape::EventData => de.deserialize_option(self),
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
        loop {
            let previous_len = self.output.len();
            if previous_len != array_start {
                self.output.push(',');
            }
            let event = Project {
                shape: Shape::Event,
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

pub fn project(input: &[u8]) -> Option<String> {
    let shape = match input.iter().find(|byte| !byte.is_ascii_whitespace())? {
        b'{' => Shape::Envelope,
        b'[' => Shape::Events,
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
    use super::project;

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
