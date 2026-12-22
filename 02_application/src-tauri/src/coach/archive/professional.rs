//! External checks against the public Spawning Tool build logs linked in
//! docs/compose/ANALYSIS.md. Replay files stay outside the source tree.
use super::{MODELS, PathBuf, ReplayRunner, Value, analysis, postmatch, prepare, rows};
use crate::coach::evidence::seconds;

// Compare the first retained start of each kind, then its next occurrence.
// Both sources round the game clock to whole seconds. A site must be a
// completed construction. Missing, swapped or extra opening sites fail.
fn check(timing: &Value, expected: &[(&str, u64)], errors: &mut Vec<u64>) {
    let mut starts = rows(&timing["completed_construction"])
        .iter()
        .filter(|row| expected.iter().any(|(kind, _)| row["type"] == *kind));
    for &(kind, at) in expected {
        let start = starts.next().expect("missing published construction");
        assert_eq!(start["type"], kind);
        let error = seconds(&start["start"]).unwrap().abs_diff(at);
        assert!(error <= 1, "{kind} differs by {error}s");
        errors.push(error);
    }
}

#[tokio::test]
#[ignore = "Set SC2_COACH_TEST_PRO_REPLAYS to the four public replays named by Spawning Tool ID"]
async fn published_openings() {
    let dir = PathBuf::from(std::env::var_os("SC2_COACH_TEST_PRO_REPLAYS").unwrap());
    assert!(dir.is_absolute() && dir.is_dir());
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../resources/compose-runtime");
    let parser = ReplayRunner::new(root.join("node.exe"), root.join("worker.mjs"));
    let mut errors = Vec::new();
    for id in [91331, 90710, 90727, 90725] {
        let path = dir.join(format!("{id}.SC2Replay"));
        let key = postmatch::fingerprint(&path).unwrap();
        let raw = parser.postmatch(&path).await.unwrap();
        let facts = analysis::project(postmatch::sanitize(&raw, &key).unwrap());
        // PID 1 identifies the first competitor in each of these four files.
        let packet = prepare(&facts, 1, "en", &MODELS[0]).unwrap().request;
        let input: Value = serde_json::from_str(packet["input"].as_str().unwrap()).unwrap();
        let own = &input["your_timing"];
        assert_eq!(
            input["your_workers"]["start"],
            if id == 91331 { 12 } else { 8 }
        );
        match id {
            91331 => {
                check(
                    own,
                    &[
                        ("Pylon", 16),
                        ("Gateway", 35),
                        ("Assimilator", 45),
                        ("Nexus", 82),
                        ("CyberneticsCore", 91),
                        ("Pylon", 110),
                        ("TwilightCouncil", 160),
                    ],
                    &mut errors,
                );
                // The public page lists Phoenix. All three are hallucinations.
                let spawns = rows(&facts["story"]["events"])
                    .iter()
                    .filter(|e| e["kind"] == "spawn" && e["unit"] == "Phoenix")
                    .collect::<Vec<_>>();
                assert_eq!(spawns.len(), 3);
                assert!(spawns.iter().all(|e| e["hallucination"] == true));
                assert!(!own.to_string().contains("Phoenix"));
                assert!(own["upgrade_completions"]["BlinkTech"].is_string());
            }
            90710 => {
                check(
                    own,
                    &[
                        ("SupplyDepot", 28),
                        ("Barracks", 52),
                        ("Refinery", 64),
                        ("CommandCenter", 129),
                        ("Factory", 156),
                        ("Starport", 203),
                    ],
                    &mut errors,
                );
                let path = rows(&own["opening_evidence"]["tech_then_first_unit_or_mode"]);
                assert_eq!(path[0][2], "Hellion");
                assert_eq!(path[1][2], "Banshee");
            }
            90727 => {
                check(
                    own,
                    &[
                        ("Hatchery", 78),
                        ("Hatchery", 103),
                        ("Extractor", 113),
                        ("SpawningPool", 124),
                        ("BanelingNest", 199),
                        ("EvolutionChamber", 237),
                        ("RoachWarren", 257),
                    ],
                    &mut errors,
                );
                assert_eq!(
                    rows(&own["opening_evidence"]["distinct_site_starts"]).len(),
                    2
                );
            }
            90725 => {
                check(
                    own,
                    &[("Hatchery", 73), ("SpawningPool", 97), ("Extractor", 104)],
                    &mut errors,
                );
                check(
                    &input["opponent_timing"],
                    &[
                        ("Pylon", 23),
                        ("Gateway", 44),
                        ("Assimilator", 56),
                        ("CyberneticsCore", 91),
                        ("Gateway", 136),
                        ("Gateway", 150),
                        ("Gateway", 161),
                    ],
                    &mut errors,
                );
            }
            _ => unreachable!(),
        }
    }
    eprintln!(
        "Verified {} site starts. Exact {}. Maximum difference {} s.",
        errors.len(),
        errors.iter().filter(|&&e| e == 0).count(),
        errors.iter().max().unwrap()
    );
}
