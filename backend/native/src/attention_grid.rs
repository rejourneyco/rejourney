use crate::attention::{COLUMNS, ROWS, touch_scores};
use napi::{
    Env, Error, Result, Task,
    bindgen_prelude::{AsyncTask, Float64Array, Uint32Array},
};
use napi_derive::napi;

const TILE_COUNT: usize = COLUMNS * ROWS;
const TOUCH_RADIUS: f64 = 44.0;
const TOUCH_LOOKAHEAD: f64 = 337.0;
const TOUCH_WINDOW: f64 = 1200.0;
const TOUCH_TEMPORAL_SIGMA: f64 = 300.0;
const TOUCH_FIELDS: usize = 4;
const INTERVAL_FIELDS: usize = 3;
const SOFTMAX_TEMPERATURE: f64 = 0.75;
const NATIVE_TOUCH_SCORE_MIN_PAIRS: usize = 8192;

#[napi(object)]
pub struct AttentionGridFeatures {
    pub candidates: Uint32Array,
    pub exposure: Float64Array,
    pub aoi_exposure: Float64Array,
    pub saliency: Float64Array,
    pub suppression: Float64Array,
    pub position_prior: Float64Array,
}

#[napi(object)]
pub struct AttentionGridState {
    pub previous: Float64Array,
    pub exposed_at: Float64Array,
    pub raw: Float64Array,
    pub dwell: Float64Array,
    pub touch: Float64Array,
}

#[napi(object)]
pub struct AttentionGridInput {
    pub features: AttentionGridFeatures,
    pub state: AttentionGridState,
    pub touches: Float64Array,
    pub intervals: Float64Array,
    pub width: f64,
    pub height: f64,
    pub use_separable_touch_scores: bool,
}

pub struct GridState {
    previous: Vec<f64>,
    exposed_at: Vec<f64>,
    raw: Vec<f64>,
    dwell: Vec<f64>,
    touch: Vec<f64>,
}

struct Entry {
    index: usize,
    z: f64,
    lookahead: f64,
    return_dwell: f64,
}

pub(crate) struct Candidates {
    pub(crate) indices: Vec<u32>,
    seen: Vec<bool>,
}

impl Candidates {
    pub(crate) fn new() -> Self {
        Self {
            indices: Vec::with_capacity(TILE_COUNT),
            seen: vec![false; TILE_COUNT],
        }
    }

    fn reset(&mut self, base: &[u32]) {
        self.indices.clear();
        self.seen.fill(false);
        for &index in base {
            self.add(index as usize);
        }
    }

    pub(crate) fn add(&mut self, index: usize) {
        if !self.seen[index] {
            self.seen[index] = true;
            self.indices.push(index as u32);
        }
    }

    fn add_touch(&mut self, x: f64, y: f64, column_radius: usize, row_radius: usize) {
        let column = (x.clamp(0.004, 0.996) * COLUMNS as f64) as usize;
        let row = (y.clamp(0.004, 0.996) * ROWS as f64) as usize;
        for r in row.saturating_sub(row_radius)..=row.saturating_add(row_radius).min(ROWS - 1) {
            for c in column.saturating_sub(column_radius)
                ..=column.saturating_add(column_radius).min(COLUMNS - 1)
            {
                self.add(r * COLUMNS + c);
            }
        }
    }
}

fn direct_touch_score(index: usize, touches: &[f64], width: f64, height: f64) -> f64 {
    let x = (index % COLUMNS) as f64 + 0.5;
    let y = (index / COLUMNS) as f64 + 0.5;
    let mut value = 0.0;
    for &[touch_x, touch_y, temporal, weight] in touches.as_chunks::<TOUCH_FIELDS>().0 {
        let dx = (x / COLUMNS as f64 - touch_x) * width;
        let dy = (y / ROWS as f64 - touch_y) * height;
        let spatial = (-(dx * dx + dy * dy) / (2.0 * TOUCH_RADIUS * TOUCH_RADIUS)).exp();
        value += spatial * temporal * weight;
    }
    value.clamp(0.0, 2.0)
}

fn continuity(index: usize, previous: &[f64], previous_max: f64) -> f64 {
    if previous_max <= 0.0 {
        return 0.0;
    }
    let row = index / COLUMNS;
    let column = index % COLUMNS;
    let mut value = previous[index];
    for r in row.saturating_sub(1)..=(row + 1).min(ROWS - 1) {
        for c in column.saturating_sub(1)..=(column + 1).min(COLUMNS - 1) {
            value = value.max(previous[r * COLUMNS + c] * 0.35);
        }
    }
    (value / previous_max).clamp(0.0, 1.0)
}

fn valid(input: &AttentionGridInput) -> bool {
    let features = &input.features;
    let state = &input.state;
    input.width.is_finite()
        && input.width > 0.0
        && input.height.is_finite()
        && input.height > 0.0
        && input.touches.len().is_multiple_of(TOUCH_FIELDS)
        && input.intervals.len().is_multiple_of(INTERVAL_FIELDS)
        && features
            .candidates
            .iter()
            .all(|&index| (index as usize) < TILE_COUNT)
        && [
            features.exposure.len(),
            features.aoi_exposure.len(),
            features.saliency.len(),
            features.suppression.len(),
            features.position_prior.len(),
            state.previous.len(),
            state.exposed_at.len(),
            state.raw.len(),
            state.dwell.len(),
            state.touch.len(),
        ]
        .iter()
        .all(|&len| len == TILE_COUNT)
}

fn score(input: &AttentionGridInput) -> Result<GridState> {
    if !valid(input) {
        return Err(Error::from_reason("Invalid mobile attention grid"));
    }
    let features = &input.features;
    let column_radius =
        (TOUCH_RADIUS * 3.0 / input.width.max(1.0) * COLUMNS as f64).ceil() as usize;
    let row_radius = (TOUCH_RADIUS * 3.0 / input.height.max(1.0) * ROWS as f64).ceil() as usize;
    let prior_z: Vec<f64> = (0..TILE_COUNT)
        .map(|index| {
            1.7 * (features.exposure[index] + 0.01).ln()
                + 1.85 * features.saliency[index]
                + 0.72 * features.position_prior[index]
        })
        .collect();
    let mut state = GridState {
        previous: input.state.previous.to_vec(),
        exposed_at: input.state.exposed_at.to_vec(),
        raw: input.state.raw.to_vec(),
        dwell: input.state.dwell.to_vec(),
        touch: input.state.touch.to_vec(),
    };
    let mut candidates = Candidates::new();
    let mut relevant_touches = Vec::new();
    let mut entries: Vec<Entry> = Vec::with_capacity(TILE_COUNT);
    let mut scores = Vec::with_capacity(TILE_COUNT);

    for &[mid, engaged_ms, scroll_velocity] in input.intervals.as_chunks::<INTERVAL_FIELDS>().0 {
        candidates.reset(&features.candidates);
        relevant_touches.clear();
        for &[timestamp, x, y, weight] in input.touches.as_chunks::<TOUCH_FIELDS>().0 {
            let delta = timestamp - mid - TOUCH_LOOKAHEAD;
            if delta.abs() <= TOUCH_WINDOW {
                let temporal =
                    (-(delta * delta) / (2.0 * TOUCH_TEMPORAL_SIGMA * TOUCH_TEMPORAL_SIGMA)).exp();
                relevant_touches.extend_from_slice(&[x, y, temporal, weight]);
                candidates.add_touch(x, y, column_radius, row_radius);
            }
        }
        let previous_max = state.previous.iter().copied().fold(0.0_f64, f64::max);
        if previous_max > 0.0 {
            let threshold = previous_max * 0.12;
            for (index, &probability) in state.previous.iter().enumerate() {
                if probability > threshold {
                    candidates.add(index);
                }
            }
        }

        let separable = input.use_separable_touch_scores
            && candidates.indices.len() * (relevant_touches.len() / TOUCH_FIELDS)
                >= NATIVE_TOUCH_SCORE_MIN_PAIRS;
        if separable {
            touch_scores(
                &candidates.indices,
                &relevant_touches,
                input.width,
                input.height,
                TOUCH_RADIUS,
                &mut scores,
            );
        }
        entries.clear();
        let mut max_z = f64::NEG_INFINITY;
        for (offset, &index) in candidates.indices.iter().enumerate() {
            let index = index as usize;
            let exposure = features.exposure[index];
            let touch_lookahead = if separable {
                scores[offset]
            } else {
                direct_touch_score(index, &relevant_touches, input.width, input.height)
            };
            let continuity = continuity(index, &state.previous, previous_max);
            if exposure <= 0.0 && touch_lookahead <= 0.01 && continuity <= 0.01 {
                continue;
            }
            let away = if state.exposed_at[index] > 0.0 {
                mid - state.exposed_at[index]
            } else {
                0.0
            };
            let return_dwell =
                if features.aoi_exposure[index] > 0.05 && away > 1500.0 && away < 60_000.0 {
                    (away / 5000.0).clamp(0.0, 1.0)
                } else {
                    0.0
                };
            let z =
                prior_z[index] + 1.05 * touch_lookahead + 0.55 * continuity + 0.45 * return_dwell
                    - 1.05 * features.suppression[index];
            if !z.is_finite() {
                return Err(Error::from_reason("Nonfinite mobile attention score"));
            }
            max_z = max_z.max(z);
            entries.push(Entry {
                index,
                z,
                lookahead: touch_lookahead,
                return_dwell,
            });
        }
        if entries.is_empty() {
            continue;
        }

        let mut denominator = 0.0;
        for entry in &mut entries {
            entry.z = ((entry.z - max_z) / SOFTMAX_TEMPERATURE).exp();
            denominator += entry.z;
        }
        state.previous.fill(0.0);
        let stability = (-scroll_velocity.abs() / 1200.0).exp().clamp(0.15, 1.0);
        for entry in &entries {
            let probability = entry.z / denominator;
            let contribution = engaged_ms * stability * probability;
            let index = entry.index;
            state.previous[index] = probability;
            state.raw[index] += contribution;
            state.dwell[index] += contribution;
            if entry.lookahead > 0.05 {
                state.touch[index] += contribution * entry.lookahead.min(1.0);
            }
            if entry.return_dwell > 0.0 && contribution > 0.0 {
                state.raw[index] += contribution * 0.08 * entry.return_dwell;
            }
        }
        for &index in features.candidates.iter() {
            let index = index as usize;
            if features.aoi_exposure[index] > 0.05 {
                state.exposed_at[index] = mid;
            }
        }
    }
    Ok(state)
}

pub struct ScoreAttentionGrid(AttentionGridInput);

impl Task for ScoreAttentionGrid {
    type Output = GridState;
    type JsValue = AttentionGridState;

    fn compute(&mut self) -> Result<Self::Output> {
        score(&self.0)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(AttentionGridState {
            previous: output.previous.into(),
            exposed_at: output.exposed_at.into(),
            raw: output.raw.into(),
            dwell: output.dwell.into(),
            touch: output.touch.into(),
        })
    }
}

#[napi]
pub fn score_mobile_attention_grid(input: AttentionGridInput) -> AsyncTask<ScoreAttentionGrid> {
    AsyncTask::new(ScoreAttentionGrid(input))
}
