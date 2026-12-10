use memchr::memchr2;

/// A negative result lets the caller skip walking its parsed JSON object.
/// A positive result delegates field selection and clock correction to the
/// existing normalizer. JSON validation remains the caller's responsibility.
pub(crate) fn may_contain_future_timestamp(mut bytes: &[u8], threshold: f64) -> bool {
    while let Some((&first, rest)) = bytes.split_first() {
        match first {
            b'"' => {
                bytes = rest;
                loop {
                    let Some(end) = memchr2(b'"', b'\\', bytes) else {
                        return false;
                    };
                    if bytes[end] == b'"' {
                        bytes = &bytes[end + 1..];
                        break;
                    }
                    bytes = bytes.get(end + 2..).unwrap_or_default();
                }
            }
            b'0'..=b'9' | b'-' => {
                let prefix = rest
                    .iter()
                    .take_while(|byte| {
                        matches!(byte, b'0'..=b'9' | b'.' | b'e' | b'E' | b'+' | b'-')
                    })
                    .count()
                    + 1;
                if first != b'-'
                    && std::str::from_utf8(&bytes[..prefix])
                        .ok()
                        .and_then(|number| number.parse::<f64>().ok())
                        .is_some_and(|number| number > threshold)
                {
                    return true;
                }
                bytes = &bytes[prefix..];
            }
            _ => bytes = rest,
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_only_number_tokens_and_accepts_exponents() {
        assert!(!may_contain_future_timestamp(
            br#"{"escaped":"\" 9055555","x":10}"#,
            10.0
        ));
        assert!(may_contain_future_timestamp(
            br#"{"escaped":"\"","x":[1.101e1]}"#,
            10.0
        ));
        assert!(!may_contain_future_timestamp(br#"[10, -1e20, 2.5]"#, 10.0));
        assert!(may_contain_future_timestamp(br#"[null, 1e999]"#, 10.0));
    }
}
