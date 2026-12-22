//! JSON-domain transformations preserve fields added by older/newer application versions.
use chrono::{SecondsFormat, Utc};
use serde_json::{Value, json};

pub fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn race(value: &Value) -> &'static str {
    match value
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_lowercase()
        .as_str()
    {
        "terran" | "terr" | "t" => "Terran",
        "zerg" | "z" => "Zerg",
        "protoss" | "prot" | "p" => "Protoss",
        "random" | "r" => "Random",
        _ => "Unknown",
    }
}

pub fn default_settings() -> Value {
    json!({"language":"en","region":"unknown","defaultRace":"Unknown","pollingIntervalMs":1000,
        "autoSwitchToCurrentMatch":true,"autoRefinePositions":true,
        "externalSourcesEnabled":true,"externalSources":{"sc2Pulse":true,"localFixture":true},
        "overlayEnabled":false,"overlayPosition":"top-right","overlayPlacementMode":false,
        "voice":{"enabled":false,"provider":"piper","languageMode":"auto",
        "voiceEn":"en_US-amy-medium","voiceRu":"ru_RU-natasha-medium","voiceDe":"de_DE-kerstin-medium","adjutantMix":0.7,"volume":0.7,
        "speakingRate":1,"announceOnLaunch":true,"announceOpponentCard":true,"announceMatchSummary":false},"updatedAt":now()})
}

#[cfg(test)]
mod coordinate_regression {
    use super::*;
    #[test]
    fn rounded_custom_coordinates_are_restorable_integers() {
        let settings = update_settings(
            &default_settings(),
            &json!({"overlayCustomPosition":{"x":-5.5,"y":100.5}}),
        )
        .unwrap();
        assert_eq!(settings["overlayCustomPosition"]["x"].as_i64(), Some(-5));
        assert_eq!(settings["overlayCustomPosition"]["y"].as_i64(), Some(101));
    }
}

pub fn update_settings(current: &Value, input: &Value) -> Result<Value, String> {
    let fields = input.as_object().ok_or("Settings must be an object")?;
    let mut result = current.clone();
    for (key, value) in fields {
        if key == "updatedAt" {
            continue;
        }
        match key.as_str() {
            "playerName" | "replayDirectory" => {
                if value.is_null() {
                    continue;
                }
                let normalized = value.as_str().ok_or("Expected text setting")?.trim();
                if normalized.is_empty() {
                    result.as_object_mut().unwrap().remove(key);
                } else {
                    result[key] = json!(normalized);
                }
            }
            "language" => {
                result[key] = json!(match value.as_str() {
                    Some("ru") => "ru",
                    Some("de") => "de",
                    _ => "en",
                })
            }
            "region" => {
                let region = value
                    .as_str()
                    .ok_or("Region must be text")?
                    .trim()
                    .to_lowercase();
                result[key] = json!(if ["us", "eu", "kr", "cn"].contains(&region.as_str()) {
                    region.as_str()
                } else {
                    "unknown"
                });
            }
            "defaultRace" => result[key] = json!(race(value)),
            "pollingIntervalMs" => {
                result[key] = json!(
                    value
                        .as_f64()
                        .ok_or("Polling interval must be a number")?
                        .round()
                        .clamp(500.0, 10_000.0) as u64
                )
            }
            "overlayEnabled"
            | "overlayPlacementMode"
            | "externalSourcesEnabled"
            | "autoSwitchToCurrentMatch"
            | "autoRefinePositions" => {
                result[key] = json!(value.as_bool().ok_or("Expected boolean setting")?);
            }
            "overlayPosition" => {
                let position = value.as_str().ok_or("Position must be text")?;
                result[key] = json!(match position {
                    "bottom-left" => "bottom-1",
                    "bottom-center" => "bottom-4",
                    "bottom-right" => "bottom-6",
                    "top-left" | "top-center" | "top-right" | "middle-left" | "middle-right"
                    | "bottom-1" | "bottom-2" | "bottom-3" | "bottom-4" | "bottom-5"
                    | "bottom-6" => position,
                    _ => "top-right",
                });
            }
            "overlayCustomPosition" => {
                if value.is_null() {
                    result.as_object_mut().unwrap().remove(key);
                } else {
                    let x = value["x"].as_f64().ok_or("Position x must be a number")?;
                    let y = value["y"].as_f64().ok_or("Position y must be a number")?;
                    // Match JavaScript Math.round, including negative half coordinates.
                    result[key] =
                        json!({"x":(x + 0.5).floor() as i64,"y":(y + 0.5).floor() as i64});
                }
            }
            "externalSources" | "voice" => {
                for (name, setting) in value.as_object().ok_or("Expected nested settings object")? {
                    let target = &mut result[key][name];
                    match (key.as_str(), name.as_str()) {
                        ("voice", "volume" | "adjutantMix") => {
                            *target = json!(
                                setting
                                    .as_f64()
                                    .ok_or("Volume and voice effect must be numeric")?
                                    .clamp(0.0, 1.0)
                            )
                        }
                        ("voice", "speakingRate") => {
                            *target = json!(
                                setting
                                    .as_f64()
                                    .ok_or("Rate must be numeric")?
                                    .clamp(0.5, 2.0)
                            )
                        }
                        ("voice", "provider") => {
                            *target = json!(if setting == "off" { "off" } else { "piper" })
                        }
                        ("voice", "languageMode") => {
                            if matches!(setting.as_str(), Some("en" | "ru" | "de" | "auto")) {
                                *target = setting.clone();
                            }
                        }
                        ("voice", "voiceDe") => {
                            if setting == "de_DE-kerstin-medium" {
                                *target = setting.clone();
                            }
                        }
                        ("voice", "voiceRu") => {
                            if matches!(
                                setting.as_str(),
                                Some("ru_RU-natasha-medium" | "ru_RU-irina-medium")
                            ) {
                                *target = setting.clone();
                            }
                        }
                        ("voice", "voiceEn") => {
                            if ["en_US-glados", "en_US-amy-medium"]
                                .contains(&setting.as_str().unwrap_or_default())
                            {
                                *target = setting.clone();
                            }
                        }
                        (
                            _,
                            "enabled"
                            | "announceOnLaunch"
                            | "announceOpponentCard"
                            | "announceMatchSummary"
                            | "sc2Pulse"
                            | "localFixture",
                        ) => *target = json!(setting.as_bool().ok_or("Expected boolean setting")?),
                        _ => *target = setting.clone(),
                    }
                }
            }
            _ => result[key] = value.clone(),
        }
    }
    result["updatedAt"] = json!(now());
    Ok(result)
}

pub fn normalize_settings(value: &Value) -> Result<Value, String> {
    let mut settings = update_settings(&default_settings(), value)?;
    if let Some(date) = value.get("updatedAt") {
        settings["updatedAt"] = date.clone();
    }
    Ok(settings)
}

fn strings(value: &Value, width: Option<usize>, count: Option<usize>) -> Result<Value, String> {
    let mut items = Vec::<String>::new();
    for item in value.as_array().ok_or("Expected text array")? {
        let item = item.as_str().ok_or("Array entries must be text")?;
        let shortened = item
            .chars()
            .take(width.unwrap_or(usize::MAX))
            .collect::<String>();
        let trimmed = shortened.trim().to_string();
        if !trimmed.is_empty() && !items.contains(&trimmed) {
            items.push(trimmed);
        }
    }
    items.truncate(count.unwrap_or(usize::MAX));
    Ok(json!(items))
}

pub(crate) static STYLE_TAGS: std::sync::LazyLock<Value> = std::sync::LazyLock::new(|| {
    serde_json::from_str(include_str!("../../resources/sc2-style-tags.json")).expect("tag catalog")
});

fn tag_key(text: &str) -> String {
    text.to_lowercase()
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect()
}

fn tag_id(tag: &str) -> Option<&'static str> {
    if let Some(id) = tag.strip_prefix('@') {
        return STYLE_TAGS
            .as_object()?
            .get_key_value(id)
            .map(|(key, _)| key.as_str());
    }
    let text = tag_key(tag);
    STYLE_TAGS.as_object()?.iter().find_map(|(id, entry)| {
        [&entry["en"], &entry["de"], &entry["ru"]]
            .into_iter()
            .chain(entry["aliases"].as_array()?)
            .filter_map(Value::as_str)
            .any(|alias| tag_key(alias) == text)
            .then_some(id.as_str())
    })
}

pub fn strategy_tags_for_race<'a>(opponent: &'a Value, target: &str) -> &'a [Value] {
    opponent["raceProfiles"][target]["strategyTags"]
        .as_array()
        .or_else(|| {
            if race(&opponent["race"]) == target {
                opponent["strategyTags"].as_array()
            } else {
                None
            }
        })
        .map_or(&[], Vec::as_slice)
}

// A tag edit is a compare-and-append (or a single explicit removal), never
// a replacement of an entire profile. Preserve race, MMR and other tabs.
pub fn edit_strategy_tags(mut opponent: Value, input: &Value) -> Result<Value, String> {
    let target = race(&input["race"]);
    if input["race"] != target {
        return Err("tags_changed".into());
    }
    let current = race(&opponent["race"]) == target;
    let mut tags = strategy_tags_for_race(&opponent, target).to_vec();
    if input["expected"].as_array() != Some(&tags) {
        return Err("tags_changed".into());
    }
    if let Some(index) = input["remove"].as_u64() {
        if index >= tags.len() as u64 {
            return Err("tags_changed".into());
        }
        tags.remove(index as usize);
    } else if let Some(items) = input["suggestions"].as_array() {
        if items.is_empty() || items.len() > 12 {
            return Err("tags_limit".into());
        }
        for item in items {
            let id = item
                .as_str()
                .filter(|v| STYLE_TAGS.get(*v).is_some())
                .ok_or("tags_unknown")?;
            if !tags
                .iter()
                .filter_map(Value::as_str)
                .any(|tag| tag_id(tag) == Some(id))
            {
                tags.push(json!(format!("@{id}")));
            }
        }
    } else {
        let text = input["text"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.chars().count() <= 16)
            .ok_or("tags_unknown")?;
        if !tags.iter().filter_map(Value::as_str).any(|tag| {
            tag.to_lowercase() == text.to_lowercase()
                || tag_id(text).is_some_and(|id| tag_id(tag) == Some(id))
        }) {
            tags.push(json!(text));
        }
    }
    if tags.len() > 12 {
        return Err("tags_limit".into());
    }
    if !opponent["raceProfiles"].is_object() {
        opponent["raceProfiles"] = json!({});
    }
    if !opponent["raceProfiles"][target].is_object() {
        let mut profile = json!({});
        if current {
            for field in [
                "mmrAtLastMatch",
                "league",
                "totalGamesAtLastMatch",
                "confidenceScore",
            ] {
                if let Some(value) = opponent.get(field) {
                    profile[field] = value.clone();
                }
            }
        }
        opponent["raceProfiles"][target] = profile;
    }
    let stamp = now();
    if current {
        opponent["strategyTags"] = json!(tags);
    }
    opponent["raceProfiles"][target]["strategyTags"] = json!(tags);
    opponent["raceProfiles"][target]["updatedAt"] = json!(stamp);
    opponent["updatedAt"] = json!(stamp);
    Ok(opponent)
}

pub fn edit_opponent(mut opponent: Value, input: &Value) -> Result<Value, String> {
    let fields = input.as_object().ok_or("Profile must be an object")?;
    let previous_race = race(&opponent["race"]);
    let previous_tags = opponent["strategyTags"].as_array().cloned();
    let mut update_profile = false;
    for (key, value) in fields {
        match key.as_str() {
            "opponentId" => (),
            "nickname" | "battleTag" | "league" => {
                let text = value.as_str().unwrap_or_default().trim();
                if !text.is_empty() {
                    opponent[key] = json!(text);
                } else if key != "nickname" {
                    opponent.as_object_mut().unwrap().remove(key);
                }
                update_profile |= key == "league";
            }
            "race" => {
                if !value.is_null() && value.as_str().is_some_and(|s| !s.is_empty()) {
                    opponent[key] = json!(race(value));
                }
                update_profile = true;
            }
            "aliases" => {
                if !value.is_null() {
                    opponent[key] = strings(value, None, None)?;
                }
            }
            "strategyTags" => {
                if !value.is_null() {
                    opponent[key] = strings(value, Some(16), Some(12))?;
                }
                update_profile = true;
            }
            "markers" => {
                let mut valid = Vec::new();
                if let Some(markers) = value.as_array() {
                    for marker in markers {
                        if ["skull", "heart", "blocked"]
                            .contains(&marker.as_str().unwrap_or_default())
                            && !valid.contains(marker)
                        {
                            valid.push(marker.clone());
                        }
                    }
                } else if !value.is_null() {
                    return Err("Markers must be an array".into());
                }
                opponent[key] = json!(valid);
            }
            "confidenceScore" | "mmrAtLastMatch" => {
                if value.is_null() {
                    opponent.as_object_mut().unwrap().remove(key);
                } else {
                    let number = value.as_f64().ok_or("Expected finite profile number")?;
                    opponent[key] = json!(if key == "confidenceScore" {
                        number.clamp(0.0, 1.0)
                    } else {
                        number
                    });
                }
                update_profile = true;
            }
            _ => return Err(format!("Unsupported profile field: {key}")),
        }
    }
    let stamp = now();
    if update_profile {
        let target = race(&opponent["race"]);
        if !opponent["raceProfiles"].is_object() {
            opponent["raceProfiles"] = json!({});
        }
        // Older profiles only had a top-level tag list. Keep it with its
        // race before switching. The profile form itself does not edit tags.
        if target != previous_race
            && !opponent["raceProfiles"][previous_race]["strategyTags"].is_array()
            && let Some(tags) = previous_tags
            && !tags.is_empty()
        {
            opponent["raceProfiles"][previous_race]["strategyTags"] = Value::Array(tags);
            opponent["raceProfiles"][previous_race]["updatedAt"] = json!(stamp);
        }
        if !opponent["raceProfiles"][target].is_object() {
            opponent["raceProfiles"][target] = json!({});
        }
        if input["strategyTags"].is_null() {
            if let Some(tags) = opponent["raceProfiles"][target]["strategyTags"].as_array() {
                opponent["strategyTags"] = json!(tags);
            } else if target != previous_race {
                opponent["strategyTags"] = json!([]);
            }
        }
        for key in [
            "mmrAtLastMatch",
            "league",
            "strategyTags",
            "confidenceScore",
        ] {
            let value = opponent.get(key).cloned();
            if let Some(value) = value {
                opponent["raceProfiles"][target][key] = value;
            } else {
                opponent["raceProfiles"][target]
                    .as_object_mut()
                    .unwrap()
                    .remove(key);
            }
        }
        opponent["raceProfiles"][target]["updatedAt"] = json!(stamp);
    }
    opponent["updatedAt"] = json!(stamp);
    Ok(opponent)
}

pub fn change_note(mut opponent: Value, input: &Value, remove: bool) -> Result<Value, String> {
    let target = race(&input["race"]);
    let mut notes = if target == "Unknown" {
        opponent["notes"].as_array().cloned().unwrap_or_default()
    } else {
        opponent["raceProfiles"][target]["notes"]
            .as_array()
            .cloned()
            .unwrap_or_default()
    };
    let index = input["noteIndex"]
        .as_u64()
        .and_then(|i| usize::try_from(i).ok());
    if let Some(expected) = input.get("expectedNote")
        && index.and_then(|i| notes.get(i)) != Some(expected)
    {
        return Err("note_conflict".into());
    }
    if remove {
        let Some(index) = index else {
            return Ok(opponent);
        };
        if index >= notes.len() {
            return Ok(opponent);
        }
        notes.remove(index);
    } else {
        let note = input["note"]
            .as_str()
            .ok_or("Note must be text")?
            .trim()
            .chars()
            .take(96)
            .collect::<String>();
        if note.is_empty() {
            return Ok(opponent);
        }
        if let Some(i) = index.filter(|_| input.get("expectedNote").is_some()) {
            notes[i] = json!(note);
        } else if notes.len() < 5 {
            notes.push(json!(note));
        } else {
            return Err("note_full".into());
        }
    }
    let stamp = now();
    if target == "Unknown" {
        opponent["notes"] = json!(notes);
    } else {
        if !opponent["raceProfiles"].is_object() {
            opponent["raceProfiles"] = json!({});
        }
        if !opponent["raceProfiles"][target].is_object() {
            opponent["raceProfiles"][target] = json!({});
        }
        opponent["raceProfiles"][target]["notes"] = json!(notes);
        opponent["raceProfiles"][target]["updatedAt"] = json!(stamp);
    }
    opponent["updatedAt"] = json!(stamp);
    Ok(opponent)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn comparable(mut value: Value) -> Value {
        match &mut value {
            Value::Object(fields) => {
                fields.remove("updatedAt");
                for child in fields.values_mut() {
                    *child = comparable(child.take());
                }
            }
            Value::Array(items) => {
                for item in items {
                    *item = comparable(item.take());
                }
            }
            Value::Number(number) => return json!(number.as_f64().unwrap()),
            _ => (),
        }
        value
    }

    #[test]
    fn confirmed_tags_are_additive_deduplicated_and_isolated_by_race() {
        let v = json!({"id":"op","nickname":"P","race":"Terran","mmrAtLastMatch":4550,
            "strategyTags":["keep", "Прокси 2 барака"],"raceProfiles":{"Zerg":{"notes":["private"],"strategyTags":["Frühe Expansion"]}}});
        let req = json!({"race":"Terran","expected":v["strategyTags"], "suggestions":["proxy2rax","workers","workers"]});
        let updated = edit_strategy_tags(v.clone(), &req).unwrap();
        assert_eq!(
            updated["strategyTags"],
            json!(["keep", "Прокси 2 барака", "@workers"])
        );
        assert_eq!(updated["raceProfiles"]["Terran"]["mmrAtLastMatch"], 4550);
        assert!(edit_strategy_tags(updated.clone(), &req).is_err());
        let next=edit_strategy_tags(updated.clone(),&json!({"race":"Zerg","expected":["Frühe Expansion"],"suggestions":["fastExpand","fastThird"]})).unwrap();
        assert_eq!(
            next["raceProfiles"]["Zerg"]["strategyTags"],
            json!(["Frühe Expansion", "@fastThird"])
        );
        assert_eq!(
            next["raceProfiles"]["Zerg"]["notes"],
            v["raceProfiles"]["Zerg"]["notes"]
        );
        assert_eq!(next["race"], "Terran");
        assert_eq!(next["strategyTags"], updated["strategyTags"]);
        let full = (0..12)
            .map(|i| json!(format!("text-{i}")))
            .collect::<Vec<_>>();
        let mut locked = v.clone();
        locked["strategyTags"] = json!(full);
        assert_eq!(
            edit_strategy_tags(
                locked,
                &json!({"race":"Terran","expected":full,"suggestions":["workers"]})
            )
            .unwrap_err(),
            "tags_limit"
        );
        assert!(
            edit_strategy_tags(
                v.clone(),
                &json!({"race":"Terran","expected":v["strategyTags"],"suggestions":["unknown"]})
            )
            .is_err()
        );
    }
    #[test]
    fn profile_edits_preserve_live_tags_and_legacy_tags_of_another_race() {
        let v = json!({"race":"Terran","strategyTags":["keep, comma"],"raceProfiles":{"Zerg":{"strategyTags":["@fastThird"]}}});
        let zerg = edit_opponent(v, &json!({"race":"Zerg","league":"Master"})).unwrap();
        assert_eq!(zerg["strategyTags"], json!(["@fastThird"]));
        let next = edit_strategy_tags(
            zerg,
            &json!({"race":"Zerg","expected":["@fastThird"],"suggestions":["workers"]}),
        )
        .unwrap();
        let saved = edit_opponent(next, &json!({"mmrAtLastMatch":4550})).unwrap();
        assert_eq!(
            saved["raceProfiles"]["Zerg"]["strategyTags"],
            json!(["@fastThird", "@workers"])
        );
        let terran = edit_opponent(saved, &json!({"race":"Terran"})).unwrap();
        assert_eq!(terran["strategyTags"], json!(["keep, comma"]));
        let protoss = edit_opponent(terran, &json!({"race":"Protoss"})).unwrap();
        assert_eq!(protoss["strategyTags"], json!([]));
    }

    #[test]
    fn profile_updates_match_incumbent_typescript() {
        let fixture: Value =
            serde_json::from_str(include_str!("../tests/fixtures/domain-parity.json")).unwrap();
        for case in fixture["cases"].as_array().unwrap() {
            let actual = edit_opponent(fixture["opponent"].clone(), &case["input"]).unwrap();
            assert_eq!(
                comparable(actual),
                comparable(case["expected"].clone()),
                "input: {}",
                case["input"]
            );
        }
    }
    #[test]
    fn settings_update_matches_incumbent_typescript() {
        let fixture: Value =
            serde_json::from_str(include_str!("../tests/fixtures/domain-parity.json")).unwrap();
        let case = &fixture["settings"];
        assert_eq!(
            comparable(update_settings(&case["current"], &case["input"]).unwrap()),
            comparable(case["expected"].clone())
        );
    }
    #[test]
    fn invalid_note_removal_is_unchanged() {
        let original = json!({"id":"o","notes":["keep"],"updatedAt":"original"});
        for index in [json!(-1), json!(1.5), json!(100), Value::Null] {
            assert_eq!(
                change_note(original.clone(), &json!({"noteIndex":index}), true).unwrap(),
                original
            );
        }
    }
    #[test]
    fn settings_limits_and_nested_preservation() {
        let mut current = default_settings();
        current["future"] = json!({"kept":true});
        let updated = update_settings(
            &current,
            &json!({"pollingIntervalMs":40,"voice":{"volume":4},"overlayPosition":"bottom-center"}),
        )
        .unwrap();
        assert_eq!(updated["pollingIntervalMs"], 500);
        assert_eq!(updated["voice"]["volume"], 1.0);
        assert_eq!(updated["voice"]["announceOnLaunch"], true);
        assert_eq!(updated["future"]["kept"], true);
        assert_eq!(updated["overlayPosition"], "bottom-4");
    }
    #[test]
    fn notes_are_scoped_to_race() {
        let original = json!({"id":"o","notes":["global"],"raceProfiles":{"Terran":{"notes":["old"],"custom":1}}});
        let result = change_note(original, &json!({"race":"t","note":"new"}), false).unwrap();
        assert_eq!(result["notes"], json!(["global"]));
        assert_eq!(
            result["raceProfiles"]["Terran"]["notes"],
            json!(["old", "new"])
        );
        assert_eq!(result["raceProfiles"]["Terran"]["custom"], 1);
    }
}
