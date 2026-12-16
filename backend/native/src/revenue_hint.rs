//! Advisory scheduling only. Revenue attribution stays in the regular importer.
use serde::Deserialize;
use serde_json::value::RawValue;

#[derive(Deserialize)]
struct Row<'a> {
    #[serde(borrow)]
    name: Option<&'a RawValue>,
    #[serde(borrow, rename = "type")]
    kind: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct Envelope<'a> {
    #[serde(borrow)]
    events: Vec<Row<'a>>,
}

// Most uploads have no purchase or refund. Avoid allocating a second JSON
// representation on those files. Escaped or Unicode names need a decoded check.
fn could_match(bytes: &[u8], name: &str) -> bool {
    if !name.is_ascii() || name.contains(['"', '\\', '/']) {
        return true;
    }
    let first = name.as_bytes()[0];
    memchr::memchr2_iter(
        first.to_ascii_lowercase(),
        first.to_ascii_uppercase(),
        bytes,
    )
    .any(|i| {
        bytes
            .get(i..i + name.len())
            .is_some_and(|part| part.eq_ignore_ascii_case(name.as_bytes()))
    })
}

fn matches_rows(rows: &[Row<'_>], names: &[String]) -> bool {
    rows.iter().any(|row| {
        // Same precedence as NULLIF(event->>'name', '') followed by 'type'.
        let raw = row.name.filter(|n| n.get() != "\"\"").or(row.kind);
        let Some(value) = raw.and_then(|v| serde_json::from_str::<String>(v.get()).ok()) else {
            return false;
        };
        names.iter().any(|name| {
            value.eq_ignore_ascii_case(name)
                || (!value.is_ascii() && value.to_lowercase() == name.to_lowercase())
        })
    })
}

pub(crate) fn matches(bytes: &[u8], names: &[String]) -> bool {
    if bytes.len() > 128 * 1024
        || names.is_empty()
        || names.len() > 2
        || names.iter().any(|name| name.is_empty() || name.len() > 128)
    {
        return false;
    }
    if !names.iter().any(|name| could_match(bytes, name))
        && memchr::memmem::find(bytes, br"\u").is_none()
    {
        return false;
    }
    match bytes.iter().find(|b| !b.is_ascii_whitespace()) {
        Some(b'[') => serde_json::from_slice::<Vec<Row<'_>>>(bytes)
            .is_ok_and(|rows| matches_rows(&rows, names)),
        Some(b'{') => serde_json::from_slice::<Envelope<'_>>(bytes)
            .is_ok_and(|v| matches_rows(&v.events, names)),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::matches;

    #[test]
    fn matches_only_configured_top_level_event_names() {
        let names = ["purchase_completed".to_string(), "refund".to_string()];
        for body in [
            br#"[{"name":"Purchase_Completed","type":4}]"#.as_slice(),
            br#"{"events":[{"type":"other"},{"type":"ref\u0075nd"}]}"#,
            br#"[{"name":"","type":"REFUND"}]"#,
            br#"[{"name":null,"type":"refund"}]"#,
        ] {
            assert!(matches(body, &names));
        }
        for body in [
            br#"[{"name":"purchase_completed_later"}]"#.as_slice(),
            br#"[{"name":"unrelated","type":"refund"}]"#,
            br#"{"name":"refund","events":[{"data":{"name":"refund"}}]}"#,
            br#"[{"name":"refund","name":"x"}]"#,
            br#"[{"name":"refund"}]!"#,
            br#"[{"type":{"name":"refund"}}]"#,
            br#"[]"#,
        ] {
            assert!(!matches(body, &names));
        }
    }

    #[test]
    fn bounds_advisory_work_and_accepts_non_ascii_names() {
        let body = "[{\"name\":\"Été\"}]".as_bytes();
        assert!(matches(body, &["été".to_string()]));
        assert!(!matches(body, &[]));
        assert!(!matches(body, &[String::new()]));
        assert!(!matches(
            body,
            &["été".to_string(), "a".to_string(), "b".to_string()]
        ));
        assert!(!matches(body, &["x".repeat(129)]));
        let mut big = body.to_vec();
        big.resize(128 * 1024 + 1, b' ');
        assert!(!matches(&big, &["été".to_string()]));
    }
}
