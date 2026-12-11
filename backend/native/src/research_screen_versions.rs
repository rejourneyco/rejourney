use napi::{
    Env, Error, Result, Task,
    bindgen_prelude::{AsyncTask, Buffer, Uint32Array},
};
use napi_derive::napi;
use ring::hmac;
use std::{collections::HashMap, fmt::Write};

const MAX_ELEMENTS: usize = 250_000;
const MAX_FRAMES: usize = 16_384;
const ELEMENT_FIELDS: usize = 10;
const NULL_BUCKET: u32 = u32::MAX;
const UNREPRESENTABLE_BUCKET: u32 = u32::MAX - 1;
const DIGEST_BYTES: usize = 12;

#[napi(object)]
pub struct StructuralVersion {
    pub frame_index: u32,
    pub signature: String,
    pub added: u32,
    pub removed: u32,
}

fn hex_signature(digest: &[u8; DIGEST_BYTES]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut text = String::with_capacity(DIGEST_BYTES * 2);
    for &value in digest {
        text.push(char::from(HEX[usize::from(value >> 4)]));
        text.push(char::from(HEX[usize::from(value & 15)]));
    }
    text
}

fn format_token(fields: &[u32; ELEMENT_FIELDS - 1], names: &[String]) -> Option<String> {
    let mut token = names.get(fields[0] as usize)?.clone();
    for &field in &fields[1..3] {
        token.push(':');
        token.push_str(names.get(field as usize)?);
    }
    for &bucket in &fields[3..] {
        token.push(':');
        match bucket {
            UNREPRESENTABLE_BUCKET => return None,
            NULL_BUCKET => (),
            value => write!(&mut token, "{value}").ok()?,
        }
    }
    Some(token)
}

fn difference(previous: &[u32], current: &[u32]) -> (u32, u32) {
    let (mut i, mut j, mut shared) = (0, 0, 0);
    while i < previous.len() && j < current.len() {
        match previous[i].cmp(&current[j]) {
            std::cmp::Ordering::Less => i += 1,
            std::cmp::Ordering::Greater => j += 1,
            std::cmp::Ordering::Equal => {
                shared += 1;
                i += 1;
                j += 1;
            }
        }
    }
    (
        (current.len() - shared) as u32,
        (previous.len() - shared) as u32,
    )
}

fn summarize(
    secret: &[u8],
    prefix: &str,
    screens: &[String],
    names: &[String],
    frames: &[u32],
    elements: &[u32],
    group_count: usize,
) -> Option<Vec<StructuralVersion>> {
    let (frames, frame_tail) = frames.as_chunks::<2>();
    let (elements, element_tail) = elements.as_chunks::<ELEMENT_FIELDS>();
    if !frame_tail.is_empty()
        || !element_tail.is_empty()
        || names
            .iter()
            .any(|name| !name.is_ascii() || name.contains([':', '|']))
    {
        return None;
    }

    let mut groups = vec![Vec::<u32>::new(); group_count];
    let mut ids = HashMap::new();
    let mut tokens = Vec::new();
    for row in elements {
        let (group, fields) = row.split_first()?;
        let fields: &[u32; ELEMENT_FIELDS - 1] = fields.try_into().ok()?;
        let token_id = match ids.entry(*fields) {
            std::collections::hash_map::Entry::Occupied(entry) => *entry.get(),
            std::collections::hash_map::Entry::Vacant(entry) => {
                let id = tokens.len() as u32;
                tokens.push(format_token(fields, names)?);
                *entry.insert(id)
            }
        };
        groups.get_mut(*group as usize)?.push(token_id);
    }

    // ASCII tokens sort identically to JavaScript strings. Rank each unique
    // token once, then compare frame structures using their numeric ranks.
    let mut order: Vec<_> = (0..tokens.len()).collect();
    order.sort_unstable_by(|&left, &right| tokens[left].cmp(&tokens[right]));
    let mut ranks = vec![0; tokens.len()];
    for (rank, &id) in order.iter().enumerate() {
        ranks[id] = rank as u32;
    }
    for group in &mut groups {
        for token in group.iter_mut() {
            *token = ranks[*token as usize];
        }
        group.sort_unstable();
        group.dedup();
    }

    let key = hmac::Key::new(hmac::HMAC_SHA256, secret);
    let mut previous = vec![None::<(usize, [u8; DIGEST_BYTES])>; screens.len()];
    let mut versions = Vec::new();
    for (index, &[group, screen]) in frames.iter().enumerate() {
        let group = group as usize;
        let current = groups.get(group)?;
        let screen = screen as usize;
        let previous_slot = previous.get_mut(screen)?;
        let last = *previous_slot;
        if last.is_some_and(|(prior_group, _)| groups[prior_group] == *current) {
            continue;
        }
        let mut signer = hmac::Context::with_key(&key);
        signer.update(prefix.as_bytes());
        signer.update(screens[screen].as_bytes());
        signer.update(b":");
        for (position, &rank) in current.iter().enumerate() {
            if position > 0 {
                signer.update(b"|");
            }
            signer.update(tokens[order[rank as usize]].as_bytes());
        }
        let signed = signer.sign();
        let digest: [u8; DIGEST_BYTES] = signed.as_ref()[..DIGEST_BYTES].try_into().ok()?;
        if last.is_some_and(|(_, signature)| signature == digest) {
            continue;
        }

        let (added, removed) = last.map_or((current.len() as u32, 0), |(prior_group, _)| {
            difference(&groups[prior_group], current)
        });
        versions.push(StructuralVersion {
            frame_index: index as u32,
            signature: hex_signature(&digest),
            added,
            removed,
        });
        *previous_slot = Some((group, digest));
    }

    Some(versions)
}

pub struct ScreenVersionsTask {
    secret: Buffer,
    prefix: String,
    screens: Vec<String>,
    names: Vec<String>,
    frames: Vec<u32>,
    elements: Vec<u32>,
    group_count: usize,
}

impl Task for ScreenVersionsTask {
    type Output = Option<Vec<StructuralVersion>>;
    type JsValue = Option<Vec<StructuralVersion>>;

    fn compute(&mut self) -> Result<Self::Output> {
        Ok(summarize(
            &self.secret,
            &self.prefix,
            &self.screens,
            &self.names,
            &self.frames,
            &self.elements,
            self.group_count,
        ))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn build_research_screen_versions(
    secret: Buffer,
    prefix: String,
    screens: Vec<String>,
    names: Vec<String>,
    frames: Uint32Array,
    elements: Uint32Array,
    group_count: u32,
) -> Result<AsyncTask<ScreenVersionsTask>> {
    if elements.len() > MAX_ELEMENTS * ELEMENT_FIELDS
        || frames.len() > MAX_FRAMES * 2
        || screens.len() > MAX_FRAMES
        || group_count as usize > MAX_FRAMES
    {
        return Err(Error::from_reason(
            "Research screen structure exceeds native limits",
        ));
    }
    Ok(AsyncTask::new(ScreenVersionsTask {
        secret,
        prefix,
        screens,
        names,
        frames: frames.to_vec(),
        elements: elements.to_vec(),
        group_count: group_count as usize,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deduplicates_sorted_tokens_and_preserves_previous_screen_structure() {
        let names = ["hierarchy", "control", "surface"].map(str::to_owned);
        let screens = ["home".to_owned()];
        let element = |group, depth| {
            [
                group,
                0,
                1,
                2,
                depth,
                NULL_BUCKET,
                NULL_BUCKET,
                NULL_BUCKET,
                NULL_BUCKET,
                NULL_BUCKET,
            ]
        };
        let elements = [element(0, 0), element(0, 0), element(1, 2), element(1, 0)].concat();
        let versions = summarize(
            b"fixture",
            "project:screen-structure:",
            &screens,
            &names,
            &[0, 0, 1, 0, 1, 0, 0, 0],
            &elements,
            2,
        )
        .unwrap();

        assert_eq!(
            versions
                .iter()
                .map(|row| row.frame_index)
                .collect::<Vec<_>>(),
            [0, 1, 3]
        );
        assert_eq!((versions[1].added, versions[1].removed), (1, 0));
        assert_eq!((versions[2].added, versions[2].removed), (0, 1));
        let key = hmac::Key::new(hmac::HMAC_SHA256, b"fixture");
        let expected = hmac::sign(
            &key,
            b"project:screen-structure:home:hierarchy:control:surface:0:::::",
        );
        let bytes: &[u8; DIGEST_BYTES] = expected.as_ref()[..DIGEST_BYTES].try_into().unwrap();
        assert_eq!(versions[0].signature, hex_signature(bytes));
        assert_eq!(versions[2].signature, versions[0].signature);
    }

    #[test]
    fn defers_noncanonical_string_fields_and_numeric_buckets() {
        let screens = ["home".to_owned()];
        let frames = [0, 0];
        let elements = [0; ELEMENT_FIELDS];
        assert!(
            summarize(
                b"k",
                "p:",
                &screens,
                &["a:b".to_owned()],
                &frames,
                &elements,
                1
            )
            .is_none()
        );
        let mut invalid = elements;
        invalid[4] = UNREPRESENTABLE_BUCKET;
        assert!(
            summarize(
                b"k",
                "p:",
                &screens,
                &["a".to_owned()],
                &frames,
                &invalid,
                1
            )
            .is_none()
        );
    }
}
