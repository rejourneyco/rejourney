use napi::{
    Error, Result,
    bindgen_prelude::{Float64Array, FnArgs, Function, Uint32Array},
};
use napi_derive::napi;
use std::collections::{HashMap, VecDeque};

const COMMAND_FIELDS: usize = 5;
// Keep the synchronous native call bounded on unusually dense inputs.
const MAX_COMPARISONS: usize = 1_000_000;
const MAX_BOUNDARY_CHECKS: usize = 256;
const RESET: f64 = 0.0;
const TAP: f64 = 1.0;
const EXPLICIT: f64 = 2.0;

#[derive(Clone, Copy)]
struct Tap {
    time: f64,
    x: f64,
    y: f64,
}

impl Tap {
    fn from_command(&[_, _, time, x, y]: &[f64; COMMAND_FIELDS]) -> Self {
        Self { time, x, y }
    }

    fn near(
        self,
        other: Self,
        radius: f64,
        exact_boundary: &mut impl FnMut(f64, f64) -> Option<bool>,
    ) -> Option<bool> {
        let dx = (self.x - other.x).abs();
        let dy = (self.y - other.y).abs();
        if dx > radius || dy > radius {
            return Some(false);
        }
        if dx == 0.0 || dy == 0.0 {
            return Some(true);
        }
        let limit = radius * radius;
        let squared = dx * dx + dy * dy;
        // V8's Math.hypot can round differently right on the boundary.
        if (squared - limit).abs() <= limit * 8.0 * f64::EPSILON {
            return exact_boundary(dx, dy);
        }
        Some(squared < limit)
    }
}

fn infer(
    commands: &[[f64; COMMAND_FIELDS]],
    window_ms: f64,
    radius: f64,
    threshold: usize,
    mut exact_boundary: impl FnMut(f64, f64) -> Option<bool>,
) -> Option<Vec<u32>> {
    let mut explicit: Vec<_> = commands
        .iter()
        .filter(|command| command[0] == EXPLICIT)
        .map(Tap::from_command)
        .collect();
    explicit.sort_unstable_by(|left, right| left.time.total_cmp(&right.time));

    let mut recent: VecDeque<Tap> = VecDeque::new();
    let mut inferred = Vec::new();
    let mut remaining = MAX_COMPARISONS;
    for command in commands {
        if command[0] != TAP {
            recent.clear();
            continue;
        }
        let tap = Tap::from_command(command);
        // First-touch timestamps can differ from the enclosing event's
        // timestamp. Retain the same oldest-first eviction as the SDK fallback.
        while recent
            .front()
            .is_some_and(|candidate| tap.time - candidate.time > window_ms)
        {
            recent.pop_front();
        }
        recent.push_back(tap);
        let mut nearby = 0;
        for point in &recent {
            remaining = remaining.checked_sub(1)?;
            nearby += usize::from(tap.near(*point, radius, &mut exact_boundary)?);
            if nearby == threshold {
                break;
            }
        }
        if nearby < threshold {
            continue;
        }
        recent.clear();

        let first = explicit.partition_point(|point| tap.time - point.time > window_ms);
        let mut has_marker = false;
        for point in explicit[first..]
            .iter()
            .take_while(|point| point.time - tap.time <= window_ms)
        {
            remaining = remaining.checked_sub(1)?;
            if tap.near(*point, radius, &mut exact_boundary)? {
                has_marker = true;
                break;
            }
        }
        if !has_marker {
            inferred.push(command[1] as u32);
        }
    }
    Some(inferred)
}

#[napi]
pub fn infer_timeline_rage_taps(
    commands: Float64Array,
    window_ms: f64,
    radius: f64,
    threshold: u32,
    within_radius: Function<'_, FnArgs<(f64, f64)>, bool>,
) -> Result<Option<Uint32Array>> {
    // Copy the input before a JavaScript callback can run.
    let input = commands.to_vec();
    let (commands, remainder) = input.as_chunks::<COMMAND_FIELDS>();
    if !remainder.is_empty()
        || !window_ms.is_finite()
        || window_ms <= 0.0
        || !radius.is_finite()
        || radius <= 0.0
        || threshold == 0
        || commands.iter().any(|command| {
            !command.iter().all(|value| value.is_finite())
                || !matches!(command[0], RESET | TAP | EXPLICIT)
                || !(0.0..=f64::from(u32::MAX)).contains(&command[1])
                || command[1].fract() != 0.0
        })
    {
        return Err(Error::from_reason("Invalid timeline tap input"));
    }
    let mut boundary_results = HashMap::new();
    let exact_boundary = |dx: f64, dy: f64| {
        let key = (dx.to_bits(), dy.to_bits());
        if let Some(&result) = boundary_results.get(&key) {
            return Some(result);
        }
        if boundary_results.len() == MAX_BOUNDARY_CHECKS {
            return None;
        }
        let result = within_radius.call((dx, dy).into()).ok()?;
        boundary_results.insert(key, result);
        Some(result)
    };
    Ok(infer(
        commands,
        window_ms,
        radius,
        threshold as usize,
        exact_boundary,
    )
    .map(Uint32Array::from))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_first_touch_clock_and_suppresses_reported_clusters() {
        let commands = [
            [TAP, 0.0, 100.0, 0.0, 0.0],
            [TAP, 1.0, 200.0, 0.0, 0.0],
            [TAP, 2.0, 600.0, 0.0, 0.0],
            [EXPLICIT, 3.0, 1600.0, 50.0, 0.0],
            [TAP, 4.0, 3000.0, 125.0, 125.0],
            [TAP, 5.0, 2980.0, 125.0, 125.0],
            [TAP, 6.0, 3110.0, 125.0, 125.0],
            [TAP, 7.0, 5000.0, 125.0, 125.0],
            [TAP, 8.0, 5200.0, 125.0, 125.0],
            [RESET, 9.0, 0.0, 0.0, 0.0],
            [TAP, 10.0, 5300.0, 125.0, 125.0],
        ];
        assert_eq!(
            infer(&commands, 1000.0, 50.0, 3, |_, _| None),
            Some(vec![6])
        );
    }

    #[test]
    fn resolves_diagonal_radius_boundaries_with_the_exact_predicate() {
        let commands = [
            [TAP, 0.0, 100.0, 0.0, 0.0],
            [TAP, 1.0, 200.0, 30.0, 40.0],
            [TAP, 2.0, 300.0, 30.0, 40.0],
        ];
        assert_eq!(
            infer(&commands, 1000.0, 50.0, 3, |_, _| Some(true)),
            Some(vec![2])
        );
        assert_eq!(
            infer(&commands, 1000.0, 50.0, 3, |_, _| Some(false)),
            Some(vec![])
        );
        assert_eq!(infer(&commands, 1000.0, 50.0, 3, |_, _| None), None);
    }
}
