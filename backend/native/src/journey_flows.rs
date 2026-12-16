use napi::{
    Env, Error, Result, Task,
    bindgen_prelude::{AsyncTask, Float64Array, Uint32Array},
};
use napi_derive::napi;
use std::{cmp::Reverse, collections::HashMap};

const METRIC_FIELDS: usize = 8;
const MAX_SESSIONS: usize = 5_000;
const MAX_SCREEN_VISITS: usize = 300_000;
const FLOW_LIMIT: usize = 50;
const SAMPLE_LIMIT: usize = 6;

#[derive(Default)]
struct Samples {
    rows: [u32; SAMPLE_LIMIT],
    len: usize,
}

impl Samples {
    fn push(&mut self, row: u32) {
        if self.len < SAMPLE_LIMIT && !self.rows[..self.len].contains(&row) {
            self.rows[self.len] = row;
            self.len += 1;
        }
    }

    fn rows(&self) -> &[u32] {
        &self.rows[..self.len]
    }
}

#[napi(object)]
#[derive(Default)]
pub struct JourneyFlowStats {
    pub from: u32,
    pub to: u32,
    pub count: u32,
    pub api_errors: f64,
    pub api_total: f64,
    pub latency_sum: f64,
    pub rage_taps: f64,
    pub crashes: f64,
    pub anrs: f64,
    pub replay_count: u32,
    pub sample_rows: Vec<u32>,
}

#[derive(Default)]
struct Flow {
    stats: JourneyFlowStats,
    samples: Samples,
    replays: Samples,
}

fn aggregate(screens: &[u32], offsets: &[u32], metrics: &[f64]) -> Option<Vec<JourneyFlowStats>> {
    let (metrics, remainder) = metrics.as_chunks::<METRIC_FIELDS>();
    if !remainder.is_empty()
        || offsets.len() != metrics.len() + 1
        || offsets.first() != Some(&0)
        || offsets.last().copied()? as usize != screens.len()
    {
        return None;
    }

    let mut positions = HashMap::new();
    let mut flows = Vec::<Flow>::new();
    for (
        range,
        &[
            row,
            replay,
            api_errors,
            api_total,
            latency,
            rage,
            crash,
            anr,
        ],
    ) in offsets.windows(2).zip(metrics)
    {
        if !(0.0..metrics.len() as f64).contains(&row)
            || row.fract() != 0.0
            || !matches!(replay, 0.0 | 1.0)
        {
            return None;
        }
        let path = screens.get(range[0] as usize..range[1] as usize)?;
        let share = 1.0 / path.len().saturating_sub(1).max(1) as f64;
        for pair in path.windows(2) {
            let (from, to) = (pair[0], pair[1]);
            let key = (u64::from(from) << 32) | u64::from(to);
            let index = *positions.entry(key).or_insert_with(|| {
                flows.push(Flow {
                    stats: JourneyFlowStats {
                        from,
                        to,
                        ..JourneyFlowStats::default()
                    },
                    ..Flow::default()
                });
                flows.len() - 1
            });
            let flow = &mut flows[index];
            flow.stats.count += 1;
            flow.stats.api_errors += api_errors * share;
            flow.stats.api_total += api_total * share;
            flow.stats.latency_sum += latency;
            flow.stats.rage_taps += rage * share;
            flow.stats.crashes += crash * share;
            flow.stats.anrs += anr * share;
            flow.samples.push(row as u32);
            if replay == 1.0 {
                flow.stats.replay_count += 1;
                flow.replays.push(row as u32);
            }
        }
    }

    let mut ranks: Vec<_> = (0..flows.len()).collect();
    // Use first-seen order for ties, including ties at the response limit.
    let rank = |&index: &usize| (Reverse(flows[index].stats.count), index);
    if ranks.len() > FLOW_LIMIT {
        ranks.select_nth_unstable_by_key(FLOW_LIMIT, rank);
        ranks.truncate(FLOW_LIMIT);
    }
    ranks.sort_unstable_by_key(rank);
    Some(
        ranks
            .into_iter()
            .map(|index| {
                let flow = &mut flows[index];
                let mut stats = std::mem::take(&mut flow.stats);
                let samples = if flow.replays.len == 0 {
                    &flow.samples
                } else {
                    &flow.replays
                };
                stats.sample_rows.extend_from_slice(samples.rows());
                stats
            })
            .collect(),
    )
}

pub struct AggregateJourneyFlows {
    screens: Vec<u32>,
    offsets: Vec<u32>,
    metrics: Vec<f64>,
}

impl Task for AggregateJourneyFlows {
    type Output = Option<Vec<JourneyFlowStats>>;
    type JsValue = Option<Vec<JourneyFlowStats>>;

    fn compute(&mut self) -> Result<Self::Output> {
        Ok(aggregate(&self.screens, &self.offsets, &self.metrics))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn aggregate_journey_flows(
    screens: Uint32Array,
    offsets: Uint32Array,
    metrics: Float64Array,
) -> Result<AsyncTask<AggregateJourneyFlows>> {
    if screens.len() > MAX_SCREEN_VISITS
        || offsets.len() > MAX_SESSIONS + 1
        || metrics.len() > MAX_SESSIONS * METRIC_FIELDS
    {
        return Err(Error::from_reason(
            "Journey flow sample exceeds native limits",
        ));
    }
    Ok(AsyncTask::new(AggregateJourneyFlows {
        screens: screens.to_vec(),
        offsets: offsets.to_vec(),
        metrics: metrics.to_vec(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn weights_metrics_and_prefers_unique_replay_samples() {
        let stats = aggregate(
            &[0, 1, 0, 0, 1, 0, 1],
            &[0, 3, 5, 7],
            &[
                0., 0., 1., 12., 40., 4., 0., 0., 1., 1., 0., 4., 60., 0., 0., 0., 1., 1., 2., 8.,
                80., 0., 1., 0.,
            ],
        )
        .unwrap();
        assert_eq!(stats.len(), 2);
        assert_eq!((stats[0].from, stats[0].to, stats[0].count), (0, 1, 3));
        assert_eq!(stats[0].api_errors, 2.5);
        assert_eq!(stats[0].api_total, 18.);
        assert_eq!(stats[0].latency_sum, 180.);
        assert_eq!(stats[0].rage_taps, 2.);
        assert_eq!(stats[0].crashes, 1.);
        assert_eq!(stats[0].replay_count, 2);
        assert_eq!(stats[0].sample_rows, vec![1]);
        assert_eq!(stats[1].sample_rows, vec![0]);
    }

    #[test]
    fn keeps_first_seen_ties_at_the_response_limit() {
        let screens: Vec<_> = (0..55).rev().flat_map(|index| [index, 99]).collect();
        let offsets: Vec<_> = (0..=55).map(|index| index * 2).collect();
        let metrics = vec![0.; 55 * METRIC_FIELDS];
        let stats = aggregate(&screens, &offsets, &metrics).unwrap();
        assert_eq!(
            stats.iter().map(|row| row.from).collect::<Vec<_>>(),
            (5..55).rev().collect::<Vec<_>>()
        );
        assert!(aggregate(&[0, 1], &[0, 4], &[0.; METRIC_FIELDS]).is_none());
    }
}
