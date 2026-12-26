//! Same-clock evidence for the selected player and each rival. Nothing here
//! depends on a provider, a name, player order in the file, or the user's rank.
use crate::coach::{
    evidence::{clock, field_unit, is_worker, kind, race},
    opening, rows,
};
use serde_json::{Value, json};
use std::cmp::Reverse;
use std::collections::{BTreeMap, HashMap, HashSet};

mod spending;
mod swings;

struct Checkpoint {
    tick: u64,
    mix: bool,
}

fn mark_sample(marks: &mut Vec<Checkpoint>, tick: u64, hz: f64, mix: bool) {
    let second = (tick as f64 / hz).round() as u64;
    if let Some(mark) = marks
        .iter_mut()
        .find(|m| (m.tick as f64 / hz).round() as u64 == second)
    {
        mark.tick = tick;
        mark.mix |= mix;
    } else {
        marks.push(Checkpoint { tick, mix });
    }
}

// Prefer a recent tick with samples for as many players as possible. Never
// compare one side's stale bank against another side's current income.
fn checkpoints(facts: &Value, hz: f64, duel: bool) -> Vec<Checkpoint> {
    let end = facts["elapsed_gameloops"].as_u64().unwrap_or_default();
    let mut measured = BTreeMap::<u64, u64>::new();
    for row in rows(&facts["economy"]) {
        if let (Some(tick), Some(pid)) = (
            row["tick"].as_u64(),
            row["pid"].as_u64().filter(|n| *n <= 32),
        ) {
            *measured.entry(tick).or_default() |= 1 << pid;
        }
    }
    let mut marks = Vec::new();
    for minute in [2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30] {
        let target = (minute as f64 * 60. * hz).round() as u64;
        if target >= end
            || ((end - target) as f64) < 20. * hz
            || (!duel && !matches!(minute, 2 | 4 | 6 | 8 | 12 | 20))
        {
            continue;
        }
        let from = target.saturating_sub((15. * hz) as u64);
        let tick = measured
            .range(from..=target)
            .max_by_key(|(tick, mask)| (mask.count_ones(), **tick))
            .map_or(target, |(t, _)| *t);
        marks.push(Checkpoint {
            tick,
            mix: matches!(minute, 4 | 8 | 12) || (duel && matches!(minute, 6 | 15 | 20)),
        });
    }
    marks.push(Checkpoint {
        tick: end,
        mix: true,
    });
    marks
}

type Samples<'a> = BTreeMap<u64, &'a Value>;

// Economic damage can reverse a lead between two regular checkpoints.
// Measure both sides at exactly the same tick, using each tick's last sample.
type Pairs<'a> = BTreeMap<u64, [Option<&'a Value>; 2]>;

fn paired_samples(facts: &Value, pid: u64, rival: u64) -> Pairs<'_> {
    let mut pairs = Pairs::new();
    for row in rows(&facts["economy"]) {
        let Some(tick) = row["tick"].as_u64() else {
            continue;
        };
        let side = match row["pid"].as_u64() {
            Some(p) if p == pid => 0,
            Some(p) if p == rival => 1,
            _ => continue,
        };
        pairs.entry(tick).or_default()[side] = Some(row);
    }
    pairs
}

// Keep the regular intervals intact. Compare the nearest paired samples
// around the opening trade separately from the whole-game checkpoints.
fn opening_exchange(facts: &Value, pairs: &Pairs<'_>, hz: f64) -> Option<Value> {
    let battle = opening::highlights(facts, hz)[1]?;
    let start = battle["start"].as_u64()?;
    let end = battle["end"].as_u64()?;
    let last = facts["elapsed_gameloops"].as_u64()?;
    let sample = |(&tick, sides): (&u64, &[Option<&Value>; 2])| {
        let [a, b] = [sides[0]?, sides[1]?];
        let value = |e: &Value| {
            e["forces_minerals"]
                .as_u64()?
                .checked_add(e["forces_gas"].as_u64()?)
        };
        let workers = [a["workers"].as_u64(), b["workers"].as_u64()];
        let forces = [value(a), value(b)];
        if workers.contains(&None) && forces.contains(&None) {
            return None;
        }
        Some(json!({"at":clock(tick as f64/hz), "workers":workers, "force_value":forces}))
    };
    let before = pairs
        .range(..start)
        .rev()
        .take_while(|(tick, _)| (start - **tick) as f64 <= 12. * hz)
        .find_map(sample);
    let after = pairs
        .range(end.saturating_add(1)..)
        .take_while(|(tick, _)| **tick < last && (**tick - end) as f64 <= 12. * hz)
        .find_map(sample);
    Some(json!({"battle":battle["id"].as_u64()?, "before":before, "after":after}))
}

fn worker_edges(pairs: &Pairs<'_>, hz: f64) -> Option<Value> {
    let mut leads = [0; 2];
    let mut result = json!({});
    for (&tick, pair) in pairs {
        let [Some(you), Some(opponent)] = pair.map(|r| r?["workers"].as_u64()) else {
            continue;
        };
        let (side, key) = if opponent > you {
            (1, "opponent")
        } else {
            (0, "you")
        };
        let gap = you.abs_diff(opponent);
        if gap > leads[side] {
            leads[side] = gap;
            result[key] = json!({
                "at":clock(tick as f64/hz), "by":gap, "you":you, "opponent":opponent
            });
        }
    }
    (leads != [0; 2]).then_some(result)
}

// Flag a sustained, multi-metric deficit for review, never a win probability.
// A player who stopped workers to attack may own the stronger army. A player
// whose army just traded out may be able to replace it faster. Require gaps
// on all three axes and keep the numbers for the coach to challenge.
fn material_gap(own: u64, enemy: u64, minimum: u64) -> bool {
    enemy.saturating_sub(own) >= minimum && own * 5 <= enemy * 4
}

fn deficit_gap([you, opponent]: [Option<&Value>; 2]) -> Option<u64> {
    let sides = [you?, opponent?];
    let gap = |field: &str, minimum| {
        let [Some(a), Some(b)] = sides.map(|s| s[field].as_u64()) else {
            return false;
        };
        material_gap(a, b, minimum)
    };
    let combined = |m: &str, g: &str, minimum| {
        let [Some(a), Some(b)] = sides.map(|s| s[m].as_u64()?.checked_add(s[g].as_u64()?)) else {
            return false;
        };
        material_gap(a, b, minimum)
    };
    let [Some(a), Some(b)] = sides.map(supply) else {
        return None;
    };
    if a.0 == 0
        || !material_gap(a.0, b.0, 15 * 4096)
        || !combined("forces_minerals", "forces_gas", 250)
        || !(gap("workers", 8) || combined("mineral_rate", "gas_rate", 300))
    {
        return None;
    }
    Some(b.0 - a.0)
}

#[derive(Clone, Copy)]
struct Deficit {
    first: u64,
    last: u64,
    samples: usize,
    peak: u64,
    gap: u64,
}

fn sustained_deficit(pairs: &Pairs<'_>, hz: f64, end: u64) -> Option<Deficit> {
    let mut run: Option<Deficit> = None;
    let mut strongest = None::<Deficit>;
    // End-of-game removal, a resignation or one-sided updates at the end
    // must not turn an otherwise even game into an apparent collapse.
    for (&tick, &pair) in pairs.range(..end) {
        let Some(gap) = deficit_gap(pair) else {
            run = None;
            continue;
        };
        let mut current = run
            .filter(|r| (tick - r.last) as f64 <= 12. * hz)
            .unwrap_or(Deficit {
                first: tick,
                last: tick,
                peak: tick,
                gap,
                samples: 0,
            });
        current.last = tick;
        current.samples += 1;
        if gap > current.gap {
            current.peak = tick;
            current.gap = gap;
        }
        run = Some(current);
        if current.samples >= 3
            && (tick - current.first) as f64 >= 12. * hz
            && strongest.is_none_or(|old| current.gap > old.gap || current.first == old.first)
        {
            strongest = Some(current);
        }
    }
    strongest
}

fn supply(row: &Value) -> Option<(u64, u64)> {
    Some((
        row["used"].as_u64()?,
        row["cap"].as_u64().filter(|n| *n > 0)?,
    ))
}

fn units((used, cap): (u64, u64)) -> [f64; 2] {
    [used as f64 / 4096., cap as f64 / 4096.]
}

// PlayerStats are point samples. Tally independent observations and show
// examples of adjacent hits, without turning a streak into blocked seconds.
fn pressure(samples: &Samples, hz: f64) -> Value {
    let mut eligible = 0;
    let mut hits = 0;
    let mut runs = Vec::<Vec<u64>>::new();
    let mut prev = None;
    for (&tick, row) in samples {
        if let Some((used, cap)) = supply(row).filter(|(_, c)| *c < 200 * 4096) {
            eligible += 1;
            if used >= cap {
                hits += 1;
                if prev.is_none_or(|last| (tick - last) as f64 > 15. * hz) {
                    runs.push(Vec::new());
                }
                runs.last_mut().unwrap().push(tick);
                prev = Some(tick);
                continue;
            }
        }
        prev = None;
    }
    if eligible == 0 {
        return Value::Null;
    }
    runs.sort_by_key(|r| Reverse(r.len()));
    runs.truncate(3);
    runs.sort_by_key(|r| r[0]);
    let examples = runs
        .iter()
        .map(|run| {
            let first = run[0];
            let last = *run.last().unwrap();
            let initial = samples[&first];
            let mut example = json!({
                "first":clock(first as f64 / hz), "last":clock(last as f64 / hz),
                "samples":run.len(), "initial_used_cap":supply(initial).map(units),
                "initial_minerals":initial["minerals"].as_u64()
            });
            // A recent cap drop calls for a different check than spending up
            // to a stable cap. Its cause is still unknown.
            if let Some((&previous, row)) = samples.range(..first).next_back()
                && (first - previous) as f64 <= 15. * hz
                && let (Some((_, before)), Some((_, cap))) = (supply(row), supply(initial))
                && before > cap
            {
                example["cap_fell_from"] = json!(before as f64 / 4096.);
            }
            example
        })
        .collect::<Vec<_>>();
    json!({"at_or_above_cap":hits,"samples_below_200_cap":eligible,"examples":examples})
}

// Show elapsed time *between* observed arrivals. Opening production can be
// lumpy (Zerg larva, warp-ins, tech transitions). No claim of idle queues.
fn largest_gap(arrivals: &[u64], hz: f64, minutes: u64) -> Option<[String; 2]> {
    let pair = arrivals
        .windows(2)
        .take_while(|p| p[1] as f64 <= minutes as f64 * 60. * hz)
        .filter(|p| (p[1] as f64 / hz).round() > (p[0] as f64 / hz).round())
        .max_by_key(|p| p[1] - p[0])?;
    Some([clock(pair[0] as f64 / hz), clock(pair[1] as f64 / hz)])
}

fn hall(unit: &str) -> bool {
    matches!(
        unit,
        "Hatchery"
            | "Lair"
            | "Hive"
            | "CommandCenter"
            | "OrbitalCommand"
            | "PlanetaryFortress"
            | "CommandCenterFlying"
            | "OrbitalCommandFlying"
            | "Nexus"
    )
}

// Count original patches around the construction site. An in-base CC may
// lift later, and a macro hatch may be far from resources. Neither a landing
// site nor active mining can be inferred from the construction coordinates.
fn minerals_near(site: &Value, deposits: &[Value]) -> Option<usize> {
    let (x, y) = (site["x"].as_f64()?, site["y"].as_f64()?);
    let mut distance = deposits
        .iter()
        .filter(|d| d["kind"] == "minerals")
        .filter_map(|d| Some((d["x"].as_f64()? - x).hypot(d["y"].as_f64()? - y)))
        .peekable();
    distance.peek()?;
    Some(distance.filter(|d| *d <= 10.).count())
}

#[derive(Default)]
struct Roster<'a> {
    army: HashMap<u64, &'static str>,
    halls: HashSet<u64>,
    sites: HashMap<u64, &'a Value>,
    expansions: Vec<(u64, Value)>,
    workers_in: Vec<u64>,
    army_in: Vec<u64>,
}

impl<'a> Roster<'a> {
    fn observe(&mut self, event: &'a Value, pid: u64, hz: f64, deposits: &[Value], limit: usize) {
        let (Some(tag), Some(tick)) = (event["tag"].as_u64(), event["tick"].as_u64()) else {
            return;
        };
        if event["hallucination"] == true {
            return;
        }
        let what = &event["kind"];
        if event["owner_pid"] != pid || matches!(what.as_str(), Some("death" | "retire" | "owner"))
        {
            self.sites.remove(&tag);
            self.halls.remove(&tag);
            self.army.remove(&tag);
            if event["owner_pid"] != pid || what != "owner" {
                return;
            }
        }
        let unit = kind(event);
        let arrival =
            tick > 1 && event["ready"] == true && matches!(what.as_str(), Some("spawn" | "ready"));
        if arrival && is_worker(unit) {
            self.workers_in.push(tick);
        }
        if let Some(name) = field_unit(event) {
            if self.army.insert(tag, name).is_none() && arrival {
                self.army_in.push(tick);
            }
        } else {
            self.army.remove(&tag);
        }
        if !hall(unit) {
            return;
        }
        if event["ready"] != true {
            if what == "spawn" && tick > 1 {
                self.sites.insert(tag, event);
            }
            return;
        }
        if unit.ends_with("Flying") {
            self.halls.remove(&tag);
        } else {
            self.halls.insert(tag);
        }
        if what == "ready"
            && let Some(site) = self.sites.remove(&tag)
            && self.expansions.len() < limit
        {
            self.expansions.push((
                tag,
                json!({
                    "start":clock(site["tick"].as_f64().unwrap_or_default()/hz),
                    "ready":clock(tick as f64/hz),"grounded_after":self.halls.len(),
                    "patches_within_10_at_start":minerals_near(site,deposits)
                }),
            ));
        }
        if what == "type"
            && let Some((_, record)) = self.expansions.iter_mut().find(|(t, _)| *t == tag)
        {
            if unit.ends_with("Flying") && record["lift"].is_null() {
                record["lift"] = json!(clock(tick as f64 / hz));
            } else if !unit.ends_with("Flying")
                && record["lift"].is_string()
                && record["land"].is_null()
            {
                record["land"] = json!(clock(tick as f64 / hz));
            }
        }
    }

    fn mix(&self) -> BTreeMap<&'static str, usize> {
        let mut counts = BTreeMap::new();
        for &name in self.army.values() {
            *counts.entry(name).or_insert(0usize) += 1;
        }
        let mut units: Vec<_> = counts.into_iter().collect();
        units.sort_by_key(|(unit, count)| (Reverse(*count), *unit));
        units.into_iter().take(6).collect()
    }
}

fn intervals(ticks: &[u64], marks: &[Checkpoint]) -> Vec<usize> {
    let mut previous = 0;
    marks
        .iter()
        .map(|mark| {
            let count = ticks.partition_point(|t| *t <= mark.tick);
            let delta = count - previous;
            previous = count;
            delta
        })
        .collect()
}

fn profile(facts: &Value, player: &Value, marks: &[Checkpoint], hz: f64, duel: bool) -> Value {
    let Some(pid) = player["pid"].as_u64() else {
        return Value::Null;
    };
    let samples: Samples = rows(&facts["economy"])
        .iter()
        .filter(|e| e["pid"] == pid)
        .filter_map(|e| Some((e["tick"].as_u64()?, e)))
        .collect();
    let observations: Vec<_> = marks
        .iter()
        .map(|m| samples.get(&m.tick).copied().unwrap_or(&Value::Null))
        .collect();
    let mut result = json!({
        "race":race(player),
        "workers_active":observations.iter().map(|e|e["workers"].as_u64()).collect::<Vec<_>>(),
        "bank_mg":observations.iter().map(|e|[e["minerals"].as_u64(),e["gas"].as_u64()]).collect::<Vec<_>>(),
        "income_mg_per_min":observations.iter().map(|e|[e["mineral_rate"].as_u64(),e["gas_rate"].as_u64()]).collect::<Vec<_>>(),
        "supply_used_cap":observations.iter().map(|e|supply(e).map(units)).collect::<Vec<_>>(),
        "supply_pressure":pressure(&samples,hz),
    });
    if let Some(data) = spending::measure(
        &samples,
        hz,
        facts["elapsed_gameloops"].as_u64().unwrap_or_default(),
    ) {
        result["spending"] = data;
    }
    if observations
        .iter()
        .any(|e| e["forces_minerals"].is_u64() && e["forces_gas"].is_u64())
    {
        result["active_forces_mg"] = json!(
            observations
                .iter()
                .map(|e| [e["forces_minerals"].as_u64(), e["forces_gas"].as_u64()])
                .collect::<Vec<_>>()
        );
    }
    let deaths: Vec<_> = rows(&facts["events"])
        .iter()
        .filter(|e| e["owner_pid"] == pid && is_worker(kind(e)))
        .filter_map(|e| e["tick"].as_u64())
        .collect();
    result["workers_lost"] = json!(intervals(&deaths, marks));
    let events = rows(&facts["story"]["events"]);
    if !events
        .iter()
        .any(|e| e["owner_pid"] == pid && e["kind"] == "spawn")
    {
        return result;
    }
    let mut own = events
        .iter()
        .filter(|e| e["owner_pid"] == pid || e["kind"] == "owner")
        .peekable();
    let mut roster = Roster::default();
    let deposits = rows(&facts["story"]["deposits"]);
    let mut grounded = Vec::new();
    let mut alive = Vec::new();
    let mut mix = BTreeMap::new();
    for mark in marks {
        while let Some(event) = own.next_if(|e| e["tick"].as_u64().unwrap_or(0) <= mark.tick) {
            roster.observe(event, pid, hz, deposits, if duel { 4 } else { 2 });
        }
        grounded.push(roster.halls.len());
        alive.push(roster.army.len());
        if mark.mix {
            mix.insert(clock(mark.tick as f64 / hz), roster.mix());
        }
    }
    result["halls_grounded"] = json!(grounded);
    result["new_halls"] = json!(
        roster
            .expansions
            .into_iter()
            .map(|(_, info)| info)
            .collect::<Vec<_>>()
    );
    result["new_workers"] = json!(intervals(&roster.workers_in, marks));
    result["worker_gap_first_8m"] = json!(largest_gap(&roster.workers_in, hz, 8));
    result["new_army"] = json!(intervals(&roster.army_in, marks));
    result["army_gap_first_12m"] = json!(largest_gap(&roster.army_in, hz, 12));
    result["army_ready"] = json!(alive);
    result["army_mix_top6"] = json!(mix);
    result
}

pub(super) fn build(facts: &Value, player: &Value, pid: u64, hz: f64) -> Value {
    let opponents: Vec<_> = rows(&facts["players"])
        .iter()
        .filter(|p| p["pid"] != pid && p["team"].is_u64() && p["team"] != player["team"])
        .collect();
    let duel = rows(&facts["players"]).len() == 2 && opponents.len() == 1;
    let mut marks = checkpoints(facts, hz, duel);
    let mut comparison = json!({"opponent_count":opponents.len()});
    if duel && let Some(rival) = opponents[0]["pid"].as_u64() {
        let pairs = paired_samples(facts, pid, rival);
        // A very short game can end before the first minute checkpoint.
        // Include the last fresh pair under its own timestamp, never backfill
        // a missing side of the final sample with a different tick.
        if let Some(last) = marks.last() {
            let end = last.tick;
            if let Some((&tick, _)) = pairs
                .range(..=end)
                .rev()
                .find(|(_, pair)| pair.iter().all(Option::is_some))
                && (end - tick) as f64 <= 12. * hz
                && clock(tick as f64 / hz) != clock(end as f64 / hz)
            {
                mark_sample(&mut marks, tick, hz, false);
            }
        }
        if let Some(trade) = opening_exchange(facts, &pairs, hz) {
            comparison["opening_exchange"] = trade;
        }
        if let Some(edges) = worker_edges(&pairs, hz) {
            comparison["worker_edges"] = edges;
        }
        let standard = facts["blizzard_map"] == true && facts["unscaled"] != true;
        if standard {
            let changes = swings::include(facts, &pairs, [pid, rival], hz, &mut marks);
            if !changes.is_empty() {
                comparison["force_swings"] = json!(changes);
            }
        }
        if standard
            && let Some(period) = sustained_deficit(
                &pairs,
                hz,
                facts["elapsed_gameloops"].as_u64().unwrap_or_default(),
            )
        {
            let at = |tick| clock(tick as f64 / hz);
            comparison["sustained_deficit"] = json!({
                "from":at(period.first), "through":at(period.last), "samples":period.samples,
                "widest_supply_gap_at":at(period.peak),
            });
            // Keep both players' actual mix, bank, income and completed bases at
            // the first warning and the widest supply gap, even between minute marks.
            for tick in [period.first, period.peak] {
                mark_sample(&mut marks, tick, hz, true);
            }
        }
        marks.sort_by_key(|m| m.tick);
    }
    comparison["at"] = json!(
        marks
            .iter()
            .map(|m| clock(m.tick as f64 / hz))
            .collect::<Vec<_>>()
    );
    comparison["you"] = profile(facts, player, &marks, hz, duel);
    // Avoid silently singling out one opponent in large FFA / custom matches.
    if opponents.len() <= 4 {
        comparison["opponents"] = json!(
            opponents
                .into_iter()
                .map(|p| profile(facts, p, &marks, hz, duel))
                .collect::<Vec<_>>()
        );
    }
    comparison
}

#[cfg(test)]
mod tests {
    use super::*;

    fn duel() -> Value {
        json!({"elapsed_gameloops":3000, "players":[
            {"pid":9, "team":1,"race":"Terran","name":"Secret"},
            {"pid":2, "team":0,"race":"Zerg","name":"Second"}
        ]})
    }

    fn compare(facts: &Value) -> Value {
        build(facts, &facts["players"][0], 9, 10.)
    }

    #[test]
    fn short_rush_uses_last_fresh_pair_at_observed_time_without_inventing_final_workers() {
        let mut f = duel();
        f["elapsed_gameloops"] = json!(720);
        f["economy"] = json!([{"pid":9,"tick":710,"workers":17},
            {"pid":2,"tick":710,"workers":16},{"pid":2,"tick":720,"workers":15}]);
        let c = compare(&f);
        assert_eq!(c["at"], json!(["1:11", "1:12"]));
        assert_eq!(c["you"]["workers_active"], json!([17, null]));
        assert_eq!(c["opponents"][0]["workers_active"], json!([16, 15]));
        f["elapsed_gameloops"] = json!(900);
        assert_eq!(compare(&f)["at"], json!(["1:30"]));
    }

    #[test]
    fn sustained_disadvantage_requires_concurrent_supply_economy_and_force_gaps() {
        let mut f = duel();
        f["blizzard_map"] = json!(true);
        let sample = |tick: u64, pid: u64, used: u64, workers: u64, army: u64| {
            json!({
                "pid":pid,"tick":tick,"used":used*4096,"cap":125*4096,"workers":workers,
                "forces_minerals":army,"forces_gas":125,"mineral_rate":1700,"gas_rate":300
            })
        };
        let mut data = Vec::new();
        for (t, used) in [(1600, 60), (1670, 58), (1740, 55), (1810, 65), (1880, 81)] {
            data.push(sample(t, 9, used, 30, 950));
            data.push(sample(t, 2, 90, 52, 1550));
        }
        f["economy"] = json!(data);
        let output = compare(&f);
        assert_eq!(
            output["sustained_deficit"],
            json!({
                "from":"2:40","through":"3:01","samples":4,"widest_supply_gap_at":"2:54"
            })
        );
        assert_eq!(
            output["at"],
            json!(["2:00", "2:40", "2:54", "4:00", "5:00"])
        );
        assert_eq!(output["you"]["active_forces_mg"][1], json!([950, 125]));
        assert_eq!(
            output["opponents"][0]["supply_used_cap"][2],
            json!([90., 125.])
        );
        assert!(build(&f, &f["players"][1], 2, 10.)["sustained_deficit"].is_null());
        for key in ["used", "workers", "forces_minerals"] {
            let mut even = f.clone();
            for [own, rival] in even["economy"]
                .as_array_mut()
                .unwrap()
                .as_chunks_mut::<2>()
                .0
            {
                own[key] = rival[key].clone();
            }
            assert!(compare(&even)["sustained_deficit"].is_null(), "{key}");
        }
        let mut missing = f.clone();
        missing["economy"][2]["forces_gas"] = Value::Null;
        assert!(compare(&missing)["sustained_deficit"].is_null());
        let mut late = f.clone();
        late["elapsed_gameloops"] = json!(1740);
        assert!(compare(&late)["sustained_deficit"].is_null());
        let mut unpaired = f.clone();
        unpaired["economy"][3]["tick"] = json!(1671);
        assert!(compare(&unpaired)["sustained_deficit"].is_null());
        let mut custom = f.clone();
        custom["blizzard_map"] = json!(false);
        assert!(compare(&custom)["sustained_deficit"].is_null());
        f["players"]
            .as_array_mut()
            .unwrap()
            .push(json!({"pid":3,"team":0}));
        assert!(compare(&f)["sustained_deficit"].is_null());
    }

    #[test]
    fn same_tick_economies_and_no_backfilling_unknown_values() {
        let mut f = duel();
        f["economy"] = json!([
            {"tick":1140,"pid":9,"minerals":40,"gas":15,"mineral_rate":1100,"gas_rate":220,"workers":20,"used":96256,"cap":122880},
            {"tick":1140,"pid":2,"minerals":400,"workers":24},
            {"tick":1199,"pid":2,"minerals":455,"workers":26},
            {"tick":1630,"pid":9,"minerals":998,"workers":29},
            {"tick":1800,"pid":2,"minerals":"Secret","workers":31}
        ]);
        let data = compare(&f);
        assert_eq!(data["at"], json!(["1:54", "3:00", "4:00", "5:00"]));
        assert_eq!(data["you"]["bank_mg"][0], json!([40, 15]));
        assert_eq!(data["you"]["income_mg_per_min"][0], json!([1100, 220]));
        assert_eq!(data["you"]["supply_used_cap"][0], json!([23.5, 30.]));
        assert_eq!(data["you"]["workers_active"], json!([20, null, null, null]));
        let enemy = &data["opponents"][0];
        assert_eq!(enemy["workers_active"], json!([24, 31, null, null]));
        assert_eq!(enemy["bank_mg"][0], json!([400, null]));
        assert!(enemy["supply_pressure"].is_null());
        assert!(!data.to_string().contains("Secret"));
        assert!(!data.to_string().contains("Second"));
        assert_eq!(build(&f, &f["players"][1], 2, 10.)["you"], *enemy);
    }

    #[test]
    fn catches_a_worker_lead_reversal_between_checkpoints_without_mixing_ticks() {
        let mut f = duel();
        f["economy"] = json!([
            {"tick":1300,"pid":9,"workers":77}, {"tick":1300,"pid":2,"workers":43},
            {"tick":1400,"pid":2,"workers":90}, {"tick":1401,"pid":9,"workers":4},
            {"tick":1500,"pid":9,"workers":12}, {"tick":1500,"pid":9,"workers":39},
            {"tick":1500,"pid":2,"workers":48}
        ]);
        let data = compare(&f);
        assert_eq!(
            data["worker_edges"],
            json!({
                "you":{"at":"2:10","by":34,"you":77,"opponent":43},
                "opponent":{"at":"2:30","by":9,"you":39,"opponent":48}
            })
        );
        f["players"]
            .as_array_mut()
            .unwrap()
            .push(json!({"pid":7,"team":1}));
        assert!(compare(&f)["worker_edges"].is_null());
    }

    #[test]
    fn pressure_is_a_count_of_samples_never_blocked_seconds() {
        let mut f = duel();
        f["economy"] = json!([
            {"tick":100,"pid":9,"cap":0,"used":0},
            {"tick":200,"pid":9,"cap":94208,"used":57344},
            {"tick":300,"pid":9,"cap":61440,"used":53248},
            {"tick":300,"pid":9,"cap":61440,"used":61440,"minerals":120},
            {"tick":380,"pid":9,"cap":61440,"used":65536},
            {"tick":780,"pid":9,"cap":61440,"used":61440},
            {"tick":860,"pid":9,"cap":61440},
            {"tick":900,"pid":9,"cap":61440,"used":61440},
            {"tick":950,"pid":9,"cap":819200,"used":819200}
        ]);
        let data = compare(&f);
        let pressure = &data["you"]["supply_pressure"];
        assert_eq!(pressure["at_or_above_cap"], 4);
        assert_eq!(pressure["samples_below_200_cap"], 5);
        assert_eq!(rows(&pressure["examples"]).len(), 3);
        assert_eq!(
            pressure["examples"][0],
            json!({
                "samples":2,"first":"0:30","last":"0:38","initial_minerals":120,
                "initial_used_cap":[15.,15.], "cap_fell_from":23.
            })
        );
        assert!(pressure["examples"][1].get("cap_fell_from").is_none());
    }

    fn unit(tick: u64, pid: u64, tag: u64, unit: &str, what: &str) -> Value {
        json!({"tick":tick,"owner_pid":pid,"tag":tag,"unit":unit,
              "kind":what,"category":"army","ready":true})
    }
    fn site(tick: u64, pid: u64, tag: u64, name: &str) -> Value {
        let mut event = unit(tick, pid, tag, name, "spawn");
        event["category"] = json!("building");
        event["ready"] = json!(false);
        event["x"] = json!(44);
        event["y"] = json!(60);
        event
    }

    #[test]
    fn construction_sites_cancellations_morphs_and_flying_are_distinct() {
        let mut f = duel();
        f["story"] = json!({"deposits":[
            {"kind":"minerals","x":50,"y":64},{"kind":"minerals","x":12,"y":33},{"kind":"gas","x":43,"y":60}],
            "events":[
            unit(0,9,1,"CommandCenter","spawn"),
            site(40,9,2,"CommandCenter"),
            unit(80,9,2,"CommandCenter","death"),
            site(600,9,3,"CommandCenter"),
            unit(890,9,1,"OrbitalCommand","type"),
            unit(1350,9,3,"CommandCenter","ready"),
            unit(1780,9,3,"CommandCenterFlying","type"),
            unit(2150,9,3,"CommandCenter","type"),
            site(2400,9,4,"CommandCenter"),
            unit(2950,9,4,"CommandCenter","ready")
        ]});
        let data = compare(&f);
        let halls = &data["you"]["new_halls"];
        assert_eq!(rows(halls).len(), 2);
        assert_eq!(
            halls[0],
            json!({"start":"1:00","ready":"2:15","grounded_after":2,
            "patches_within_10_at_start":1,"lift":"2:58","land":"3:35"})
        );
        assert_eq!(halls[1]["start"], "4:00");
        assert_eq!(halls[1]["grounded_after"], 3);
        assert_eq!(data["you"]["halls_grounded"], json!([1, 1, 2, 3]));
        assert!(!data.to_string().contains("\"x\""));
        assert!(!data.to_string().contains("\"tag\""));
    }

    #[test]
    fn worker_losses_ignore_friendly_deaths_and_army_additions_ignore_switches_and_transfers() {
        let mut f = duel();
        let mut timeline = vec![
            unit(0, 9, 1, "SCV", "spawn"),
            unit(0, 2, 2, "Drone", "spawn"),
            unit(130, 9, 3, "SCV", "spawn"),
            unit(175, 9, 4, "MULE", "spawn"),
            json!({"tick":220, "owner_pid":9, "unit":"Phoenix", "tag":40, "kind":"spawn",
                "ready":true, "category":"army", "hallucination":true}),
            json!({"tick":230, "owner_pid":9, "unit":"Probe", "tag":41, "kind":"spawn",
                "ready":true, "category":"worker", "hallucination":true}),
            unit(280, 9, 5, "SCV", "spawn"),
            unit(540, 9, 6, "SiegeTank", "spawn"),
            unit(790, 9, 5, "SCV", "death"),
            unit(870, 9, 7, "SiegeTank", "spawn"),
            unit(920, 9, 7, "SiegeTankSieged", "type"),
            unit(1130, 2, 2, "Drone", "death"),
            unit(1290, 9, 7, "SiegeTank", "type"),
            unit(1390, 2, 6, "SiegeTank", "owner"),
            unit(1650, 2, 9, "Overlord", "spawn"),
            unit(1800, 2, 10, "LocustMP", "spawn"),
            unit(1900, 2, 11, "Unknown secret", "spawn"),
            unit(1910, 2, 12, "Zergling", "spawn"),
            unit(2100, 2, 12, "BanelingCocoon", "type"),
            unit(2440, 2, 12, "Baneling", "type"),
            unit(2540, 9, 7, "SiegeTank", "death"),
        ];
        for e in &mut timeline {
            if is_worker(kind(e)) {
                e["category"] = json!("worker");
            }
        }
        f["story"] = json!({"events":timeline});
        f["events"] = json!([{"tick":790,"owner_pid":9,"unit":"SCV"}]);
        let data = compare(&f);
        let own = &data["you"];
        let other = &data["opponents"][0];
        assert_eq!(own["new_workers"], json!([2, 0, 0, 0]));
        assert!(!data.to_string().contains("Phoenix"));
        assert!(
            !crate::coach::evidence::milestones(&f, 9, 10., &opening::Bases::default())
                .to_string()
                .contains("Phoenix")
        );
        assert_eq!(crate::coach::evidence::workers(&f, 9, 10.)["peak"], 3);
        assert_eq!(own["workers_lost"], json!([1, 0, 0, 0]));
        assert_eq!(own["worker_gap_first_8m"], json!(["0:13", "0:28"]));
        assert_eq!(own["army_ready"], json!([2, 1, 1, 0]));
        assert_eq!(own["new_army"], json!([2, 0, 0, 0]));
        assert_eq!(own["army_gap_first_12m"], json!(["0:54", "1:27"]));
        assert_eq!(other["workers_lost"], json!([0, 0, 0, 0]));
        assert_eq!(other["new_army"], json!([0, 0, 1, 0]));
        assert_eq!(other["army_mix_top6"]["4:00"], json!({"SiegeTank":1}));
        assert_eq!(
            other["army_mix_top6"]["5:00"],
            json!({"SiegeTank":1,"Baneling":1})
        );
        assert!(!data.to_string().contains("secret"));
    }

    #[test]
    fn compares_individual_rivals_only_and_bounds_large_custom_matches() {
        let mut data = duel();
        data["players"].as_array_mut().unwrap().extend([
            json!({"pid":3,"team":1,"race":"Protoss"}),
            json!({"pid":4,"team":0,"race":"Terran"}),
        ]);
        let team = compare(&data);
        assert_eq!(team["opponent_count"], 2);
        assert_eq!(team["opponents"][0]["race"], "Zerg");
        assert_eq!(team["opponents"][1]["race"], "Terran");
        data["players"]
            .as_array_mut()
            .unwrap()
            .extend((10..32).map(|p| json!({"pid":p,"team":p})));
        let ffa = compare(&data);
        assert_eq!(ffa["opponent_count"], 24);
        assert!(ffa["opponents"].is_null());
    }
}
