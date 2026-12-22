//! Evidence for one opponent, one race and one completed replay. Only a
//! bounded projection with no names/notes, file identifiers or coordinates
//! can leave the machine, and only through the explicit AI action.
use super::{
    clock,
    evidence::{self, seconds},
    kind, opening, race, rows,
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};

const UNSUPPORTED: &str = "tags_unsupported";
const CHANGED: &str = "tags_changed";
use crate::domain::STYLE_TAGS as CATALOG;

fn identity(name: &str) -> String {
    let name = name.rsplit("<sp/>").next().unwrap_or(name);
    let mut name = name.trim();
    while name.starts_with('<') {
        let Some((_, rest)) = name.split_once('>') else {
            break;
        };
        name = rest.trim_start();
    }
    name.split('#')
        .next()
        .unwrap_or_default()
        .trim()
        .to_lowercase()
}

fn opponent_pid(
    facts: &Value,
    record: &Value,
    opponent: &Value,
    own_name: &str,
) -> Result<u64, &'static str> {
    let players = rows(&facts["players"]);
    if record["opponentId"] != opponent["id"]
        || !opponent["id"].is_string()
        || players.len() != 2
        || players[0]["team"] == players[1]["team"]
        || players[0]["pid"] == players[1]["pid"]
        || facts["unscaled"] == true
        || players
            .iter()
            .any(|p| !p["pid"].is_u64() || !p["team"].is_u64() || race(p).is_none())
    {
        return Err(UNSUPPORTED);
    }
    let names = [&opponent["nickname"], &opponent["revealedNickname"]]
        .into_iter()
        .chain(rows(&opponent["aliases"]))
        .filter_map(Value::as_str)
        .map(identity)
        .filter(|n| !n.is_empty())
        .collect::<HashSet<_>>();
    let mut found = players.iter().filter(|p| {
        p["name"]
            .as_str()
            .is_some_and(|s| names.contains(&identity(s)))
    });
    let player = found.next().ok_or(CHANGED)?;
    if found.next().is_some()
        || player["race"] != record["opponentRace"]
        || identity(own_name) == identity(player["name"].as_str().unwrap_or_default())
    {
        return Err(CHANGED);
    }
    player["pid"].as_u64().ok_or(UNSUPPORTED)
}

fn local(faction: &str, milestones: &Value, workers: &Value, expansions: &[u64]) -> Vec<Value> {
    let mut result = Vec::new();
    let mut suggest = |id: &str, second: u64| {
        result.push(json!({"id":id, "second":second}));
    };
    let buildings = rows(&milestones["completed_construction"]);
    let starts = |name: &str, latest, forward: bool| {
        let mut times: Vec<_> = buildings
            .iter()
            .filter(|b| {
                b["type"] == name
                    && (!forward
                        || matches!(
                            b["zone"].as_str(),
                            Some("enemy_main" | "enemy_expansion" | "forward")
                        ))
            })
            .filter_map(|b| seconds(&b["start"]))
            .filter(|&t| t <= latest)
            .collect();
        times.sort_unstable();
        times
    };
    let first = &milestones["first_ready_or_mode"];
    let tech = &milestones["upgrade_completions"];
    // Conservative hints for standard 1v1, not universal build benchmarks.
    let (natural, third, at_five, at_six) = match faction {
        "Terran" => {
            let rax = starts("Barracks", 150, true);
            if let Some(&second) = rax.get(1) {
                suggest("proxy2rax", second);
            } else if let Some(&first) = rax.first() {
                suggest("proxyRax", first);
            }
            (115, 245, 37, 44)
        }
        "Zerg" => {
            if let Some(&at) = starts("SpawningPool", 30, false).first() {
                suggest("earlyPool", at);
            }
            (60, 175, 40, 50)
        }
        "Protoss" => {
            if let Some(&at) = starts("Gateway", 145, true).first() {
                suggest("proxyGate", at);
            }
            if let Some(at) = buildings
                .iter()
                .filter(|b| {
                    b["type"] == "PhotonCannon"
                        && matches!(b["zone"].as_str(), Some("enemy_main" | "enemy_expansion"))
                })
                .filter_map(|b| seconds(&b["start"]))
                .filter(|&t| t <= 195)
                .min()
            {
                suggest("cannonRush", at);
            }
            (105, 230, 40, 49)
        }
        _ => return vec![],
    };
    for (stamp, latest, id) in [
        (&first["DarkTemplar"], 320, "quickDT"),
        (&first["Oracle"], 270, "earlyOracle"),
        (&first["Battlecruiser"], 380, "fastBC"),
        (&first["Mutalisk"], 390, "earlyMutas"),
        (&first["Roach"], 215, "earlyRoach"),
        (&tech["BlinkTech"], 305, "earlyBlink"),
        (&tech["BansheeCloak"], 370, "earlyCloak"),
    ] {
        if let Some(at) = seconds(stamp).filter(|t| *t <= latest) {
            suggest(id, at);
        }
    }
    if let Some(at) = buildings
        .iter()
        .filter(|b| b["type"] == "NydusNetwork")
        .filter_map(|b| seconds(&b["ready"]))
        .filter(|t| *t <= 390)
        .min()
    {
        suggest("nydus", at);
    }
    if let Some(at) = [
        "Banshee",
        "Liberator",
        "Phoenix",
        "VoidRay",
        "VikingFighter",
    ]
    .iter()
    .filter_map(|name| seconds(&first[*name]))
    .filter(|t| *t <= 285)
    .min()
    {
        suggest("earlyAir", at);
    }
    if let Some(&at) = expansions.first().filter(|&&t| t <= natural) {
        suggest("fastExpand", at);
    }
    if let Some(&at) = expansions.get(1).filter(|&&t| t <= third) {
        suggest("fastThird", at);
    }
    if (10..=13).contains(&workers["start"].as_u64().unwrap_or_default()) {
        for (at, min) in [(360, at_six), (300, at_five)] {
            if let Some(count) = workers["by_time"][clock(at as f64)]
                .as_u64()
                .filter(|n| *n >= min)
            {
                result.push(json!({"id":"workers","second":at,"count":count}));
                break;
            }
        }
    }
    result.sort_by_key(|s| s["second"].as_u64());
    result
}

// The model may suggest a plan, but cannot create or rename a manual tag.
// Only emit the known vocabulary, timings and counts, never replay-sourced text.
pub(crate) struct Evidence {
    local: Vec<Value>,
    context: Value,
    anchors: Vec<u64>,
    options: BTreeMap<String, String>,
}

impl Evidence {
    pub(crate) fn build(
        facts: &Value,
        record: &Value,
        opponent: &Value,
        own_name: &str,
    ) -> Result<Self, String> {
        let pid = opponent_pid(facts, record, opponent, own_name)?;
        let faction = record["opponentRace"].as_str().ok_or(UNSUPPORTED)?;
        let duration = facts["game_seconds"]
            .as_f64()
            .filter(|n| *n > 0.)
            .ok_or(UNSUPPORTED)?;
        let hz = facts["elapsed_gameloops"]
            .as_f64()
            .filter(|n| *n > 0.)
            .ok_or(UNSUPPORTED)?
            / duration;
        if rows(&facts["story"]["events"]).is_empty() {
            return Err(UNSUPPORTED.into());
        }
        let bases = opening::Bases::new(facts, hz);
        let workers = evidence::workers(facts, pid, hz);
        let milestones = evidence::milestones(facts, pid, hz, &bases);
        let expansions = bases.confirmed_starts(facts, pid, hz);
        let local = local(faction, &milestones, &workers, &expansions);
        let team = rows(&facts["players"])
            .iter()
            .find(|p| p["pid"] == pid)
            .and_then(|p| p["team"].as_u64())
            .ok_or(UNSUPPORTED)?;
        let mut anchors: Vec<u64> = [
            120, 180, 240, 300, 360, 480, 600, 720, 900, 1200, 1500, 1800,
        ]
        .into_iter()
        .filter(|s| (*s as f64) < duration)
        .collect();
        anchors.push(duration.floor() as u64);
        anchors.sort_unstable();
        anchors.dedup();
        let marks: Vec<Value> = anchors
            .iter()
            .map(|t| json!({"id":t,"start":(*t as f64 * hz).round() as u64}))
            .collect();
        let samples = evidence::forces(
            facts,
            pid,
            team,
            &marks.iter().collect::<Vec<_>>(),
            &anchors.iter().copied().collect(),
        );
        let losses = rows(&facts["events"]);
        let mut last_tick = 0;
        let mut damage_to_workers = 0;
        let mut samples_out = Vec::new();
        for (tick, snap) in samples {
            let mut lost = [0; 2];
            let mut workers_lost = [0; 2];
            for e in losses.iter().filter(|e| {
                e["tick"]
                    .as_u64()
                    .is_some_and(|t| t > last_tick && t <= tick)
                    && e["team"].is_u64()
                    && e["hallucination"] != true
            }) {
                let index = usize::from(e["team"] != team);
                lost[index] += 1;
                if evidence::is_worker(kind(e)) {
                    workers_lost[index] += 1;
                }
            }
            damage_to_workers += workers_lost[1];
            last_tick = tick;
            samples_out.push(json!({"second": (tick as f64/hz).round() as u64, "workers":snap.workers,
                "army":snap.army.as_ref().and_then(|a|a.get("you")), "interval_losses":lost, "interval_worker_losses":workers_lost}));
        }
        let options = CATALOG
            .as_object()
            .unwrap()
            .iter()
            .filter(|(id, entry)| {
                if entry.get("evidence").is_some() {
                    return false;
                }
                match id.as_str() {
                    "bio" | "mech" => faction == "Terran",
                    "harass" => damage_to_workers >= 3,
                    "twoBase" => !expansions.is_empty(),
                    "greedy" => local.iter().any(|v| v["id"] == "fastThird"),
                    _ => true,
                }
            })
            .map(|(id, entry)| (id.clone(), entry["en"].as_str().unwrap().to_string()))
            .collect();
        let context = json!({"race":faction,"timings":milestones,"workers":workers,"verified_expansion_starts_seconds":expansions,
            "observations":samples_out, "local_hints":local});
        Ok(Self {
            local,
            context,
            anchors,
            options,
        })
    }

    pub(crate) fn local(&self) -> Value {
        json!({"suggestions":self.local})
    }

    fn task(&self, language: &str, model: &super::Model) -> Result<Value, String> {
        let lang = super::locale(language)?;
        let prompt = format!(
            "Review a single StarCraft II 1v1 replay. Suggest zero to three distinct tags for the profiled player's strategy. Never diagnose a person's permanent habits from one match. Only use IDs from available_plans. Do not duplicate local_hints, guess intent, call a building start a completed unit, or infer attacks from army size alone. An army snapshot is global. interval_losses and interval_worker_losses are counts since the previous observation in [profiled, rival] order, not proof of who attacked. Verified expansion starts only cover the first five minutes and may be incomplete. Never infer one-base play from missing expansion data. Require corroborating timings or changes between observations. Omit unsupported, contradictory or weak tags. second must reference an observation. In the reason, cite a concrete replay fact in one short sentence, up to 160 characters, exclusively in {lang} using familiar SC2 terms. Preserve JSON keys and IDs."
        );
        let input = json!({"available_plans":self.options,"game":self.context});
        Ok(json!({
            "model":model.id, "store":false, "service_tier":"default", "reasoning":{"effort":"low"},"max_output_tokens":1250,
            "instructions":prompt,"input":input.to_string(),
            "text":{"format":{"type":"json_schema","name":"opponent_strategy","strict":true,
                "schema":{"type":"object","additionalProperties":false,"required":["suggestions"],"properties":{
                    "suggestions":{"type":"array","maxItems":3,"items":{
                        "type":"object","additionalProperties":false,"required":["id","second","reason"],
                        "properties":{"id":{"type":"string","enum":self.options.keys().collect::<Vec<_>>()},
                            "second":{"type":"integer","enum":self.anchors},"reason":{"type":"string"}}
                    }}
                }}
            }}
        }))
    }

    fn parse(&self, response: &Value, model: &super::Model) -> Result<Value, String> {
        let answer = super::response_object(response)?;
        let mut tags = Vec::new();
        let mut seen = HashSet::new();
        for item in answer["suggestions"]
            .as_array()
            .filter(|s| s.len() <= 3)
            .ok_or(super::INVALID)?
        {
            let id = item["id"]
                .as_str()
                .filter(|id| self.options.contains_key(*id))
                .ok_or(super::INVALID)?;
            let second = item["second"]
                .as_u64()
                .filter(|s| self.anchors.contains(s))
                .ok_or(super::INVALID)?;
            let reason = super::bounded(&item["reason"], 240)?;
            if seen.insert(id) {
                tags.push(json!({"id":id,"second":second,"reason":reason}));
            }
        }
        Ok(json!({"suggestions":tags, "model":model.id, "usage":model.usage(response)}))
    }

    #[cfg(feature = "desktop")]
    pub(crate) async fn request(
        &self,
        store: &crate::storage::Store,
        language: &str,
        expected_model: &str,
    ) -> Result<Value, String> {
        let current = super::preferences(store)?;
        if current["tagModel"]
            .as_str()
            .or_else(|| current["model"].as_str())
            != Some(expected_model)
        {
            return Err("coach_model".into());
        }
        let model = super::model::available(store, expected_model)?;
        let request = self.task(language, &model)?;
        let result = super::send(store, &request).await?;
        self.record(store, &result, &model)
    }

    fn record(
        &self,
        store: &crate::storage::Store,
        result: &Value,
        model: &super::Model,
    ) -> Result<Value, String> {
        // A provider can bill a response even if the suggested tags fail
        // validation. Never keep the rejected text or charge again on read.
        let tracked = store
            .log_usage(
                &uuid::Uuid::new_v4().to_string(),
                &crate::domain::now(),
                "tags",
                model.id,
                &json!(model.usage(result)),
            )
            .is_ok();
        let mut answer = self.parse(result, model)?;
        answer["tracked"] = json!(tracked);
        Ok(answer)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn sample() -> Value {
        json!({"elapsed_gameloops":4000,"game_seconds":400,"blizzard_map":true,
          "path":"private folder","map":"private map","id":"private id",
          "players":[{"name":"<Clan><sp/>Rival#21","race":"Terran","pid":3,"team":7},{"name":"Me","race":"Protoss","pid":9,"team":1}],
          "story":{"deposits":[{"x":22,"y":0,"kind":"minerals"},{"x":21,"y":0,"kind":"minerals"},{"x":23,"y":0,"kind":"minerals"}],
           "events":[
            {"tick":0,"kind":"spawn","owner_pid":3,"unit":"CommandCenter","category":"building","x":0,"y":0,"tag":1,"ready":true},
            {"tick":0,"kind":"spawn","owner_pid":9,"unit":"Nexus","category":"building","x":120,"y":0,"tag":2,"ready":true},
            {"tick":400,"kind":"spawn","owner_pid":3,"unit":"Barracks","category":"building","x":111,"y":0,"tag":3,"ready":false},
            {"tick":540,"kind":"spawn","owner_pid":3,"unit":"Barracks","category":"building","x":78,"y":12,"tag":4,"ready":false},
            {"tick":870,"kind":"ready","owner_pid":3,"unit":"Barracks","category":"building","tag":3,"ready":true},
            {"tick":1000,"kind":"ready","owner_pid":3,"unit":"Barracks","category":"building","tag":4,"ready":true},
            {"tick":1100,"kind":"spawn","owner_pid":3,"unit":"CommandCenter","category":"building","x":27,"y":0,"tag":5,"ready":false},
            {"tick":1400,"kind":"spawn","owner_pid":9,"unit":"DarkTemplar","category":"army","tag":8,"ready":true,"hallucination":true},
            {"tick":1800,"kind":"ready","owner_pid":3,"unit":"CommandCenter","category":"building","tag":5,"ready":true}
        ]}})
    }

    fn from_game(facts: &Value) -> Result<Evidence, String> {
        Evidence::build(
            facts,
            &json!({"opponentId":"private","opponentRace":"Terran"}),
            &json!({"id":"private","nickname":"old nick","aliases":["rival"],"notes":["private note"]}),
            "Me",
        )
    }

    #[test]
    fn two_forward_completed_rax_not_cancelled_home_lifted_or_uncertain_buildings() {
        let facts = sample();
        assert_eq!(
            from_game(&facts).unwrap().local()["suggestions"],
            json!([{"id":"proxy2rax","second":54},{"id":"fastExpand","second":110}])
        );
        for (index, field, value) in [
            (5, "kind", json!("death")),
            (3, "kind", json!("morph")),
            (3, "x", json!(6)),
            (3, "hallucination", json!(true)),
            (3, "owner_pid", json!(9)),
        ] {
            let mut changed = facts.clone();
            changed["story"]["events"][index][field] = value;
            let evidence = from_game(&changed).unwrap();
            assert_eq!(evidence.local[0]["id"], "proxyRax");
            assert!(!evidence.local.iter().any(|tag| tag["id"] == "proxy2rax"));
        }
        let mut missing = facts.clone();
        missing["blizzard_map"] = json!(false);
        assert!(from_game(&missing).unwrap().local.is_empty());
        let mut pocket = facts;
        pocket["story"]["events"][6]["x"] = json!(5);
        assert_eq!(from_game(&pocket).unwrap().local.len(), 1);
    }

    #[test]
    fn requires_a_separate_live_mineral_line_for_the_fast_third() {
        let mut facts = sample();
        let events = facts["story"]["events"].as_array_mut().unwrap();
        events.extend([
            json!({"tick":1920,"kind":"spawn","owner_pid":3,"tag":6,"x":47,"y":0,"category":"building","unit":"CommandCenter","ready":false}),
            json!({"tick":2650,"kind":"ready","owner_pid":3,"tag":6,"category":"building","unit":"CommandCenter","ready":true}),
        ]);
        let starts =
            |f: &Value| from_game(f).unwrap().context["verified_expansion_starts_seconds"].clone();
        assert_eq!(starts(&facts), json!([110])); // within the natural's zone but no minerals
        for x in 51..54 {
            facts["story"]["deposits"]
                .as_array_mut()
                .unwrap()
                .push(json!({"x":x,"y":0,"kind":"minerals"}));
        }
        assert_eq!(starts(&facts), json!([110, 192]));
        for tag in [1, 5] {
            let mut lost = facts.clone();
            lost["story"]["events"].as_array_mut().unwrap().insert(9,
                json!({"tick":1900,"kind":"death","owner_pid":3,"tag":tag,"category":"building","unit":"CommandCenter"}));
            assert_eq!(starts(&lost), json!([110]));
        }
        facts["story"]["events"][10]["kind"] = json!("death");
        assert_eq!(starts(&facts), json!([110]));
    }

    #[test]
    fn race_specific_worker_and_expansion_hints_are_observations() {
        let workers = json!({"start":12,"by_time":{"5:00":36,"6:00":50}});
        let hints = local("Zerg", &Value::Null, &workers, &[52, 155]);
        assert_eq!(
            json!(hints),
            json!([{"id":"fastExpand","second":52},{"id":"fastThird","second":155},
          {"id":"workers","second":360,"count":50}])
        );
        assert!(
            local(
                "Zerg",
                &Value::Null,
                &json!({"start":12,"peak":75}),
                &[95, 230]
            )
            .is_empty()
        );
        assert!(
            local(
                "Terran",
                &Value::Null,
                &json!({"start":4,"by_time":{"6:00":50}}),
                &[]
            )
            .is_empty()
        );
    }

    #[test]
    fn ambiguous_nickname_wrong_race_and_team_games_are_never_attributed() {
        for (index, key, value) in [
            (1, "name", json!("Rival")),
            (0, "race", json!("Zerg")),
            (0, "name", json!("Other")),
            (0, "team", json!(1)),
        ] {
            let mut f = sample();
            f["players"][index][key] = value;
            assert!(from_game(&f).is_err());
        }
    }

    #[test]
    fn all_connections_meter_valid_and_rejected_tag_answers_before_validation() {
        use crate::coach::{
            model,
            tests::{CONNECTIONS, answer_from},
        };
        let dir = tempfile::tempdir().unwrap();
        let db = crate::storage::Store::open(dir.path().into()).unwrap();
        let evidence = from_game(&sample()).unwrap();
        for id in CONNECTIONS {
            let model = model::available(&db, id).unwrap();
            let task = evidence.task("de", &model).unwrap();
            assert_eq!(task["model"], id);
            let answer = |second: u64| {
                answer_from(
                    model.provider,
                    json!({
                "suggestions":[{"id":"pressure","second":second,"reason":"Früher Druck"}]}),
                )
            };
            let response = evidence.record(&db, &answer(120), &model).unwrap();
            assert_eq!(response["tracked"], true);
            assert_eq!(response["usage"]["total"], 1020);
            assert_eq!(response["suggestions"][0]["id"], "pressure");
            assert!(evidence.record(&db, &answer(9999), &model).is_err());
        }
        let log = db.usage_summary("all").unwrap();
        let rows = log.as_array().unwrap();
        assert_eq!(rows.len(), CONNECTIONS.len());
        assert!(rows.iter().all(|r| r["kind"] == "tags"
            && r["requests"] == 2
            && r["input"] == 1600
            && r["output"] == 440));
        assert!(!log.to_string().contains("Druck"));
        assert_eq!(db.coach_cache_stats().unwrap()["count"], 0);
    }

    #[test]
    fn tag_request_is_bounded_language_specific_and_local_profile_is_never_sent() {
        let e = from_game(&sample()).unwrap();
        let model = &super::super::MODELS[0];
        for (language, text) in [("de", "German"), ("en", "English"), ("ru", "Russian")] {
            let task = e.task(language, model).unwrap();
            assert_eq!(task["store"], false);
            assert!(task["instructions"].as_str().unwrap().contains(text));
            let input = task["input"].as_str().unwrap();
            for private in [
                "private",
                "Rival",
                "Clan",
                "old nick",
                "\"x\"",
                "\"player\"",
                "path",
                "note",
                "mmr",
            ] {
                assert!(!input.contains(private), "{private}");
            }
            assert!(input.contains("proxy2rax") && !input.contains("quickDT"));
        }
        let response = |id: &str, second: u64| {
            json!({"status":"completed","output":[{"type":"message","content":[{
                "type":"output_text","text":json!({"suggestions":[{"id":id,"second":second,"reason":"Früher Druck"}]}).to_string()
            }]}]})
        };
        assert_eq!(
            e.parse(&response("pressure", 120), model).unwrap()["suggestions"][0]["id"],
            "pressure"
        );
        for (id, at) in [
            ("pressure", 5999),
            ("arbitrary", 120),
            ("proxyRax", 120),
            ("harass", 120),
        ] {
            assert!(e.parse(&response(id, at), model).is_err());
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "offline regression, set SC2_COACH_TEST_REPLAYS to the replay directory"]
    async fn archive_tags() {
        use crate::replay::{ReplayRunner, scan_replays};
        use std::path::PathBuf;
        let dir = PathBuf::from(std::env::var_os("SC2_COACH_TEST_REPLAYS").unwrap());
        assert!(dir.is_absolute() && dir.is_dir());
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../resources/compose-runtime");
        let parser = ReplayRunner::new(root.join("node.exe"), root.join("worker.mjs"));
        assert!(parser.available());
        let files = scan_replays(&dir).unwrap();
        let count = files.len();
        let mut todo = files.into_iter();
        let mut tasks = tokio::task::JoinSet::new();
        let (mut games, mut supported, mut max_bytes, mut with_tags) = (0, 0, 0, 0);
        let mut counts = BTreeMap::new();
        let mut skips = BTreeMap::<&str, u32>::new();
        for index in 0..count {
            while tasks.len() < 2 {
                let Some(file) = todo.next() else {
                    break;
                };
                let parser = parser.clone();
                tasks.spawn(async move {
                    let facts = parser.postmatch(&file.path).await.ok()?;
                    crate::postmatch::sanitize(&facts, &"a".repeat(64)).ok()
                });
            }
            if index % 100 == 0 {
                println!("{index}/{count} replays");
            }
            let Some(facts) = tasks.join_next().await.unwrap().unwrap() else {
                continue;
            };
            games += 1;
            let players = rows(&facts["players"]);
            if players.len() != 2 || players[0]["team"] == players[1]["team"] {
                *skips.entry("other formats").or_default() += 1;
                continue;
            }
            if facts["unscaled"] == true || players.iter().any(|p| race(p).is_none()) {
                *skips.entry("unknown scale or race").or_default() += 1;
                continue;
            }
            if rows(&facts["story"]["events"]).is_empty() {
                *skips.entry("no events").or_default() += 1;
                continue;
            }
            for player in players {
                let record = json!({"opponentId":"o","opponentRace":player["race"]});
                let opponent = json!({"id":"o","nickname":player["name"]});
                let Ok(e) = Evidence::build(&facts, &record, &opponent, "") else {
                    *skips.entry("other unmatched sides").or_default() += 1;
                    continue;
                };
                supported += 1;
                with_tags += usize::from(!e.local.is_empty());
                for tag in &e.local {
                    let id = tag["id"].as_str().unwrap();
                    assert!(CATALOG[id]["evidence"]["de"].is_string());
                    *counts.entry(id.to_owned()).or_insert(0_u32) += 1;
                }
                let task = e.task("de", &super::super::MODELS[0]).unwrap();
                max_bytes = max_bytes.max(task["input"].as_str().unwrap().len());
                assert!(max_bytes < 32768);
            }
        }
        println!(
            "replays: {count}, decoded: {games}, supported player sides: {supported}, sides with local hints: {with_tags}, max input bytes: {max_bytes}, skipped: {skips:?}, tags: {counts:?}"
        );
        assert!(supported > 0);
    }
}
