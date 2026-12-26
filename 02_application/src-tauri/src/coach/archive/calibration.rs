//! Opt-in offline audit. Join previously saved, blind predictions to the
//! file rating after inference. Never call a provider or write to the profile.
use super::{PathBuf, ReplayRunner, postmatch, rows, scan_replays};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Default)]
struct Scores {
    missing: usize,
    abstained: usize,
    in_range: usize,
    errors: Vec<i64>,
}

impl Scores {
    fn add(&mut self, actual: Option<i64>, row: &Value) {
        let Some(mmr) = actual.filter(|v| (1..=10000).contains(v)) else {
            self.missing += 1;
            return;
        };
        let Some((lo, hi)) = row["low"]
            .as_i64()
            .zip(row["high"].as_i64())
            .filter(|&(lo, hi)| 0 <= lo && lo <= hi && hi <= 10000)
        else {
            self.abstained += 1;
            return;
        };
        // Old reviews stored only the visible interval. A clipped endpoint
        // makes the original point ambiguous. Never manufacture a midpoint.
        let Some(mid) = row["estimate"]
            .as_i64()
            .or_else(|| (lo > 0 && hi < 10000).then_some((lo + hi) / 2))
            .filter(|v| (lo..=hi).contains(v))
        else {
            self.missing += 1;
            return;
        };
        self.errors.push(mid - mmr);
        self.in_range += usize::from((lo..=hi).contains(&mmr));
    }

    fn summary(&self) -> String {
        let n = self.errors.len();
        let mut result = format!(
            "scored={n} abstained={} missing={}",
            self.abstained, self.missing
        );
        if n > 0 {
            let mean = |total: i64| total as f64 / n as f64;
            result.push_str(&format!(
                " MAE={:.1} bias={:+.1} in_range={}/{n}",
                mean(self.errors.iter().map(|n| n.abs()).sum()),
                mean(self.errors.iter().sum()),
                self.in_range
            ));
        }
        result
    }
}

// Only select the few required numerical fields. Last valid review per
// model, version, locale, precision mode, replay and assessed participant.
type Predictions = BTreeMap<String, BTreeMap<(String, u64), Value>>;
fn saved(connection: &Connection) -> rusqlite::Result<Predictions> {
    let mut statement = connection.prepare(
        "SELECT r.scope, json_extract(r.body,'$.model'), json_extract(r.body,'$.positionSummary'),
          json_extract(p.value,'$.pid'),
          json_object('estimate',json_extract(p.value,'$.estimate'),
            'low',json_extract(p.value,'$.band.low'),'high',json_extract(p.value,'$.band.high'))
         FROM compose_coach_runs r, json_each(r.body,'$.review.player_levels.players') p
         WHERE json_extract(r.body,'$.review.player_levels.format')='1v1' ORDER BY r.seq",
    )?;
    let mut records = statement.query([])?;
    let mut out = Predictions::new();
    while let Some(row) = records.next()? {
        let scope: String = row.get(0)?;
        let mut fields = scope.split(':');
        let (Some(version), Some(id), Some(_), Some(locale), None) = (
            fields.next(),
            fields.next(),
            fields.next(),
            fields.next(),
            fields.next(),
        ) else {
            continue;
        };
        let model: String = row.get(1)?;
        if id.len() != 64
            || !id.bytes().all(|b| b.is_ascii_hexdigit())
            || !matches!(locale, "en" | "ru" | "de")
            || !version.starts_with('v')
            || !version[1..].chars().all(|c| c.is_ascii_digit() || c == '.')
            || crate::coach::model::find(&model).is_err()
        {
            continue;
        }
        let positions = if row.get::<_, Option<bool>>(2)?.unwrap_or(false) {
            "refined"
        } else {
            "tracker"
        };
        let pid = u64::from(row.get::<_, u32>(3)?);
        let metrics: String = row.get(4)?;
        if let Ok(value) = serde_json::from_str(&metrics) {
            out.entry(id.to_owned()).or_default().insert(
                (format!("{version} {model} {locale} {positions}"), pid),
                value,
            );
        }
    }
    Ok(out)
}

#[tokio::test]
#[ignore = "Explicit local SC2_COACH_TEST_REPLAYS and SC2_COACH_TEST_DB paths required"]
async fn offline_rating_audit() {
    let path = PathBuf::from(std::env::var_os("SC2_COACH_TEST_DB").unwrap());
    let dir = PathBuf::from(std::env::var_os("SC2_COACH_TEST_REPLAYS").unwrap());
    assert!(path.is_absolute() && path.is_file() && dir.is_absolute() && dir.is_dir());
    let mut reviews = {
        let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        db.execute_batch("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;")
            .unwrap();
        saved(&db).unwrap()
    };
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../resources/compose-runtime");
    let runner = ReplayRunner::new(root.join("node.exe"), root.join("worker.mjs"));
    assert!(runner.available());
    let mut groups = BTreeMap::<String, Scores>::new();
    let mut matched = BTreeSet::new();
    let mut excluded = 0;
    for file in scan_replays(&dir).unwrap() {
        if reviews.is_empty() {
            break;
        }
        let id = postmatch::fingerprint(&file.path).unwrap();
        if !reviews.contains_key(&id) {
            continue;
        }
        let raw = runner
            .postmatch(&file.path)
            .await
            .expect("cannot parse audit sample");
        let facts = postmatch::sanitize(&raw, &id).unwrap();
        assert_eq!(id, postmatch::fingerprint(&file.path).unwrap());
        let players = rows(&facts["players"]);
        let events = rows(&facts["story"]["events"]);
        if players.len() != 2
            || players[0]["team"] == players[1]["team"]
            || facts["patch"] == "5.0.16"
            || facts["blizzard_map"] != true
            || facts["unscaled"] == true
            || !players.iter().all(|p| {
                let worker = match p["race"].as_str() {
                    Some("Terran") => "SCV",
                    Some("Protoss") => "Probe",
                    Some("Zerg") => "Drone",
                    _ => return false,
                };
                p["human"] == true
                    && events
                        .iter()
                        .filter(|e| {
                            e["owner_pid"] == p["pid"]
                                && e["tick"] == 0
                                && e["kind"] == "spawn"
                                && e["unit"] == worker
                                && e["ready"] == true
                                && e["hallucination"] != true
                        })
                        .filter_map(|e| e["tag"].as_u64())
                        .collect::<BTreeSet<_>>()
                        .len()
                        == 12
            })
        {
            reviews.remove(&id);
            excluded += 1;
            continue;
        }
        for ((group, pid), prediction) in reviews.remove(&id).unwrap() {
            let mmr = players
                .iter()
                .find(|p| p["pid"] == pid)
                .and_then(|p| p["replay_mmr"].as_i64());
            groups.entry(group).or_default().add(mmr, &prediction);
        }
        matched.insert(id);
    }
    eprintln!(
        "Matched 12-worker duels={} excluded={excluded} unmatched={}",
        matched.len(),
        reviews.len()
    );
    for (group, scores) in groups {
        eprintln!("{group} {}", scores.summary());
    }
}

#[test]
fn latest_prediction_keeps_languages_and_position_sources_separate() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE compose_coach_runs(seq INTEGER PRIMARY KEY, scope TEXT, body TEXT);",
    )
    .unwrap();
    let replay = "a".repeat(64);
    for (locale, refined, estimate) in [
        ("ru", true, 3100),
        ("ru", false, 3200),
        ("de", true, 3400),
        ("ru", true, 3700),
    ] {
        let scope = format!("v2.5:{replay}:1:{locale}");
        let body = serde_json::json!({
            "model":"gpt-6.2-sol", "positionSummary":refined, "review":{"player_levels":{
                "format":"1v1", "players":[{"pid":1,"estimate":estimate,
                    "band":{"low":estimate-500,"high":estimate+500}}]
            }}
        });
        db.execute(
            "INSERT INTO compose_coach_runs(scope,body) VALUES(?1,?2)",
            [scope, body.to_string()],
        )
        .unwrap();
    }
    let records = saved(&db).unwrap();
    let group = &records[&replay];
    assert_eq!(group.len(), 3);
    let estimate = |key| &group[&(format!("v2.5 gpt-6.2-sol {key}"), 1)]["estimate"];
    assert_eq!(estimate("ru refined"), 3700);
    assert_eq!(estimate("ru tracker"), 3200);
    assert_eq!(estimate("de refined"), 3400);
}

#[test]
fn audit_scores_only_matched_unambiguous_estimates() {
    use serde_json::json;
    let old = json!({"low":3200,"high":3800});
    let mut s = Scores::default();
    s.add(Some(3600), &old);
    s.add(Some(200), &json!({"low":0,"high":800,"estimate":300}));
    s.add(Some(1000), &json!({"low":0,"high":800}));
    s.add(Some(4000), &json!({}));
    s.add(None, &old);
    s.add(Some(4000), &old);
    assert_eq!(
        s.summary(),
        "scored=3 abstained=1 missing=2 MAE=233.3 bias=-166.7 in_range=2/3"
    );
}
