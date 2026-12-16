use napi::bindgen_prelude::Float64Array;
use napi_derive::napi;

const MAX_TIMESTAMPS: usize = 65_536;

#[napi(object)]
pub struct HierarchyAlignment {
    pub median_interval_ms: Option<f64>,
    pub nearest_screenshot_median_delta_ms: Option<f64>,
    pub aligned_snapshots: u32,
    pub covered_screenshots: u32,
}

fn median(values: &mut [f64]) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    let middle = values.len() / 2;
    let even = values.len() % 2 == 0;
    let (lower, upper, _) = values.select_nth_unstable_by(middle, f64::total_cmp);
    if even {
        let lower_middle = lower.iter().copied().max_by(f64::total_cmp)?;
        Some(((lower_middle + *upper) / 2.0).round())
    } else {
        Some(*upper)
    }
}

fn count_nearby(source: &[f64], target: &[f64], tolerance: f64, mut visit: impl FnMut(f64)) -> u32 {
    if target.is_empty() {
        return 0;
    }
    let mut count = 0;
    let mut next = 0;
    for &time in source {
        // The nearest value is either immediately before or at this cursor.
        while next < target.len() && target[next] <= time {
            next += 1;
        }
        let earlier = next
            .checked_sub(1)
            .map_or(f64::INFINITY, |index| time - target[index]);
        let later = target
            .get(next)
            .map_or(f64::INFINITY, |&candidate| candidate - time);
        let delta = earlier.min(later).abs();
        count += u32::from(delta <= tolerance);
        visit(delta);
    }
    count
}

fn summarize(hierarchy: &[f64], screenshots: &[f64], tolerance: f64) -> Option<HierarchyAlignment> {
    if hierarchy.len().checked_add(screenshots.len())? > MAX_TIMESTAMPS
        || !tolerance.is_finite()
        || tolerance < 0.0
        || hierarchy
            .iter()
            .chain(screenshots)
            .any(|value| !value.is_finite())
    {
        return None;
    }
    let mut hierarchy = hierarchy.to_vec();
    let mut screenshots = screenshots.to_vec();
    hierarchy.sort_by(f64::total_cmp);
    screenshots.sort_by(f64::total_cmp);

    let mut deltas: Vec<_> = hierarchy
        .windows(2)
        .map(|pair| pair[1] - pair[0])
        .filter(|&delta| delta > 0.0)
        .collect();
    let median_interval_ms = median(&mut deltas);
    deltas.clear();

    let aligned_snapshots = count_nearby(&hierarchy, &screenshots, tolerance, |delta| {
        if delta.is_finite() {
            deltas.push(delta);
        }
    });
    let covered_screenshots = count_nearby(&screenshots, &hierarchy, tolerance, |_| {});
    Some(HierarchyAlignment {
        median_interval_ms,
        nearest_screenshot_median_delta_ms: median(&mut deltas),
        aligned_snapshots,
        covered_screenshots,
    })
}

#[napi]
pub fn summarize_hierarchy_alignment(
    hierarchy: Float64Array,
    screenshots: Float64Array,
    tolerance_ms: f64,
) -> Option<HierarchyAlignment> {
    summarize(&hierarchy, &screenshots, tolerance_ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aligns_unsorted_captures_and_counts_duplicates_in_each_direction() {
        let timing = summarize(
            &[2700., 100., 0., 1100., 100.],
            &[4000., 1600., 0., 2600., 600.],
            500.,
        )
        .unwrap();
        assert_eq!(timing.median_interval_ms, Some(1000.));
        assert_eq!(timing.nearest_screenshot_median_delta_ms, Some(100.));
        assert_eq!(timing.aligned_snapshots, 5);
        assert_eq!(timing.covered_screenshots, 4);
    }

    #[test]
    fn preserves_missing_matches_and_nonnegative_distances() {
        let unmatched = summarize(&[0., 0.], &[], 500.).unwrap();
        assert_eq!(unmatched.median_interval_ms, None);
        assert_eq!(unmatched.nearest_screenshot_median_delta_ms, None);
        assert_eq!(unmatched.aligned_snapshots, 0);
        assert_eq!(unmatched.covered_screenshots, 0);

        let signed = summarize(&[-0.0], &[0.0], 500.).unwrap();
        assert!(
            signed
                .nearest_screenshot_median_delta_ms
                .unwrap()
                .is_sign_positive()
        );
        assert!(summarize(&[f64::NAN], &[1.], 500.).is_none());
    }
}
