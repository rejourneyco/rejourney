use napi::{
    Env, Error, Result, Task,
    bindgen_prelude::{AsyncTask, Buffer},
};
use napi_derive::napi;
use ring::hmac;

const IDENTIFIER_BYTES: usize = 10;
const MAX_BATCH_SIZE: usize = 4096;

pub struct HashResearchIdentifiers {
    secret: Buffer,
    messages: Vec<String>,
}

impl Task for HashResearchIdentifiers {
    type Output = Vec<u8>;
    type JsValue = Buffer;

    fn compute(&mut self) -> Result<Self::Output> {
        if self.messages.len() > MAX_BATCH_SIZE {
            return Err(Error::from_reason("Research identifier batch too large"));
        }
        // The expanded signing key stays within this task. Each export still
        // uses the same HMAC-SHA256 key and 20-character identifier format.
        let key = hmac::Key::new(hmac::HMAC_SHA256, &self.secret);
        let mut bytes = Vec::with_capacity(IDENTIFIER_BYTES * self.messages.len());
        for message in &self.messages {
            let digest = hmac::sign(&key, message.as_bytes());
            bytes.extend_from_slice(&digest.as_ref()[..IDENTIFIER_BYTES]);
        }
        Ok(bytes)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(Buffer::from(output))
    }
}

#[napi]
pub fn hash_research_identifiers(
    secret: Buffer,
    messages: Vec<String>,
) -> AsyncTask<HashResearchIdentifiers> {
    AsyncTask::new(HashResearchIdentifiers { secret, messages })
}
