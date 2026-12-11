use memchr::memchr2;

fn number_byte(byte: u8) -> bool {
    matches!(byte, b'0'..=b'9' | b'.' | b'e' | b'E' | b'+' | b'-')
}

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
            b'0'..=b'9' => {
                let mut integer = u64::from(first - b'0');
                let mut prefix = 1;
                // Most SDK numbers, including epoch milliseconds, fit exactly
                // in a double. Accumulate those while finding the token end.
                for &digit in rest.iter().take(14) {
                    if !digit.is_ascii_digit() {
                        break;
                    }
                    integer = integer * 10 + u64::from(digit - b'0');
                    prefix += 1;
                }
                if bytes.get(prefix).is_some_and(|&byte| number_byte(byte)) {
                    prefix += bytes[prefix..]
                        .iter()
                        .take_while(|&&byte| number_byte(byte))
                        .count();
                    if std::str::from_utf8(&bytes[..prefix])
                        .ok()
                        .and_then(|number| number.parse::<f64>().ok())
                        .is_some_and(|number| number > threshold)
                    {
                        return true;
                    }
                } else if integer as f64 > threshold {
                    return true;
                }
                bytes = &bytes[prefix..];
            }
            b'-' => {
                let length = rest.iter().take_while(|&&byte| number_byte(byte)).count();
                bytes = &rest[length..];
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

    #[test]
    fn compares_integer_tokens_and_floating_point_forms_at_the_same_boundary() {
        for token in [
            "0",
            "9",
            "1796968000123",
            "999999999999999",
            "1000000000000000",
            "9007199254740993",
            "1796968000123.25",
            "1.796968000123E+12",
            "179696800012325e-2",
        ] {
            let value = token.parse::<f64>().unwrap();
            let input = format!(r#"{{"text":"1e999","value":{token}}}"#);
            assert!(!may_contain_future_timestamp(input.as_bytes(), value));
            assert!(may_contain_future_timestamp(
                input.as_bytes(),
                value.next_down()
            ));
            assert!(!may_contain_future_timestamp(
                input.as_bytes(),
                value.next_up()
            ));
        }
    }
}
