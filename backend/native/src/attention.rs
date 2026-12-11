use napi::{
    Env, Error, Result, Task,
    bindgen_prelude::{AsyncTask, Float64Array, Uint32Array},
};
use napi_derive::napi;

pub(crate) const COLUMNS: usize = 64;
pub(crate) const ROWS: usize = 128;
const TOUCH_FIELDS: usize = 4;

pub struct AttentionTouchScores {
    tiles: Uint32Array,
    touches: Float64Array,
    width: f64,
    height: f64,
    radius: f64,
}

impl Task for AttentionTouchScores {
    type Output = Vec<f64>;
    type JsValue = Float64Array;

    fn compute(&mut self) -> Result<Self::Output> {
        if !self.touches.len().is_multiple_of(TOUCH_FIELDS)
            || self
                .tiles
                .iter()
                .any(|&tile| tile as usize >= COLUMNS * ROWS)
        {
            return Err(Error::from_reason("Invalid mobile attention grid inputs"));
        }

        let mut scores = Vec::new();
        touch_scores(
            &self.tiles,
            &self.touches,
            self.width,
            self.height,
            self.radius,
            &mut scores,
        );
        Ok(scores)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output.into())
    }
}

pub(crate) fn touch_scores(
    tiles: &[u32],
    touches: &[f64],
    width: f64,
    height: f64,
    radius: f64,
    scores: &mut Vec<f64>,
) {
    scores.clear();
    scores.resize(tiles.len(), 0.0);
    let spread = 2.0 * radius * radius;
    for &[x, y, temporal, weight] in touches.as_chunks::<TOUCH_FIELDS>().0 {
        // Gaussian distance separates by axis. Compute exponentials once per
        // column and row instead of for every tile in every touch.
        let columns: [f64; COLUMNS] = std::array::from_fn(|column| {
            let dx = ((column as f64 + 0.5) / COLUMNS as f64 - x) * width;
            (-dx * dx / spread).exp()
        });
        let rows: [f64; ROWS] = std::array::from_fn(|row| {
            let dy = ((row as f64 + 0.5) / ROWS as f64 - y) * height;
            (-dy * dy / spread).exp()
        });
        for (&tile, score) in tiles.iter().zip(scores.iter_mut()) {
            let tile = tile as usize;
            *score += columns[tile % COLUMNS] * rows[tile / COLUMNS] * temporal * weight;
        }
    }
    for score in scores {
        *score = score.clamp(0.0, 2.0);
    }
}

#[napi]
pub fn compute_mobile_attention_touch_scores(
    tiles: Uint32Array,
    touches: Float64Array,
    width: f64,
    height: f64,
    radius: f64,
) -> AsyncTask<AttentionTouchScores> {
    AsyncTask::new(AttentionTouchScores {
        tiles,
        touches,
        width,
        height,
        radius,
    })
}
