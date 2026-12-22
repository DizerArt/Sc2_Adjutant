//! Keep suggested changes anchored to real, early decisions. Replays record
//! construction starts and ready units. Practice schedules use a separate clock.
use super::{INVALID, bounded, clock, evidence, kind, opening, rows};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};

/// Compact economy context before each selected construction start. Never
/// label the preceding sample as the exact supply at which the order was issued.
pub(super) fn enrich(timing: &mut Value, facts: &Value, pid: u64, hz: f64) {
    let stats: BTreeMap<_, _> = rows(&facts["economy"])
        .iter()
        .filter(|s| s["pid"] == pid)
        .filter_map(|s| Some((s["tick"].as_u64()?, s)))
        .collect();
    let mut starts = BTreeMap::new();
    let mut units = Vec::new();
    let mut seen = HashSet::new();
    for e in rows(&facts["story"]["events"]) {
        let Some(tick) = e["tick"].as_u64() else {
            continue;
        };
        if tick as f64 > hz * opening::SECONDS {
            break;
        }
        if tick <= 1 || e["owner_pid"] != pid || e["hallucination"] == true {
            continue;
        }
        if e["category"] == "building" && e["kind"] == "spawn" && e["ready"] == false {
            starts
                .entry((kind(e), clock(tick as f64 / hz)))
                .or_insert(tick);
        } else if units.len() < 12
            && matches!(e["kind"].as_str(), Some("spawn" | "ready" | "type"))
            && let Some(unit) = evidence::field_unit(e)
            && e["tag"].as_u64().is_some_and(|tag| seen.insert(tag))
        {
            units.push(json!([clock(tick as f64 / hz), unit]));
        }
    }
    if !units.is_empty() {
        timing["early_field_arrivals"] = json!(units);
    }
    for field in ["ended_unfinished", "completed_construction"] {
        let Some(sites) = timing[field].as_array_mut() else {
            continue;
        };
        for site in sites.iter_mut().take(14) {
            let key = (
                site["type"].as_str().unwrap_or_default(),
                site["start"].as_str().unwrap_or_default().to_owned(),
            );
            let Some(&tick) = starts.get(&key) else {
                continue;
            };
            let Some((&previous, s)) = stats.range(..tick).next_back() else {
                continue;
            };
            if (tick - previous) as f64 > 10. * hz {
                continue;
            }
            let supply = |v: &Value| v.as_u64().map(|n| n as f64 / 4096.);
            site["before"] = json!([
                clock(previous as f64 / hz),
                supply(&s["used"]),
                supply(&s["cap"]),
                s["workers"].as_u64(),
                s["minerals"].as_u64(),
                s["gas"].as_u64()
            ]);
        }
    }
}

// Only source timestamps are eligible for clickable steps. A proposed timing
// is a target for next time and should never create a fictional replay event.
pub(super) fn anchors(input: &Value) -> Vec<String> {
    let mut stamps = vec!["0:00".to_owned()];
    let mut add = |v: &Value| {
        if let Some(t) = v.as_str().filter(|s| s.len() == 4 && *s <= "6:00") {
            stamps.push(t.to_owned());
        }
    };
    for field in ["your_timing", "opponent_timing"] {
        let timing = &input[field];
        for site in rows(&timing["completed_construction"])
            .iter()
            .chain(rows(&timing["ended_unfinished"]))
        {
            for key in ["start", "ready", "ended"] {
                add(&site[key]);
            }
        }
        for key in ["first_ready_or_mode", "upgrade_completions"] {
            if let Some(entries) = timing[key].as_object() {
                entries.values().for_each(&mut add);
            }
        }
        for unit in rows(&timing["early_field_arrivals"]) {
            add(&unit[0]);
        }
    }
    for b in rows(&input["selected_engagements"]) {
        add(&b["from"]);
    }
    for s in rows(&input["comparison"]["at"]) {
        add(s);
    }
    for gap in ["worker_gap_first_8m", "army_gap_first_12m"] {
        for s in rows(&input["comparison"]["you"][gap]) {
            add(s);
        }
    }
    stamps.sort_unstable();
    stamps.dedup();
    stamps
}

// Distinct categories guarantee a usable build with both spending and tactics.
// These are practice targets, independent of the actual replay length or anchors.
const CATEGORIES: [(&str, usize, usize); 4] = [
    ("buildings", 2, 8),
    ("units", 2, 7),
    ("upgrades", 0, 4),
    ("actions", 2, 5),
];
const MAX_TARGET: u64 = 1200;

fn variants_schema() -> Value {
    let mut item = json!({
        "type":"object","additionalProperties":false,
        "required":["title","when","buildings","units","upgrades","actions"],
        "properties":{"title":{"type":"string"},"when":{"type":"string"}}
    });
    for (field, min, max) in CATEGORIES {
        item["properties"][field] = json!({
            "type":"array","minItems":min,"maxItems":max,
            "items":{"type":"object","additionalProperties":false,
                "required":["seconds","instruction"],
                "properties":{
                    "seconds":{"type":"integer","minimum":0,"maximum":MAX_TARGET},
                    "instruction":{"type":"string"}
                }
            }
        });
    }
    json!({"type":"array","minItems":1,"maxItems":2,"items":item})
}

fn parse_variants(value: &Value) -> Result<Value, String> {
    let plans = rows(value);
    if !(1..=2).contains(&plans.len()) {
        return Err(INVALID.into());
    }
    let mut result = Vec::new();
    for plan in plans {
        let mut table = json!({
            "title":bounded(&plan["title"],160)?,
            "when":bounded(&plan["when"],500)?
        });
        for (field, min, max) in CATEGORIES {
            let entries = plan[field].as_array().ok_or(INVALID)?;
            if !(min..=max).contains(&entries.len()) {
                return Err(INVALID.into());
            }
            let mut steps = Vec::with_capacity(entries.len());
            for entry in entries {
                let seconds = entry["seconds"]
                    .as_u64()
                    .filter(|s| *s <= MAX_TARGET)
                    .ok_or(INVALID)?;
                steps.push(
                    json!({"seconds":seconds,"instruction":bounded(&entry["instruction"],350)?}),
                );
            }
            steps.sort_by_key(|step| step["seconds"].as_u64());
            table[field] = json!(steps);
        }
        result.push(table);
    }
    Ok(json!(result))
}

pub(super) fn schema(times: &[String]) -> Value {
    json!({"type":"object","additionalProperties":false,
        "required":["plan","steps","checkpoint","variants"],
        "properties":{
            "plan":{"type":"string"},
            "steps":{"type":"array","minItems":1,"maxItems":4,"items":{
                "type":"object","additionalProperties":false,"required":["at","change","why"],
                "properties":{"at":{"type":"string","enum":times},"change":{"type":"string"},"why":{"type":"string"}}
            }},
            "checkpoint":{"type":"string"},
            "variants":variants_schema()
        }
    })
}

pub(super) fn parse(value: &Value, times: &[String]) -> Result<Value, String> {
    let proposed = rows(&value["steps"]);
    if !(1..=4).contains(&proposed.len()) {
        return Err(INVALID.into());
    }
    let mut steps = Vec::new();
    for item in proposed {
        let at = item["at"]
            .as_str()
            .filter(|t| times.iter().any(|a| a == t))
            .ok_or(INVALID)?;
        steps.push(json!({"at":at, "change":bounded(&item["change"],650)?, "why":bounded(&item["why"],650)?}));
    }
    steps.sort_by(|a, b| a["at"].as_str().cmp(&b["at"].as_str()));
    Ok(
        json!({"plan":bounded(&value["plan"],800)?, "steps":steps, "checkpoint":bounded(&value["checkpoint"],800)?,
            "variants":parse_variants(&value["variants"])?}),
    )
}

#[cfg(test)]
pub(super) fn sample_plan() -> Value {
    let step =
        |seconds: u64, instruction: &str| json!({"seconds":seconds,"instruction":instruction});
    json!({
        "title":"Early pressure",
        "when":"Move out only if the scout sees an expansion.",
        "buildings":[step(18,"Place a depot on the ramp"),step(46,"Start a barracks")],
        "units":[step(0,"Queue SCVs"),step(95,"Train a marine")],
        "upgrades":[],
        "actions":[step(61,"Scout the natural"),step(255,"Push the natural if the ramp is open")]
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pre_build_sample_precedes_start_and_is_fresh_and_personal() {
        let facts = json!({
            "economy":[
                {"pid":3,"tick":10,"used":59392,"cap":94208,"workers":13,"minerals":175,"gas":7},
                {"pid":4,"tick":19,"used":999,"minerals":999},
                {"pid":3,"tick":20,"workers":14,"minerals":25}
            ],
            "story":{"events":[
                {"kind":"spawn","owner_pid":3,"tick":20,"tag":1,"unit":"Barracks","category":"building","ready":false},
                {"kind":"spawn","owner_pid":3,"tick":50,"tag":2,"unit":"SiegeTank","category":"army","ready":true},
                {"kind":"type","owner_pid":3,"tick":53,"tag":2,"unit":"SiegeTankSieged","category":"army","ready":true},
                {"kind":"spawn","owner_pid":4,"tick":60,"tag":3,"unit":"Marine","category":"army","ready":true},
                {"kind":"spawn","owner_pid":3,"tick":60,"tag":4,"unit":"Phoenix","category":"army","ready":true,"hallucination":true},
                {"kind":"spawn","owner_pid":3,"tick":130,"tag":5,"unit":"Factory","category":"building","ready":false}
            ]}
        });
        let mut timing = json!({"completed_construction":[{"type":"Barracks","start":"0:02"}],
            "ended_unfinished":[{"type":"Factory","start":"0:13"}]});
        enrich(&mut timing, &facts, 3, 10.);
        assert_eq!(
            timing["completed_construction"][0]["before"],
            json!(["0:01", 14.5, 23., 13, 175, 7])
        );
        assert!(timing["ended_unfinished"][0].get("before").is_none());
        assert_eq!(
            timing["early_field_arrivals"],
            json!([["0:05", "SiegeTank"]])
        );
    }

    #[test]
    fn practice_tables_use_a_separate_clock_and_require_concrete_orders_and_actions() {
        let mut second = sample_plan();
        second["title"] = json!("Defend");
        second["actions"][0]["seconds"] = json!(410);
        second["upgrades"] = json!([{"seconds":320,"instruction":"Start Stim"}]);
        let good = parse_variants(&json!([sample_plan(), second])).unwrap();
        assert_eq!(good[1]["actions"][0]["seconds"], 255);
        assert_eq!(good[1]["actions"][1]["seconds"], 410);
        assert_eq!(good[1]["upgrades"][0]["instruction"], "Start Stim");
        assert!(parse_variants(&json!([])).is_err());
        assert!(parse_variants(&json!([sample_plan(), second, sample_plan()])).is_err());
        for (path, bad) in [
            ("/title", json!("  ")),
            ("/when", Value::Null),
            ("/buildings", json!([])),
            ("/units", json!([])),
            ("/upgrades", Value::Null),
            ("/actions", json!([])),
            ("/actions/0/seconds", json!(-1)),
            ("/actions/0/seconds", json!(1.5)),
            ("/actions/0/seconds", json!("4:30")),
            ("/actions/0/seconds", json!(MAX_TARGET + 1)),
            ("/units/0/instruction", json!("  ")),
        ] {
            let mut invalid = sample_plan();
            *invalid.pointer_mut(path).unwrap() = bad;
            assert!(parse_variants(&json!([invalid])).is_err(), "{path}");
        }
    }

    #[test]
    fn suggested_order_uses_only_real_early_anchors_and_sorts_by_time() {
        let input = json!({"your_timing":{"completed_construction":[{"start":"0:49","ready":"1:36"}],
            "early_field_arrivals":[["2:25","Marauder"]]},"opponent_timing":{"upgrade_completions":{"Blink":"6:01"}},
            "comparison":{"at":["1:36","6:00","16:00"]},"selected_engagements":[{"from":"3:22"}]});
        let times = anchors(&input);
        assert_eq!(times, ["0:00", "0:49", "1:36", "2:25", "3:22", "6:00"]);
        let edit = |at| json!({"at":at,"change":"Keep the timing","why":"To cover the push"});
        let mut plan = json!({"plan":"Double barracks", "steps":[edit("2:25"),edit("0:49")],"checkpoint":"Fall back after the battery","variants":[sample_plan()]});
        assert_eq!(parse(&plan, &times).unwrap()["steps"][0]["at"], "0:49");
        for bad in [vec![], vec![edit("0:50")], vec![edit("0:49"); 5]] {
            plan["steps"] = json!(bad);
            assert!(parse(&plan, &times).is_err());
        }
    }
}
