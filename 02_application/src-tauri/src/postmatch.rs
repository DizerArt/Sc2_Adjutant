//! Local replay facts for map, loss, army and resource timelines.
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{io::Read, path::Path};
pub const MAX_BYTES: usize = 16 * 1024 * 1024;
const SAFE: f64 = 9_007_199_254_740_991.0;

/// Only fixed messages cross IPC. Worker and SQLite errors can contain private paths.
pub fn failure_message(error: &str, language: &str) -> (&'static str, &'static str) {
    let lower = error.to_lowercase();
    let (code, ru, en, de) = if lower.contains("timed out") {
        (
            "timeout",
            "Разбор занял больше 45 секунд. Повторите подготовку или выберите другой реплей.",
            "Analysis exceeded 45 seconds. Retry or choose another replay.",
            "Die Analyse dauerte länger als 45 Sekunden. Versuche es erneut oder wähle ein anderes Replay.",
        )
    } else if lower.contains("changed") {
        (
            "source_changed",
            "Файл реплея изменился во время чтения. Дождитесь окончания записи и повторите подготовку.",
            "The replay changed while being read. Wait for recording to finish and retry.",
            "Die Datei wurde während des Lesens geändert. Warte, bis sie fertig geschrieben wurde, und versuche es erneut.",
        )
    } else if lower.contains("zero elapsed game loops") {
        (
            "empty_match",
            "Реплей завершился до начала игры. В нём нет игрового времени для просмотра.",
            "The replay ended before the game started. There is no match time to play.",
            "Das Replay endet vor Spielbeginn und enthält keine auswertbaren Ereignisse.",
        )
    } else if lower.contains("scaled faster") || lower.contains("supported clock") {
        (
            "unsupported_clock",
            "Не удалось определить поддерживаемое время игры в этом реплее. Выберите реплей на скорости «Очень быстро».",
            "The replay clock is unsupported. Choose a Faster replay.",
            "Die Zeitskala dieses Replays wird nicht unterstützt.",
        )
    } else if lower.contains("teams")
        || lower.contains("player setup")
        || lower.contains("roster")
        || lower.contains("tracker pid")
        || lower.contains("working-set slot")
        || lower.contains("player slot")
    {
        (
            "unsupported_roster",
            "Не удалось однозначно определить игроков и команды реплея. Нужны сведения об участниках из трекера.",
            "Players and teams could not be identified. The player setup is missing or ambiguous.",
            "Die Spielerkonstellation dieses Replays wird nicht unterstützt.",
        )
    } else if lower.contains("exceed") || lower.contains("too many") || lower.contains("oversized")
    {
        (
            "size_limit",
            "Реплей или его события превышают лимит анализа. Выберите меньший файл или более короткий матч.",
            "The replay or event stream exceeds analysis limits. Choose a smaller replay or shorter match.",
            "Dieses Replay überschreitet die lokale Größenbegrenzung.",
        )
    } else if lower.contains("worker is unavailable") {
        (
            "worker_missing",
            "В сборке отсутствует модуль разбора реплеев. Запустите приложение из полной папки сборки.",
            "The replay worker is missing. Run the application from its complete build folder.",
            "Das Modul zur Replay-Analyse ist nicht verfügbar. Prüfe die Installation.",
        )
    } else if lower.starts_with("cache:") || lower.starts_with("storage:") {
        (
            "storage_error",
            "Не удалось прочитать или сохранить анализ в локальной базе. Повторите подготовку; исходный реплей не изменён.",
            "The local analysis cache could not be read or saved. Retry; the source replay is unchanged.",
            "Die Analysedaten konnten nicht gespeichert werden. Prüfe den freien Speicherplatz.",
        )
    } else if lower.starts_with("projection:") {
        (
            "invalid_facts",
            "Реплей прочитан, но данные анализа не прошли проверку приложения. Код: invalid_facts.",
            "The replay was read, but analysis data failed application validation. Code: invalid_facts.",
            "Die Replay-Daten sind ungültig. Fehlercode invalid_facts.",
        )
    } else if lower.starts_with("source:") || lower.contains("cannot read") {
        (
            "source_unavailable",
            "Не удалось прочитать выбранный реплей. Проверьте доступность файла и выберите его снова.",
            "The selected replay could not be read. Check that the file is accessible and select it again.",
            "Die Datei konnte nicht gelesen werden. Prüfe, ob sie verfügbar ist, und wähle sie erneut aus.",
        )
    } else if lower.contains("cancel")
        || lower.contains("identity")
        || lower.contains("link changed")
        || lower.contains("removed")
        || lower.contains("did not match")
    {
        (
            "selection_changed",
            "Подготовка отменена: выбранный матч или его связь с реплеем изменились. Выберите файл напрямую и повторите.",
            "Preparation was cancelled because the match or replay link changed. Select the file directly and retry.",
            "Die Partie oder der Replay-Pfad hat sich geändert. Wähle die Datei direkt aus und versuche es erneut.",
        )
    } else if lower.starts_with("decode:") {
        (
            "decode_failed",
            "Модуль разбора не смог прочитать события этого реплея. Код: decode_failed. Попробуйте другой файл.",
            "The replay worker could not decode this replay's events. Code: decode_failed. Try another file.",
            "Die Ereignisse konnten nicht gelesen werden. Wähle ein anderes Replay. Fehlercode decode_failed.",
        )
    } else {
        (
            "analysis_failed",
            "Не удалось завершить подготовку анализа. Выберите реплей снова. Код: analysis_failed.",
            "Analysis preparation failed. Select the replay again. Code: analysis_failed.",
            "Die Analyse konnte nicht vorbereitet werden. Wähle das Replay erneut aus. Fehlercode analysis_failed.",
        )
    };
    (
        code,
        match language {
            "en" => en,
            "de" => de,
            _ => ru,
        },
    )
}

pub fn fingerprint(path: &Path) -> Result<String, String> {
    fingerprint_and_read(path, None)
}

/// When requested, retain exactly the bytes whose identity was checked.
pub(crate) fn fingerprint_and_read(
    path: &Path,
    mut output: Option<&mut Vec<u8>>,
) -> Result<String, String> {
    crate::replay::validate_replay(path)
        .map_err(|_| "The match replay is unavailable or unsupported")?;
    let mut file = std::fs::File::open(path).map_err(|_| "Cannot read the match replay")?;
    let mut hash = Sha256::new();
    hash.update(b"compose-postmatch-tracker-v8-analysis/sc2readerjs-0.1.9/schema1/duration20\0");
    let mut buffer = [0u8; 65536];
    let mut size = 0usize;
    loop {
        let n = file
            .read(&mut buffer)
            .map_err(|_| "Cannot read the match replay")?;
        if n == 0 {
            break;
        }
        size += n;
        if size > 64 * 1024 * 1024 {
            return Err("Replay exceeds its size limit".into());
        }
        hash.update(&buffer[..n]);
        if let Some(bytes) = &mut output {
            bytes.extend_from_slice(&buffer[..n]);
        }
    }
    Ok(format!("{:x}", hash.finalize()))
}
fn text(value: &Value, max: usize) -> Result<Value, String> {
    let text = value.as_str().ok_or("Invalid post-match display text")?;
    if text.chars().count() > max || text.chars().any(|c| c.is_control()) {
        return Err("Invalid post-match display text".into());
    }
    Ok(json!(text))
}
fn number(value: &Value, min: f64, max: f64, integer: bool) -> Result<f64, String> {
    let n = value
        .as_f64()
        .filter(|n| n.is_finite() && *n >= min && *n <= max && (!integer || n.fract() == 0.0))
        .ok_or("Invalid post-match numeric fact")?;
    Ok(n)
}
fn row(value: &Value, allowed: &[&str]) -> Result<Value, String> {
    let object = value.as_object().ok_or("Invalid post-match event")?;
    let mut out = Map::new();
    for key in allowed {
        if let Some(value) = object.get(*key) {
            if !value.is_null() {
                if [
                    "ready",
                    "queued",
                    "eligible",
                    "enemy_kill_candidate",
                    "can_connect",
                    "hallucination",
                ]
                .contains(key)
                {
                    if !value.is_boolean() {
                        return Err("Invalid post-match boolean fact".into());
                    }
                } else if [
                    "id",
                    "kind",
                    "name",
                    "unit",
                    "upgrade",
                    "owner_name",
                    "owner_color",
                    "category",
                    "position_basis",
                    "status",
                    "basis",
                    "cargo",
                    "reason",
                    "icon",
                ]
                .contains(key)
                {
                    text(value, 256)?;
                } else {
                    number(
                        value,
                        if ["x", "y", "min_x", "min_y", "max_x", "max_y"].contains(key) {
                            -1_000_000.
                        } else {
                            0.
                        },
                        SAFE,
                        ![
                            "at",
                            "x",
                            "y",
                            "min_x",
                            "min_y",
                            "max_x",
                            "max_y",
                            "game_clock_hz",
                            "max_connect_distance",
                        ]
                        .contains(key),
                    )?;
                }
            }
            let clean = match value {
                Value::Null | Value::Bool(_) => value.clone(),
                Value::String(_) => text(value, 256)?,
                Value::Number(_) => {
                    number(value, -1_000_000_000.0, SAFE, false)?;
                    value.clone()
                }
                _ => return Err("Nested post-match event data is not supported".into()),
            };
            out.insert(key.to_string(), clean);
        }
    }
    Ok(Value::Object(out))
}
fn timed(row: &Value, ticks: f64, timeline: f64) -> Result<(), String> {
    number(&row["tick"], 0.0, ticks, true)?;
    number(&row["at"], 0.0, timeline, false)?;
    Ok(())
}
fn coordinates(row: &Value) -> Result<(), String> {
    for key in ["x", "y"] {
        if let Some(v) = row.get(key).filter(|v| !v.is_null()) {
            number(v, -1_000_000.0, 1_000_000.0, false)?;
        }
    }
    Ok(())
}
fn actor_fields(row: &Value, ticks: f64, team_max: f64) -> Result<(), String> {
    for key in ["owner_pid", "previous_owner_pid", "killer_pid"] {
        if let Some(value) = row.get(key).filter(|v| !v.is_null()) {
            number(value, 0.0, 32.0, true)?;
        }
    }
    if let Some(value) = row.get("team").filter(|v| !v.is_null()) {
        number(value, 0.0, team_max, true)?;
    }
    if let Some(value) = row.get("position_tick").filter(|v| !v.is_null()) {
        number(value, 0.0, ticks, true)?;
    }
    if let Some(value) = row.get("category").filter(|v| !v.is_null())
        && !value
            .as_str()
            .is_some_and(|v| ["army", "worker", "building", "other", "unknown"].contains(&v))
    {
        return Err("Invalid post-match category".into());
    }
    Ok(())
}
fn icon(value: &Value) -> Value {
    if value.as_str().is_some_and(|s| {
        !s.is_empty()
            && s.len() <= 80
            && s.bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
    }) {
        value.clone()
    } else {
        Value::Null
    }
}
fn color(value: &Value) -> Value {
    if value.as_str().is_some_and(|s| {
        s.len() == 7 && s.starts_with('#') && s[1..].bytes().all(|b| b.is_ascii_hexdigit())
    }) {
        value.clone()
    } else {
        Value::Null
    }
}
fn array(value: &Value, max: usize) -> Result<&Vec<Value>, String> {
    value
        .as_array()
        .filter(|a| a.len() <= max)
        .ok_or("Post-match event limit exceeded or missing collection".into())
}

/// Keep the replay fingerprint stable for position files and paid reviews.
/// Only the decoded facts need refreshing when the tracker adds new fields.
pub(crate) const TRACKER_REVISION: i64 = 8;

pub(crate) fn tracker_revision(value: &Value) -> i64 {
    value["story"]["tracker_revision"]
        .as_i64()
        .filter(|n| (2..=TRACKER_REVISION).contains(n))
        .unwrap_or(1)
}

// The v8 tracker verifies the actual starting workers and the command user
// mapping. Older caches only know if the match might qualify for that check.
fn mechanics_candidate(value: &Value) -> bool {
    let Some(players) = value["players"].as_array() else {
        return false;
    };
    players.len() == 2
        && players[0]["team"] != players[1]["team"]
        && players
            .iter()
            .all(|p| p["human"] == true && p["race"].is_string())
        && value["blizzard_map"] == true
        && value["unscaled"] != true
        && value["elapsed_gameloops"]
            .as_u64()
            .is_some_and(|n| n >= 5376)
        && value["patch"]
            .as_str()
            .is_some_and(|v| v != "5.0.16" && matches!(v.split('.').next(), Some("3" | "4" | "5")))
}

// Keep only the coarse local prediction and four bounded display metrics.
// An invalid optional result must never make the source replay unreadable.
fn opening_mechanics(raw: &Value) -> Option<Value> {
    let estimate = raw["estimate"]
        .as_u64()
        .filter(|v| (100..=10000).contains(v) && v % 100 == 0)?;
    let windows = raw["active_windows"]
        .as_u64()
        .filter(|v| (12..=24).contains(v))?;
    let commands = raw["spaced_commands"]
        .as_u64()
        .filter(|v| (8..=100_000).contains(v))?;
    let groups = raw["groups"].as_u64().filter(|v| *v <= 16)?;
    let camera = raw["camera_commands"].as_u64().filter(|v| *v <= 100_000)?;
    Some(
        json!({"estimate":estimate,"active_windows":windows,"spaced_commands":commands,
        "groups":groups,"camera_commands":camera}),
    )
}

/// Refresh eligible duels on demand without changing the replay fingerprint.
pub(crate) fn tracker_current(value: &Value) -> bool {
    let revision = tracker_revision(value);
    if revision == TRACKER_REVISION {
        return true;
    }
    if mechanics_candidate(value) {
        return false;
    }
    if revision == 7 {
        return true;
    }
    let solo_teams =
        value["players"].as_array().map(Vec::len) == value["teams"].as_array().map(Vec::len);
    // Older tournament games with remapped observer slots could associate
    // a name with the opponent's units. These fail the metadata/APM join.
    // Re-read tracker data on demand while retaining the position cache key.
    let ambiguous_pair = value["players"].as_array().is_some_and(|players| {
        players.len() == 2
            && players
                .iter()
                .all(|p| p["human"] == true && p["apm"].is_null())
    });
    if revision == 6 {
        return !ambiguous_pair;
    }
    solo_teams
        && !ambiguous_pair
        && (revision == 5
            || (revision == 4 && (value["patch"] != "5.0.16" || value["base_build"].is_u64())))
}

/// Keep worker records and filesystem paths out of the replay analysis payload.
pub fn sanitize(value: &Value, id: &str) -> Result<Value, String> {
    if serde_json::to_vec(value).map_err(|e| e.to_string())?.len() > MAX_BYTES {
        return Err("Post-match facts exceed 16 MiB".into());
    }
    let duration = number(&value["duration"], 3.0, 60.0, false)?;
    let timeline = number(&value["timeline_seconds"], 0.1, duration, false)?;
    let ticks = number(&value["elapsed_gameloops"], 1.0, 100_000_000.0, true)?;
    number(&value["game_seconds"], 0.1, 86400.0, false)?;
    number(&value["flight_seconds"], 0.0, duration, false)?;
    let team_labels = array(&value["teams"], 32)?;
    if team_labels.is_empty() {
        return Err("Post-match requires team labels".into());
    }
    let team_max = (team_labels.len() - 1) as f64;
    let allow_opening = tracker_revision(value) >= 8 && mechanics_candidate(value);
    let mut players = Vec::new();
    for player in array(&value["players"], 32)? {
        number(&player["pid"], 1.0, 32.0, true)?;
        number(&player["team"], 0.0, team_max, true)?;
        let result = player["result"]
            .as_str()
            .filter(|v| matches!(*v, "win" | "loss"));
        let race = player["race"]
            .as_str()
            .filter(|v| matches!(*v, "Terran" | "Protoss" | "Zerg"));
        let human = player["human"].as_bool();
        let region = player["region"]
            .as_str()
            .filter(|v| matches!(*v, "US" | "EU" | "KR" | "CN"));
        let mut item = json!({"pid":player["pid"],"team":player["team"],"name":text(&player["name"],160)?,
            "color":color(&player["color"]),"result":result,"race":race,"human":human,"region":region});
        if allow_opening && let Some(local) = opening_mechanics(&player["opening_mechanics"]) {
            item["opening_mechanics"] = local;
        }
        if human != Some(false) {
            item["apm"] = json!(player["apm"].as_u64().filter(|v| *v <= 10_000));
            // Local comparison only. The coach builds an independent allowlist.
            item["replay_mmr"] = json!(
                player["replay_mmr"]
                    .as_u64()
                    .filter(|v| (1..=10_000).contains(v))
            );
        }
        let trade = &player["trade"];
        if let (Some(tick), Some(destroyed), Some(lost)) = (
            trade["tick"].as_u64().filter(|t| *t <= ticks as u64),
            trade["destroyed"].as_u64().filter(|v| *v <= 1_000_000_000),
            trade["lost"].as_u64().filter(|v| *v <= 1_000_000_000),
        ) {
            item["trade"] = json!({"tick":tick,"destroyed":destroyed,"lost":lost});
        }
        players.push(item);
    }
    if players.is_empty()
        || (0..team_labels.len()).any(|team| !players.iter().any(|p| p["team"] == team))
    {
        return Err("Post-match requires a player for every observed team".into());
    }
    let mut pids = std::collections::HashSet::new();
    if players
        .iter()
        .any(|p| !pids.insert(p["pid"].as_u64().unwrap_or(0)))
    {
        return Err("Duplicate post-match player".into());
    }
    let teams = team_labels
        .iter()
        .map(|t| Ok(json!({"label":text(&t["label"],512)?})))
        .collect::<Result<Vec<_>, String>>()?;
    let mut events = Vec::new();
    for event in array(&value["events"], 25000)? {
        let source = event;
        let mut event = row(
            event,
            &[
                "id",
                "tick",
                "team",
                "owner_pid",
                "owner_name",
                "owner_color",
                "unit",
                "tag",
                "x",
                "y",
                "killer_tag",
                "killer_pid",
                "at",
            ],
        )?;
        text(&event["id"], 64)?;
        text(&event["unit"], 160)?;
        timed(&event, ticks, timeline)?;
        coordinates(&event)?;
        actor_fields(&event, ticks, team_max)?;
        number(&event["team"], 0.0, team_max, true)?;
        number(&event["owner_pid"], 1.0, 32.0, true)?;
        if !players
            .iter()
            .any(|p| p["pid"] == event["owner_pid"] && p["team"] == event["team"])
        {
            return Err("Post-match death owner is not an observed player".into());
        }
        event["owner_color"] = color(&event["owner_color"]);
        event["icon"] = icon(&source["icon"]);
        events.push(event);
    }
    let mut resources = Vec::new();
    for sample in array(&value["resource_timeline"], 20000)? {
        let sample = row(sample, &["tick", "at", "team", "minerals", "gas"])?;
        timed(&sample, ticks, timeline)?;
        number(&sample["team"], 0.0, team_max, true)?;
        for key in ["minerals", "gas"] {
            if !sample[key].is_null() {
                number(&sample[key], 0.0, SAFE, true)?;
            }
        }
        resources.push(sample);
    }
    let story = &value["story"];
    if story["schema_version"] != 1 {
        return Err("Post-match lifecycle facts are unavailable".into());
    }
    let mut story_events = Vec::new();
    for event in array(&story["events"], 60000)? {
        let source = event;
        let mut event = row(
            event,
            &[
                "tick",
                "sequence",
                "kind",
                "tag",
                "unit",
                "owner_pid",
                "ready",
                "hallucination",
                "x",
                "y",
                "position_tick",
                "position_basis",
                "position_epoch",
                "previous_owner_pid",
                "eligible",
                "killer_pid",
                "killer_tag",
                "enemy_kill_candidate",
                "upgrade",
                "count",
                "team",
                "owner_name",
                "owner_color",
                "category",
                "at",
            ],
        )?;
        timed(&event, ticks, timeline)?;
        coordinates(&event)?;
        actor_fields(&event, ticks, team_max)?;
        if !event["kind"].as_str().is_some_and(|k| {
            [
                "spawn", "ready", "type", "owner", "death", "retire", "upgrade",
            ]
            .contains(&k)
        }) {
            return Err("Unknown post-match lifecycle event".into());
        }
        event["owner_color"] = color(&event["owner_color"]);
        event["icon"] = icon(&source["icon"]);
        story_events.push(event);
    }
    let mut economy = Vec::new();
    if let Some(raw) = value.get("economy") {
        for row_value in array(raw, 20000)? {
            let mut item = row(
                row_value,
                &[
                    "tick",
                    "pid",
                    "gas",
                    "minerals",
                    "mineral_rate",
                    "gas_rate",
                    "lost_minerals",
                    "lost_gas",
                    "forces_minerals",
                    "forces_gas",
                    "used",
                    "cap",
                    "workers",
                ],
            )?;
            number(&item["tick"], 0., ticks, true)?;
            if !item["pid"].as_u64().is_some_and(|p| pids.contains(&p)) {
                return Err("Unknown economy player".into());
            }
            // FoodMade totals all providers, including excess depots, pylons
            // and overlords. Never truncate actual supply used or team totals.
            if item["cap"].as_u64().is_some_and(|n| n > 200 * 4096) {
                item["cap"] = json!(200 * 4096);
            }
            economy.push(item);
        }
    }
    let mut production = Vec::new();
    if let Some(raw) = story.get("production") {
        for order in array(raw, 20000)? {
            let item = row(
                order,
                &["pid", "kind", "name", "start", "end", "queued", "count"],
            )?;
            let start = number(&item["start"], 0., ticks, true)?;
            number(&item["end"], start + 1., ticks + 1., true)?;
            number(&item["count"], 1., 2., true)?;
            if !item["pid"].as_u64().is_some_and(|p| pids.contains(&p))
                || !matches!(item["kind"].as_str(), Some("unit" | "building" | "upgrade"))
                || !item["queued"].is_boolean()
                || !item["name"].as_str().is_some_and(|s| {
                    !s.is_empty()
                        && s.len() <= 96
                        && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
                })
            {
                return Err("Invalid production order".into());
            }
            production.push(item);
        }
    }
    let mut targets = Vec::new();
    if let Some(raw) = story.get("targets") {
        for point in array(raw, 10000)? {
            let item = row(point, &["tag", "owner_pid", "x", "y", "tick"])?;
            for axis in ["x", "y"] {
                number(&item[axis], 0., 4096., false)?;
            }
            number(&item["tick"], 0., ticks, true)?;
            number(&item["tag"], 0., SAFE, true)?;
            if !item["owner_pid"]
                .as_u64()
                .is_some_and(|p| pids.contains(&p))
            {
                return Err("Unknown target owner".into());
            }
            targets.push(item);
        }
    }
    let mut deposits = Vec::new();
    if let Some(raw) = story.get("deposits") {
        for point in array(raw, 1024)? {
            if !matches!(point["kind"].as_str(), Some("minerals" | "gas")) {
                return Err("Invalid resource type".into());
            }
            let point = row(point, &["kind", "x", "y"])?;
            for axis in ["x", "y"] {
                number(&point[axis], -1_000_000., 1_000_000., false)?;
            }
            deposits.push(point);
        }
    }
    let movement = &story["movement"];
    if movement["schema_version"] != 1 {
        return Err("Post-match movement facts are unavailable".into());
    }
    let mut samples = Vec::new();
    for sample in array(&movement["samples"], 40000)? {
        let mut sample = row(
            sample,
            &[
                "tick",
                "sequence",
                "sample_index",
                "hallucination",
                "tag",
                "owner_pid",
                "unit",
                "category",
                "x",
                "y",
                "position_epoch",
                "gap_ticks",
                "can_connect",
                "team",
                "owner_name",
                "owner_color",
                "at",
            ],
        )?;
        timed(&sample, ticks, timeline)?;
        coordinates(&sample)?;
        actor_fields(&sample, ticks, team_max)?;
        number(&sample["x"], -1_000_000., 1_000_000., false)?;
        number(&sample["y"], -1_000_000., 1_000_000., false)?;
        sample["owner_color"] = color(&sample["owner_color"]);
        samples.push(sample);
    }
    if story_events.len() + samples.len() > 60000 {
        return Err("Post-match lifecycle and movement exceed 60000 events".into());
    }
    let bounds = if story["bounds"].is_null() {
        Value::Null
    } else {
        let bounds = row(&story["bounds"], &["min_x", "max_x", "min_y", "max_y"])?;
        for key in ["min_x", "max_x", "min_y", "max_y"] {
            number(&bounds[key], -1_000_000.0, 1_000_000.0, false)?;
        }
        if bounds["min_x"].as_f64() > bounds["max_x"].as_f64()
            || bounds["min_y"].as_f64() > bounds["max_y"].as_f64()
        {
            return Err("Invalid post-match bounds".into());
        }
        bounds
    };
    let mut mapped_movement = row(
        movement,
        &[
            "schema_version",
            "status",
            "basis",
            "sampled_units",
            "unknown_samples",
            "game_clock_hz",
            "max_connect_ticks",
            "fresh_ticks",
            "max_connect_distance",
            "cargo",
            "reason",
        ],
    )?;
    mapped_movement["samples"] = json!(samples);
    number(&mapped_movement["game_clock_hz"], 0.1, 100., false)?;
    mapped_movement["max_connect_ticks"] = json!(480);
    mapped_movement["fresh_ticks"] = json!(240);
    mapped_movement["max_connect_distance"] = json!(16);
    let base_build = value["base_build"]
        .as_u64()
        .filter(|n| (1..=9_999_999).contains(n));
    let patch = value["patch"].as_str().filter(|v| {
        v.len() <= 11
            && v.split('.').count() == 3
            && v.split('.').all(|part| {
                !part.is_empty() && part.len() <= 3 && part.bytes().all(|b| b.is_ascii_digit())
            })
    });
    let map_sha = value["map_sha256"].as_str().filter(|v| {
        v.len() == 64
            && v.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    });
    let result = json!({"id":id,"animation":"fountain","duration":duration,"timeline_seconds":timeline,"flight_seconds":value["flight_seconds"],"game_seconds":value["game_seconds"],"elapsed_gameloops":value["elapsed_gameloops"],"map_sha256":map_sha,
        "patch":patch,"base_build":base_build,"blizzard_map":value["blizzard_map"]==true,
        "map":text(&value["map"],256)?,"unscaled":value["unscaled"]==true,"players":players,"teams":teams,"events":events,"resource_timeline":resources,"economy":economy,
        "resource_basis":text(&value["resource_basis"],512)?,"excluded":number(&value["excluded"],0.0,SAFE,true)?,"policy":"enemy_kill_candidates_not_verified_combat_losses",
        "map_background":{"status":"unavailable","reason":"Local map image is unavailable; observed tracker geometry is shown"},
        "story":{"schema_version":1,"tracker_revision":tracker_revision(value),"deposits":deposits,"targets":targets,"production":production,"events":story_events,"bounds":bounds,"basis":"tracker_events_not_continuous_positions","movement":mapped_movement}});
    if serde_json::to_vec(&result)
        .map_err(|e| e.to_string())?
        .len()
        > MAX_BYTES
    {
        return Err("Public post-match facts exceed 16 MiB".into());
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    pub fn fixture() -> Value {
        serde_json::from_str::<Value>(include_str!("../../tests/fixtures/postmatch-review.json"))
            .unwrap()["payload"]
            .clone()
    }
    #[test]
    fn public_failures_identify_the_stage_without_echoing_private_paths() {
        for (error, expected) in [
            (
                "decode: Replay analysis timed out after 45 seconds.",
                "timeout",
            ),
            (
                "decode: Replay analysis requires a supported modern scaled Faster game clock",
                "unsupported_clock",
            ),
            (
                "projection: Invalid post-match numeric fact",
                "invalid_facts",
            ),
            (
                "storage: sqlite error C:/private/person/profile.sqlite",
                "storage_error",
            ),
            (
                "decode: Cannot find module C:/private/person/node_modules/pkg",
                "decode_failed",
            ),
            (
                "source: Cannot read C:/private/person/replay",
                "source_unavailable",
            ),
        ] {
            for language in ["ru", "en", "de"] {
                let (code, message) = failure_message(error, language);
                assert_eq!(code, expected);
                assert!(!message.contains("private"));
                assert!(!message.contains("C:/"));
            }
        }
    }
    #[test]
    fn native_projection_accepts_tracker_fixture_and_removes_private_or_external_fields() {
        let mut input = fixture();
        input["replayPath"] = json!("C:/private/source.SC2Replay");
        input["events"][0]["path"] = json!("C:/private/icon.png");
        input["events"][0]["icon"] = json!("https://external.invalid/icon.png");
        let result = sanitize(&input, &"a".repeat(64)).unwrap();
        assert_eq!(result["id"], "a".repeat(64));
        assert!(result.get("replayPath").is_none());
        assert!(result["events"][0].get("path").is_none());
        assert!(result["events"][0]["icon"].is_null());
        assert_eq!(result["map_background"]["status"], "unavailable");
        let mut invalid = input.clone();
        invalid["events"][0]["team"] = json!(2);
        assert!(sanitize(&invalid, &"b".repeat(64)).is_err());
        invalid = input;
        invalid["story"]["events"][0]["tag"] = json!("wrong");
        assert!(sanitize(&invalid, &"b".repeat(64)).is_err());
    }
    #[test]
    fn projection_preserves_ffa_teams_and_rejects_unknown_team_indices() {
        let mut input = fixture();
        input["teams"]
            .as_array_mut()
            .unwrap()
            .extend([json!({"label":"Third"}), json!({"label":"Fourth"})]);
        input["players"].as_array_mut().unwrap().extend([
            json!({"pid":15,"team":2,"name":"Third","color":"#123456"}),
            json!({"pid":16,"team":3,"name":"Fourth","color":"#abcdef"}),
        ]);
        input["events"][0]["owner_pid"] = json!(15);
        input["events"][0]["team"] = json!(2);
        let output = sanitize(&input, &"d".repeat(64)).unwrap();
        assert_eq!(output["teams"].as_array().unwrap().len(), 4);
        assert_eq!(output["events"][0]["team"], 2);
        input["events"][0]["team"] = json!(4);
        assert!(sanitize(&input, &"d".repeat(64)).is_err());
        input["events"][0]["team"] = json!(2);
        input["players"].as_array_mut().unwrap().pop();
        assert!(sanitize(&input, &"d".repeat(64)).is_err());
    }
    #[test]
    fn only_long_duels_refresh_for_local_mechanics_and_never_export_raw_commands() {
        let id = "8".repeat(64);
        let mut raw = fixture();
        raw["patch"] = json!("5.0.17");
        raw["blizzard_map"] = json!(true);
        for player in raw["players"].as_array_mut().unwrap() {
            player["human"] = json!(true);
            player["race"] = json!("Zerg");
        }
        raw["story"]["tracker_revision"] = json!(7);
        raw["players"][0]["opening_mechanics"] = json!({"estimate":4200,"groups":4,
            "active_windows":24,"spaced_commands":140,"camera_commands":22,"raw":"private"});
        let old = sanitize(&raw, &id).unwrap();
        assert!(!tracker_current(&old));
        assert!(old["players"][0].get("opening_mechanics").is_none());
        raw["patch"] = json!("5.0.16");
        assert!(tracker_current(&raw));
        raw["patch"] = json!("5.0.17");
        raw["elapsed_gameloops"] = json!(5375);
        assert!(tracker_current(&raw));
        raw["elapsed_gameloops"] = json!(5376);
        assert!(!tracker_current(&raw));
        // Restore the original duration before checking the whole event timeline.
        raw["elapsed_gameloops"] = fixture()["elapsed_gameloops"].clone();
        raw["story"]["tracker_revision"] = json!(8);
        let fresh = sanitize(&raw, &id).unwrap();
        assert!(tracker_current(&fresh));
        let data = crate::analysis::project(sanitize(&fresh, &id).unwrap());
        let result = &data["players"][0]["opening_mechanics"];
        assert_eq!(result["estimate"], 4200);
        assert!(result.get("raw").is_none());
        raw["players"][0]["opening_mechanics"]["estimate"] = json!(20000);
        assert!(
            sanitize(&raw, &id).unwrap()["players"][0]
                .get("opening_mechanics")
                .is_none()
        );
    }

    #[test]
    fn only_ambiguous_v4_replays_need_the_new_build_field() {
        let id = "3".repeat(64);
        let mut raw = fixture();
        raw["story"]["tracker_revision"] = json!(4);
        raw["patch"] = json!("5.0.17");
        assert!(tracker_current(&sanitize(&raw, &id).unwrap()));
        raw["patch"] = json!("5.0.16");
        assert!(!tracker_current(&sanitize(&raw, &id).unwrap()));
        raw["story"]["tracker_revision"] = json!(TRACKER_REVISION);
        raw["base_build"] = json!(97425);
        let facts = sanitize(&raw, &id).unwrap();
        assert!(tracker_current(&facts));
        let data = crate::analysis::project(sanitize(&facts, &id).unwrap());
        assert_eq!(data["base_build"], 97425);
        for bad in [json!(-1), json!(0), json!(10_000_000), json!("97425")] {
            raw["base_build"] = bad;
            assert!(sanitize(&raw, &id).unwrap()["base_build"].is_null());
        }
    }

    #[test]
    fn individual_losses_survive_projection_and_only_old_team_games_need_refresh() {
        let id = "3".repeat(64);
        let mut raw = fixture();
        raw["story"]["tracker_revision"] = json!(5);
        assert!(tracker_current(&sanitize(&raw, &id).unwrap()));
        raw["players"].as_array_mut().unwrap().push(json!({
            "pid": 23, "team": 0, "name": "Ally"
        }));
        assert!(!tracker_current(&sanitize(&raw, &id).unwrap()));
        raw["story"]["tracker_revision"] = json!(TRACKER_REVISION);
        raw["economy"] = json!([{
            "tick": 100, "pid": 23, "lost_minerals": 200, "lost_gas": 0, "ignored": "private"
        }]);
        let facts = sanitize(&raw, &id).unwrap();
        assert!(tracker_current(&facts));
        let data = crate::analysis::project(sanitize(&facts, &id).unwrap());
        assert_eq!(data["economy"][0]["lost_minerals"], 200);
        assert_eq!(data["economy"][0]["lost_gas"], 0);
        assert!(data["economy"][0].get("ignored").is_none());
        raw["economy"][0]["lost_gas"] = json!(-5);
        assert!(sanitize(&raw, &id).is_err());
    }

    #[test]
    fn supply_capacity_is_per_player_and_does_not_change_supply_used() {
        let mut raw = fixture();
        let pid = raw["players"][0]["pid"].clone();
        raw["economy"] = json!([
            {"tick":1,"pid":pid,"used":201 * 4096,"cap":212 * 4096},
            {"tick":2,"pid":pid,"used":145 * 4096,"cap":204 * 4096},
            {"tick":3,"pid":pid,"used":145 * 4096,"cap":138 * 4096}
        ]);
        let data = sanitize(&raw, &"d".repeat(64)).unwrap();
        assert_eq!(data["economy"][0]["used"], 201 * 4096);
        assert_eq!(data["economy"][0]["cap"], 200 * 4096);
        assert_eq!(data["economy"][1]["cap"], 200 * 4096);
        assert_eq!(data["economy"][2]["cap"], 138 * 4096);
    }

    #[test]
    fn production_projection_is_bounded_and_only_contains_supported_order_fields() {
        let mut raw = fixture();
        let id = "3".repeat(64);
        raw["story"]["tracker_revision"] = json!(4);
        raw["story"]["production"] = json!([{
            "pid":raw["players"][0]["pid"],"name":"Stimpack","kind":"upgrade","count":1,
            "start":12,"end":95,"queued":false,"ignored":"private path"
        }]);
        let valid = sanitize(&raw, &id).unwrap();
        let data = crate::analysis::project(sanitize(&valid, &id).unwrap());
        assert_eq!(data["story"]["production"][0]["name"], "Stimpack");
        assert_eq!(data["story"]["production"][0]["queued"], false);
        assert!(data["story"]["production"][0].get("ignored").is_none());
        for (field, val) in [
            ("start", json!(95)),
            ("end", json!(0)),
            ("pid", json!(123)),
            ("queued", json!("false")),
            ("kind", json!("attack")),
            ("name", json!("../path")),
            ("count", json!(0)),
        ] {
            let mut bad = raw.clone();
            bad["story"]["production"][0][field] = val;
            assert!(sanitize(&bad, &id).is_err(), "{field}");
        }
    }

    #[test]
    fn old_facts_refresh_once_without_changing_the_replay_key_or_losing_illusion_flags() {
        let root = tempfile::tempdir().unwrap();
        let store = crate::storage::Store::open(root.path().to_path_buf()).unwrap();
        let id = "e".repeat(64);
        let mut raw = fixture();
        raw["story"]
            .as_object_mut()
            .unwrap()
            .remove("tracker_revision");
        let old = sanitize(&raw, &id).unwrap();
        let latest = json!({"id":id,"startedAt":2000});
        store.save_postmatch(&id, &old, &latest).unwrap();
        raw["story"]["tracker_revision"] = json!(2);
        raw["story"]["events"][0]["hallucination"] = json!("true");
        assert!(sanitize(&raw, &id).is_err());
        raw["story"]["events"][0]["hallucination"] = json!(true);
        let next = sanitize(&raw, &id).unwrap();
        store.save_postmatch(&id, &next, &latest).unwrap();
        store.save_postmatch(&id, &old, &latest).unwrap();
        let cached = store.postmatch_facts(&id).unwrap().unwrap();
        assert_eq!(tracker_revision(&cached), 2);
        raw["story"]["tracker_revision"] = json!(3);
        raw["players"][0]["human"] = json!(true);
        raw["players"][0]["apm"] = json!(167);
        raw["players"][0]["replay_mmr"] = json!(4175);
        raw["players"][0]["region"] = json!("EU");
        raw["players"][0]["trade"] = json!({"tick":1,"destroyed":200,"lost":175,"other":"secret"});
        raw["players"][1]["region"] = json!("untrusted");
        raw["players"][1]["apm"] = json!(-10);
        raw["players"][1]["replay_mmr"] = json!("4000");
        let current = sanitize(&raw, &id).unwrap();
        store.save_postmatch(&id, &current, &latest).unwrap();
        store.save_postmatch(&id, &next, &latest).unwrap();
        let cached = store.postmatch_facts(&id).unwrap().unwrap();
        assert_eq!(tracker_revision(&cached), 3);
        let projected = crate::analysis::project(sanitize(&cached, &id).unwrap());
        assert_eq!(projected["players"][0]["apm"], 167);
        assert_eq!(projected["players"][0]["replay_mmr"], 4175);
        assert_eq!(projected["players"][0]["region"], "EU");
        assert_eq!(
            projected["players"][0]["trade"],
            json!({"tick":1,"destroyed":200,"lost":175})
        );
        assert!(projected["players"][1]["apm"].is_null());
        assert!(projected["players"][1]["replay_mmr"].is_null());
        assert!(projected["players"][1]["region"].is_null());
        assert_eq!(projected["id"], id);
        assert_eq!(projected["story"]["events"][0]["hallucination"], true);
    }
    #[test]
    fn immutable_cache_survives_restart_but_clear_stats_removes_all_postmatch_data() {
        let root = tempfile::tempdir().unwrap();
        let store = crate::storage::Store::open(root.path().to_path_buf()).unwrap();
        let id = "c".repeat(64);
        let facts = sanitize(&fixture(), &id).unwrap();
        store
            .save_postmatch(
                &id,
                &facts,
                &json!({"id":id,"matchId":"m1","startedAt":1000}),
            )
            .unwrap();
        let mut changed = facts.clone();
        changed["map"] = json!("changed");
        store
            .save_postmatch(
                &id,
                &changed,
                &json!({"id":id,"matchId":"m1","startedAt":2000}),
            )
            .unwrap();
        assert_eq!(
            store.postmatch_facts(&id).unwrap().unwrap()["map"],
            facts["map"]
        );
        drop(store);
        let store = crate::storage::Store::open(root.path().to_path_buf()).unwrap();
        assert_eq!(store.postmatch_latest().unwrap()["startedAt"], 2000);
        store.handle("clearStats", Value::Null).unwrap();
        assert!(store.postmatch_facts(&id).unwrap().is_none());
        assert!(store.postmatch_latest().unwrap().is_null());
    }
}
