//! Optional empirical context. Keep the two players' direct comparison
//! primary. Reference rows have no individual MMR, names or observations.
use super::rows;
use serde_json::{Value, json};
use std::sync::LazyLock;

static REFERENCE: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../skills/sc2-replay-coach/tournaments.json"
    ))
    .expect("bundled tournament summaries")
});

pub(super) const GUIDE:&str="
Optional tournament_ranges are context for typical pro execution, never a build requirement, grade or MMR conversion. Each row is [this game's observed time near 4, 6 or 8 minutes, historical sides, distinct handles, active worker range, used supply range, active force investment M+G range]. Ranges cover the middle half of player medians in public tournaments on the same patch and matchup. They mix strategies and exclude games ending before the checkpoint. Prefer the actual opponent and timing. Ignore comparisons distorted by pressure, cheese, worker losses, deliberate cuts or different tech. Only mention a range if it explains an actionable decision. No other pro thresholds.
";

pub(super) fn select(patch: &str, pair: &str, comparison: &Value) -> Option<Value> {
    if patch == "5.0.16" {
        return None;
    }
    let bytes = pair.as_bytes();
    if bytes.len() != 3 || !bytes.is_ascii() {
        return None;
    }
    let reverse = format!("{}v{}", bytes[2] as char, bytes[0] as char);
    let mut output = json!({});
    let opponent = &comparison["opponents"][0];
    for (role, mu, side) in [
        ("you", pair, &comparison["you"]),
        ("opponent", reverse.as_str(), opponent),
    ] {
        let mut subset = vec![];
        for entry in rows(&REFERENCE["groups"][format!("{patch}/{mu}")]) {
            let target = entry[0].as_u64()?;
            let Some((i, at)) =
                rows(&comparison["at"])
                    .iter()
                    .enumerate()
                    .rev()
                    .find(|(_, time)| {
                        super::super::evidence::seconds(time)
                            .is_some_and(|t| t <= target && target - t <= 12)
                    })
            else {
                continue;
            };
            if !side["workers_active"][i].is_number()
                || !side["supply_used_cap"][i][0].is_number()
                || !side["active_forces_mg"][i][0].is_number()
                || !side["active_forces_mg"][i][1].is_number()
            {
                continue;
            }
            let mut row = entry.clone();
            row[0] = at.clone();
            subset.push(row);
        }
        if !subset.is_empty() {
            output[role] = Value::Array(subset);
        }
    }
    (!output.as_object()?.is_empty()).then_some(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_patch_matched_numeric_ranges_with_minimum_diversity() {
        assert_eq!(REFERENCE["version"], 1);
        for (pair, records) in REFERENCE["groups"].as_object().unwrap() {
            assert!(!pair.starts_with("5.0.16/"));
            assert!((1..=3).contains(&rows(records).len()));
            for row in rows(records) {
                assert_eq!(rows(row).len(), 6);
                assert!(matches!(row[0].as_u64(), Some(240 | 360 | 480)));
                assert!(row[1].as_u64().unwrap() >= 20 && row[2].as_u64().unwrap() >= 5);
                for i in 3..=5 {
                    assert_eq!(rows(&row[i]).len(), 2);
                    assert!(row[i][0].as_f64().unwrap() <= row[i][1].as_f64().unwrap());
                }
            }
        }
    }

    #[test]
    fn only_measured_moments_and_the_correct_side_are_compared() {
        let played = json!({"workers_active":[19,23,32],"supply_used_cap":[[25,38],[42,50],[72,79]],"active_forces_mg":[[325,50],[400,125],[1200,450]]});
        let data = json!({"at":["2:55","3:56","5:57"],"you":played,"opponents":[played]});
        let result = select("5.0.15", "PvT", &data).unwrap();
        assert_eq!(rows(&result["you"]).len(), 2);
        assert_eq!(result["you"][0][0], "3:56");
        let reverse = select("5.0.15", "TvP", &data).unwrap();
        assert_eq!(rows(&result["opponent"]).len(), 2);
        assert_eq!(reverse["opponent"], result["you"]);
        assert_eq!(reverse["you"], result["opponent"]);
        assert_eq!(
            result["opponent"][0][3],
            REFERENCE["groups"]["5.0.15/TvP"][0][3]
        );
        let mut missing = data.clone();
        missing["opponents"][0]["workers_active"] = json!([19, null, null]);
        let partial = select("5.0.15", "PvT", &missing).unwrap();
        assert_eq!(partial["you"], result["you"]);
        assert!(partial.get("opponent").is_none());
        assert!(select("5.0.16", "PvT", &data).is_none());
        assert!(select("5.0.999", "PvT", &data).is_none());
        assert!(select("5.0.15", "PvT", &json!({"at":["3:59"]})).is_none());
    }
}
