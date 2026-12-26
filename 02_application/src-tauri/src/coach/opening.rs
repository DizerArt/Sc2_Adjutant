//! Evidence for the opening. Only relative locations and observed events
//! leave the client. A construction site cannot establish vision or intent.
use super::{evidence::kind, rows};
use serde_json::Value;

pub(super) mod incidents;

pub(super) const SECONDS: f64 = 300.;

// Reserve both the first loss and the largest early trade. Late fights
// otherwise crowd them out of the bounded list in long macro games.
pub(super) fn highlights(facts: &Value, hz: f64) -> [Option<&Value>; 2] {
    let early = rows(&facts["battles"]).iter().filter(|b| {
        b["start"].as_f64().is_some_and(|t| t <= SECONDS * hz) && !rows(&b["losses"]).is_empty()
    });
    let first = early.clone().min_by_key(|b| b["start"].as_u64());
    let largest = early.min_by_key(|b| {
        (
            std::cmp::Reverse(rows(&b["losses"]).len()),
            b["start"].as_u64(),
        )
    });
    [first, largest]
}

fn point(e: &Value) -> Option<(f64, f64)> {
    Some((e["x"].as_f64()?, e["y"].as_f64()?))
}

struct Site {
    owner: u64,
    tag: u64,
    x: f64,
    y: f64,
    start: u64,
    removed: Option<u64>,
}

#[derive(Default)]
pub(super) struct Bases(Vec<Site>);

impl Bases {
    pub fn new(facts: &Value, hz: f64) -> Self {
        let players = rows(&facts["players"]);
        if players.len() != 2
            || players[0]["team"] == players[1]["team"]
            || facts["blizzard_map"] != true
            || facts["unscaled"] == true
        {
            return Self::default();
        }
        let mut bases: Vec<Site> = Vec::new();
        let deposits = rows(&facts["story"]["deposits"]);
        for e in rows(&facts["story"]["events"]) {
            let Some(tick) = e["tick"].as_u64() else {
                continue;
            };
            if tick as f64 > SECONDS * hz {
                break;
            }
            if e["category"] != "building" || e["hallucination"] == true {
                continue;
            }
            let Some(tag) = e["tag"].as_u64() else {
                continue;
            };
            if matches!(e["kind"].as_str(), Some("death" | "retire" | "owner"))
                || matches!(kind(e), "CommandCenterFlying" | "OrbitalCommandFlying")
            {
                if let Some(base) = bases
                    .iter_mut()
                    .find(|b| b.tag == tag && b.removed.is_none())
                {
                    base.removed = Some(tick);
                }
                continue;
            }
            if e["kind"] != "spawn" || !matches!(kind(e), "Nexus" | "Hatchery" | "CommandCenter") {
                continue;
            }
            let (Some((x, y)), Some(owner)) = (point(e), e["owner_pid"].as_u64()) else {
                continue;
            };
            if !players.iter().any(|p| p["pid"] == owner) {
                continue;
            }
            // Ignore pocket CCs and macro hatches away from minerals. Use
            // sites as landmarks from construction start, never as income.
            if tick <= 1 {
                if e["ready"] != true {
                    continue;
                }
            } else if deposits
                .iter()
                .filter(|d| d["kind"] == "minerals")
                .filter_map(point)
                .filter(|(dx, dy)| (x - dx).hypot(y - dy) <= 10.)
                .take(3)
                .count()
                < 3
            {
                continue;
            }
            bases.push(Site {
                owner,
                tag,
                x,
                y,
                start: tick,
                removed: None,
            });
        }
        if players.iter().all(|p| {
            bases
                .iter()
                .filter(|b| b.start <= 1 && p["pid"] == b.owner)
                .count()
                == 1
        }) {
            Self(bases)
        } else {
            Self::default()
        }
    }

    /// First new mineral line with a construction start, even if never finished.
    pub(super) fn first_expansion(&self, pid: u64) -> Option<u64> {
        let home = self.0.iter().find(|s| s.owner == pid && s.start <= 1)?;
        self.0
            .iter()
            .find(|s| {
                s.owner == pid
                    && s.start > 1
                    && (home.x - s.x).hypot(home.y - s.y) > 12.
                    && home.removed.is_none_or(|t| t > s.start)
            })
            .map(|s| s.tag)
    }

    /// Completed additional halls at distinct mineral lines. A new hall
    /// constructed in the main cannot establish a second mining location.
    pub(super) fn confirmed_starts(&self, facts: &Value, pid: u64, hz: f64) -> Vec<u64> {
        let completed = rows(&facts["story"]["events"])
            .iter()
            .filter(|e| {
                e["owner_pid"] == pid
                    && e["kind"] == "ready"
                    && e["ready"] == true
                    && e["hallucination"] != true
                    && matches!(kind(e), "Hatchery" | "CommandCenter" | "Nexus")
            })
            .filter_map(|e| e["tag"].as_u64())
            .collect();
        self.expansion_starts(pid, &completed)
            .into_iter()
            .map(|tick| (tick as f64 / hz).round() as u64)
            .collect()
    }

    /// Start tick for each new peak number of concurrent expansion sites.
    /// A tag must belong to the site itself. Merely being close to a mineral
    /// base (as for zone classification) does not make a building an expansion.
    pub(super) fn expansion_starts(
        &self,
        pid: u64,
        completed: &std::collections::HashSet<u64>,
    ) -> Vec<u64> {
        let Some(main) = self.0.iter().find(|b| b.owner == pid && b.start <= 1) else {
            return Vec::new();
        };
        let mut active = Vec::<&Site>::new();
        let mut peaks = Vec::new();
        for site in self
            .0
            .iter()
            .filter(|b| b.owner == pid && b.start > 1 && completed.contains(&b.tag))
        {
            if main.removed.is_some_and(|t| t <= site.start) {
                break;
            }
            active.retain(|b| b.removed.is_none_or(|t| t > site.start));
            // Ignore a macro hatch or a second CC sharing one mineral line.
            if self
                .0
                .iter()
                .filter(|b| b.start <= 1)
                .chain(active.iter().copied())
                .any(|b| (site.x - b.x).hypot(site.y - b.y) < 12.)
            {
                continue;
            }
            active.push(site);
            if active.len() > peaks.len() {
                peaks.push(site.start);
            }
        }
        peaks
    }

    // Relative to the builder for buildings, to the reviewed player for
    // losses. Straight-line distance only. Never infer pathing or scouting.
    pub fn zone(&self, event: &Value, pid: u64) -> Option<&'static str> {
        let (x, y) = point(event)?;
        let tick = event["tick"].as_u64()?;
        let distance = |b: &Site| (x - b.x).hypot(y - b.y);
        let nearest = self
            .0
            .iter()
            .filter(|b| b.start <= tick && b.removed.is_none_or(|t| tick <= t))
            .min_by(|a, b| distance(a).total_cmp(&distance(b)))?;
        if distance(nearest) <= 24. {
            return Some(match (nearest.owner == pid, nearest.start <= 1) {
                (true, true) => "own_main",
                (true, false) => "own_expansion",
                (false, true) => "enemy_main",
                (false, false) => "enemy_expansion",
            });
        }
        let own = self.0.iter().find(|b| b.start <= 1 && b.owner == pid)?;
        let enemy = self.0.iter().find(|b| b.start <= 1 && b.owner != pid)?;
        (distance(own) > 30. && distance(enemy) < distance(own) * 0.9).then_some("forward")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coach::{LIMIT, MODELS, evidence::milestones, prepare};
    use serde_json::json;

    fn game() -> Value {
        json!({
            "blizzard_map":true, "elapsed_gameloops":6000, "game_seconds":600,
            "players":[{"pid":8,"team":1,"race":"Protoss"},{"pid":3,"team":0,"race":"Terran"}],
            "story":{"deposits":[{"kind":"minerals","x":86,"y":0},{"kind":"minerals","x":87,"y":1},{"kind":"minerals","x":86,"y":2}],
                "events":[
                    {"tick":0,"owner_pid":3,"tag":1,"kind":"spawn","category":"building","unit":"CommandCenter","x":0,"y":0,"ready":true},
                    {"tick":0,"owner_pid":8,"tag":2,"kind":"spawn","category":"building","unit":"Nexus","x":120,"y":0,"ready":true},
                    {"tick":490,"owner_pid":3,"tag":3,"kind":"spawn","category":"building","unit":"Barracks","x":69,"y":30,"ready":false},
                    {"tick":840,"owner_pid":8,"tag":4,"kind":"spawn","category":"building","unit":"Nexus","x":85,"y":0,"ready":false},
                    {"tick":960,"owner_pid":3,"tag":3,"kind":"ready","category":"building","unit":"Barracks","ready":true},
                    {"tick":1470,"owner_pid":3,"tag":5,"kind":"spawn","category":"building","unit":"Bunker","x":82,"y":4,"ready":false},
                    {"tick":1560,"owner_pid":3,"tag":5,"kind":"death","category":"building","unit":"Bunker","ready":false},
                    {"tick":1561,"owner_pid":8,"tag":4,"kind":"ready","category":"building","unit":"Nexus","ready":true},
                    {"tick":1580,"owner_pid":3,"tag":3,"kind":"death","category":"building","unit":"Barracks","ready":true}
                ]},
            "economy":[
                {"pid":3,"tick":2000,"workers":18,"forces_minerals":450,"forces_gas":100},
                {"pid":8,"tick":2000,"workers":32,"forces_minerals":200,"forces_gas":125},
                {"pid":3,"tick":2010,"workers":17},
                {"pid":8,"tick":2140,"workers":32},
                {"pid":3,"tick":2140,"workers":16}
            ],
            "events":[{"tick":1580,"owner_pid":3,"team":0,"unit":"SCV","x":84,"y":4},
                {"tick":2020,"owner_pid":3,"team":0,"unit":"Marine","x":83,"y":3},
                {"tick":2120,"owner_pid":8,"team":1,"unit":"Stalker","x":87,"y":3}],
            "battles":[{"id":1,"start":1580,"end":1580,"losses":[0]},
                {"id":2,"start":2020,"end":2120,"losses":[1,2]}]
        })
    }

    fn input(facts: &Value, pid: u64) -> Value {
        let request = prepare(facts, pid, "en", &MODELS[0]).unwrap().request;
        serde_json::from_str(request["input"].as_str().unwrap()).unwrap()
    }

    #[test]
    fn sites_retain_proxy_and_incomplete_pressure_without_leaking_coordinates() {
        let facts = game();
        let data = input(&facts, 3);
        assert_eq!(
            data["your_timing"]["completed_construction"],
            json!([
                {"start":"0:49","type":"Barracks","ready":"1:36","zone":"forward"}
            ])
        );
        assert_eq!(
            data["your_timing"]["ended_unfinished"],
            json!([
                {"start":"2:27","type":"Bunker","ended":"2:36","zone":"enemy_expansion"}
            ])
        );
        assert_eq!(
            data["opponent_timing"]["completed_construction"][0]["zone"],
            "own_expansion"
        );
        assert_eq!(
            data["selected_engagements"][1]["first_loss_zone"],
            "enemy_expansion"
        );
        let other = input(&facts, 8);
        assert_eq!(
            other["selected_engagements"][1]["first_loss_zone"],
            "own_expansion"
        );
        assert_eq!(data["your_timing"], other["opponent_timing"]);
        for key in ["tag", "x", "y", "pid", "owner_pid"] {
            assert!(!data.to_string().contains(&format!("\"{key}\":")));
        }
    }

    #[test]
    fn uncertain_sites_and_incomplete_observations_do_not_imply_a_proxy_or_cancellation() {
        let mut f = game();
        f["story"]["events"][0]["x"] = Value::Null;
        f["story"]["events"][6]["kind"] = json!("retire");
        let sites = milestones(&f, 3, 10., &Bases::new(&f, 10.));
        assert!(sites["completed_construction"][0].get("zone").is_none());
        assert!(sites.get("ended_unfinished").is_none());
        let mut f = game();
        f["blizzard_map"] = json!(false);
        assert!(Bases::new(&f, 10.).0.is_empty());
    }

    #[test]
    fn early_trade_is_retained_and_samples_are_paired_fresh_and_perspective_relative() {
        let mut f = game();
        for n in 3..45 {
            f["battles"].as_array_mut().unwrap().push(json!({
                "id":n,"start":3100+n*40,"end":3110+n*40,"losses":[0,1,2]
            }));
        }
        let data = input(&f, 3);
        let selected = rows(&data["selected_engagements"]);
        assert_eq!(selected.len(), LIMIT);
        assert_eq!(
            (
                selected[0]["battle"].as_u64(),
                selected[1]["battle"].as_u64()
            ),
            (Some(1), Some(2))
        );
        let trade = &data["comparison"]["opening_exchange"];
        assert_eq!(trade["battle"], 2);
        assert_eq!(
            trade["before"],
            json!({"at":"3:20","workers":[18,32],"force_value":[550,325]})
        );
        assert_eq!(trade["after"]["workers"], json!([16, 32]));
        assert_eq!(trade["after"]["force_value"], json!([null, null]));
        let other = input(&f, 8);
        assert_eq!(
            other["comparison"]["opening_exchange"]["before"]["workers"],
            json!([32, 18])
        );
        f["economy"][0]["tick"] = json!(1800);
        f["economy"][1]["tick"] = json!(1800);
        f["economy"][3]["tick"] = json!(2200);
        let missing = input(&f, 3);
        let window = &missing["comparison"]["opening_exchange"];
        assert!(window["before"].is_null() && window["after"].is_null());
    }
}
