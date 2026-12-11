use napi::{
    Env, Result, Task,
    bindgen_prelude::{AsyncTask, Buffer},
};
use napi_derive::napi;

const MAX_FIELDS: usize = 16_384;
const MAX_INPUT_BYTES: usize = 2 * 1024 * 1024;

fn encode(packed: &[u8], columns: usize, rows: usize) -> Option<Vec<u8>> {
    let expected_fields = columns.checked_mul(rows)?;
    if expected_fields == 0 || expected_fields > MAX_FIELDS || packed.len() > MAX_INPUT_BYTES {
        return None;
    }

    let mut output = Vec::with_capacity(packed.len() + expected_fields * 2 + 1);
    let mut column = 0;
    let mut fields = 0;
    for field in packed.split(|&byte| byte == 0) {
        fields += 1;
        if fields > expected_fields {
            // A literal NUL in a field adds a separator. Let JavaScript retain
            // the original fields and encode this batch without delimiters.
            return None;
        }
        output.push(b'"');
        let mut from = 0;
        for quote in memchr::memchr_iter(b'"', field) {
            output.extend_from_slice(&field[from..quote]);
            output.extend_from_slice(b"\"\"");
            from = quote + 1;
        }
        output.extend_from_slice(&field[from..]);
        output.push(b'"');
        column += 1;
        if column == columns {
            output.push(b'\n');
            column = 0;
        } else {
            output.push(b',');
        }
    }
    (fields == expected_fields).then_some(output)
}

pub struct EncodeSessionCsv {
    packed: Buffer,
    columns: usize,
    rows: usize,
}

impl Task for EncodeSessionCsv {
    type Output = Option<Vec<u8>>;
    type JsValue = Option<Buffer>;

    fn compute(&mut self) -> Result<Self::Output> {
        Ok(encode(&self.packed, self.columns, self.rows))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output.map(Buffer::from))
    }
}

#[napi]
pub fn encode_session_csv(packed: Buffer, columns: u32, rows: u32) -> AsyncTask<EncodeSessionCsv> {
    AsyncTask::new(EncodeSessionCsv {
        packed,
        columns: columns as usize,
        rows: rows as usize,
    })
}
