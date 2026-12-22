//! Opening evidence for one side of a duel. Separate the investment, the
//! observed output and the use of that output. Only the first two are known
//! from production events. Never infer intent or vision from the final army.
use crate::coach::{
    evidence::{clock, seconds},
    rows,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;

fn starts<'a>(timing: &'a Value, name: &'a str) -> impl Iterator<Item = u64> + 'a {
    rows(&timing["completed_construction"])
        .iter()
        .filter(move |s| s["type"] == name)
        .filter_map(|s| seconds(&s["start"]))
}

// These pairs describe branches worth distinguishing in the opening. The
// time on the left is completion, the right is first observed unit or mode.
// The producer building, exact order, target and location are not inferred.
const BRANCHES: &[(&str, &[&str])] = &[
    ("GhostAcademy", &["Ghost", "GhostAlternate", "GhostNova"]),
    ("Factory", &["Hellion", "Cyclone", "WidowMine", "SiegeTank"]),
    ("Armory", &["HellionTank", "Thor"]),
    (
        "Starport",
        &[
            "VikingFighter",
            "Medivac",
            "Banshee",
            "Liberator",
            "Raven",
            "Battlecruiser",
        ],
    ),
    (
        "Stargate",
        &["Oracle", "Phoenix", "VoidRay", "Tempest", "Carrier"],
    ),
    (
        "RoboticsFacility",
        &["Immortal", "Observer", "WarpPrism", "Colossus", "Disruptor"],
    ),
    ("DarkShrine", &["DarkTemplar"]),
    ("TemplarArchive", &["HighTemplar"]),
    ("RoachWarren", &["Roach"]),
    ("BanelingNest", &["Baneling"]),
    ("HydraliskDen", &["Hydralisk"]),
    ("Spire", &["Mutalisk", "Corruptor"]),
];

pub(super) fn describe(timing: &mut Value, expansions: &[u64], legacy: bool) {
    let mut cues = json!({});
    if !expansions.is_empty() {
        cues["distinct_site_starts"] = json!(
            expansions
                .iter()
                .take(3)
                .map(|&s| clock(s as f64))
                .collect::<Vec<_>>()
        );
    }
    let sites = rows(&timing["completed_construction"]);
    // Count only starts that were subsequently completed. Unclassified
    // location is its own bucket, never automatically classified as a proxy.
    let mut locations = BTreeMap::<&str, BTreeMap<&str, usize>>::new();
    for site in sites {
        let Some(unit @ ("Barracks" | "Gateway" | "PhotonCannon" | "Factory" | "Stargate")) =
            site["type"].as_str()
        else {
            continue;
        };
        if seconds(&site["start"]).is_none_or(|t| t > 150) {
            continue;
        }
        let zone = match site["zone"].as_str() {
            Some("own_main" | "own_expansion") => "home",
            Some("enemy_main" | "enemy_expansion" | "forward") => "forward",
            _ => "unknown",
        };
        *locations.entry(unit).or_default().entry(zone).or_default() += 1;
    }
    if !locations.is_empty() {
        cues["completed_sites_started_by_2m30"] = json!(locations);
    }
    let first = &timing["first_ready_or_mode"];
    let mut transitions = Vec::new();
    for &(tech, units) in BRANCHES {
        // Old trackers cannot reliably disambiguate hallucinations.
        if legacy
            && matches!(
                tech,
                "Stargate" | "RoboticsFacility" | "DarkShrine" | "TemplarArchive"
            )
        {
            continue;
        }
        let Some(ready) = sites
            .iter()
            .filter(|s| s["type"] == tech)
            .filter_map(|s| seconds(&s["ready"]))
            .min()
        else {
            continue;
        };
        if let Some((at, name)) = units
            .iter()
            .filter_map(|&unit| Some((seconds(&first[unit])?, unit)))
            .filter(|&(at, _)| at >= ready && at <= 420)
            .min()
        {
            transitions.push((
                at,
                json!([tech, clock(ready as f64), name, clock(at as f64)]),
            ));
        }
    }
    transitions.sort_by_key(|(at, _)| *at);
    if !transitions.is_empty() {
        cues["tech_then_first_unit_or_mode"] = json!(
            transitions
                .into_iter()
                .take(5)
                .map(|(_, pair)| pair)
                .collect::<Vec<_>>()
        );
    }
    if cues.as_object().is_some_and(|obj| !obj.is_empty()) {
        timing["opening_evidence"] = cues;
    }
}

// A race pairing alone is not evidence that the player attempted the
// published line. Be conservative about injecting a potentially misleading
// practice example. A missing example never limits an original suggestion.
pub(super) fn comparable(pair: &str, timing: &Value, expansions: &[u64]) -> bool {
    let Some(&natural) = expansions.first() else {
        return false;
    };
    let first = |unit: &str| starts(timing, unit).next();
    let seen = |unit: &str| seconds(&timing["first_ready_or_mode"][unit]).is_some_and(|s| s <= 420);
    let sites = &timing["opening_evidence"]["completed_sites_started_by_2m30"];
    let one_home = |unit: &str| {
        sites[unit]["home"] == 1
            && sites[unit].get("forward").is_none()
            && sites[unit].get("unknown").is_none()
    };
    match pair {
        "TvT" | "TvP" => {
            let Some(factory) = first("Factory") else {
                return false;
            };
            let Some(extra) = starts(timing, "Barracks").nth(1) else {
                return false;
            };
            one_home("Barracks")
                && first("Barracks").is_some_and(|t| t < natural)
                && natural < factory
                && factory < extra
                && first("Starport").is_some_and(|t| extra < t)
                && seen("Marine")
                && seen("SiegeTank")
        }
        "TvZ" => {
            one_home("Barracks")
                && first("Barracks").is_some_and(|t| t < natural)
                && matches!((first("Factory"),expansions.get(1)),(Some(f),Some(&third)) if natural < f && f < third && third <= 240)
                && first("GhostAcademy").is_none_or(|t| t > 300)
                && seen("Hellion")
                && seen("Banshee")
        }
        "ZvT" | "ZvP" => {
            matches!((first("Extractor"),first("SpawningPool"),expansions.get(1)),
                (Some(gas),Some(pool),Some(&third)) if natural < gas && gas < pool && pool < third && third <= 180)
        }
        "PvT" | "PvZ" => {
            one_home("Gateway")
                && sites.get("PhotonCannon").is_none()
                && first("Gateway").is_some_and(|t| t < natural)
                && starts(timing, "Gateway").nth(1).is_none_or(|t| t > natural)
                && first("CyberneticsCore").is_some_and(|t| t > natural)
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tech_is_paired_with_its_actual_output_in_order_of_appearance() {
        let mut data = json!({
            "completed_construction":[
              {"type":"Factory","start":"2:36","ready":"3:20"},
              {"type":"GhostAcademy","start":"3:09","ready":"3:37"},
              {"type":"Armory","start":"5:36","ready":"6:23"},
              {"type":"Starport","start":"7:01","ready":"7:42"}],
            "first_ready_or_mode":{"GhostAlternate":"4:06","Hellion":"4:32","HellionTank":"6:32","Battlecruiser":"10:01"}
        });
        describe(&mut data, &[80], false);
        assert_eq!(
            data["opening_evidence"]["tech_then_first_unit_or_mode"],
            json!([
                ["GhostAcademy", "3:37", "GhostAlternate", "4:06"],
                ["Factory", "3:20", "Hellion", "4:32"],
                ["Armory", "6:23", "HellionTank", "6:32"]
            ])
        );
        assert!(!comparable("TvZ", &data, &[80]));
    }

    #[test]
    fn completed_production_is_grouped_by_location_without_guessing() {
        let mut data = json!({
            "completed_construction":[
              {"type":"Barracks","start":"0:53","zone":"own_main"},
              {"type":"Barracks","start":"1:03","zone":"forward"},
              {"type":"Barracks","start":"1:30"},
              {"type":"Barracks","start":"2:35","zone":"enemy_expansion"}],
            "ended_unfinished":[{"type":"Barracks","start":"1:10","zone":"enemy_main"}]
        });
        describe(&mut data, &[], false);
        assert_eq!(
            data["opening_evidence"],
            json!({"completed_sites_started_by_2m30":
            {"Barracks":{"home":1,"forward":1,"unknown":1}}})
        );
    }

    #[test]
    fn opening_examples_require_a_matching_sequence() {
        let mut t = json!({"completed_construction":[{"type":"Barracks","start":"0:42","zone":"own_main"},{"type":"Factory","start":"2:09"}],
            "first_ready_or_mode":{"Hellion":"3:17","Banshee":"5:03"}});
        describe(&mut t, &[98, 157], false);
        assert!(comparable("TvZ", &t, &[98, 157]));
        assert!(!comparable("TvZ", &t, &[145, 157]));
        let mut ambiguous = t.clone();
        ambiguous["opening_evidence"]["completed_sites_started_by_2m30"]["Barracks"]["unknown"] =
            json!(1);
        assert!(!comparable("TvZ", &ambiguous, &[98, 157]));
        let mut ghosts = t.clone();
        ghosts["completed_construction"]
            .as_array_mut()
            .unwrap()
            .push(json!({"type":"GhostAcademy","start":"3:09"}));
        assert!(!comparable("TvZ", &ghosts, &[98, 157]));
        t["first_ready_or_mode"]["Banshee"] = json!("8:44");
        assert!(!comparable("TvZ", &t, &[98, 157]));
        let mut z = json!({"completed_construction":[{"type":"Extractor","start":"1:07"},{"type":"SpawningPool","start":"1:12"}]});
        assert!(comparable("ZvP", &z, &[44, 140]));
        z["completed_construction"][1]["start"] = json!("0:35");
        assert!(!comparable("ZvP", &z, &[44, 140]));
        let mut p = json!({"completed_construction":[{"type":"Gateway","start":"0:37","zone":"own_main"},
            {"type":"CyberneticsCore","start":"1:39"},{"type":"Stargate","start":"2:00","ready":"2:43"}],
            "first_ready_or_mode":{"Phoenix":"3:27"}});
        describe(&mut p, &[86], true);
        assert!(comparable("PvT", &p, &[86]));
        assert!(!comparable("PvZ", &p, &[106]));
        p["opening_evidence"]["completed_sites_started_by_2m30"]["Gateway"]["forward"] = json!(1);
        assert!(!comparable("PvT", &p, &[86]));
        assert!(
            p["opening_evidence"]
                .get("tech_then_first_unit_or_mode")
                .is_none()
        );
    }
}
