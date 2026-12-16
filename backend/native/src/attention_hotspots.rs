use napi::bindgen_prelude::{Float64Array, Uint16Array, Uint32Array};
use napi_derive::napi;
use std::cmp::Reverse;

const MAX_TILES: usize = 8192;
const MAX_STRATA: usize = 512;
const INACTIVE: f64 = -1.0;

fn rounded_milli_intensity(value: f64) -> u32 {
    // Values are nonnegative and at most one. Round the exact binary64 value
    // times 1000, as Number.toFixed does, without a rounded intermediate product.
    let bits = value.to_bits();
    let exponent = ((bits >> 52) & 0x7ff) as u32;
    let shift = 1075 - exponent;
    if shift > 63 {
        return 0;
    }
    let significand = (bits & ((1_u64 << 52) - 1)) | (1_u64 << 52);
    ((significand * 1000 + (1_u64 << (shift - 1))) >> shift) as u32
}

fn select(
    intensities: &[f64],
    strata: &[u16],
    stratum_count: usize,
    top_limit: usize,
    limit: usize,
) -> Option<Vec<u32>> {
    if intensities.len() != strata.len()
        || intensities.len() > MAX_TILES
        || !(1..=MAX_STRATA).contains(&stratum_count)
        || strata.iter().any(|&id| usize::from(id) >= stratum_count)
        || limit > MAX_TILES
    {
        return None;
    }

    let mut ranked = Vec::new();
    for (index, &intensity) in intensities.iter().enumerate() {
        if intensity == INACTIVE {
            continue;
        }
        if !(0.0..=1.0).contains(&intensity) {
            return None;
        }
        ranked.push((index as u32, rounded_milli_intensity(intensity)));
    }
    ranked.sort_unstable_by_key(|&(index, milli)| (Reverse(milli), index));

    let top_count = ranked.len().min(top_limit).min(limit);
    let mut selected = vec![false; intensities.len()];
    let mut result = Vec::with_capacity(2 * ranked.len().min(limit));
    for &(index, milli) in &ranked[..top_count] {
        selected[index as usize] = true;
        result.extend_from_slice(&[index, milli]);
    }

    let mut seen_strata = vec![false; stratum_count];
    for (index, milli) in ranked {
        if result.len() / 2 >= limit {
            break;
        }
        let bucket = usize::from(strata[index as usize]);
        if !seen_strata[bucket] {
            seen_strata[bucket] = true;
            if !selected[index as usize] {
                result.extend_from_slice(&[index, milli]);
            }
        }
    }
    Some(result)
}

#[napi]
pub fn select_mobile_attention_hotspots(
    intensities: Float64Array,
    strata: Uint16Array,
    stratum_count: u32,
    top_limit: u32,
    limit: u32,
) -> Option<Uint32Array> {
    select(
        &intensities,
        &strata,
        stratum_count as usize,
        top_limit as usize,
        limit as usize,
    )
    .map(Uint32Array::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rounds_the_original_binary64_value_to_thousandths() {
        assert_eq!(rounded_milli_intensity(0.0), 0);
        assert_eq!(rounded_milli_intensity(f64::from_bits(1)), 0);
        assert_eq!(rounded_milli_intensity(0.0005), 1);
        assert_eq!(rounded_milli_intensity(0.5005), 500);
        assert_eq!(rounded_milli_intensity(0.0625), 63);
        assert_eq!(rounded_milli_intensity(1.0), 1000);
    }

    #[test]
    fn ranks_rounded_ties_and_keeps_the_best_tile_from_each_stratum() {
        let values = [1.0, 0.33349, 0.33351, 0.33349, INACTIVE, 0.33349, 0.0999];
        let strata = [0, 1, 1, 2, 0, 3, 4];
        assert_eq!(
            select(&values, &strata, 5, 2, 4),
            Some(vec![0, 1000, 2, 334, 3, 333, 5, 333]),
        );
        assert_eq!(select(&values, &strata, 5, 1, 1), Some(vec![0, 1000]));
        assert!(select(&[f64::NAN], &[0], 1, 1, 1).is_none());
    }
}
