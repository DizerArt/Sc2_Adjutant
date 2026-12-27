use super::evidence::{milestones, race, workers};
use super::{build_order, opening, rows};
use serde_json::{Value, json};

mod comparison;
mod plan;
mod tournament;

pub(super) const VERSION: &str = "v3.1";
pub(super) const LEVELS: &str = include_str!("../../skills/sc2-replay-coach/levels.md");
const RULES: &str = include_str!("../../skills/sc2-replay-coach/SKILL.md");
const MATCHUPS: &str = include_str!("../../skills/sc2-replay-coach/matchups.md");
const PATCH: &str = include_str!("../../skills/sc2-replay-coach/patch-5.0.17.md");
const OPENINGS: &str = include_str!("../../skills/sc2-replay-coach/openings-5.0.17.md");

// Only names found in the structured review are useful for this match. The
// text sent to the model comes exclusively from our local glossary.
pub(super) fn localized_terms(language: &str, input: &Value) -> Option<String> {
    use std::{collections::BTreeMap, sync::LazyLock};
    type Glossary = LazyLock<BTreeMap<String, String>>;
    static RU: Glossary = LazyLock::new(|| {
        serde_json::from_str(include_str!("../../../resources/sc2-ru-slang.json"))
            .expect("bundled Russian glossary")
    });
    static DE: Glossary = LazyLock::new(|| {
        serde_json::from_str(include_str!("../../../resources/sc2-de.json"))
            .expect("bundled German glossary")
    });
    let (terms, intro) = match language {
        "ru" => (&RU, include_str!("../../skills/sc2-replay-coach/ru.md")),
        "de" => (&DE, include_str!("../../skills/sc2-replay-coach/de.md")),
        _ => return None,
    };
    let text = input.to_string();
    let mut tips = String::from(intro);
    // In the input, unit identifiers occur only as JSON keys or string values.
    let tokens: std::collections::HashSet<_> = text.split('"').collect();
    for (unit, label) in terms.iter() {
        if tokens.contains(unit.as_str()) {
            tips.push_str(&format!("{unit}={label}\n"));
        }
    }
    Some(tips)
}

pub(super) struct Skill {
    pub instructions: String,
    pub context: Value,
}

// Only send the relevant section. A shared opening may list more than one
// matchup on the heading, e.g. a one-Gate expansion against Terran or Zerg.
fn section(document: &'static str, pair: &str) -> Option<&'static str> {
    document.split("## ").skip(1).find_map(|block| {
        let (heading, body) = block.split_once('\n')?;
        heading
            .split_whitespace()
            .any(|key| key == pair)
            .then_some(body)
    })
}

pub(super) fn load(
    facts: &Value,
    player: &Value,
    pid: u64,
    hz: f64,
    bases: &opening::Bases,
) -> Skill {
    let patch = facts["patch"].as_str().filter(|v| {
        v.len() <= 11
            && v.split('.').count() == 3
            && v.split('.')
                .all(|c| !c.is_empty() && c.len() <= 3 && c.bytes().all(|b| b.is_ascii_digit()))
    });
    let players = rows(&facts["players"]);
    let mut context = json!({
        "patch":patch, "your_timing":milestones(facts,pid,hz,bases),
        "your_workers":workers(facts,pid,hz),
        "comparison":comparison::build(facts,player,pid,hz),
        "opponent_races":players.iter().filter(|p| p["team"] != player["team"]).filter_map(race).collect::<Vec<_>>(),
        "rules":"Team, custom or unconfirmed rules. Avoid standard timing benchmarks."
    });
    build_order::enrich(&mut context["your_timing"], facts, pid, hz);
    let mut instructions = RULES.to_owned();
    if let Some(window) = context["comparison"]["sustained_deficit"].as_object() {
        instructions.push_str(&format!(
            "\nAfter tracing the opening, test how the game reached the deficit observed from {} through {}. Compare the previous checkpoint and the widest supply gap at {}. If the army, rebuild potential and economy all collapsed, say so directly. Check whether the player later closed the gap and why. Name an offset only with evidence.\n",
            window["from"], window["through"], window["widest_supply_gap_at"]
        ));
    }
    if facts["story"]["tracker_revision"] == 1 {
        instructions.push_str("\nThis legacy replay lacks creation abilities. Apparent Protoss units may be hallucinations. Do not infer tech or true army strength from those units alone.\n");
    }
    if players.len() == 2
        && facts["blizzard_map"] == true
        && facts["unscaled"] != true
        && let Some(other) = players.iter().find(|p| p["team"] != player["team"])
        && let (Some(enemy), Some(own_race), Some(enemy_race)) =
            (other["pid"].as_u64(), race(player), race(other))
    {
        let pair = format!("{}v{}", &own_race[..1], &enemy_race[..1]);
        context["opponent_timing"] = milestones(facts, enemy, hz, bases);
        build_order::enrich(&mut context["opponent_timing"], facts, enemy, hz);
        let legacy = facts["story"]["tracker_revision"] == 1;
        let expansions = bases.confirmed_starts(facts, pid, hz);
        plan::describe(&mut context["your_timing"], &expansions, legacy);
        plan::describe(
            &mut context["opponent_timing"],
            &bases.confirmed_starts(facts, enemy, hz),
            legacy,
        );
        context["opponent_workers"] = workers(facts, enemy, hz);
        context["matchup"] = json!(pair);
        context["rules"] =
            json!("1v1 on a Blizzard map. Check observed opening before applying any reference.");
        if let Some(notes) = section(MATCHUPS, &pair) {
            instructions.push_str(notes);
        }
        let starting = (
            context["your_workers"]["start"].as_u64(),
            context["opponent_workers"]["start"].as_u64(),
        );
        if starting == (Some(12), Some(12))
            && players.iter().all(|p| p["human"] == true)
            && let Some(v) = patch
            && let Some(measured) = tournament::select(v, &pair, &context["comparison"])
        {
            context["tournament_ranges"] = measured;
            instructions.push_str(tournament::GUIDE);
        }
        let standard_cc =
            matches!(patch, Some("5.0.15" | "5.0.17")) && starting == (Some(12), Some(12));
        let incidents = opening::incidents::identify(facts, bases, hz, pid, enemy, standard_cc);
        if !incidents.is_empty() {
            context["opening_incidents"] = json!(incidents);
            instructions.push_str(include_str!("../../skills/sc2-replay-coach/incidents.md"));
        }
        match (patch, starting) {
            (Some("5.0.17"), (Some(12), Some(12))) => {
                instructions.push_str(PATCH);
                if plan::comparable(&pair, &context["your_timing"], &expansions)
                    && let Some(example) = section(OPENINGS, &pair) {
                    instructions.push_str(example);
                }
            }
            (Some("5.0.16"), (Some(8), Some(8))) => instructions.push_str(
                "5.0.16 eight-worker opening. Compare the observed tempo of both sides. Command Centers and Hatcheries cost 300 minerals. A Viper could Abduct deployed Siege Tanks, damage did not cancel Steady Targeting, and warp-ins took 4 seconds. Do not mix in twelve-worker benchmarks. Hotfix-sensitive timings such as Reaper or passive larva production are uncertain."),
            (Some("5.0.15"), (Some(12), Some(12))) => instructions.push_str(
                "5.0.15 twelve-worker opening. Use actual milestones, not eight-worker benchmarks. Deployed Siege Tanks could not be Abducted. Vikings cost 125 minerals and 75 gas. A Spire cost 150 minerals and 150 gas and took 66 seconds to build. Centrifugal Hooks also increased Baneling health. An Observer in Surveillance mode was revealed."),
            _ => instructions.push_str("No verified balance reference for this ruleset. Compare observed milestones only, without importing a different patch's opening benchmarks, prices or patch-sensitive interactions."),
        }
    }
    Skill {
        instructions,
        context,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn every_matchup_has_a_separate_module() {
        for own in ['T', 'P', 'Z'] {
            for enemy in ['T', 'P', 'Z'] {
                let key = format!("{own}v{enemy}");
                let module = section(MATCHUPS, &key).unwrap();
                assert!(module.len() > 150);
                assert!(!module.contains("##"));
            }
        }
        assert!(section(MATCHUPS, "TvX").is_none());
    }

    #[test]
    fn opening_references_are_scoped_to_comparable_matchups() {
        for (pair, marker) in [
            ("TvT", "1:42"),
            ("TvP", "2:25"),
            ("TvZ", "1:38"),
            ("ZvP", "0:44"),
            ("ZvT", "0:45"),
            ("PvZ", "1:26"),
            ("PvT", "1:26"),
        ] {
            let opening = section(OPENINGS, pair).unwrap();
            assert!(opening.contains(marker));
            assert_eq!(opening.matches("Optional 12-worker").count(), 1);
        }
        // No validated benchmark for these mirrors. Compare actual timings.
        for pair in ["PvP", "ZvZ", "TvX", ""] {
            assert!(section(OPENINGS, pair).is_none());
        }
    }
}
