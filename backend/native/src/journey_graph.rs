use napi::bindgen_prelude::{Float64Array, Uint8Array};
use napi_derive::napi;

const SCREEN_SLOTS: usize = 15;
const EXIT_SLOT: usize = 13;
const CONTINUE_SLOT: usize = 14;
const METRIC_FIELDS: usize = 7;
const MAX_SESSIONS: usize = 5_000;
const SAMPLE_LIMIT: usize = 6;

#[napi(object)]
#[derive(Default)]
pub struct JourneyStats {
    pub count: u32,
    pub exit_count: u32,
    pub continuation_count: u32,
    pub replay_count: u32,
    pub crash_count: f64,
    pub anr_count: f64,
    pub rage_tap_count: f64,
    pub api_error_count: f64,
    pub api_total_count: f64,
    pub latency_sum: f64,
    pub sample_session_rows: Vec<u32>,
}

impl JourneyStats {
    fn add(&mut self, session: &[f64]) {
        self.count += 1;
        let replay_row = session[0] as u32;
        if replay_row != 0 {
            self.replay_count += 1;
            let samples = &mut self.sample_session_rows;
            if samples.len() < SAMPLE_LIMIT && !samples.contains(&replay_row) {
                samples.push(replay_row);
            }
        }
        self.crash_count += session[1];
        self.anr_count += session[2];
        self.rage_tap_count += session[3];
        self.api_error_count += session[4];
        self.api_total_count += session[5];
        self.latency_sum += session[6];
    }
}

#[napi(object)]
pub struct JourneyNodeStats {
    pub node: u32,
    pub stats: JourneyStats,
}

#[napi(object)]
pub struct JourneyLinkStats {
    pub source: u32,
    pub target: u32,
    pub stats: JourneyStats,
}

#[napi(object)]
pub struct JourneyGraphStats {
    pub nodes: Vec<JourneyNodeStats>,
    pub links: Vec<JourneyLinkStats>,
}

fn ensure_node(
    nodes: &mut Vec<JourneyNodeStats>,
    index: &mut [Option<usize>],
    node: usize,
) -> usize {
    *index[node].get_or_insert_with(|| {
        nodes.push(JourneyNodeStats {
            node: node as u32,
            stats: JourneyStats::default(),
        });
        nodes.len() - 1
    })
}

fn aggregate(
    paths: &[u8],
    metrics: &[f64],
    aliases: &[u8],
    stride: usize,
) -> Option<JourneyGraphStats> {
    if !(4..=11).contains(&stride) {
        return None;
    }
    let rows = metrics.len() / METRIC_FIELDS;
    let node_slots = stride * SCREEN_SLOTS;
    if rows > MAX_SESSIONS
        || metrics.len() != rows * METRIC_FIELDS
        || paths.len() != rows * stride
        || aliases.len() != node_slots
        || aliases
            .iter()
            .any(|&slot| usize::from(slot) >= SCREEN_SLOTS)
    {
        return None;
    }

    let mut nodes = Vec::new();
    let mut links = Vec::new();
    let mut node_index = vec![None; node_slots];
    let mut link_index = vec![None; (stride - 1) * SCREEN_SLOTS * SCREEN_SLOTS];
    for (path, session) in paths
        .chunks_exact(stride)
        .zip(metrics.chunks_exact(METRIC_FIELDS))
    {
        if !(0.0..=rows as f64).contains(&session[0]) || session[0].fract() != 0.0 {
            return None;
        }
        let start = usize::from(path[0]);
        if start >= EXIT_SLOT {
            return None;
        }
        let mut source = start;
        let mut source_index = ensure_node(&mut nodes, &mut node_index, source);
        let mut ended = false;
        for (step, &slot) in path[1..].iter().enumerate() {
            let slot = usize::from(slot);
            if slot >= SCREEN_SLOTS || (slot == CONTINUE_SLOT && step + 2 != stride) {
                return None;
            }
            let terminal = slot >= EXIT_SLOT;
            let source_stats = &mut nodes[source_index].stats;
            source_stats.add(session);
            if slot == EXIT_SLOT {
                source_stats.exit_count += 1;
            } else {
                source_stats.continuation_count += 1;
            }

            let target = (step + 1) * SCREEN_SLOTS + slot;
            let target_index = ensure_node(&mut nodes, &mut node_index, target);
            // Existing link IDs use the labels alone. Keep the first pair of nodes
            // when a real screen shares an aggregate or terminal label.
            let link_key = (step * SCREEN_SLOTS + usize::from(aliases[source])) * SCREEN_SLOTS
                + usize::from(aliases[target]);
            let link = *link_index[link_key].get_or_insert_with(|| {
                links.push(JourneyLinkStats {
                    source: source as u32,
                    target: target as u32,
                    stats: JourneyStats::default(),
                });
                links.len() - 1
            });
            links[link].stats.add(session);
            if terminal {
                nodes[target_index].stats.add(session);
                ended = true;
                break;
            }
            source = target;
            source_index = target_index;
        }
        if !ended {
            return None;
        }
    }
    Some(JourneyGraphStats { nodes, links })
}

#[napi]
pub fn aggregate_positioned_journey(
    paths: Uint8Array,
    metrics: Float64Array,
    aliases: Uint8Array,
    stride: u32,
) -> Option<JourneyGraphStats> {
    aggregate(&paths, &metrics, &aliases, stride as usize)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_first_link_for_colliding_labels_and_deduplicates_replays() {
        let mut aliases: Vec<u8> = (0..4).flat_map(|_| 0..SCREEN_SLOTS as u8).collect();
        // The real first-ranked screen at step 1 is called Exit.
        aliases[SCREEN_SLOTS + EXIT_SLOT] = 0;
        let paths = [0, EXIT_SLOT as u8, 0, 0, 0, 0, EXIT_SLOT as u8, 0];
        let metrics = [1., 1., 0., 0., 0., 0., 100., 1., 0., 0., 0., 0., 0., 200.];
        let graph = aggregate(&paths, &metrics, &aliases, 4).unwrap();
        assert_eq!(graph.nodes[0].stats.exit_count, 1);
        assert_eq!(graph.nodes[0].stats.continuation_count, 1);
        assert_eq!(graph.links[0].target, (SCREEN_SLOTS + EXIT_SLOT) as u32);
        assert_eq!(graph.links[0].stats.count, 2);
        assert_eq!(graph.links[0].stats.replay_count, 2);
        assert_eq!(graph.links[0].stats.sample_session_rows, [1]);
        assert_eq!(graph.links[0].stats.latency_sum, 300.);
        assert_eq!(graph.links.len(), 2);
        assert!(aggregate(&[0; 8], &metrics, &aliases, 4).is_none());
    }
}
