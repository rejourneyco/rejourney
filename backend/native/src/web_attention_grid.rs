use napi::{
    Env, Error, Result, Task,
    bindgen_prelude::{AsyncTask, Float64Array},
};
use napi_derive::napi;

const COLUMNS: usize = 64;
const ROWS: usize = 160;
const DEPTH_BUCKETS: usize = 100;
const SIGNAL_FIELDS: usize = 8;
const BUCKET_FIELDS: usize = 6;
const READ_CELL_FIELDS: usize = 4;

#[napi(object)]
pub struct WebAttentionSurface {
    pub buckets: Float64Array,
    pub depth: Float64Array,
}

pub struct Surface {
    bucket_offsets: Vec<usize>,
    buckets: Vec<f64>,
    depth: Vec<f64>,
}

impl Surface {
    fn new() -> Self {
        Self {
            bucket_offsets: vec![usize::MAX; COLUMNS * ROWS],
            buckets: Vec::new(),
            depth: vec![0.0; DEPTH_BUCKETS],
        }
    }

    fn add(&mut self, kind: f64, x: f64, y: f64, weight: f64, dwell: f64) {
        let x = x.clamp(0.004, 0.996);
        let y = y.clamp(0.004, 0.996);
        if dwell > 0.0 {
            self.depth[(y * DEPTH_BUCKETS as f64) as usize] += dwell;
        }
        if weight <= 0.0 {
            return;
        }

        let key = (y * ROWS as f64) as usize * COLUMNS + (x * COLUMNS as f64) as usize;
        let offset = &mut self.bucket_offsets[key];
        if *offset == usize::MAX {
            // Keep first insertion order to preserve tie ordering in the dashboard.
            *offset = self.buckets.len();
            self.buckets.extend([0.0; BUCKET_FIELDS]);
        }
        let bucket = &mut self.buckets[*offset..*offset + BUCKET_FIELDS];
        bucket[0] += x * weight;
        bucket[1] += y * weight;
        bucket[2] += weight;
        if kind == 2.0 {
            bucket[3] += weight;
        }
        if kind == 1.0 {
            bucket[4] += weight;
        }
        bucket[5] += dwell;
    }

    fn add_read_band(
        &mut self,
        signal: &[f64; SIGNAL_FIELDS],
        cells: &[[f64; READ_CELL_FIELDS]],
        normalizer: f64,
    ) {
        let [
            _,
            scroll_x,
            scroll_y,
            weight,
            page_width,
            page_height,
            viewport_width,
            viewport_height,
        ] = *signal;
        if weight <= 0.0
            || page_width <= 0.0
            || page_height <= 0.0
            || viewport_width <= 0.0
            || viewport_height <= 0.0
        {
            return;
        }
        for &[column, row, row_weight, column_weight] in cells {
            let cell_weight = (weight * row_weight * column_weight) / normalizer;
            if cell_weight > 0.0 {
                let x = (viewport_width * column + scroll_x).clamp(0.0, page_width) / page_width;
                let y = (viewport_height * row + scroll_y).clamp(0.0, page_height) / page_height;
                self.add(0.0, x, y, cell_weight, cell_weight);
            }
        }
    }
}

pub struct AccumulateWebAttention {
    signals: Float64Array,
    read_cells: Float64Array,
    normalizer: f64,
}

impl Task for AccumulateWebAttention {
    type Output = Surface;
    type JsValue = WebAttentionSurface;

    fn compute(&mut self) -> Result<Surface> {
        let (signals, tail) = self.signals.as_chunks::<SIGNAL_FIELDS>();
        let (cells, cell_tail) = self.read_cells.as_chunks::<READ_CELL_FIELDS>();
        if !tail.is_empty()
            || !cell_tail.is_empty()
            || !self.normalizer.is_finite()
            || self.normalizer <= 0.0
            || cells.is_empty()
            || cells.len() > 128
            || self
                .read_cells
                .iter()
                .any(|v| !v.is_finite() || !(0.0..=1.0).contains(v))
        {
            return Err(Error::from_reason("Invalid web attention configuration"));
        }
        let mut surface = Surface::new();
        for signal in signals {
            let [kind, x, y, weight, dwell, ..] = *signal;
            if !signal.iter().all(|value| value.is_finite()) {
                return Err(Error::from_reason("Nonfinite web attention signal"));
            }
            match kind {
                0.0 | 1.0 | 2.0 => surface.add(kind, x, y, weight, dwell),
                3.0 => surface.add_read_band(signal, cells, self.normalizer),
                _ => return Err(Error::from_reason("Unknown web attention signal")),
            }
        }
        Ok(surface)
    }

    fn resolve(&mut self, _env: Env, output: Surface) -> Result<WebAttentionSurface> {
        Ok(WebAttentionSurface {
            buckets: output.buckets.into(),
            depth: output.depth.into(),
        })
    }
}

#[napi]
pub fn accumulate_web_attention(
    signals: Float64Array,
    read_cells: Float64Array,
    normalizer: f64,
) -> AsyncTask<AccumulateWebAttention> {
    AsyncTask::new(AccumulateWebAttention {
        signals,
        read_cells,
        normalizer,
    })
}
