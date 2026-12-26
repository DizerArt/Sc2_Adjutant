//! Stable, per-player observations. Neither the sampled player nor the
//! reference tables are selected by result, user identity or replay MMR.
use super::{clock, evidence, kind, metric, rows};
use serde_json::{Value, json};
use std::collections::BTreeMap;

type Samples<'a> = BTreeMap<u64, &'a Value>;

// Reject a burst of duplicate / very early samples, or two brief bursts
// at opposite ends of a long replay. Tracker stats normally arrive ~7s apart.
pub(super) fn sufficient(samples: &Samples, hz: f64) -> bool {
    let mut previous = None;
    let mut run = 0;
    let mut start = 0;
    for (&tick, sample) in samples {
        if metric(&sample["workers"]).is_none_or(|n| n == 0) {
            continue;
        }
        if previous.is_none_or(|t| (tick - t) as f64 > 15. * hz) {
            run = 0;
            start = tick;
        }
        run += 1;
        if run >= 10 && (tick - start) as f64 >= 60. * hz {
            return true;
        }
        previous = Some(tick);
    }
    false
}

fn median(mut values: Vec<u64>) -> Option<u64> {
    // A single bank spike before a purchase should not characterize a phase.
    let n = values.len();
    if n < 6 {
        return None;
    }
    values.sort_unstable();
    Some((values[(n - 1) / 2] + values[n / 2]).div_ceil(2))
}

// Windows are disjoint (start, end]. Use actual observation times, and
// report a missing interval as missing even in a very long game.
pub(super) fn windows(facts: &Value, samples: &Samples, pid: u64, hz: f64) -> Vec<Value> {
    let losses: Vec<_> = rows(&facts["events"])
        .iter()
        .filter(|e| e["owner_pid"] == pid && evidence::is_worker(kind(e)))
        .filter_map(|e| e["tick"].as_u64())
        .collect();
    let mut intervals = Vec::new();
    let tick = |s: u64| (s as f64 * hz).round() as u64;
    for (begin, end) in [(120, 240), (240, 360), (360, 480), (480, 720)] {
        if facts["game_seconds"].as_f64().unwrap_or_default() < end as f64 {
            break;
        }
        let lo = tick(begin);
        let hi = tick(end);
        let Some((&previous, _)) = samples.range(..=lo).next_back() else {
            continue;
        };
        if (lo - previous) as f64 > 15. * hz {
            continue;
        }
        let mut last = previous;
        let mut count = 0;
        let mut workers = None;
        let (mut hits, mut eligible) = (0, 0);
        let mut reserves = vec![];
        for (&at, row) in samples.range(lo + 1..=hi) {
            if (at - last) as f64 > 15. * hz {
                break;
            }
            last = at;
            count += 1;
            workers = metric(&row["workers"]);
            // Maxed armies can bank for the next engagement. Rate the
            // player's spending only while there is real room to produce.
            let supply = metric(&row["used"]).zip(metric(&row["cap"]));
            if supply.is_some_and(|(used, cap)| used < 190 * 4096 && used < cap)
                && let Some((bank, rate)) =
                    metric(&row["minerals"]).zip(metric(&row["mineral_rate"]))
                && rate > 0
            {
                reserves.push((bank * 60 + rate / 2) / rate);
            }
            if let Some((used, cap)) = supply
                && (1..200 * 4096).contains(&cap)
            {
                hits += usize::from(used >= cap);
                eligible += 1;
            }
        }
        if count < 8 || (hi - last) as f64 > 15. * hz {
            continue;
        }
        intervals.push(json!({
            "from":clock(previous as f64/hz), "through":clock(last as f64/hz),
            "workers_active":workers, "workers_lost":losses.iter().filter(|&&t| t>previous && t<=last).count(),
            "median_mineral_bank_s":median(reserves),"at_cap":[hits,eligible]
        }));
    }
    intervals
}

// Public race medians for Gold, Diamond, Master. Season 68 ladder uploads,
// 2026-10-08, https://www.starcraft2.ai/en/guides/benchmarks
// An independent descriptive comparison, never a score or pass/fail test.
// Only compare the 12-worker opening. Live workers and active workers differ.
pub(super) fn reference(
    race: &str,
    workers: &Value,
    samples: &Samples,
    hz: f64,
    windows: &[Value],
) -> Option<Value> {
    let (six, eight): ([u64; 3], [u64; 3]) = match race {
        "Terran" => ([31, 40, 45], [2225, 2714, 3112]),
        "Protoss" => ([34, 44, 48], [2104, 2807, 2776]),
        "Zerg" => ([37, 44, 51], [2205, 2952, 3384]),
        _ => return None,
    };
    let live = metric(&workers["by_time"]["6:00"])?;
    let measured = |end: u64| {
        windows
            .iter()
            .filter_map(|w| evidence::seconds(&w["through"]))
            .any(|t| t <= end && t + 15 >= end)
    };
    if !measured(360) {
        return None;
    }
    let mut reference = json!({"live_workers_6m":[live, six[0],six[1],six[2]]});
    if measured(480)
        && let Some((&tick, s)) = samples.range(..=(480. * hz).round() as u64).next_back()
        && let Some((m, g)) = metric(&s["mineral_rate"]).zip(metric(&s["gas_rate"]))
    {
        reference["income_at"] = json!(clock(tick as f64 / hz));
        reference["income_mg_near_8m"] = json!([m + g, eight[0], eight[1], eight[2]]);
    }
    Some(reference)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adjacent_samples_must_cover_time_and_survive_gaps() {
        let good = json!({"workers":20});
        let burst = (0..15).map(|t| (t, &good)).collect();
        assert!(!sufficient(&burst, 1.));
        let broken = (0..18)
            .map(|t| (t * 7 + if t >= 9 { 200 } else { 0 }, &good))
            .collect();
        assert!(!sufficient(&broken, 1.));
        let full = (0..10).map(|t| (t * 7, &good)).collect();
        assert!(sufficient(&full, 1.));
    }

    #[test]
    fn reserves_for_remax_do_not_lower_the_spending_grade() {
        let data = (0..=24)
            .map(|t| {
                json!({
                    "workers":70,"minerals":2000,"mineral_rate":1200,
                    "cap":200*4096,"used":if t%2==0 {200*4096} else {194*4096}
                })
            })
            .collect::<Vec<_>>();
        let samples: Samples = data
            .iter()
            .enumerate()
            .map(|(i, row)| (i as u64 * 10, row))
            .collect();
        let phases = windows(&json!({"game_seconds":240}), &samples, 1, 1.);
        assert_eq!(phases.len(), 1);
        assert!(phases[0]["median_mineral_bank_s"].is_null());
        assert_eq!(phases[0]["at_cap"], json!([0, 0]));
    }

    #[test]
    fn intervals_use_distinct_boundaries_ignore_max_supply_and_survive_a_bank_spike() {
        let game = json!({"game_seconds":483,"events":[
            {"tick":236,"owner_pid":1,"unit":"SCV"},
            {"tick":237,"owner_pid":1,"unit":"SCV"},
            {"tick":239,"owner_pid":2,"unit":"Drone"},
            {"tick":243,"owner_pid":1,"unit":"Marine"}
        ]});
        let data = (0..=48).map(|t|json!({
            "workers":t+5,"minerals":if t==20 {5000}else{200},"mineral_rate":1200,"gas_rate":310,
            "cap":if t==17 {200*4096}else{90*4096},"used":if t==17||t==19 {200*4096}else{30*4096}
        })).collect::<Vec<_>>();
        let mut samples: Samples = data
            .iter()
            .enumerate()
            .map(|(i, row)| (i as u64 * 10 + 6, row))
            .collect();
        let phases = windows(&game, &samples, 1, 1.);
        assert_eq!(phases.len(), 3);
        assert_eq!(
            phases[0],
            json!({"from":"1:56","through":"3:56","workers_active":28,
            "workers_lost":1,"at_cap":[1,11],"median_mineral_bank_s":10})
        );
        assert_eq!(phases[1]["from"], phases[0]["through"]);
        assert_eq!(phases[1]["workers_lost"], 1);
        let live = json!({"by_time":{"6:00":39}});
        let reference_data = reference("Terran", &live, &samples, 1., &phases).unwrap();
        assert_eq!(reference_data["live_workers_6m"], json!([39, 31, 40, 45]));
        assert_eq!(reference_data["income_at"], "7:56");
        assert_eq!(reference_data["income_mg_near_8m"][0], 1510);
        samples.remove(&276);
        let incomplete = windows(&game, &samples, 1, 1.);
        assert_eq!(incomplete.len(), 2);
        assert!(reference("Terran", &live, &samples, 1., &incomplete).is_none());
    }
}
