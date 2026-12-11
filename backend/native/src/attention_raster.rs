use crate::attention::{COLUMNS, ROWS};
use crate::attention_grid::Candidates;
use napi::{
    Env, Error, Result, Task,
    bindgen_prelude::{AsyncTask, Float64Array, Uint32Array},
};
use napi_derive::napi;

const TILE_COUNT: usize = COLUMNS * ROWS;
const AREA_FIELDS: usize = 13;
const BASE_EXPOSURE: f64 = 0.22;

#[napi(object)]
pub struct MobileAttentionRaster {
    pub candidates: Uint32Array,
    pub exposure: Float64Array,
    pub aoi_exposure: Float64Array,
    pub saliency: Float64Array,
    pub suppression: Float64Array,
    pub normalized: bool,
}

pub struct RasterizeMobileAttention {
    areas: Float64Array,
    width: f64,
    height: f64,
    normalize: bool,
}

#[derive(Clone, Copy, Default)]
struct Sample {
    overlap: f64,
    distance_squared: f64,
}

fn axis(
    samples: &mut [Sample],
    first: usize,
    last: usize,
    tile_size: f64,
    origin: f64,
    length: f64,
    spread: f64,
) {
    let end = origin + length;
    for (index, sample) in samples.iter_mut().enumerate().take(last + 1).skip(first) {
        let start = index as f64 * tile_size;
        let center = start + tile_size / 2.0;
        let distance = if center < origin {
            origin - center
        } else if center > end {
            center - end
        } else {
            0.0
        };
        let normalized = distance / spread;
        *sample = Sample {
            overlap: (end.min(start + tile_size) - origin.max(start)).max(0.0),
            distance_squared: normalized * normalized,
        };
    }
}

fn normalize_signal(signal: &mut [f64]) {
    let max = signal.iter().copied().fold(0.0, f64::max);
    if max > 0.0 {
        for value in signal {
            *value /= max;
        }
    }
}

impl Task for RasterizeMobileAttention {
    type Output = MobileAttentionRaster;
    type JsValue = MobileAttentionRaster;

    fn compute(&mut self) -> Result<Self::Output> {
        let (areas, remainder) = self.areas.as_chunks::<AREA_FIELDS>();
        if !remainder.is_empty()
            || !self.width.is_finite()
            || self.width <= 0.0
            || !self.height.is_finite()
            || self.height <= 0.0
        {
            return Err(Error::from_reason("Invalid mobile attention raster"));
        }
        let tile_width = self.width / COLUMNS as f64;
        let tile_height = self.height / ROWS as f64;
        let tile_area = tile_width * tile_height;
        if !tile_area.is_finite() || tile_area <= 0.0 {
            return Err(Error::from_reason("Invalid mobile attention viewport"));
        }

        let mut candidates = Candidates::new();
        for row in (1..ROWS).step_by(4) {
            for column in (1..COLUMNS).step_by(4) {
                candidates.add(row * COLUMNS + column);
            }
        }
        let mut exposure = vec![BASE_EXPOSURE; TILE_COUNT];
        let mut aoi_exposure = vec![0.0_f64; TILE_COUNT];
        let mut saliency = vec![0.0_f64; TILE_COUNT];
        let mut suppression = vec![0.0_f64; TILE_COUNT];
        let mut columns = [Sample::default(); COLUMNS];
        let mut rows = [Sample::default(); ROWS];

        for area in areas {
            let [
                x,
                y,
                w,
                h,
                min_col,
                max_col,
                min_row,
                max_row,
                spread_x,
                spread_y,
                weight,
                halo_strength,
                exposure_halo,
            ] = *area;
            if !area.iter().all(|value| value.is_finite())
                || !(0.0 <= min_col && min_col <= max_col && max_col < COLUMNS as f64)
                || !(0.0 <= min_row && min_row <= max_row && max_row < ROWS as f64)
                || w <= 0.0
                || h <= 0.0
                || spread_x <= 0.0
                || spread_y <= 0.0
            {
                return Err(Error::from_reason("Invalid mobile attention area"));
            }

            let (min_col, max_col) = (min_col as usize, max_col as usize);
            let (min_row, max_row) = (min_row as usize, max_row as usize);
            axis(&mut columns, min_col, max_col, tile_width, x, w, spread_x);
            axis(&mut rows, min_row, max_row, tile_height, y, h, spread_y);
            let target = if weight >= 0.0 {
                &mut saliency
            } else {
                &mut suppression
            };
            let magnitude = weight.abs();
            for (row_index, row) in rows.iter().enumerate().take(max_row + 1).skip(min_row) {
                for (column_index, column) in
                    columns.iter().enumerate().take(max_col + 1).skip(min_col)
                {
                    let coverage = (row.overlap * column.overlap / tile_area).clamp(0.0, 1.0);
                    let index = row_index * COLUMNS + column_index;
                    if coverage > 0.0 {
                        if coverage <= 0.025 {
                            continue;
                        }
                        aoi_exposure[index] = aoi_exposure[index].max(coverage);
                        exposure[index] = exposure[index].max(coverage);
                        target[index] += magnitude * coverage;
                    } else {
                        let halo = (-0.5 * (column.distance_squared + row.distance_squared)).exp()
                            * halo_strength;
                        if halo <= 0.025 {
                            continue;
                        }
                        exposure[index] = exposure[index].max(BASE_EXPOSURE + halo * exposure_halo);
                        target[index] += magnitude * halo;
                    }
                    candidates.add(index);
                }
            }
        }
        if self.normalize {
            normalize_signal(&mut saliency);
            normalize_signal(&mut suppression);
        }
        Ok(MobileAttentionRaster {
            candidates: candidates.indices.into(),
            exposure: exposure.into(),
            aoi_exposure: aoi_exposure.into(),
            saliency: saliency.into(),
            suppression: suppression.into(),
            normalized: self.normalize,
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn rasterize_mobile_attention_areas(
    areas: Float64Array,
    width: f64,
    height: f64,
    normalize: Option<bool>,
) -> AsyncTask<RasterizeMobileAttention> {
    AsyncTask::new(RasterizeMobileAttention {
        areas,
        width,
        height,
        normalize: normalize.unwrap_or(false),
    })
}
