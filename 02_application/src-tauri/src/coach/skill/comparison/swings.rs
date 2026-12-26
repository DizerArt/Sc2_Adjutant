//! Sample both armies around big relative changes between regular minute marks.
//! Army investment is net of reinforcements, morphs and losses. No attempt is
//! made to attribute this delta to an individual fight, especially in multitasks.
use super::{Checkpoint, Pairs, clock, is_worker, kind, mark_sample, rows};
use serde_json::{Value, json};

#[derive(Clone, Copy)]
struct Window {
    from: u64,
    through: u64,
    priority: u64,
}

fn investment(pair: [Option<&Value>; 2]) -> Option<[i64; 2]> {
    let value = |e: &Value| {
        let amount = e["forces_minerals"]
            .as_u64()?
            .checked_add(e["forces_gas"].as_u64()?)?;
        u32::try_from(amount).ok().map(i64::from)
    };
    Some([value(pair[0]?)?, value(pair[1]?)?])
}

pub(super) fn include(
    facts: &Value,
    pairs: &Pairs<'_>,
    pids: [u64; 2],
    hz: f64,
    marks: &mut Vec<Checkpoint>,
) -> Vec<Value> {
    let end = facts["elapsed_gameloops"].as_u64().unwrap_or_default();
    let mut losses = [Vec::new(), Vec::new()];
    for event in rows(&facts["events"]) {
        let (Some(tick), Some(owner)) = (event["tick"].as_u64(), event["owner_pid"].as_u64())
        else {
            continue;
        };
        if let Some(side) = pids.iter().position(|p| *p == owner)
            && !is_worker(kind(event))
        {
            losses[side].push(tick);
        }
    }
    for list in &mut losses {
        list.sort_unstable();
    }
    let frames: Vec<_> = pairs
        .range(..end.saturating_sub((7. * hz) as u64))
        .map(|(&tick, &pair)| (tick, investment(pair)))
        .collect();
    let mut windows = Vec::new();
    for (i, &(through, after)) in frames.iter().enumerate() {
        let Some(after) = after else { continue };
        let mut next = through;
        let mut strongest = None::<Window>;
        for &(from, before) in frames[..i].iter().rev().take(12) {
            let Some(before) = before else { break };
            let span = (through - from) as f64 / hz;
            if span > 43. || (next - from) as f64 > hz * 12. {
                break;
            }
            next = from;
            if span < 12. {
                continue;
            }
            let drop = [before[0] - after[0], before[1] - after[1]];
            let swing = drop[0].abs_diff(drop[1]);
            let side = usize::from(drop[1] > drop[0]);
            if swing < 500 || drop[side] < 500 {
                continue;
            }
            // Do not reward a window for the other side's production alone.
            // Prefer a reversal to a further fall from an existing deficit.
            let reversal = (before[side] - before[1 - side])
                .min(after[1 - side] - after[side])
                .max(0);
            let priority = swing.min(drop[side] as u64) + reversal as u64;
            if strongest.is_some_and(|s| s.priority >= priority) {
                continue;
            }
            let list = &losses[side];
            if list
                .get(list.partition_point(|&t| t <= from))
                .is_some_and(|&t| t <= through)
            {
                strongest = Some(Window {
                    from,
                    through,
                    priority,
                });
            }
        }
        windows.extend(strongest);
    }
    windows.sort_by_key(|w| (std::cmp::Reverse(w.priority), w.through - w.from));
    let mut chosen = Vec::<Window>::new();
    let gap = (25. * hz) as u64;
    for w in windows {
        if chosen.iter().any(|a| {
            a.from <= w.through.saturating_add(gap) && w.from <= a.through.saturating_add(gap)
        }) {
            continue;
        }
        chosen.push(w);
        if chosen.len() == 2 {
            break;
        }
    }
    chosen.sort_by_key(|w| w.from);
    let at = |tick| clock(tick as f64 / hz);
    chosen
        .into_iter()
        .map(|w| {
            mark_sample(marks, w.from, hz, true);
            mark_sample(marks, w.through, hz, true);
            let mut change = json!({"from":at(w.from),"through":at(w.through)});
            // A later pair is a separate observation, not an interpolation.
            if let Some(&(tick, _)) = frames.iter().find(|(t, v)| {
                v.is_some()
                    && (t.saturating_sub(w.through) as f64 / hz >= 40.)
                    && (t.saturating_sub(w.through) as f64 / hz <= 60.)
            }) {
                mark_sample(marks, tick, hz, false);
                change["check_again"] = json!(at(tick));
            }
            change
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::super::paired_samples;
    use super::*;

    fn select(scores: &[(u64, u64, u64)], deaths: &[u64], end: u64) -> Vec<Value> {
        let mut facts = json!({"elapsed_gameloops":end});
        facts["economy"]=json!(scores.iter().flat_map(|&(tick,one,two)|
            [(9,one),(2,two)].map(|(pid,cost)|json!({"pid":pid,"tick":tick,"forces_minerals":cost,"forces_gas":0}))).collect::<Vec<_>>());
        facts["events"] = json!(
            deaths
                .iter()
                .map(|tick| json!({"owner_pid":9,"tick":tick,"unit":"Battlecruiser"}))
                .collect::<Vec<_>>()
        );
        let pairs = paired_samples(&facts, 9, 2);
        let mut marks = Vec::new();
        let data = include(&facts, &pairs, [9, 2], 1., &mut marks);
        assert!(marks.len() <= 6);
        assert_eq!(
            include(
                &facts,
                &paired_samples(&facts, 2, 9),
                [2, 9],
                1.,
                &mut Vec::new()
            ),
            data
        );
        data
    }

    #[test]
    fn keeps_before_after_and_recheck_without_repeating_the_same_fight() {
        let frames = [
            (1, 3700, 1800),
            (8, 2700, 1700),
            (15, 1700, 1750),
            (22, 1600, 1750),
            (63, 3200, 2700),
        ];
        assert_eq!(
            select(&frames, &[7, 13, 16], 100),
            vec![json!({"from":"0:01","through":"0:22","check_again":"1:03"})]
        );
        assert!(select(&frames, &[], 100).is_empty());
    }

    #[test]
    fn skips_gaps_end_of_game_and_pure_reinforcements() {
        assert!(select(&[(1, 1000, 1200), (14, 0, 1200)], &[9], 100).is_empty());
        assert!(select(&[(1, 1000, 1200), (8, 850, 1200), (15, 0, 1200)], &[9], 19).is_empty());
        assert!(
            select(
                &[(1, 1000, 1200), (8, 850, 1800), (15, 800, 2300)],
                &[9],
                100
            )
            .is_empty()
        );
        assert!(select(&[(1, 1000, 1200), (8, 850, 940), (15, 300, 400)], &[9], 100).is_empty());
    }
}
