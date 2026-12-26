//! Optional three-replay regression. Paths are supplied by the tester.
//! No names, trajectories, replay data or API keys leave the machine.
use super::{MODELS, PathBuf, ReplayRunner, Value, analysis, postmatch, rows};
use crate::coach::{evidence::seconds, prepare_with_positions};

#[tokio::test]
#[ignore = "Supply local SC2_CASE_TVT, SC2_CASE_TVZ and SC2_CASE_PVT files"]
async fn reported_opening_incidents() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../resources/compose-runtime");
    let parser = ReplayRunner::new(root.join("node.exe"), root.join("worker.mjs"));
    for (key, seat, pattern) in [
        ("SC2_CASE_TVT", 1, "factory_tech"),
        ("SC2_CASE_TVZ", 2, "pressure_on_first_expansion"),
        ("SC2_CASE_PVT", 2, "possible_cannon_rush_attempt"),
    ] {
        let path = PathBuf::from(std::env::var_os(key).expect(key));
        let id = postmatch::fingerprint(&path).unwrap();
        let raw = parser.postmatch(&path).await.unwrap();
        let facts = analysis::project(postmatch::sanitize(&raw, &id).unwrap());
        assert_eq!(facts["patch"], "5.0.17");
        #[cfg(windows)]
        let positions = std::env::var_os("SC2_CASE_POSITIONS")
            .map(|dir| crate::motion::load_cached(&PathBuf::from(dir), &id).unwrap());
        #[cfg(not(windows))]
        let positions: Option<Vec<u8>> = None;
        for (pid, role) in [(seat, "you"), (3 - seat, "opponent")] {
            let packet =
                prepare_with_positions(&facts, pid, "ru", &MODELS[0], positions.as_deref())
                    .unwrap()
                    .request;
            assert!(
                packet["instructions"]
                    .as_str()
                    .unwrap()
                    .contains("Tech Lab attached")
            );
            let input: Value = serde_json::from_str(packet["input"].as_str().unwrap()).unwrap();
            let schema = &packet["text"]["format"]["schema"]["properties"];
            assert_eq!(
                schema.get("outlook").is_some(),
                input["your_result"] == "loss"
            );
            let stamps = rows(&schema["advice"]["items"]["properties"]["at"]["enum"]);
            if positions.is_none() {
                assert!(input["position_summary"].is_null());
            } else {
                for role in ["you", "opponent"] {
                    assert!(input["position_summary"]["production_windows"][role]["workers"]["seconds_with_any_active"].is_u64());
                }
            }
            let case = rows(&input["opening_incidents"])
                .iter()
                .find(|e| e["pattern"] == pattern && e["player"] == role)
                .unwrap_or_else(|| panic!("{key} missing {pattern}"));
            if pid == seat {
                println!(
                    "{key} {case} spatial={}",
                    input["position_summary"]["expansion_defense"]
                );
            }
            match key {
                "SC2_CASE_TVT" => {
                    let lab = &case["tech_lab_on_factory_observed"][0];
                    assert_eq!(lab["source"], "BarracksTechLab");
                    assert!(seconds(&lab["at"]).unwrap().abs_diff(172) <= 1);
                    assert!(
                        seconds(&case["first_cyclone_ready_in_opening"])
                            .unwrap()
                            .abs_diff(205)
                            <= 1
                    );
                }
                "SC2_CASE_TVZ" => {
                    let swings = rows(&input["comparison"]["force_swings"]);
                    assert!(swings.iter().any(|w| w["from"] == "15:21"
                        && w["through"] == "15:50"
                        && w["check_again"] == "16:33"));
                    for time in ["15:21", "15:50", "16:33"] {
                        assert!(stamps.iter().any(|t| t == time));
                    }
                    assert!(stamps.iter().any(|t| t == "2:37"));
                    assert_eq!(case["first_worker_loss_near_site"]["killer"], "Zergling");
                    assert_eq!(case["first_worker_loss_near_site"]["at"], "2:37");
                    assert_eq!(case["same_hall_completed"], "3:10");
                    assert_eq!(case["different_attacker_near_site"]["unit"], "Roach");
                    assert_eq!(case["attackers_lost_near_site_during_construction"], 6);
                    if positions.is_some() {
                        let frame = &input["position_summary"]["expansion_defense"][0];
                        assert_eq!(frame["defending"], role);
                        assert_eq!(frame["attackers_within_10"]["Zergling"], 5);
                        assert_eq!(frame["defenders_farther_than_10"]["Reaper"], 1);
                        assert_eq!(frame["first_sample"], "2:32");
                        assert!(stamps.iter().any(|t| t == "2:32"));
                        let stall = &input["position_summary"]["production_windows"][role]["cc_progress_stall"];
                        assert_eq!(stall["from"], "2:37");
                        assert_eq!(stall["through"], "2:50");
                        assert!(stamps.iter().any(|t| t == "2:50"));
                    }
                }
                _ => {
                    assert_eq!(case["forge_started"], "0:38");
                    assert_eq!(case["pylon_started"], "0:56");
                    assert!(case["offensive_cannon_started_by_2m35"].is_null());
                }
            }
        }
    }
}
