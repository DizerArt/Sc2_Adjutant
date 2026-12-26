//! Evidence that can precede both the first large fight and a finished tech
//! milestone. Keep only game-clock times, relative locations and known types.
use super::{Bases, SECONDS, kind, point, rows};
use crate::coach::evidence::{clock, is_worker};
use serde_json::{Value, json};
use std::collections::HashMap;

fn tick(e: &Value) -> u64 {
    e["tick"].as_u64().unwrap_or(u64::MAX)
}

struct Opening<'a> {
    events: &'a [Value],
    bases: &'a Bases,
    hz: f64,
    you: u64,
    enemy: u64,
}

impl Opening<'_> {
    fn side(&self, pid: u64) -> &'static str {
        if pid == self.you { "you" } else { "opponent" }
    }
    fn time(&self, e: &Value) -> String {
        clock(tick(e) as f64 / self.hz)
    }
    fn structures(&self, pid: u64) -> impl Iterator<Item = &Value> {
        self.events.iter().filter(move |e| {
            e["owner_pid"] == pid
                && e["kind"] == "spawn"
                && e["category"] == "building"
                && e["hallucination"] != true
                && tick(e) > 1
        })
    }

    fn forward_power(&self, pid: u64) -> Option<Value> {
        let early = || {
            self.structures(pid)
                .take_while(|e| tick(e) as f64 <= 155. * self.hz)
        };
        let offensive = |e: &&Value| self.bases.zone(e, pid) == Some("enemy_main");
        let pylon = early().filter(|e| kind(e) == "Pylon").find(offensive)?;
        let cannon = early()
            .filter(|e| kind(e) == "PhotonCannon")
            .find(offensive);
        let forge = early().find(|e| kind(e) == "Forge");
        // A proxy gateway and a defensive forge are not sufficient evidence
        // of a rush. A real offensive cannon still counts if it never finished.
        let plausible = forge.is_some_and(|f| tick(f) as f64 <= 100. * self.hz)
            && (tick(pylon) as f64 <= 110. * self.hz)
            && !early().any(|e| {
                matches!(kind(e), "Gateway" | "Nexus" | "CyberneticsCore") && tick(e) <= tick(pylon)
            });
        if cannon.is_none() && !plausible {
            return None;
        }
        let mut item = json!({
            "player":self.side(pid), "site":"enemy_main",
            "pattern": if cannon.is_some() {"cannon_rush_started"} else {"possible_cannon_rush_attempt"},
            "pylon_started":self.time(pylon),
            "forge_started":forge.map(|e| self.time(e)),
            "offensive_cannon_started_by_2m35":cannon.map(|e| self.time(e))
        });
        if let Some(c) = cannon {
            let ready = self.events.iter().find(|e| {
                e["tag"] == c["tag"]
                    && e["kind"] == "ready"
                    && e["owner_pid"] == pid
                    && e["ready"] == true
                    && kind(e) == "PhotonCannon"
            });
            item["cannon_ready_in_opening"] = json!(ready.map(|e| self.time(e)));
        }
        Some(item)
    }

    fn factory(&self, pid: u64) -> Option<Value> {
        let mut labs = HashMap::<u64, &'static str>::new();
        let mut attachments = Vec::new();
        let mut cyclone = None;
        for e in self
            .events
            .iter()
            .filter(|e| e["owner_pid"] == pid && e["hallucination"] != true)
        {
            let Some(tag) = e["tag"].as_u64() else {
                continue;
            };
            let name = kind(e);
            if name == "Cyclone" && e["kind"] == "spawn" && e["ready"] == true {
                cyclone = Some(self.time(e));
                break;
            }
            if e["ready"] != true
                || !matches!(e["kind"].as_str(), Some("type" | "ready" | "spawn"))
                || !matches!(
                    name,
                    "BarracksTechLab" | "StarportTechLab" | "FactoryTechLab"
                )
            {
                continue;
            }
            let previous = labs.insert(tag, name);
            if name == "FactoryTechLab" && previous != Some(name) && attachments.len() < 3 {
                let mut detail = json!({"at":self.time(e)});
                if e["kind"] == "type" {
                    detail["source"] = json!(previous.unwrap_or("existing add-on"));
                } else {
                    detail["source"] = json!("ready on Factory");
                }
                attachments.push(detail);
            }
        }
        if cyclone.is_none() && attachments.is_empty() {
            return None;
        }
        Some(json!({"player":self.side(pid), "pattern":"factory_tech",
            "tech_lab_on_factory_observed":attachments,"first_cyclone_ready_in_opening":cyclone}))
    }

    fn expansion_pressure(&self, owner: u64, standard_cc: bool) -> Option<Value> {
        let attacker = if owner == self.you {
            self.enemy
        } else {
            self.you
        };
        let tag = self.bases.first_expansion(owner)?;
        let site = self.bases.0.iter().find(|s| s.tag == tag)?;
        let hall = self
            .structures(owner)
            .find(|e| e["tag"] == site.tag && tick(e) == site.start)?;
        let finish = self.events.iter().find(|e| {
            e["tag"] == site.tag
                && tick(e) >= site.start
                && matches!(
                    e["kind"].as_str(),
                    Some("ready" | "death" | "retire" | "owner")
                )
        });
        let complete = finish.filter(|e| e["kind"] == "ready" && e["ready"] == true);
        let destroyed = finish.filter(|e| e["kind"] == "death");
        let last = finish.map_or(u64::MAX, tick);
        let nearby =
            |e: &Value| point(e).is_some_and(|(x, y)| (x - site.x).hypot(y - site.y) <= 11.);
        // Resolve killer tags at the time of each loss. Later morphs,
        // recycled unit indices and worker sacrifices must not become attacks.
        let mut live = HashMap::<u64, &'static str>::new();
        let mut first = None;
        let mut next = None;
        let mut defenders_lost = 0;
        let mut attackers_lost = 0;
        for e in self.events {
            let Some(tag) = e["tag"].as_u64() else {
                continue;
            };
            if matches!(e["kind"].as_str(), Some("retire" | "death" | "owner")) {
                live.remove(&tag);
            }
            if e["hallucination"] == true {
                continue;
            }
            if e["owner_pid"] == attacker
                && e["ready"] == true
                && matches!(
                    e["kind"].as_str(),
                    Some("spawn" | "type" | "ready" | "owner")
                )
            {
                live.insert(tag, kind(e));
            }
            if tick(e) < site.start || e["kind"] != "death" || !nearby(e) {
                continue;
            }
            if tick(e) <= last && e["owner_pid"] == attacker && e["killer_pid"] == owner {
                attackers_lost += 1;
            }
            if e["owner_pid"] != owner || e["killer_pid"] != attacker {
                continue;
            }
            let killer = e["killer_tag"]
                .as_u64()
                .and_then(|tag| live.get(&tag))
                .copied()
                .unwrap_or("Other");
            if tick(e) <= last && is_worker(kind(e)) {
                defenders_lost += 1;
                first.get_or_insert((killer, e));
            }
            if let Some((unit, loss)) = first
                && tick(e) > tick(loss)
                && tick(e) - tick(loss) <= (90. * self.hz) as u64
                && killer != "Other"
                && unit != killer
                && !is_worker(killer)
            {
                next.get_or_insert((killer, e));
            }
        }
        let (killer, loss) = first?;
        let mut item = json!({"player":self.side(owner),"pattern":"pressure_on_first_expansion",
            "hall":kind(hall),"started":self.time(hall),
            "first_worker_loss_near_site":{"at":self.time(loss),"unit":kind(loss),"killer":killer},
            "workers_lost_near_site_during_construction":defenders_lost,
            "attackers_lost_near_site_during_construction":attackers_lost,
            "same_hall_completed":complete.map(|e|self.time(e)),
            "unfinished_hall_lost":destroyed.map(|e|self.time(e))});
        if let Some(end) = complete {
            let span = (tick(end) - site.start) as f64 / self.hz;
            item["elapsed_s"] = json!(span.round() as u64);
            // 71.4s at Faster in a standard 12-worker LotV game. The gap
            // measures interruption time, not proof of who caused it.
            if standard_cc && kind(hall) == "CommandCenter" && span >= 74.4 {
                item["approx_extra_build_s"] = json!((span - 71.4).round() as u64);
            }
        }
        if let Some((unit, follow)) = next {
            item["different_attacker_near_site"] = json!({"at":self.time(follow),
                "unit":unit,"victim":kind(follow)});
        }
        Some(item)
    }
}

pub(in crate::coach) fn identify(
    facts: &Value,
    bases: &Bases,
    hz: f64,
    you: u64,
    enemy: u64,
    standard_cc: bool,
) -> Vec<Value> {
    let events = rows(&facts["story"]["events"]);
    let n = events
        .iter()
        .take_while(|e| tick(e) as f64 <= SECONDS * hz)
        .count();
    let review = Opening {
        events: &events[..n],
        bases,
        hz,
        you,
        enemy,
    };
    let mut cases = Vec::new();
    for pid in [you, enemy] {
        cases.extend(review.forward_power(pid));
        cases.extend(review.expansion_pressure(pid, standard_cc));
        cases.extend(review.factory(pid));
    }
    cases
}

#[cfg(test)]
mod tests {
    use super::*;
    fn duel(mut events: Vec<Value>) -> Value {
        let mut start = vec![
            json!({"tick":0,"owner_pid":1,"kind":"spawn","tag":1,"category":"building","unit":"Nexus","x":20,"y":20,"ready":true}),
            json!({"tick":0,"owner_pid":2,"kind":"spawn","tag":2,"category":"building","unit":"CommandCenter","x":120,"y":120,"ready":true}),
        ];
        start.append(&mut events);
        json!({"players":[{"pid":1,"team":1},{"pid":2,"team":2}],"blizzard_map":true,
            "story":{"deposits":[{"kind":"minerals","x":90,"y":90},{"kind":"minerals","x":89,"y":90},{"kind":"minerals","x":91,"y":90}],
            "events":start}})
    }
    fn cases(facts: &Value) -> Vec<Value> {
        identify(facts, &Bases::new(facts, 1.), 1., 1, 2, true)
    }
    fn site(name: &str, tag: u64, x: u64, time: u64) -> Value {
        json!({"tick":time,"owner_pid":1,"kind":"spawn","tag":tag,"category":"building","unit":name,"x":x,"y":x,"ready":false})
    }
    #[test]
    fn distinguishes_attempt_from_offensive_cannon_and_home_forge() {
        let forge = site("Forge", 3, 24, 39);
        let proxy = site("Pylon", 4, 115, 56);
        assert!(cases(&duel(vec![forge.clone(), site("Pylon", 4, 25, 56)])).is_empty());
        assert!(cases(&duel(vec![proxy.clone()])).is_empty());
        assert!(
            cases(&duel(vec![
                site("Gateway", 9, 25, 29),
                forge.clone(),
                proxy.clone()
            ]))
            .is_empty()
        );
        let start = vec![forge, proxy];
        let attempt = cases(&duel(start.clone()));
        assert_eq!(attempt[0]["pattern"], "possible_cannon_rush_attempt");
        assert!(attempt[0]["offensive_cannon_started_by_2m35"].is_null());
        let mut started = start;
        started.push(site("PhotonCannon", 5, 117, 75));
        let confirmed = cases(&duel(started));
        assert_eq!(confirmed[0]["pattern"], "cannon_rush_started");
        assert_eq!(confirmed[0]["offensive_cannon_started_by_2m35"], "1:15");
        assert!(confirmed[0]["cannon_ready_in_opening"].is_null());
    }
    #[test]
    fn expansion_pressure_requires_a_real_nearby_enemy_kill_and_same_site() {
        let mut hall = site("CommandCenter", 9, 90, 106);
        hall["owner_pid"] = json!(2);
        let ling = json!({"tick":136,"unit":"Zergling","tag":41,"ready":true,"kind":"spawn","owner_pid":1});
        let worker = json!({"tick":157,"unit":"SCV","tag":42,"x":90,"y":91,"kind":"death","owner_pid":2,"killer_pid":1,"killer_tag":41});
        let ready = json!({"tick":190,"unit":"CommandCenter","tag":9,"kind":"ready","owner_pid":2,"ready":true});
        let facts = duel(vec![hall, ling, worker, ready]);
        let report = cases(&facts);
        assert_eq!(report[0]["player"], "opponent");
        assert_eq!(
            report[0]["first_worker_loss_near_site"]["killer"],
            "Zergling"
        );
        assert_eq!(report[0]["approx_extra_build_s"], 13);
        assert!(report[0]["unfinished_hall_lost"].is_null());
        let mut copy = facts.clone();
        copy["story"]["events"][5]["tag"] = json!(11);
        assert!(cases(&copy)[0]["same_hall_completed"].is_null());
        for (attr, bad) in [
            ("killer_pid", json!(2)),
            ("x", json!(53)),
            ("hallucination", json!(true)),
            ("tick", json!(191)),
        ] {
            let mut copy = facts.clone();
            copy["story"]["events"][4][attr] = bad;
            assert!(cases(&copy).is_empty());
        }
    }
    #[test]
    fn tech_lab_swap_follows_the_addon_not_the_barracks() {
        let test = duel(vec![
            json!({"tick":109,"tag":9,"owner_pid":2,"kind":"ready","unit":"BarracksTechLab","ready":true}),
            json!({"tick":165,"tag":9,"owner_pid":2,"kind":"type","unit":"TechLab","ready":true}),
            json!({"tick":172,"tag":9,"owner_pid":2,"kind":"type","unit":"FactoryTechLab","ready":true}),
            json!({"tick":205,"tag":12,"owner_pid":2,"kind":"spawn","unit":"Cyclone","ready":true}),
        ]);
        let items = cases(&test);
        assert_eq!(items[0]["first_cyclone_ready_in_opening"], "3:25");
        assert_eq!(
            items[0]["tech_lab_on_factory_observed"][0],
            json!({"source":"BarracksTechLab","at":"2:52"})
        );
    }
}
