//! Group local tracker observations in game ticks. No renderer clock or player text
//! participates in classification, and every opposing loss has exactly one owner.
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};

type Point = (f64, f64);
type Cell = (i32, i32);
const RANGE: f64 = 21.;
const CONTACT: f64 = 16.;
const GAP_SECONDS: f64 = 12.;

fn point(v: &Value) -> Option<Point> {
    Some((v["x"].as_f64()?, v["y"].as_f64()?))
}
fn cell((x, y): Point, length: f64) -> Cell {
    ((x / length).floor() as i32, (y / length).floor() as i32)
}
fn nearby((x, y): Cell) -> impl Iterator<Item = Cell> {
    (x - 1..=x + 1).flat_map(move |a| (y - 1..=y + 1).map(move |b| (a, b)))
}
fn distance(a: Point, b: Point) -> f64 {
    (a.0 - b.0).hypot(a.1 - b.1)
}
fn rows(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

#[derive(Debug)]
struct Observation {
    tick: u64,
    position: Option<Point>,
    loss: Option<usize>,
}

// Tracked damage samples do not prove an engagement. A close pair of opposing
// samples in the SAME snapshot can mark a possible contact, never a confirmed kill.
// Collapse dense cells per team before searching to avoid comparing whole armies.
fn contacts(samples: &[Value], out: &mut Vec<Observation>) {
    let mut snapshots = BTreeMap::<u64, BTreeMap<(Cell, u64), Point>>::new();
    for sample in samples {
        if sample["hallucination"] == true {
            continue;
        }
        let (Some(tick), Some(team), Some(p)) = (
            sample["tick"].as_u64(),
            sample["team"].as_u64(),
            point(sample),
        ) else {
            continue;
        };
        snapshots
            .entry(tick)
            .or_default()
            .entry((cell(p, 4.), team))
            .or_insert(p);
    }
    for (tick, positions) in snapshots {
        let mut seen: HashMap<Cell, Vec<(Point, u64)>> = HashMap::new();
        for ((_, team), pos) in positions {
            let at = cell(pos, CONTACT);
            let closest = nearby(at)
                .filter_map(|c| seen.get(&c))
                .flatten()
                .filter(|(_, other)| team != *other)
                .map(|(p, _)| (*p, distance(*p, pos)))
                .filter(|(_, d)| *d <= CONTACT)
                .min_by(|a, b| a.1.total_cmp(&b.1));
            if let Some(((x, y), _)) = closest {
                out.push(Observation {
                    tick,
                    position: Some(((x + pos.0) / 2., (y + pos.1) / 2.)),
                    loss: None,
                });
            }
            seen.entry(at).or_default().push((pos, team));
        }
    }
}

#[derive(Serialize, Debug)]
struct Battle {
    id: usize,
    start: u64,
    end: u64,
    x: Option<f64>,
    y: Option<f64>,
    losses: Vec<usize>,
    #[serde(skip)]
    samples: usize,
}

fn battles(facts: &Value) -> Vec<Battle> {
    let ticks_per_second = facts["elapsed_gameloops"].as_f64().unwrap_or(1.)
        / facts["game_seconds"].as_f64().unwrap_or(1.).max(0.1);
    let gap = (ticks_per_second * GAP_SECONDS).round() as u64;
    let mut observations: Vec<_> = rows(&facts["events"])
        .iter()
        .enumerate()
        .filter_map(|(i, event)| {
            Some(Observation {
                tick: event["tick"].as_u64()?,
                position: point(event),
                loss: Some(i),
            })
        })
        .collect();
    contacts(
        rows(&facts["story"]["movement"]["samples"]),
        &mut observations,
    );
    observations.sort_by_key(|v| v.tick);
    let mut result: Vec<Battle> = Vec::new();
    let mut areas: HashMap<Option<Cell>, Vec<usize>> = HashMap::new();
    for Observation {
        tick,
        position,
        loss,
    } in observations
    {
        let key = position.map(|p| cell(p, RANGE));
        let mut closest = None;
        let mut best = RANGE + 0.001;
        let neighbors = key
            .into_iter()
            .flat_map(nearby)
            .map(Some)
            .chain(if key.is_none() { Some(None) } else { None });
        for c in neighbors {
            if let Some(indices) = areas.get_mut(&c) {
                indices.retain(|i| tick.saturating_sub(result[*i].end) <= gap);
                for &i in indices.iter() {
                    let b = &result[i];
                    let d = match (position, b.x.zip(b.y)) {
                        (Some(p), Some(q)) => distance(p, q),
                        (None, None) => 0.,
                        _ => continue,
                    };
                    if d < best {
                        best = d;
                        closest = Some(i);
                    }
                }
            }
        }
        let index = closest.unwrap_or_else(|| {
            let i = result.len();
            result.push(Battle {
                id: i + 1,
                start: tick,
                end: tick,
                x: position.map(|p| p.0),
                y: position.map(|p| p.1),
                losses: Vec::new(),
                samples: 0,
            });
            areas.entry(key).or_default().push(i);
            i
        });
        let battle = &mut result[index];
        battle.end = tick;
        // Anchor a fight on actual losses when available. Keep a contact-only
        // location only while there is no casualty evidence.
        if (loss.is_some() || battle.losses.is_empty())
            && let (Some(p), Some(q)) = (position, battle.x.zip(battle.y))
        {
            let count = if loss.is_some() {
                battle.losses.len()
            } else {
                battle.samples
            } as f64;
            let center = (
                (q.0 * count + p.0) / (count + 1.),
                (q.1 * count + p.1) / (count + 1.),
            );
            battle.x = Some(center.0);
            battle.y = Some(center.1);
            let old = Some(cell(q, RANGE));
            let new = Some(cell(center, RANGE));
            if old != new {
                if let Some(indices) = areas.get_mut(&old) {
                    indices.retain(|i| *i != index);
                }
                areas.entry(new).or_default().push(index);
            }
        }
        if let Some(i) = loss {
            battle.losses.push(i);
        }
        battle.samples += 1;
    }
    result
}

fn compact(rows: &mut Value, fields: &[&str]) {
    if let Some(rows) = rows.as_array_mut() {
        for item in rows {
            if let Some(obj) = item.as_object_mut() {
                obj.retain(|k, _| fields.contains(&k.as_str()));
            }
        }
    }
}

/// Input has already passed postmatch::sanitize and contains no source path.
/// Remove repeated labels, legacy presentation timing and unused data before IPC.
pub fn project(mut facts: Value) -> Value {
    let fights = battles(&facts);
    compact(
        &mut facts["events"],
        &[
            "tick",
            "owner_pid",
            "team",
            "unit",
            "tag",
            "x",
            "y",
            "killer_pid",
            "icon",
        ],
    );
    compact(
        &mut facts["story"]["events"],
        &[
            "tick",
            "sequence",
            "kind",
            "owner_pid",
            "team",
            "unit",
            "tag",
            "x",
            "y",
            "category",
            "ready",
            "hallucination",
            "killer_pid",
            "killer_tag",
            "position_tick",
            "upgrade",
        ],
    );
    compact(
        &mut facts["story"]["movement"]["samples"],
        &["tick", "sequence", "tag", "x", "y", "can_connect"],
    );
    compact(
        &mut facts["resource_timeline"],
        &["tick", "team", "minerals", "gas"],
    );
    let mut result = json!({"battles":fights});
    for field in [
        "id",
        "game_seconds",
        "elapsed_gameloops",
        "map",
        "players",
        "teams",
        "events",
        "story",
        "resource_timeline",
        "economy",
        "patch",
        "base_build",
        "blizzard_map",
        "unscaled",
        "map_background",
    ] {
        result[field] = facts[field].take();
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    fn facts() -> Value {
        json!({"elapsed_gameloops":2240,"game_seconds":100,"events":[
        {"tick":120,"x":10,"y":50,"owner_name":"private"},
        {"tick":130,"x":110,"y":50},
        {"tick":190,"x":22,"y":50},
        {"tick":360,"x":31,"y":50},
        {"tick":800,"x":19,"y":50},
        {"tick":820,"x":null,"y":null}
    ],"story":{"events":[],"movement":{"samples":[]}},"resource_timeline":[]})
    }
    #[test]
    fn separate_fronts_gaps_and_isolated_losses() {
        let analysis = project(facts());
        let b = rows(&analysis["battles"]);
        assert_eq!(b.len(), 4);
        assert_eq!(b[0]["losses"], json!([0, 2, 3]));
        assert_eq!(b[0]["start"], 120);
        assert_eq!(b[0]["end"], 360);
        assert_eq!(b[1]["losses"], json!([1]));
        assert_eq!(b[2]["losses"], json!([4]));
        assert_eq!(b[3]["losses"], json!([5]));
        assert!(b[3]["x"].is_null());
        assert!(!analysis.to_string().contains("private"));
    }
    #[test]
    fn nearby_opponents_in_same_sample_are_only_possible_contacts() {
        let mut data = facts();
        data["story"]["movement"]["samples"] = json!([
            {"tick":64,"x":2,"y":51,"team":0},{"tick":64,"x":10,"y":52,"team":1},
            {"tick":420,"x":100,"y":150,"team":0},{"tick":420,"x":114,"y":150,"team":1},
            {"tick":420,"x":200,"y":102,"team":1},{"tick":420,"x":201,"y":103,"team":1},
            {"tick":520,"x":201,"y":104,"team":0}
        ]);
        let list = battles(&data);
        assert_eq!(list.len(), 5);
        assert_eq!(list[0].start, 64);
        assert_eq!(list[0].losses, vec![0, 2, 3]);
        assert_eq!(list[2].id, 3);
        assert!(list[2].losses.is_empty());
        assert_eq!(list[2].x, Some(107.));
        assert_eq!(list[2].start, 420);
    }
    #[test]
    fn game_without_opposing_losses_has_no_invented_fight() {
        let mut data = facts();
        data["events"] = json!([]);
        assert!(battles(&data).is_empty());
    }
}
