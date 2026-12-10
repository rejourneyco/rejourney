use serde::{
    Deserialize, Deserializer,
    de::{self, MapAccess, SeqAccess, Visitor, value::MapAccessDeserializer},
};
use std::fmt;

#[derive(Deserialize)]
struct NodeFields {
    #[serde(default)]
    children: Option<ChildCount>,
}

struct NodeCount(u32);

impl<'de> Deserialize<'de> for NodeCount {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct NodeVisitor;

        impl<'de> Visitor<'de> for NodeVisitor {
            type Value = NodeCount;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a hierarchy node object")
            }

            fn visit_map<M: MapAccess<'de>>(self, map: M) -> Result<NodeCount, M::Error> {
                let fields = NodeFields::deserialize(MapAccessDeserializer::new(map))?;
                count_node(fields.children).map(NodeCount)
            }
        }

        deserializer.deserialize_map(NodeVisitor)
    }
}

struct ChildCount(u32);

impl<'de> Deserialize<'de> for ChildCount {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ChildVisitor;

        impl<'de> Visitor<'de> for ChildVisitor {
            type Value = ChildCount;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("an array of hierarchy nodes")
            }

            fn visit_seq<S: SeqAccess<'de>>(self, mut nodes: S) -> Result<ChildCount, S::Error> {
                let mut total = 0_u32;
                while let Some(NodeCount(count)) = nodes.next_element()? {
                    total = total.checked_add(count).ok_or_else(too_many_nodes)?;
                }
                Ok(ChildCount(total))
            }
        }

        deserializer.deserialize_seq(ChildVisitor)
    }
}

fn too_many_nodes<E: de::Error>() -> E {
    E::custom("too many hierarchy nodes")
}

fn count_node<E: de::Error>(children: Option<ChildCount>) -> Result<u32, E> {
    children
        .map_or(0, |count| count.0)
        .checked_add(1)
        .ok_or_else(too_many_nodes)
}

#[derive(Deserialize)]
struct RootFields {
    #[serde(rename = "type")]
    kind: Option<String>,
    children: Option<ChildCount>,
}

struct Root(RootFields);

impl<'de> Deserialize<'de> for Root {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct RootVisitor;

        impl<'de> Visitor<'de> for RootVisitor {
            type Value = Root;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a hierarchy root object")
            }

            fn visit_map<M: MapAccess<'de>>(self, map: M) -> Result<Root, M::Error> {
                RootFields::deserialize(MapAccessDeserializer::new(map)).map(Root)
            }
        }

        deserializer.deserialize_map(RootVisitor)
    }
}

#[derive(Deserialize)]
struct Envelope {
    #[serde(rename = "rootElement")]
    root_element: Option<Root>,
    root: Option<Root>,
    #[serde(rename = "type")]
    kind: Option<String>,
    children: Option<ChildCount>,
}

pub(super) fn verify(input: &[u8]) -> Option<(u32, String)> {
    if input
        .iter()
        .copied()
        .find(|byte| !byte.is_ascii_whitespace())?
        != b'{'
    {
        return None;
    }
    let envelope = serde_json::from_slice::<Envelope>(input).ok()?;
    let fields = envelope.root_element.or(envelope.root).map_or_else(
        || RootFields {
            kind: envelope.kind,
            children: envelope.children,
        },
        |root| root.0,
    );
    Some((
        count_node::<serde_json::Error>(fields.children).ok()?,
        fields.kind.unwrap_or_else(|| "unknown".to_owned()),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_hierarchy_children_without_materializing_their_payload() {
        assert_eq!(verify(br#"{"rootElement":{"type":"Root","children":[{"children":[{}],"data":{"children":[{}]}},{}]},"root":{"type":"Ignored"}}"#), Some((4, "Root".to_owned())));
        assert_eq!(
            verify(br#"{"rootElement":null,"root":{"children":null}}"#),
            Some((1, "unknown".to_owned()))
        );
        assert_eq!(
            verify(br#"{"type":"View","children":[]}"#),
            Some((1, "View".to_owned()))
        );
    }

    #[test]
    fn defers_legacy_shapes_and_unverified_inputs() {
        for input in [
            br#"[]"#.as_slice(),
            br#"{"rootElement":[],"root":{}}"#,
            br#"{"root":{"children":[[],0,null]}}"#,
            br#"{"root":{"type":42}}"#,
            br#"{"root":{"children":[]},"root":{"children":[{}]}}"#,
            br#"{"root":{}} extra"#,
        ] {
            assert_eq!(verify(input), None);
        }
    }
}
