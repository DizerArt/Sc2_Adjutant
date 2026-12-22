//! Build a plan from completed production, not a list of issued commands.
//! A queued order, a cancelled attempt and an accidental second click must
//! not produce extra steps. Matching is per player, product and completion tick.
use crate::storage::notebook::{CATALOG, MAX_STEPS};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::LazyLock;

static TIMINGS: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../resources/sc2-build-times.json"))
        .expect("build timings")
});

fn canonical(name: &str) -> &str {
    match name {
        "CreepTumorQueen" | "CreepTumorBurrowed" => "CreepTumor",
        "GhostAlternate" | "GhostNova" => "Ghost",
        "RefineryRich" => "Refinery",
        "AssimilatorRich" => "Assimilator",
        "ExtractorRich" => "Extractor",
        "Viking" => "VikingFighter",
        "SwarmHost" => "SwarmHostMP",
        "Lurker" => "LurkerMP",
        "Hellbat" => "HellionTank",
        _ => name,
    }
}

// Most type changes are stances, lift/land or burrowing. Count only actual
// production. In particular a landing orbital is not a second orbital.
fn morph(previous: &str, item: &str) -> bool {
    matches!(
        (previous, item),
        ("CommandCenter", "OrbitalCommand" | "PlanetaryFortress")
            | ("Gateway", "WarpGate")
            | ("Hatchery", "Lair")
            | ("Lair", "Hive")
            | ("Spire", "GreaterSpire")
            | ("BanelingCocoon" | "Zergling", "Baneling")
            | ("RavagerCocoon" | "Roach", "Ravager")
            | ("LurkerMPEgg" | "Hydralisk", "LurkerMP")
            | ("BroodLordCocoon" | "Corruptor", "BroodLord")
            | ("OverlordCocoon" | "Overlord", "Overseer")
            | ("TransportOverlordCocoon" | "Overlord", "OverlordTransport")
            | ("HighTemplar" | "DarkTemplar", "Archon")
    )
}

#[derive(Deserialize)]
struct Order {
    pid: u32,
    start: u32,
    end: u32,
    name: String,
    queued: bool,
    count: u8,
}

#[derive(Default)]
struct Orders(HashMap<(u32, String), BTreeMap<u32, Vec<u32>>>);

impl Orders {
    fn insert(&mut self, o: Order, max: u32) {
        if o.queued
            || o.start >= o.end
            || o.end > max.saturating_add(1)
            || !(1..=2).contains(&o.count)
            || o.name.len() > 96
        {
            return;
        }
        let name = canonical(&o.name);
        if !TIMINGS["loops"][name].is_number() {
            return;
        }
        let slots = self
            .0
            .entry((o.pid, name.into()))
            .or_default()
            .entry(o.end)
            .or_default();
        slots.extend(std::iter::repeat_n(o.start, o.count as usize));
    }
    fn take(&mut self, pid: u32, name: &str, finish: u32) -> Option<u32> {
        let map = self.0.get_mut(&(pid, name.into()))?;
        for end in [
            finish,
            finish + 1,
            finish.saturating_sub(1),
            finish + 2,
            finish.saturating_sub(2),
        ] {
            if let Some(start) = map.get_mut(&end).and_then(Vec::pop)
                && start < finish
            {
                return Some(start);
            }
        }
        None
    }
}

// Read only the optional ORD1 tail. No need to allocate or decode millions
// of coordinates when the user simply wants a build from match history.
fn captured(data: &[u8], ticks: u32) -> Option<Orders> {
    const LIMIT: usize = 4 * 1024 * 1024;
    if data.get(..4)? != b"POS2" || data.get(4..8)? != ticks.to_le_bytes() || data.len() < 24 {
        return None;
    }
    let tail = &data[data.len().saturating_sub(LIMIT + 8)..];
    let pos = tail.windows(4).rposition(|w| w == b"ORD1")?;
    let size = u32::from_le_bytes(tail.get(pos + 4..pos + 8)?.try_into().ok()?) as usize;
    let payload = tail.get(pos + 8..)?;
    if payload.len() != size || size > LIMIT {
        return None;
    }
    let raw: Vec<Order> = serde_json::from_slice(payload).ok()?;
    if raw.len() > 20000 {
        return None;
    }
    let mut orders = Orders::default();
    for row in raw {
        orders.insert(row, ticks);
    }
    Some(orders)
}

#[derive(Default)]
struct Plan {
    // Equal timestamps and durations form a group. A pair of lings still
    // consumes a single production interval.
    steps: Vec<Value>,
    groups: HashMap<(u64, String, u64), usize>,
    measured: usize,
    estimated: usize,
    too_long: bool,
}

impl Plan {
    fn add(&mut self, name: &str, start: u64, finish: u64, measured: bool, estimated: bool) {
        let duration = if name == "MULE" {
            0
        } else {
            finish.saturating_sub(start).max(1)
        };
        if start > 7200 || duration > 7200 {
            self.too_long = true;
            return;
        }
        let key = (start, name.to_owned(), duration);
        if let Some(&index) = self.groups.get(&key)
            && let Some(n) = self.steps[index]["count"].as_u64().filter(|n| *n < 200)
        {
            self.steps[index]["count"] = json!(n + 1);
            // Keep a grouped step marked if even one start was inferred.
            if estimated && self.steps[index]["estimated"] != true {
                self.steps[index]["estimated"] = json!(true);
                self.estimated += 1;
            }
            return;
        }
        if self.steps.len() >= MAX_STEPS {
            self.too_long = true;
            return;
        }
        self.groups.insert(key, self.steps.len());
        let mut step =
            json!({"second":start,"duration":duration,"item":name,"count":1,"comment":""});
        if estimated {
            step["estimated"] = json!(true);
        }
        self.steps.push(step);
        self.measured += usize::from(measured);
        self.estimated += usize::from(estimated);
    }
}

pub(crate) fn choices(data: &Value, cache: Option<&[u8]>) -> Result<Value, String> {
    let ticks = data["elapsed_gameloops"]
        .as_u64()
        .filter(|v| (1..=100_000_000).contains(v))
        .ok_or("build_clock")? as u32;
    let seconds = data["game_seconds"]
        .as_f64()
        .filter(|s| s.is_finite() && *s > 0.)
        .ok_or("build_clock")?;
    let hz = ticks as f64 / seconds;
    let to_seconds = |tick: u32| (tick as f64 / hz).round() as u64;
    let mut accurate = cache.and_then(|b| captured(b, ticks)).unwrap_or_default();
    let mut portable = Orders::default();
    if let Some(rows) = data["story"]["production"].as_array() {
        for row in rows {
            if let Ok(order) = serde_json::from_value(row.clone()) {
                portable.insert(order, ticks);
            }
        }
    }
    let players = data["players"].as_array().ok_or("build_players")?;
    let mut owners = HashMap::new();
    let mut plans = HashMap::new();
    for p in players {
        let Some(pid) = p["pid"].as_u64().map(|n| n as u32) else {
            continue;
        };
        let Some(race) = p["race"].as_str() else {
            continue;
        };
        if let Some(groups) = CATALOG[race].as_object() {
            let names = groups
                .values()
                .filter_map(Value::as_array)
                .flatten()
                .filter_map(Value::as_str)
                .collect::<HashSet<_>>();
            owners.insert(pid, names);
            plans.insert(pid, Plan::default());
        }
    }
    let mut units = HashMap::new();
    let mut started = HashMap::new();
    let mut hallucinations = HashSet::new();
    let mut seen = HashSet::new();
    for e in data["story"]["events"].as_array().ok_or("build_events")? {
        let Some(tick) = e["tick"]
            .as_u64()
            .filter(|n| *n <= ticks as u64)
            .map(|n| n as u32)
        else {
            continue;
        };
        let kind = e["kind"].as_str().unwrap_or_default();
        let tag = e["tag"].as_u64();
        let name = canonical(
            e[if kind == "upgrade" { "upgrade" } else { "unit" }]
                .as_str()
                .unwrap_or_default(),
        );
        let Some(pid) = e["owner_pid"].as_u64().map(|n| n as u32) else {
            continue;
        };
        let Some(plan) = plans.get_mut(&pid) else {
            continue;
        };
        let mut construction = None;
        if kind != "upgrade" {
            let Some(tag) = tag else { continue };
            if e["hallucination"] == true {
                hallucinations.insert(tag);
            }
            if hallucinations.contains(&tag) {
                continue;
            }
            match kind {
                "spawn" => {
                    units.insert(tag, name);
                    if e["ready"] != true {
                        started.insert(tag, tick);
                        continue;
                    }
                }
                "ready" => {
                    construction = started.remove(&tag);
                }
                "type" => {
                    let before = units.insert(tag, name).unwrap_or_default();
                    if !morph(before, name) {
                        continue;
                    }
                }
                _ => continue,
            }
            if !seen.insert((tag, name)) {
                continue;
            }
        }
        if tick == 0 || !owners[&pid].contains(name) {
            continue;
        }
        let recorded = accurate.take(pid, name, tick);
        let reconstructed = portable.take(pid, name, tick);
        let finish = to_seconds(tick);
        let begin = recorded.or(construction).or(reconstructed);
        let base = (TIMINGS["loops"][name].as_f64().unwrap_or_default()
            / TIMINGS["loopsPerSecond"].as_f64().unwrap())
        .round() as u64;
        let start = begin
            .map(to_seconds)
            .unwrap_or_else(|| finish.saturating_sub(base));
        plan.add(
            name,
            start,
            finish,
            recorded.is_some(),
            recorded.is_none() && construction.is_none() && base > 0,
        );
    }
    let mut choices = Vec::new();
    for p in players {
        let Some(pid) = p["pid"].as_u64().map(|n| n as u32) else {
            continue;
        };
        let Some(mut plan) = plans.remove(&pid) else {
            continue;
        };
        plan.steps.sort_by_key(|s| s["second"].as_u64());
        choices.push(
            json!({"pid":pid,"name":p["name"],"race":p["race"],"steps":plan.steps,
            "measured":plan.measured,"estimated":plan.estimated,"tooLong":plan.too_long}),
        );
    }
    Ok(Value::Array(choices))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn facts() -> Value {
        json!({"elapsed_gameloops":2240,"game_seconds":100.0,
        "players":[{"pid":1,"name":"First","race":"Terran"},{"pid":2,"name":"Second","race":"Zerg"}],
        "story":{"events":[
            {"kind":"spawn","owner_pid":1,"tick":0,"unit":"SCV","tag":1,"ready":true},
            {"kind":"spawn","owner_pid":1,"tick":0,"unit":"CommandCenter","tag":2,"ready":true},
            {"kind":"spawn","owner_pid":1,"tick":100,"unit":"Barracks","tag":3,"ready":false},
            {"kind":"spawn","owner_pid":1,"tick":125,"unit":"Marine","tag":5,"ready":true,"hallucination":true},
            {"kind":"spawn","owner_pid":1,"tick":281,"unit":"SCV","tag":6,"ready":true},
            {"kind":"type","owner_pid":1,"tick":790,"unit":"OrbitalCommand","tag":2},
            {"kind":"type","owner_pid":1,"tick":850,"unit":"OrbitalCommandFlying","tag":2},
            {"kind":"type","owner_pid":1,"tick":920,"unit":"OrbitalCommand","tag":2},
            {"kind":"ready","owner_pid":1,"tick":1140,"unit":"Barracks","tag":3},
            {"kind":"spawn","owner_pid":2,"tick":1500,"unit":"Zergling","tag":8,"ready":true},
            {"kind":"spawn","owner_pid":2,"tick":1500,"unit":"Zergling","tag":9,"ready":true},
            {"kind":"upgrade","owner_pid":2,"tick":1800,"upgrade":"SprayZerg"},
            {"kind":"upgrade","owner_pid":2,"tick":1950,"upgrade":"zerglingmovementspeed"},
            {"kind":"spawn","owner_pid":2,"tick":2100,"unit":"Hatchery","tag":10,"ready":false}
        ],"production":[
            {"pid":1,"start":5,"end":10,"name":"SCV","count":1,"queued":true},
            {"pid":2,"start":1116,"end":1500,"name":"Zergling","count":2,"queued":false}
        ]}})
    }

    #[test]
    fn imports_finished_items_per_player_without_initial_units_or_mode_changes() {
        let options = choices(&facts(), None).unwrap();
        let terran = options[0]["steps"].as_array().unwrap();
        assert_eq!(terran.len(), 3);
        assert_eq!(terran[0]["item"], "SCV");
        assert_eq!(terran[0]["estimated"], true);
        assert_eq!(options[0]["estimated"], 2);
        assert_eq!(
            terran[1],
            json!({"second":4,"duration":47,"item":"Barracks","count":1,"comment":""})
        );
        assert_eq!(terran[2]["item"], "OrbitalCommand");
        let zerg = options[1]["steps"].as_array().unwrap();
        assert_eq!(zerg.len(), 2);
        assert_eq!(zerg[0]["item"], "zerglingmovementspeed");
        assert_eq!(
            zerg[1],
            json!({"second":50,"duration":17,"item":"Zergling","count":2,"comment":"","estimated":true})
        );
    }

    #[test]
    fn uses_timing_from_matching_sc2_completions_only() {
        let mut bytes = b"POS2".to_vec();
        bytes.extend(2240u32.to_le_bytes());
        bytes.extend([0u8; 8]);
        let payload = serde_json::to_vec(&json!([
            {"pid":1,"start":0,"end":280,"queued":true,"count":1,"name":"SCV"},
            {"pid":1,"start":45,"end":282,"queued":false,"count":1,"name":"SCV","samples":[45,1]},
            {"pid":1,"start":674,"end":700,"queued":false,"count":1,"name":"Ghost"}
        ]))
        .unwrap();
        bytes.extend(b"ORD1");
        bytes.extend((payload.len() as u32).to_le_bytes());
        bytes.extend(payload);
        let options = choices(&facts(), Some(&bytes)).unwrap();
        assert_eq!(options[0]["measured"], 1);
        assert_eq!(
            options[0]["steps"][0],
            json!({"second":2,"duration":11,"item":"SCV","count":1,"comment":""})
        );
        assert_eq!(options[0]["steps"].as_array().unwrap().len(), 3);
        bytes.pop();
        assert_eq!(
            choices(&facts(), Some(&bytes)).unwrap(),
            choices(&facts(), None).unwrap()
        );
    }
}
