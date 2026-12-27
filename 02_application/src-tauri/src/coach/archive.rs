//! Optional local regression. No user profile, HTTP requests or key access.
use super::{MODELS, prepare, rows};
use crate::{
    analysis, postmatch,
    replay::{ReplayRunner, scan_replays},
};
use serde_json::Value;
use std::{collections::BTreeMap, path::PathBuf};

mod calibration;
mod incidents;
mod professional;

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
#[ignore = "Set SC2_COACH_TEST_REPLAYS to an absolute, local replay folder"]
async fn offline_replay_archive() {
    let dir = PathBuf::from(std::env::var_os("SC2_COACH_TEST_REPLAYS").unwrap());
    assert!(dir.is_absolute() && dir.is_dir());
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../resources/compose-runtime");
    let runner = ReplayRunner::new(root.join("node.exe"), root.join("worker.mjs"));
    assert!(runner.available());
    let files = scan_replays(&dir).unwrap();
    let mut pending = tokio::task::JoinSet::new();
    let count = files.len();
    let mut todo = files.into_iter();
    let mut tournament_summaries = 0;
    let (mut requests, mut skipped, mut max_input, mut matched, mut openings) = (0, 0, 0, 0, 0);
    let mut versions = BTreeMap::new();
    let mut unavailable = BTreeMap::new();
    let (mut trades, mut covered) = (0, 0);
    let (mut eligible, mut rated, mut recorded, mut with_apm) = (0, 0, 0, 0);
    let (mut copies, mut matches_with_copies, mut deficits) = (0, 0, 0);
    let (mut resource_samples, mut missing_samples) = (0, 0);
    let (mut exchanges, mut paired, mut unfinished, mut forward) = (0, 0, 0, 0);
    let (mut phases, mut comparisons, mut branches) = (0, 0, 0);
    for index in 0..count {
        while pending.len() < 3 {
            let Some(file) = todo.next() else { break };
            let parser = runner.clone();
            pending.spawn(async move {
                let key = postmatch::fingerprint(&file.path).map_err(|_| "fingerprint")?;
                let facts = parser
                    .postmatch(&file.path)
                    .await
                    .map_err(|e| postmatch::failure_message(&e, "en").0)?;
                postmatch::sanitize(&facts, &key)
                    .map(analysis::project)
                    .map_err(|_| "projection")
            });
        }
        let facts = match pending.join_next().await.unwrap().unwrap() {
            Ok(facts) => facts,
            Err("empty_match") => {
                skipped += 1;
                continue;
            }
            Err(message) => panic!("replay parser: {message}"),
        };
        let tags: std::collections::HashSet<_> = rows(&facts["story"]["events"])
            .iter()
            .filter(|e| e["kind"] == "spawn" && e["hallucination"] == true)
            .map(|e| e["tag"].as_u64().unwrap())
            .collect();
        if !tags.is_empty() {
            copies += tags.len();
            matches_with_copies += 1;
            assert!(
                rows(&facts["events"])
                    .iter()
                    .all(|e| e["tag"].as_u64().is_none_or(|tag| !tags.contains(&tag)))
            );
            assert!(rows(&facts["story"]["events"]).iter()
                .filter(|e| e["tag"].as_u64().is_some_and(|tag| tags.contains(&tag)))
                .all(|e| e["hallucination"] == true && super::evidence::field_unit(e).is_none()));
        }
        *versions
            .entry(facts["patch"].as_str().unwrap_or("unknown").to_owned())
            .or_insert(0_u32) += 1;
        // A team can have several updates at the same tick. The last one is
        // the snapshot actually presented by the player when scrubbing.
        let mut snapshots = BTreeMap::new();
        for row in rows(&facts["resource_timeline"]) {
            let key = (row["tick"].as_u64().unwrap(), row["team"].as_u64().unwrap());
            snapshots.insert(key, row);
        }
        resource_samples += snapshots.len();
        missing_samples += snapshots
            .values()
            .filter(|row| row["minerals"].is_null() || row["gas"].is_null())
            .count();
        for player in rows(&facts["players"]) {
            let pid = player["pid"].as_u64().unwrap();
            let (locale, language) =
                [("ru", "Russian"), ("en", "English"), ("de", "German")][requests % 3];
            let review = prepare(&facts, pid, locale, &MODELS[requests % MODELS.len()]).unwrap();
            requests += 1;
            let body = review.request["input"].as_str().unwrap();
            assert!(
                !body.contains("owner_pid")
                    && !body.contains("owner_name")
                    && !body.contains(".SC2Replay")
            );
            max_input = max_input.max(body.len());
            let data: Value = serde_json::from_str(body).unwrap();
            for field in [
                "tag",
                "pid",
                "x",
                "y",
                "replay_mmr",
                "opening_mechanics",
                "region",
                "human",
            ] {
                assert!(!body.contains(&format!("\"{field}\":")));
            }
            assert_eq!(review.build_times.first().unwrap(), "0:00");
            assert!(review.build_times.windows(2).all(|p| p[0] < p[1]));
            assert!(
                review
                    .build_times
                    .iter()
                    .all(|t| t.len() == 4 && t.as_str() <= "6:00")
            );
            let schema = &review.request["text"]["format"]["schema"]["properties"];
            assert_eq!(
                schema["optimization"]["properties"]["steps"]["items"]["properties"]["at"]["enum"],
                serde_json::json!(review.build_times)
            );
            let variants = &schema["optimization"]["properties"]["variants"];
            assert_eq!(variants["minItems"], 1);
            assert_eq!(variants["maxItems"], 2);
            for field in ["units", "buildings", "actions", "upgrades"] {
                assert!(variants["items"]["properties"][field].is_object());
            }
            let prompt = review.request["instructions"].as_str().unwrap();
            assert!(prompt.contains(&format!("exclusively in {language}")));
            assert!(prompt.contains("optimization.variants"));
            if language == "English" {
                assert!(!prompt.chars().any(|c| ('а'..='я').contains(&c)));
            }
            recorded += usize::from(player["replay_mmr"].is_number());
            with_apm += usize::from(player["apm"].is_number());
            if let Some(p) = data["performance"]["players"].as_object() {
                eligible += 1;
                rated += usize::from(
                    player["opening_mechanics"]["estimate"].is_u64()
                        || p["you"]["estimate_allowed"] == true,
                );
                assert_eq!(p.len(), rows(&facts["players"]).len());
                assert!(p.len() <= 8);
                assert_eq!(p["you"]["apm"], player["apm"]);
                let execution = &p["you"]["execution"];
                let intervals = rows(&execution["phases"]);
                phases += intervals.len();
                assert!(intervals.len() <= 4);
                for interval in intervals {
                    let seconds = super::evidence::seconds;
                    assert!(seconds(&interval["from"]) < seconds(&interval["through"]));
                    assert!(interval["at_cap"][0].as_u64() <= interval["at_cap"][1].as_u64());
                }
                if let Some(reference) = execution["s68_comparison"].as_object() {
                    comparisons += 1;
                    assert_eq!(p.len(), 2);
                    assert!(matches!(data["patch"].as_str(), Some("5.0.15" | "5.0.17")));
                    assert_eq!(data["your_workers"]["start"], 12);
                    assert_eq!(data["opponent_workers"]["start"], 12);
                    assert_eq!(
                        reference["live_workers_6m"][0],
                        data["your_workers"]["by_time"]["6:00"]
                    );
                }
                let windows = rows(&data["performance"]["trade_windows"]);
                assert!(windows.len() <= 6);
                if !windows.is_empty() {
                    assert_eq!(p.len(), 2);
                    covered += 1;
                    trades += windows.len();
                    for sample in windows {
                        assert!(
                            review
                                .references
                                .contains(&sample["battle"].as_u64().unwrap())
                        );
                        assert!(
                            sample["your_loss"].as_u64().unwrap()
                                + sample["opponent_loss"].as_u64().unwrap()
                                > 0
                        );
                    }
                }
                let required = rows(&schema["player_levels"]["required"]);
                assert_eq!(required.len(), p.len());
                assert!(required.iter().all(|r| p.contains_key(r.as_str().unwrap())));
                if p.len() == 2 {
                    // Rejoin a text-only reply from both perspectives. The local
                    // prediction must survive the native projection on its own PID.
                    let answer =
                        serde_json::json!({"evidence":"Opening", "uncertainty":"One game"});
                    let mock = serde_json::json!({"you":answer,"opponent_1":answer});
                    let levels = review.levels.as_ref().unwrap().parse(&mock).unwrap();
                    assert_eq!(levels["method"], "mechanics-4m");
                    assert_eq!(rows(&levels["players"]).len(), 2);
                    for seat in rows(&levels["players"]) {
                        let source = rows(&facts["players"])
                            .iter()
                            .find(|side| side["pid"] == seat["pid"])
                            .unwrap();
                        assert_eq!(source["pid"] == pid, seat["role"] == "you");
                        assert_eq!(seat["estimate"], source["opening_mechanics"]["estimate"]);
                        assert!(
                            seat["band"].is_null()
                                || seat["band"]["league"].is_string()
                                || levels["region"] == "CN"
                        );
                    }
                }
            } else {
                assert!(data["performance"]["unavailable"].is_string());
                assert!(schema.get("player_levels").is_none());
                *unavailable
                    .entry(
                        data["performance"]["unavailable"]
                            .as_str()
                            .unwrap()
                            .to_owned(),
                    )
                    .or_insert(0_u32) += 1;
            }
            let trade = &data["comparison"]["opening_exchange"];
            if let Some(battle) = trade["battle"].as_u64() {
                exchanges += 1;
                assert_eq!(rows(&facts["players"]).len(), 2);
                assert!(review.references.contains(&battle));
                if trade["before"].is_object() && trade["after"].is_object() {
                    paired += 1;
                }
            }
            for side in ["your_timing", "opponent_timing"] {
                let ended = rows(&data[side]["ended_unfinished"]);
                assert!(ended.len() <= 6);
                assert!(
                    ended
                        .iter()
                        .all(|e| e["ended"].is_string() && e.get("ready").is_none())
                );
                unfinished += ended.len();
                let ready = rows(&data[side]["completed_construction"]);
                assert!(ready.len() <= 24);
                assert!(
                    ready
                        .windows(2)
                        .all(|p| super::evidence::seconds(&p[0]["start"])
                            <= super::evidence::seconds(&p[1]["start"]))
                );
                assert!(rows(&data[side]["early_field_arrivals"]).len() <= 12);
                for signal in rows(&data[side]["opening_evidence"]["tech_then_first_unit_or_mode"])
                {
                    branches += 1;
                    assert!(
                        ready
                            .iter()
                            .any(|e| e["type"] == signal[0] && e["ready"] == signal[1])
                    );
                    assert_eq!(
                        data[side]["first_ready_or_mode"][signal[2].as_str().unwrap()],
                        signal[3]
                    );
                    assert!(
                        super::evidence::seconds(&signal[1])
                            <= super::evidence::seconds(&signal[3])
                    );
                }
                forward += ready.iter().filter(|e| e["zone"] == "forward").count();
            }
            let properties = &review.request["text"]["format"]["schema"]["properties"];
            assert_eq!(review.lost, data["your_result"] == "loss");
            assert_eq!(properties.get("outlook").is_some(), review.lost);
            let at = &properties["advice"]["items"]["properties"]["at"]["enum"];
            assert!(!review.times.is_empty());
            assert_eq!(at, &serde_json::json!(review.times));
            if let Some(groups) = data["tournament_ranges"].as_object() {
                tournament_summaries += 1;
                assert_ne!(data["patch"], "5.0.16");
                assert_eq!(data["your_workers"]["start"], 12);
                assert_eq!(data["opponent_workers"]["start"], 12);
                for group in groups.values() {
                    assert!((1..=3).contains(&rows(group).len()));
                    for reference in rows(group) {
                        assert!(rows(&data["comparison"]["at"]).contains(&reference[0]));
                        assert!(reference[1].as_u64().unwrap() >= 20);
                        assert!(reference[2].as_u64().unwrap() >= 5);
                    }
                }
            }
            let deficit = &data["comparison"]["sustained_deficit"];
            if deficit.is_object() {
                deficits += 1;
                assert_eq!(data["player_count"], 2);
                assert!(deficit["samples"].as_u64().unwrap() >= 3);
                for name in ["from", "widest_supply_gap_at"] {
                    assert!(rows(&data["comparison"]["at"]).contains(&deficit[name]));
                    assert!(rows(at).contains(&deficit[name]));
                }
            }
            for loss in rows(&data["team_resource_losses"]) {
                let total = loss["minerals"]
                    .as_u64()
                    .zip(loss["gas"].as_u64())
                    .map(|(m, g)| m + g);
                assert_eq!(loss["total"].as_u64(), total);
            }
            assert!(review.references.len() <= 33);
            if data["matchup"].is_string() {
                matched += 1;
            }
            if review.request["instructions"]
                .as_str()
                .unwrap()
                .contains("Optional 12-worker")
            {
                assert_eq!(data["patch"], "5.0.17");
                assert_eq!(data["your_workers"]["start"], 12);
                assert_eq!(data["opponent_workers"]["start"], 12);
                openings += 1;
            }
            for b in rows(&data["selected_engagements"]) {
                let id = b["battle"].as_u64().unwrap();
                assert!(id > 0 && review.references.contains(&id));
                assert_eq!(facts["battles"][id as usize - 1]["id"], id);
                assert!(b["from"].as_str().unwrap().contains(':'));
            }
        }
        if index % 100 == 99 {
            eprintln!("Verified {} of {count} replays", index + 1);
        }
    }
    assert!(requests > 0);
    eprintln!(
        "Execution phases {phases}, S68 reference rows {comparisons}, tech/output pairs across both perspectives {branches}"
    );
    eprintln!(
        "Performance reviews {eligible}, seats with sufficient evidence {rated}, APM {with_apm}, local MMR {recorded}, unavailable {unavailable:?}, trade windows {trades} in {covered} summaries"
    );
    eprintln!(
        "Replays {count}, skipped {skipped}, patches {versions:?}, player summaries {requests}, matchup modules {matched}, patch references {openings}, tournament summaries {tournament_summaries}, max input bytes {max_input}, team loss samples {resource_samples}, incomplete {missing_samples}, hallucinations {copies} across {matches_with_copies} matches, sustained leads faced {deficits}, opening exchanges {exchanges}, before and after {paired}, unfinished sites {unfinished}, forward builds {forward}"
    );
}

/// Optional measurement of the same anonymous, structured request used by
/// the desktop. Reads one local replay. No key, database or API access.
#[tokio::test]
#[ignore = "Set SC2_COACH_TEST_SAMPLE to a replay. Optional SC2_COACH_TEST_POSITIONS is a test cache directory."]
async fn offline_review_sample() {
    let path = PathBuf::from(std::env::var_os("SC2_COACH_TEST_SAMPLE").unwrap());
    assert!(path.is_absolute() && path.is_file());
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../resources/compose-runtime");
    let parser = ReplayRunner::new(root.join("node.exe"), root.join("worker.mjs"));
    let key = postmatch::fingerprint(&path).unwrap();
    let raw = parser.postmatch(&path).await.unwrap();
    let facts = analysis::project(postmatch::sanitize(&raw, &key).unwrap());
    #[cfg(windows)]
    let cached = std::env::var_os("SC2_COACH_TEST_POSITIONS")
        .map(|folder| crate::motion::load_cached(&PathBuf::from(folder), &key).unwrap());
    #[cfg(not(windows))]
    let cached: Option<Vec<u8>> = None;
    for (n, p) in rows(&facts["players"]).iter().enumerate() {
        let pid = p["pid"].as_u64().unwrap();
        let packet =
            super::prepare_with_positions(&facts, pid, "ru", &MODELS[0], cached.as_deref())
                .unwrap()
                .request;
        let input: Value = serde_json::from_str(packet["input"].as_str().unwrap()).unwrap();
        let body = input.to_string();
        assert_eq!(
            cached.is_some() && rows(&facts["teams"]).len() == 2,
            input["position_summary"].is_object()
        );
        for key in [
            "tag",
            "pid",
            "x",
            "y",
            "name",
            "path",
            "owner_pid",
            "owner_name",
            "replay_mmr",
            "region",
            "human",
        ] {
            assert!(!body.contains(&format!("\"{key}\":")));
        }
        assert!(
            !body.contains("owner_pid")
                && !body.contains(".SC2Replay")
                && !body.contains("\"tag\"")
        );
        eprintln!(
            "Side {n}, input {} bytes, instructions {} bytes",
            body.len(),
            packet["instructions"].as_str().unwrap().len()
        );
        if let Some(dir) = std::env::var_os("SC2_COACH_TEST_OUTPUT") {
            let path = PathBuf::from(dir).join(format!("summary-{n}.json"));
            std::fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(path)
                .and_then(|mut f| std::io::Write::write_all(&mut f, packet.to_string().as_bytes()))
                .unwrap();
        }
    }
    assert_eq!(key, postmatch::fingerprint(&path).unwrap());
}
