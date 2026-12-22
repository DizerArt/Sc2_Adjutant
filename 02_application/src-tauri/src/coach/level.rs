//! Blind, single-match performance estimates. Account ratings and player
//! identifiers are never part of the evidence or schema sent to the model.
use super::{INVALID, bounded, clock, evidence, kind, race, rows, spatial};
use serde_json::{Value, json};
use std::collections::BTreeMap;

mod execution;

// Season 69, 2026-12-18. Lower bounds from Silver through Master, by team
// size. Sources: https://burnysc2.github.io/MMR-Ranges/ and (for 1v1)
// https://sc2.fyi/ladder/ranks . Grandmaster is not a fixed MMR threshold.
const SEASON: u32 = 69;
const LEAGUES: [&str; 6] = ["bronze", "silver", "gold", "platinum", "diamond", "master"];
fn floors(region: &str, size: usize) -> Option<[u32; 5]> {
    let table = match region {
        "US" => [
            [1680, 2320, 2720, 3120, 4240],
            [1920, 2440, 2760, 3080, 3800],
            [1840, 2360, 2680, 3000, 3640],
            [1920, 2360, 2680, 3000, 3600],
        ],
        "EU" => [
            [1720, 2320, 2720, 3160, 4400],
            [1920, 2440, 2800, 3160, 3920],
            [1960, 2440, 2760, 3080, 3760],
            [2000, 2440, 2760, 3080, 3760],
        ],
        "KR" => [
            [2000, 2680, 3080, 3600, 4760],
            [2200, 2800, 3040, 3360, 4760],
            [1800, 2480, 2800, 3080, 4480],
            [1640, 2520, 3040, 4440, 6360],
        ],
        _ => return None,
    };
    table.get(size.checked_sub(1)?).copied()
}

struct Seat {
    code: String,
    pid: u64,
    limited: bool,
    supported: bool,
    execution: Value,
}

pub(super) struct Assessment {
    seats: Vec<Seat>,
    thresholds: [u32; 5],
    region: &'static str,
}

pub(super) type Plan = Result<Assessment, &'static str>;

fn metric(v: &Value) -> Option<u64> {
    v.as_u64().filter(|n| *n <= 1_000_000_000)
}

fn indicators(
    facts: &Value,
    player: &Value,
    pid: u64,
    hz: f64,
    movement: Option<&spatial::Summary>,
    reference_workers: Option<&Value>,
) -> (Value, bool) {
    let end = (facts["game_seconds"].as_f64().unwrap_or_default() * hz).round() as u64;
    let samples: BTreeMap<_, _> = rows(&facts["economy"])
        .iter()
        .filter(|s| s["pid"] == pid)
        .filter_map(|s| Some((s["tick"].as_u64().filter(|&t| t <= end)?, s)))
        .collect();
    let mut peak = None;
    let mut income = None;
    let (mut cap_hits, mut cap_samples) = (0, 0);
    for s in samples.values() {
        if let Some(workers) = metric(&s["workers"]) {
            peak = peak.max(Some(workers));
        }
        if let (Some(m), Some(g)) = (metric(&s["mineral_rate"]), metric(&s["gas_rate"])) {
            income = income.max(Some(m + g));
        }
        if let (Some(used), Some(cap)) = (metric(&s["used"]), metric(&s["cap"]))
            && (1..200 * 4096).contains(&cap)
        {
            cap_hits += usize::from(used >= cap);
            cap_samples += 1;
        }
    }
    let mut lost = 0;
    let mut killed = 0;
    for event in rows(&facts["events"])
        .iter()
        .filter(|e| evidence::is_worker(kind(e)))
    {
        lost += usize::from(event["owner_pid"] == pid);
        killed += usize::from(event["killer_pid"] == pid);
    }
    let mut info = json!({"race":race(player),"apm":player["apm"].as_u64().filter(|v|*v<=10000),
        "peak_workers":peak,"peak_income_mg_per_min":income,
        "workers_lost":lost,"workers_killed":killed,"at_cap_samples":[cap_hits,cap_samples]});
    let trade = &player["trade"];
    if let (Some(tick), Some(destroyed), Some(lost)) = (
        metric(&trade["tick"]),
        metric(&trade["destroyed"]),
        metric(&trade["lost"]),
    ) {
        info["resource_trade"] =
            json!({"through":clock(tick as f64 /hz),"destroyed":destroyed,"lost":lost});
    }
    if let Some(presence) = movement.and_then(|m| m.presence.get(&pid)) {
        info["map_presence"] = presence.clone();
    }
    let sufficient =
        execution::sufficient(&samples, hz) && info["apm"] != 0 && peak.is_some_and(|p| p >= 6);
    let phases = execution::windows(facts, &samples, pid, hz);
    if !phases.is_empty() {
        let mut detail = json!({});
        if sufficient
            && let (Some(workers), Some(faction)) = (reference_workers, race(player))
            && let Some(data) = execution::reference(faction, workers, &samples, hz, &phases)
        {
            detail["s68_comparison"] = data;
        }
        detail["phases"] = json!(phases);
        info["execution"] = detail;
    }
    (info, sufficient)
}

// Keep anonymous role numbers in the same order as comparison.opponents.
// The caller retains the join locally for the saved result.
pub(super) fn collect(
    facts: &Value,
    pid: u64,
    team: u64,
    hz: f64,
    movement: Option<&spatial::Summary>,
    input: &mut Value,
) -> Plan {
    let players = rows(&facts["players"]);
    let size = players.iter().filter(|p| p["team"] == team).count();
    let Some(opponent) = players.iter().find(|p| p["team"] != team) else {
        return Err("format");
    };
    if !(1..=4).contains(&size)
        || players.len() != 2 * size
        || players
            .iter()
            .any(|p| p["team"] != team && p["team"] != opponent["team"])
        || facts["blizzard_map"] != true
        || facts["unscaled"] == true
    {
        return Err("format");
    }
    if players.iter().any(|p| p["human"] == false) {
        return Err("computer");
    }
    if players.iter().any(|p| p["human"] != true) {
        return Err("metadata");
    }
    if players.iter().any(|p| race(p).is_none()) {
        return Err("race");
    }
    let seconds = facts["game_seconds"].as_f64().unwrap_or_default();
    if seconds < 180. {
        return Err("short");
    }
    let region = ["US", "EU", "KR"]
        .into_iter()
        .find(|r| players.iter().all(|p| p["region"] == *r))
        .ok_or("region")?;
    let thresholds = floors(region, size).ok_or("region")?;
    let mut seats = Vec::new();
    let mut evidence = serde_json::Map::new();
    let (mut allies, mut opponents) = (0, 0);
    let comparable = size == 1
        && matches!(facts["patch"].as_str(), Some("5.0.15" | "5.0.17"))
        && input["your_workers"]["start"] == 12
        && input["opponent_workers"]["start"] == 12;
    for p in players {
        let id = p["pid"].as_u64().ok_or("metadata")?;
        let code = if id == pid {
            "you".to_owned()
        } else if p["team"] == team {
            allies += 1;
            format!("ally_{allies}")
        } else {
            opponents += 1;
            format!("opponent_{opponents}")
        };
        let workers = comparable.then(|| {
            &input[if id == pid {
                "your_workers"
            } else {
                "opponent_workers"
            }]
        });
        let (mut metrics, supported) = indicators(facts, p, id, hz, movement, workers);
        let limited = size > 1
            || seconds < 480.
            || rows(&metrics["execution"]["phases"]).len() < 3
            || metrics["apm"].is_null()
            || metrics["resource_trade"].is_null()
            || metrics["map_presence"].is_null();
        metrics["estimate_allowed"] = json!(supported);
        let execution = metrics["execution"].clone();
        evidence.insert(code.clone(), metrics);
        seats.push(Seat {
            code,
            pid: id,
            limited,
            supported,
            execution,
        });
    }
    input["performance"] = json!({"format":format!("{size}v{size}"),"season":SEASON,
        "league_floors_silver_to_master":thresholds, "players":evidence});
    Ok(Assessment {
        seats,
        thresholds,
        region,
    })
}

impl Assessment {
    pub fn schema(&self) -> Value {
        let properties = self
            .seats
            .iter()
            .map(|seat| {
                (
                    seat.code.clone(),
                    json!({
                        "type":"object","additionalProperties":false,
                        "required":["estimate","confidence","evidence","uncertainty"],
                        "properties":{
                            "estimate":{"type":["integer","null"],"minimum":0,"maximum":10000},
                            "confidence":{"type":"string","enum":["low","moderate"]},
                            "evidence":{"type":"string"},"uncertainty":{"type":"string"}
                        }
                    }),
                )
            })
            .collect::<serde_json::Map<_, _>>();
        json!({"type":"object","additionalProperties":false,"required":properties.keys().collect::<Vec<_>>(),
            "properties":properties})
    }

    fn league(&self, n: u32) -> &'static str {
        LEAGUES[self.thresholds.partition_point(|&floor| n >= floor)]
    }

    pub fn parse(&self, response: &Value) -> Result<Value, String> {
        let mut players = Vec::new();
        for seat in &self.seats {
            let item = &response[&seat.code];
            let requested = item["confidence"]
                .as_str()
                .filter(|s| matches!(*s, "low" | "moderate"))
                .ok_or(INVALID)?;
            let moderate = !seat.limited && requested == "moderate";
            let mut row = json!({"pid":seat.pid,"role":seat.code,
                "evidence":bounded(&item["evidence"],850)?,"uncertainty":bounded(&item["uncertainty"],550)?});
            // These observations are attached locally, never transcribed
            // from the response. Historic reviews keep their original data.
            if seat.execution.is_object() {
                row["execution"] = seat.execution.clone();
            }
            match item.get("estimate") {
                Some(Value::Null) => (),
                Some(number) => {
                    let n = number.as_u64().filter(|n| *n <= 10000).ok_or(INVALID)? as u32;
                    // A model guess cannot override sparse or idle evidence.
                    // This is a display band, not a calibrated confidence interval.
                    if seat.supported && n > 0 {
                        let mid = (((n + 50) / 100) * 100).max(100);
                        row["estimate"] = json!(mid);
                        let radius = if moderate { 300 } else { 500 };
                        let low = mid.saturating_sub(radius);
                        let high = (mid + radius).min(10000);
                        row["band"] = json!({"low":low,"high":high,"league":self.league(mid),
                            "confidence":if moderate {"moderate"} else {"low"}});
                    }
                }
                None => return Err(INVALID.into()),
            }
            players.push(row);
        }
        Ok(
            json!({"region":self.region,"season":SEASON,"format":format!("{0}v{0}",self.seats.len()/2),"players":players}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thresholds_depend_on_region_and_team_size() {
        for region in ["US", "EU", "KR"] {
            for size in 1..=4 {
                let thresholds = floors(region, size).unwrap();
                let plan = Assessment {
                    seats: vec![],
                    thresholds,
                    region,
                };
                for (i, &at) in thresholds.iter().enumerate() {
                    assert_eq!(plan.league(at - 1), LEAGUES[i]);
                    assert_eq!(plan.league(at), LEAGUES[i + 1]);
                }
                assert_eq!(plan.league(9000), "master");
            }
        }
        assert_eq!(floors("EU", 1).unwrap()[4], 4400);
        assert_eq!(floors("EU", 2).unwrap()[4], 3920);
        assert!(floors("EU", 0).is_none());
        assert!(floors("EU", 5).is_none());
        assert!(floors("CN", 1).is_none());
    }

    #[test]
    fn a_guess_cannot_override_missing_evidence_and_confidence_is_capped() {
        let mut game = json!({
            "players":[{"pid":5,"team":1,"human":true,"race":"Terran","region":"US","apm":170},
                {"pid":3,"team":0,"human":true,"race":"Zerg","region":"US","apm":0}],
            "blizzard_map":true, "game_seconds":650,
            "economy":(0..=65).map(|t|json!({"pid":5,"tick":t*100,"workers":12+t,
                "minerals":175,"mineral_rate":1050,"used":t*4096,"cap":100*4096})).collect::<Vec<_>>()
        });
        game["players"][0]["trade"] = json!({"tick":6500,"lost":2,"destroyed":3});
        let movement = spatial::Summary {
            data: json!({}),
            presence: BTreeMap::from([(5, json!({"observed_samples":40,"forward_samples":9}))]),
        };
        let mut input = json!({});
        let plan = collect(&game, 5, 1, 10., Some(&movement), &mut input).unwrap();
        assert_eq!(
            input["performance"]["players"]["opponent_1"]["estimate_allowed"],
            false
        );
        let row = json!({"estimate":4300,"confidence":"moderate","evidence":"Macro","uncertainty":"Short game"});
        let value = plan.parse(&json!({"opponent_1":row,"you":row})).unwrap();
        assert_eq!(
            value["players"][0]["band"],
            json!({"low":4000,"high":4600,"league":"master","confidence":"moderate"})
        );
        assert!(value["players"][1].get("band").is_none());
        assert_eq!(
            value["players"][0]["execution"],
            input["performance"]["players"]["you"]["execution"]
        );
        assert_eq!(value["players"][0]["estimate"], 4300);
        game["economy"].as_array_mut().unwrap().truncate(5);
        let sparse = collect(&game, 5, 1, 10., Some(&movement), &mut input).unwrap();
        assert_eq!(
            input["performance"]["players"]["you"]["estimate_allowed"],
            false
        );
        let value = sparse.parse(&json!({"opponent_1":row,"you":row})).unwrap();
        assert!(value["players"][0].get("band").is_none());
        assert!(value["players"][0].get("estimate").is_none());
    }

    #[test]
    fn mirrors_and_allies_have_distinct_anonymous_roles() {
        let game = json!({
            "players":(1..=4).map(|id|json!({"pid":id,"team":id%2,"human":true,"race":"Terran","region":"EU","apm":id*101})).collect::<Vec<_>>(),
            "blizzard_map":true, "game_seconds":650
        });
        let mut input = json!({});
        let plan = collect(&game, 4, 0, 10., None, &mut input).unwrap();
        let data = &input["performance"]["players"];
        assert_eq!(data["you"]["apm"], 404);
        assert_eq!(data["ally_1"]["apm"], 202);
        assert_eq!(data["opponent_1"]["apm"], 101);
        assert_eq!(data["opponent_2"]["apm"], 303);
        assert!(plan.seats.iter().all(|s| s.limited));
    }
}
