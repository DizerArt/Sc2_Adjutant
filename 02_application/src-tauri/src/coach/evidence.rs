//! Build bounded replay evidence without passing through user-controlled text.
//! All times use the same game-loop conversion and rounding as the viewer.
use super::{opening, rows};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::LazyLock;

pub(super) fn clock(seconds: f64) -> String {
    let n = seconds.round() as u64;
    format!("{}:{:02}", n / 60, n % 60)
}

pub(super) fn seconds(stamp: &Value) -> Option<u64> {
    let (minutes, seconds) = stamp.as_str()?.split_once(':')?;
    Some(minutes.parse::<u64>().ok()? * 60 + seconds.parse::<u64>().ok()?)
}

pub(super) fn race(player: &Value) -> Option<&str> {
    player["race"]
        .as_str()
        .filter(|v| matches!(*v, "Terran" | "Protoss" | "Zerg"))
}

// Keep the mode, e.g. SiegeTankSieged even if the image is shared.
// The extra co-op/mod portrait catalog is deliberately outside this allowlist.
static UNITS: LazyLock<HashMap<String, String>> = LazyLock::new(|| {
    let registry: Value =
        serde_json::from_str(include_str!("../../../resources/sc2-unit-icons.json"))
            .expect("bundled unit registry");
    registry["versus"]
        .as_object()
        .unwrap()
        .keys()
        .map(|name| (name.to_ascii_uppercase(), name.clone()))
        .collect()
});

pub(super) fn kind(event: &Value) -> &'static str {
    let name = event["unit"].as_str().or_else(|| event["icon"].as_str());
    name.and_then(|n| UNITS.get(&n.to_ascii_uppercase()))
        .map_or("Other", String::as_str)
}

fn upgrade(value: &Value) -> Option<&'static str> {
    static TECH: LazyLock<HashSet<&str>> = LazyLock::new(|| {
        include_str!("../../skills/sc2-replay-coach/upgrades.txt")
            .split_whitespace()
            .collect()
    });
    TECH.get(value.as_str()?).copied()
}

pub(super) fn side(event: &Value, pid: u64, team: u64) -> &'static str {
    if event["owner_pid"] == pid {
        "you"
    } else if event["team"] == team {
        "allies"
    } else {
        "opponents"
    }
}

pub(super) fn is_worker(name: &str) -> bool {
    matches!(name, "SCV" | "Probe" | "Drone" | "DroneBurrowed")
}

// The tracker also labels Overlords, cocoons and spawned projectiles as army.
// Include lasting combat/support units, retaining their current modes.
pub(super) fn field_unit(event: &Value) -> Option<&'static str> {
    if event["hallucination"] == true
        || event["category"] != "army"
        || event["ready"] != true
        || matches!(event["kind"].as_str(), Some("death" | "retire"))
    {
        return None;
    }
    let name = kind(event);
    if is_worker(name)
        || name.ends_with("Cocoon")
        || name.starts_with("Changeling")
        || matches!(
            name,
            "Other"
                | "Overlord"
                | "Interceptor"
                | "LocustMP"
                | "LocustMPFlying"
                | "Broodling"
                | "BroodlingEscort"
                | "AdeptPhaseShift"
                | "DisruptorPhased"
                | "InfestedTerran"
                | "InfestedTerranBurrowed"
                | "LurkerMPEgg"
                | "Egg"
                | "Larva"
                | "MULE"
                | "KD8Charge"
                | "AutoTurret"
                | "Nuke"
                | "OracleStasisTrap"
                | "PointDefenseDrone"
        )
    {
        None
    } else {
        Some(name)
    }
}
fn ready_worker(event: &Value, pid: u64) -> bool {
    event["owner_pid"] == pid
        && event["hallucination"] != true
        && event["unit"].as_str().is_some_and(is_worker)
        && event["ready"] == true
        && !matches!(event["kind"].as_str(), Some("death" | "retire"))
}

pub(super) fn workers(facts: &Value, pid: u64, hz: f64) -> Value {
    let mut live = HashSet::<u64>::new();
    let mut marks = [180, 300, 360, 480, 540, 720, 900, 1200]
        .into_iter()
        .peekable();
    let mut counts = BTreeMap::new();
    let mut peak = 0;
    let mut start = 0;
    for event in rows(&facts["story"]["events"]) {
        let tick = event["tick"].as_f64().unwrap_or_default();
        while marks.peek().is_some_and(|s| *s as f64 * hz < tick) {
            counts.insert(clock(marks.next().unwrap() as f64), live.len());
        }
        let Some(tag) = event["tag"].as_u64() else {
            continue;
        };
        if ready_worker(event, pid) {
            live.insert(tag);
            peak = peak.max(live.len());
        } else {
            live.remove(&tag);
        }
        if tick <= 1.0 {
            start = live.len();
        }
    }
    for mark in marks {
        if mark as f64 * hz <= facts["elapsed_gameloops"].as_f64().unwrap_or_default() {
            counts.insert(clock(mark as f64), live.len());
        }
    }
    json!({"start":start,"by_time":counts,"peak":peak,"last":live.len()})
}

// Never treat the first death or an upgrade command as a completion. In
// particular, cancelled Extractors are common during Zerg openers.
pub(super) fn milestones(facts: &Value, pid: u64, hz: f64, bases: &opening::Bases) -> Value {
    let mut sites = HashMap::<u64, (&str, u64, Option<&str>)>::new();
    let mut unfinished = Vec::new();
    let site_info = |name: &str, start: u64, zone: Option<&str>| {
        let mut row = json!({"type":name,"start":clock(start as f64/hz)});
        if let Some(zone) = zone {
            row["zone"] = json!(zone);
        }
        row
    };
    let mut buildings = Vec::new();
    let mut counts = HashMap::new();
    let mut first_ready = BTreeMap::new();
    let mut researched = BTreeMap::new();
    for e in rows(&facts["story"]["events"]) {
        if e["owner_pid"] != pid || e["hallucination"] == true {
            continue;
        }
        let Some(tick) = e["tick"].as_u64().filter(|n| *n > 1) else {
            continue;
        };
        let time = || clock(tick as f64 / hz);
        if e["kind"] == "upgrade" {
            if let Some(tech) = upgrade(&e["upgrade"])
                && researched.len() < 24
            {
                researched.entry(tech).or_insert_with(time);
            }
            continue;
        }
        let Some(tag) = e["tag"].as_u64() else {
            continue;
        };
        if matches!(e["kind"].as_str(), Some("death" | "retire" | "owner")) {
            if let Some((name, start, zone)) = sites.remove(&tag)
                && e["kind"] == "death"
                && e["ready"] == false
                && start as f64 <= opening::SECONDS * hz
                && unfinished.len() < 6
            {
                // Both cancellation and destruction can produce this event.
                let mut row = site_info(name, start, zone);
                row["ended"] = json!(time());
                unfinished.push(row);
            }
            continue;
        }
        let name = kind(e);
        if matches!(
            name,
            "Other"
                | "Egg"
                | "Larva"
                | "SCV"
                | "Probe"
                | "Drone"
                | "MULE"
                | "KD8Charge"
                | "Interceptor"
                | "AdeptPhaseShift"
                | "Broodling"
                | "BroodlingEscort"
                | "CreepTumor"
                | "CreepTumorBurrowed"
                | "CreepTumorQueen"
                | "SupplyDepotLowered"
                | "DisruptorPhased"
                | "Overlord"
                | "Changeling"
        ) || name.ends_with("Cocoon")
        {
            continue;
        }
        if e["kind"] == "spawn" && e["category"] == "building" && e["ready"] == false {
            let zone = if tick as f64 <= opening::SECONDS * hz {
                bases.zone(e, pid)
            } else {
                None
            };
            sites.insert(tag, (name, tick, zone));
            continue;
        }
        if e["ready"] != true {
            continue;
        }
        if e["kind"] == "ready"
            && let Some((site, start, zone)) = sites.remove(&tag)
            && site == name
            && buildings.len() < 24
        {
            let count = counts.entry(name).or_insert(0_u8);
            let max = match name {
                "Hatchery" | "Nexus" | "CommandCenter" => 4,
                "Barracks" | "Gateway" | "Bunker" | "ShieldBattery" | "PhotonCannon"
                | "SpineCrawler" | "SporeCrawler" | "Pylon"
                    if start as f64 <= opening::SECONDS * hz =>
                {
                    4
                }
                "Gateway" | "Barracks" | "Factory" | "Starport" => 2,
                _ => 1,
            };
            if *count < max {
                let mut row = site_info(name, start, zone);
                row["ready"] = json!(time());
                buildings.push(row);
                *count += 1;
            }
        } else if (e["category"] == "army"
            || matches!(
                name,
                "Queen"
                    | "Overseer"
                    | "Observer"
                    | "Lair"
                    | "Hive"
                    | "GreaterSpire"
                    | "OrbitalCommand"
                    | "PlanetaryFortress"
                    | "WarpGate"
            ))
            && first_ready.len() < 24
        {
            first_ready.entry(name).or_insert_with(time);
        }
    }
    // The tracker emits completion events in finish order. A quick gas can
    // finish before the expansion it followed. Preserve actual build order.
    buildings.sort_by_key(|row| seconds(&row["start"]));
    unfinished.sort_by_key(|row| seconds(&row["start"]));
    let mut milestones = json!({"completed_construction":buildings, "first_ready_or_mode":first_ready, "upgrade_completions":researched});
    if !unfinished.is_empty() {
        milestones["ended_unfinished"] = json!(unfinished);
    }
    milestones
}

// Sample the living roster immediately BEFORE each selected fight. It is
// global context, not evidence that these forces were at the fight location.
pub(super) struct Snapshot {
    pub workers: usize,
    pub army: Option<Value>,
}

pub(super) fn forces<'a>(
    facts: &'a Value,
    pid: u64,
    team: u64,
    battles: &[&Value],
    important: &HashSet<u64>,
) -> BTreeMap<u64, Snapshot> {
    let mut workers = HashSet::new();
    let mut events = rows(&facts["story"]["events"]).iter().peekable();
    let mut live: HashMap<u64, &'a Value> = HashMap::new();
    let mut snapshots = BTreeMap::new();
    for battle in battles {
        let Some(tick) = battle["start"].as_u64() else {
            continue;
        };
        let major = battle["id"]
            .as_u64()
            .is_some_and(|id| important.contains(&id));
        while let Some(e) = events.next_if(|e| e["tick"].as_u64().unwrap_or(0) < tick) {
            let Some(tag) = e["tag"].as_u64() else {
                continue;
            };
            if ready_worker(e, pid) {
                workers.insert(tag);
            } else {
                workers.remove(&tag);
            }
            if e["team"].is_u64() && field_unit(e).is_some() {
                live.insert(tag, e);
            } else {
                live.remove(&tag);
            }
        }
        let snapshot = snapshots.entry(tick).or_insert(Snapshot {
            workers: workers.len(),
            army: None,
        });
        if !major {
            continue;
        }
        let mut sides = BTreeMap::<_, BTreeMap<_, usize>>::new();
        for e in live.values() {
            *sides
                .entry(side(e, pid, team))
                .or_default()
                .entry(kind(e))
                .or_default() += 1;
        }
        snapshot.army = Some(json!(sides));
    }
    snapshots
}
