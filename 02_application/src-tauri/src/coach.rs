//! One explicit, non-streaming request per user action. The WebView selects a
//! replay and player, never the API destination, prompt, key or input statistics.
#[cfg(test)]
mod archive;
mod build_order;
mod evidence;
mod level;
mod model;
mod provider;
mod report;
mod usage;
pub(crate) use model::{Provider, RouterChoice};
#[cfg(test)]
use provider::outbound;
#[cfg(feature = "desktop")]
use provider::send;
#[cfg(feature = "desktop")]
pub(crate) use provider::{check_key, refresh};
mod opening;
mod skill;
mod spatial;
pub(crate) mod tags;
mod trade_windows;
use crate::storage::Store;
use evidence::{clock, kind, race, side};
use model::{MODELS, Model};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};

const LANGUAGE: &str = "coach_language";
const HISTORY: &str = "coach_storage";
const LIMIT: usize = 32;
const INVALID: &str = "coach_invalid";
const STALE: &str = "replay_changed";
struct Review {
    request: Value,
    references: Vec<u64>,
    fights: Vec<(u64, u64, u64)>,
    lost: bool,
    times: Vec<String>,
    build_times: Vec<String>,
    levels: level::Plan,
    position_summary: bool,
    tracker_revision: i64,
}

fn rows(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn locale(language: &str) -> Result<&'static str, String> {
    match language {
        "ru" => Ok("Russian"),
        "de" => Ok("German"),
        "en" => Ok("English"),
        _ => Err(LANGUAGE.into()),
    }
}

pub(crate) fn preferences(store: &Store) -> Result<Value, String> {
    let settings = store.coach_preferences().map_err(|_| HISTORY)?;
    let routes = model::router_choices(store)?;
    let models = MODELS
        .iter()
        .map(Model::view)
        .chain(routes.iter().map(RouterChoice::view))
        .collect::<Vec<_>>();
    let model = settings["model"]
        .as_str()
        .filter(|id| model::find(id).is_ok())
        .unwrap_or(MODELS[0].id);
    let tag_model = settings["tagModel"]
        .as_str()
        .filter(|id| model::find(id).is_ok());
    let language = settings["language"].as_str().filter(|l| locale(l).is_ok());
    Ok(
        json!({"model":model,"tagModel":tag_model,"models":models,"language":language,"skill":skill::VERSION}),
    )
}

#[cfg(feature = "desktop")]
pub(crate) fn status(store: &Store, offline: bool) -> Result<Value, String> {
    let mut status = preferences(store)?;
    let mut providers = serde_json::Map::new();
    for provider in model::PROVIDERS {
        providers.insert(
            provider.id().to_owned(),
            json!(crate::credentials::status(store, provider)?),
        );
    }
    let selected = model::find(status["model"].as_str().ok_or("coach_model")?)?.provider;
    status["state"] = providers[selected.id()].clone();
    status["providers"] = json!(providers);
    status["offline"] = json!(offline);
    Ok(status)
}

pub(crate) fn save_preferences(store: &Store, input: &Value) -> Result<(), String> {
    let model = model::available(store, input["model"].as_str().ok_or("coach_model")?)?;
    let language = input["language"].as_str().ok_or(LANGUAGE)?;
    locale(language)?;
    let tag = match &input["tagModel"] {
        Value::Null => None,
        Value::String(id) => Some(model::available(store, id)?.id),
        _ => return Err("coach_model".into()),
    };
    store
        .save_coach_preferences(model.id, language, tag)
        .map_err(|_| HISTORY.into())
}

fn scope(id: &str, pid: u64, language: &str) -> Result<String, String> {
    if id.len() != 64 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(STALE.into());
    }
    locale(language)?;
    Ok(format!("{}:{id}:{pid}:{language}", skill::VERSION))
}

pub(crate) fn history(
    store: &Store,
    id: &str,
    pid: u64,
    language: &str,
) -> Result<Vec<Value>, String> {
    let mut runs = store
        .coach_runs(&scope(id, pid, language)?)
        .map_err(|_| HISTORY)?;
    // A paid review belongs to the player even after its prompt is retired.
    // The UI can display the smaller v1 response alongside current reviews.
    for version in [
        "v3.0", "v2.6", "v2.5", "v2.4", "v2.3", "v2.2", "v2.1", "v2.0", "v1.1", "v1.0",
    ] {
        if runs.len() >= 50 {
            break;
        }
        let older = store
            .coach_runs(&format!("{version}:{id}:{pid}:{language}"))
            .map_err(|_| HISTORY)?;
        runs.extend(older.into_iter().take(50 - runs.len()));
    }
    Ok(runs)
}

// Round an observation down to the last actual statistics sample, never
// extrapolate time spent supply-blocked or how the player used resources.
fn economy(facts: &Value, pid: u64, hz: f64) -> Vec<Value> {
    let samples: Vec<_> = rows(&facts["economy"])
        .iter()
        .filter(|e| e["pid"] == pid)
        .collect();
    let mut snapshots = Vec::new();
    for seconds in [180, 360, 540, 720, 900, 1200, 1500, 1800] {
        let tick = seconds as f64 * hz;
        if tick > facts["elapsed_gameloops"].as_f64().unwrap_or_default() {
            break;
        }
        let Some(s) = samples.iter().rev().find(|e| {
            e["tick"]
                .as_f64()
                .is_some_and(|t| t <= tick && t + hz * 15. >= tick)
        }) else {
            continue;
        };
        snapshots.push(json!({
            "at":clock(s["tick"].as_f64().unwrap_or_default()/hz),
            "bank_minerals":s["minerals"].as_u64(),"bank_gas":s["gas"].as_u64(),
            "minerals_per_minute":s["mineral_rate"].as_u64(),"gas_per_minute":s["gas_rate"].as_u64(),
            "supply_used":s["used"].as_u64().map(|n|n as f64/4096.),
            "supply_cap":s["cap"].as_u64().map(|n|n as f64/4096.)
        }));
    }
    snapshots
}

#[cfg(test)]
fn prepare(facts: &Value, pid: u64, language: &str, model: &Model) -> Result<Review, String> {
    prepare_with_positions(facts, pid, language, model, None)
}

fn prepare_with_positions(
    facts: &Value,
    pid: u64,
    language: &str,
    model: &Model,
    positions: Option<&[u8]>,
) -> Result<Review, String> {
    let locale = locale(language)?;
    let player = rows(&facts["players"])
        .iter()
        .find(|p| p["pid"] == pid)
        .ok_or(STALE)?;
    let team = player["team"].as_u64().ok_or(STALE)?;
    let result = player["result"]
        .as_str()
        .filter(|v| matches!(*v, "win" | "loss"));
    let seconds = facts["game_seconds"]
        .as_f64()
        .filter(|v| *v > 0.)
        .ok_or(STALE)?;
    let hz = facts["elapsed_gameloops"]
        .as_f64()
        .filter(|v| *v > 0.)
        .ok_or(STALE)?
        / seconds;
    let bases = opening::Bases::new(facts, hz);
    let mut skill = skill::load(facts, player, pid, hz, &bases);
    let identify = |e: &Value| side(e, pid, team);
    let losses = rows(&facts["events"]);
    let mut total = BTreeMap::<_, BTreeMap<_, usize>>::new();
    for e in losses {
        *total
            .entry(identify(e))
            .or_default()
            .entry(kind(e))
            .or_default() += 1;
    }
    let mut selected: Vec<_> = rows(&facts["battles"])
        .iter()
        .filter(|b| !rows(&b["losses"]).is_empty())
        .collect();
    let battle_count = selected.len();
    selected.sort_by_key(|b| std::cmp::Reverse(rows(&b["losses"]).len()));
    // Reserve room for smaller worker raids and town-hall losses. A fight
    // involving dozens of cheap units need not be the only useful evidence.
    let mut important = HashSet::new();
    let early = opening::highlights(facts, hz).map(|battle| battle.and_then(|b| b["id"].as_u64()));
    if let Some(id) = early[1] {
        important.insert(id);
    }
    for b in selected.iter().take(6) {
        if important.len() >= 6 {
            break;
        }
        if let Some(id) = b["id"].as_u64() {
            important.insert(id);
        }
    }
    if selected.len() > LIMIT {
        selected[LIMIT - 8..].sort_by_key(|b| {
            std::cmp::Reverse(
                rows(&b["losses"])
                    .iter()
                    .filter_map(|n| losses.get(n.as_u64()? as usize))
                    .filter(|e| {
                        matches!(
                            kind(e),
                            "Drone"
                                | "DroneBurrowed"
                                | "SCV"
                                | "Probe"
                                | "Nexus"
                                | "Hatchery"
                                | "Lair"
                                | "Hive"
                                | "CommandCenter"
                                | "OrbitalCommand"
                                | "PlanetaryFortress"
                        )
                    })
                    .count(),
            )
        });
        // Preserve the opening even when the last half has dozens of fights.
        selected.sort_by_key(|b| !early.contains(&b["id"].as_u64()));
        selected.truncate(LIMIT);
    }
    selected.sort_by_key(|b| b["start"].as_u64());
    let movement =
        positions.and_then(|data| spatial::summarize(data, facts, team, hz, &selected, &important));
    let before = evidence::forces(facts, pid, team, &selected, &important);
    let mut references = vec![0];
    let mut battles = Vec::new();
    for battle in selected {
        let id = battle["id"].as_u64().ok_or(STALE)?;
        let mut units = BTreeMap::<_, BTreeMap<_, usize>>::new();
        for index in rows(&battle["losses"]) {
            let e = losses
                .get(index.as_u64().ok_or(STALE)? as usize)
                .ok_or(STALE)?;
            *units
                .entry(identify(e))
                .or_default()
                .entry(kind(e))
                .or_default() += 1;
        }
        references.push(id);
        let start = battle["start"].as_u64().ok_or(STALE)?;
        let mut row = json!({"battle":id,
            "from":clock(start as f64/hz),
            "to":clock(battle["end"].as_f64().ok_or(STALE)?/hz),
            "losses":units});
        if start as f64 <= opening::SECONDS * hz
            && let Some(loss) = rows(&battle["losses"])
                .iter()
                .filter_map(|index| losses.get(index.as_u64()? as usize))
                .min_by_key(|e| e["tick"].as_u64())
            && let Some(zone) = bases.zone(loss, pid)
        {
            row["first_loss_zone"] = json!(zone);
        }
        if let Some(snapshot) = before.get(&start) {
            if important.contains(&id)
                && let Some(roster) = &snapshot.army
            {
                row["whole_map_army_before"] = roster.clone();
            }
            if start > 1
                && units
                    .get("you")
                    .is_some_and(|losses| losses.keys().any(|name| evidence::is_worker(name)))
            {
                row["your_workers_before"] = json!(snapshot.workers);
            }
        }
        battles.push(row);
    }
    let mut resources = BTreeMap::new();
    for e in rows(&facts["resource_timeline"]) {
        if let Some(t) = e["team"].as_u64() {
            let minerals = e["minerals"].as_u64();
            let gas = e["gas"].as_u64();
            let total = minerals.zip(gas).and_then(|(m, g)| m.checked_add(g));
            resources.insert(
                t,
                json!({"own_team":t==team,"minerals":minerals,"gas":gas,
                "total":total, "at":e["tick"].as_f64().map(|n|clock(n/hz))}),
            );
        }
    }
    let mut input = skill.context;
    let levels = level::collect(facts, pid, team, hz, movement.as_ref(), &mut input);
    if let Err(reason) = &levels {
        input["performance"] = json!({"unavailable":reason});
    } else {
        let windows = trade_windows::collect(facts, team, hz, &references);
        if !windows.is_empty() {
            input["performance"]["trade_windows"] = json!(windows);
        }
        skill.instructions.push_str(skill::LEVELS);
    }
    let position_summary = movement.is_some();
    if let Some(summary) = movement {
        input["position_summary"] = summary.data;
        skill.instructions.push('\n');
        skill.instructions.push_str(spatial::GUIDANCE);
    }
    input["duration"] = json!(clock(seconds));
    input["player_count"] = json!(rows(&facts["players"]).len());
    input["your_result"] = json!(result);
    input["your_race"] = json!(race(player));
    input["your_economy"] = json!(economy(facts, pid, hz));
    input["team_resource_losses"] = json!(resources.into_values().collect::<Vec<_>>());
    input["total_unit_losses"] = json!(total);
    input["engagements_with_losses"] = json!(battle_count);
    input["selected_engagements"] = json!(battles);
    if let Some(terms) = skill::localized_terms(language, &input) {
        skill.instructions.push('\n');
        skill.instructions.push_str(&terms);
    }
    let lost = result == Some("loss");
    if lost {
        skill
            .instructions
            .push_str(include_str!("../skills/sc2-replay-coach/loss.md"));
    } else {
        skill.instructions.push_str("\nDo not give a rescue strategy, speculative comeback or play-from-behind plan. Coach execution, including mistakes in a win. Treat an unknown outcome as unknown.\n");
    }
    skill.instructions.push_str(&format!(
        "\n\nWrite all player-facing prose exclusively in {locale}, including decisions, assessments, practice tables and drill. Use idiomatic {locale} SC2 vocabulary throughout. Preserve JSON keys, enum values, M:SS times and valid battle ids."
    ));
    let times = report::timeline(&input, seconds);
    let fights = rows(&input["selected_engagements"])
        .iter()
        .filter_map(|b| {
            Some((
                b["battle"].as_u64()?,
                evidence::seconds(&b["from"])?,
                evidence::seconds(&b["to"])?,
            ))
        })
        .collect();
    let build_times = build_order::anchors(&input);
    let mut schema = report::schema(&times, &references, lost, &build_times);
    if let Ok(plan) = &levels {
        schema["properties"]["player_levels"] = plan.schema();
        schema["required"]
            .as_array_mut()
            .unwrap()
            .push(json!("player_levels"));
    }
    // Allow room for the practice tables and a short assessment per player.
    let subjects = input["performance"]["players"]
        .as_object()
        .map_or(0, |p| p.len());
    let request = json!({
        "model":model.id, "store":false, "service_tier":"default", "reasoning":{"effort":"low"},"max_output_tokens":8000 + 300 * subjects,
        "instructions":skill.instructions, "input":input.to_string(),
        "text":{"format":{"type":"json_schema","name":"replay_review","strict":true,"schema":schema}}
    });
    Ok(Review {
        request,
        references,
        fights,
        lost,
        times,
        build_times,
        levels,
        position_summary,
        tracker_revision: crate::postmatch::tracker_revision(facts),
    })
}

fn bounded(text: &Value, max: usize) -> Result<&str, String> {
    text.as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.chars().count() <= max)
        .ok_or_else(|| INVALID.into())
}
fn response_object(response: &Value) -> Result<Value, String> {
    let text = provider::completion(response).ok_or(INVALID)?;
    serde_json::from_str(&text).map_err(|_| INVALID.into())
}

fn parse(response: &Value, review: &Review) -> Result<Value, String> {
    let result = response_object(response)?;
    let mut report = report::parse(&result, review)?;
    report["optimization"] = build_order::parse(&result["optimization"], &review.build_times)?;
    report["player_levels"] = match &review.levels {
        Ok(plan) => plan.parse(&result["player_levels"])?,
        Err(reason) => json!({"unavailable":reason}),
    };
    Ok(report)
}

fn check_status(code: u16) -> Result<(), &'static str> {
    match code {
        200 => Ok(()),
        401 => Err("coach_auth"),
        403 | 404 => Err("coach_access"),
        429 => Err("coach_limit"),
        _ => Err("coach_unavailable"),
    }
}

fn record(
    store: &Store,
    id: &str,
    scope: &str,
    response: &Value,
    review: &Review,
    model: &Model,
) -> Result<Value, String> {
    let usage = model.usage(response);
    let event = uuid::Uuid::new_v4().to_string();
    let at = crate::domain::now();
    let tracked = store
        .log_usage(&event, &at, "review", model.id, &json!(usage))
        .is_ok();
    let content = parse(response, review);
    if content.is_err() && usage.is_none() {
        return Err(INVALID.into());
    }
    // Even an incomplete paid response can carry useful usage data. Do not
    // retain invalid text, raw API results, request bodies or credentials.
    let mut run = json!({"id":event, "model":model.id, "tracked":tracked, "skill":skill::VERSION,
        "createdAt":at,"positionSummary":review.position_summary,
        "trackerRevision":review.tracker_revision,"usage":usage,"review":content.ok(),"saved":true});
    if !store.save_coach_run(id, scope, &run).unwrap_or(false) {
        run["saved"] = json!(false);
    }
    Ok(run)
}

// The local preview and a paid review use exactly the same evidence.
// Keep the two paths separate after preparation. In particular a preview
// never needs a credential, a network client or a persisted history row.
#[cfg(feature = "desktop")]
async fn prepare_cached(
    store: &Store,
    facts: Value,
    id: &str,
    pid: u64,
    language: &str,
    model_id: &str,
) -> Result<Review, String> {
    // Limit memory when switching players quickly on a long replay.
    static DECODE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _job = DECODE.lock().await;
    #[cfg(windows)]
    let cache = (store.root().to_path_buf(), id.to_owned());
    let language = language.to_owned();
    let model_id = model_id.to_owned();
    // Reading a previously completed file is optional and never launches SC2.
    // Decoding millions of samples must not occupy the UI/async executor.
    tokio::task::spawn_blocking(move || {
        #[cfg(windows)]
        let positions = crate::motion::load_cached(&cache.0, &cache.1).ok();
        #[cfg(not(windows))]
        let positions: Option<Vec<u8>> = None;
        prepare_with_positions(
            &facts,
            pid,
            &language,
            &model::find(&model_id)?,
            positions.as_deref(),
        )
    })
    .await
    .map_err(|_| INVALID)?
}

#[cfg(feature = "desktop")]
pub(crate) async fn preview(
    store: &Store,
    facts: Value,
    pid: u64,
    language: &str,
    model_id: &str,
) -> Result<Value, String> {
    model::find(model_id)?;
    let id = facts["id"].as_str().ok_or(STALE)?.to_owned();
    scope(&id, pid, language)?;
    let review = prepare_cached(store, facts, &id, pid, language, model_id).await?;
    serde_json::from_str(review.request["input"].as_str().ok_or(INVALID)?)
        .map_err(|_| INVALID.into())
}

#[cfg(feature = "desktop")]
pub async fn request(
    store: &Store,
    facts: Value,
    pid: u64,
    language: &str,
    model_id: &str,
) -> Result<Value, String> {
    let model = model::available(store, model_id)?;
    let id = facts["id"].as_str().ok_or(STALE)?.to_owned();
    let scope = scope(&id, pid, language)?;
    let review = prepare_cached(store, facts, &id, pid, language, model_id).await?;
    let value = send(store, &review.request).await?;
    record(store, &id, &scope, &value, &review, &model)
}

#[cfg(test)]
mod tests {
    use super::*;
    pub(super) fn example() -> Value {
        json!({"elapsed_gameloops":5000,"game_seconds":500,"map":"Private map","path":"private folder",
            "players":[{"name":"Private person","pid":3,"team":0,"race":"Terran","result":"win"},{"name":"Someone","pid":4,"team":1}],
            "story":{"events":[
              {"tick":0,"kind":"spawn","owner_pid":3,"tag":1,"unit":"SCV","ready":true},
              {"tick":2100,"kind":"death","owner_pid":3,"tag":1,"unit":"SCV","ready":true}]},
            "economy":[{"tick":1795,"pid":3,"minerals":87,"used":81920,"cap":122880,"gas":"Private name","unknown":"Private data"}],
            "resource_timeline":[{"team":0,"minerals":200,"gas":25}],
            "events":[{"icon":"SCV","owner_pid":3,"team":0},{"icon":"Private arbitrary string","owner_pid":4,"team":1}],
            "battles":[{"id":7,"losses":[0,1],"start":2100,"end":2250},{"id":8,"losses":[]}]})
    }
    #[cfg(feature = "desktop")]
    #[tokio::test]
    async fn preview_is_exactly_the_allowlisted_input_without_any_key_or_paid_run() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store::open(temp.path().to_path_buf()).unwrap();
        let mut facts = example();
        let id = "c".repeat(64);
        facts["id"] = json!(id);
        let prepared = prepare(&facts, 3, "ru", &MODELS[0]).unwrap();
        let data = preview(&store, facts.clone(), 3, "ru", MODELS[0].id)
            .await
            .unwrap();
        assert_eq!(
            data,
            serde_json::from_str::<Value>(prepared.request["input"].as_str().unwrap()).unwrap()
        );
        assert!(!data.to_string().contains("Private"));
        assert!(!data.to_string().contains(&id));
        assert!(data.get("position_summary").is_none());
        assert!(data["comparison"]["you"].is_object());
        assert!(preview(&store, facts, 5, "ru", MODELS[0].id).await.is_err());
        assert_eq!(store.coach_cache_stats().unwrap()["count"], 0);
    }

    #[test]
    fn outgoing_request_uses_only_an_authorization_header_and_redacts_it() {
        let review = prepare(&example(), 3, "ru", &MODELS[0]).unwrap();
        let dummy = format!("sk-test-{}", uuid::Uuid::new_v4());
        // Build only. No network or user credentials are involved.
        let request = outbound(&review.request, dummy.as_bytes())
            .unwrap()
            .build()
            .unwrap();
        assert_eq!(
            request.url().as_str(),
            "https://api.openai.com/v1/responses"
        );
        assert_eq!(request.method(), reqwest::Method::POST);
        let auth = &request.headers()[reqwest::header::AUTHORIZATION];
        assert!(auth.is_sensitive());
        assert_eq!(auth.to_str().unwrap(), format!("Bearer {dummy}"));
        assert!(!format!("{request:?}").contains(&dummy));
        let body = request.body().unwrap().as_bytes().unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(body).unwrap(),
            review.request
        );
        assert!(!body.windows(dummy.len()).any(|s| s == dummy.as_bytes()));
        assert!(outbound(&review.request, &[0xff]).is_err());
    }
    #[test]
    fn http_errors_are_translated_to_fixed_local_codes() {
        assert_eq!(check_status(200), Ok(()));
        assert_eq!(check_status(401), Err("coach_auth"));
        assert_eq!(check_status(403), Err("coach_access"));
        assert_eq!(check_status(404), Err("coach_access"));
        assert_eq!(check_status(429), Err("coach_limit"));
        for code in [204, 301, 307, 400, 500, 503] {
            assert_eq!(check_status(code), Err("coach_unavailable"));
        }
    }

    #[test]
    fn only_bundled_mode_names_can_override_shared_unit_icons() {
        let mut data = example();
        data["events"][0]["unit"] = json!("SiegeTankSieged");
        data["events"][0]["icon"] = json!("SIEGETANK");
        data["events"][1]["unit"] = json!("Private custom name");
        let review = prepare(&data, 3, "en", &MODELS[0]).unwrap();
        let input: Value = serde_json::from_str(review.request["input"].as_str().unwrap()).unwrap();
        assert_eq!(input["total_unit_losses"]["you"]["SiegeTankSieged"], 1);
        assert_eq!(input["total_unit_losses"]["opponents"]["Other"], 1);
        assert!(!input.to_string().contains("Private"));
    }

    #[test]
    fn report_uses_latest_loss_sample_even_when_a_currency_is_missing() {
        let mut facts = example();
        facts["resource_timeline"] = json!([
            {"tick":100,"team":0,"minerals":100,"gas":20},
            {"tick":200,"team":0,"minerals":425,"gas":25},
            {"tick":200,"team":1,"minerals":300,"gas":75},
            {"tick":400,"team":1,"minerals":350,"gas":null}
        ]);
        let review = prepare(&facts, 3, "ru", &MODELS[0]).unwrap();
        let data: Value = serde_json::from_str(review.request["input"].as_str().unwrap()).unwrap();
        assert_eq!(
            data["team_resource_losses"],
            json!([
                {"own_team":true,"minerals":425,"gas":25,"total":450,"at":"0:20"},
                {"own_team":false,"minerals":350,"gas":null,"total":null,"at":"0:40"}
            ])
        );
    }
    #[test]
    fn only_aggregate_facts_reach_model() {
        let review = prepare(&example(), 3, "ru", &MODELS[0]).unwrap();
        let body = review.request.to_string().to_lowercase();
        assert!(
            !body.contains("private") && !body.contains("someone") && !body.contains("owner_pid")
        );
        assert_eq!(review.request["store"], false);
        assert_eq!(review.references, vec![0, 7]);
        let input: Value = serde_json::from_str(review.request["input"].as_str().unwrap()).unwrap();
        assert_eq!(input["selected_engagements"][0]["losses"]["you"]["SCV"], 1);
        assert_eq!(
            input["selected_engagements"][0]["losses"]["opponents"]["Other"],
            1
        );
        assert_eq!(input["selected_engagements"][0]["your_workers_before"], 1);
        assert_eq!(input["your_workers"]["by_time"]["3:00"], 1);
        assert_eq!(input["your_workers"]["by_time"]["5:00"], 0);
        assert_eq!(input["your_race"], "Terran");
        assert_eq!(input["your_result"], "win");
        assert_eq!(input["your_economy"][0]["supply_used"], 20.);
        assert_eq!(input["your_economy"][0]["bank_minerals"], 87);
        assert!(input["your_economy"][0]["bank_gas"].is_null());
        assert_eq!(input["team_resource_losses"][0]["minerals"], 200);
        assert!(prepare(&example(), 9, "ru", &MODELS[0]).is_err());
        assert!(prepare(&example(), 3, "private", &MODELS[0]).is_err());
    }
    fn reply(id: u64) -> Value {
        let area = |grade| json!({"grade":grade,"note":"A concrete habit"});
        json!({"summary":"Summary","drill":"Drill",
            "macro":{"workers":area("improve"),"production":area("strong"),"bases":area("unknown"),"supply":area("sound"),"spending":area("improve")},
            "optimization":{"plan":"Early pressure","steps":[{"at":"0:00","change":"Sequence production","why":"Hit earlier"}],"checkpoint":"Verify the first wave","variants":[build_order::sample_plan()]},
            "player_levels":{"unavailable":"format"},
            "advice":[{"at":"3:30","battle":id,"signal":"fix","play":"Lost the builder","why":"Delayed the base","tip":"Practice"}]})
    }

    pub(super) const CONNECTIONS: [&str; 8] = [
        "gpt-6-luna",
        "gpt-6.3-astra",
        "openrouter:openai/gpt-6.3-astra",
        "anthropic:claude-sonnet-5-5",
        "gemini:gemini-3.8-flash",
        "kimi:kimi-k3.1-pro",
        "qwen:qwen3.8-flash",
        "openrouter:anthropic/claude-sonnet-5.5",
    ];

    pub(super) fn answer_from(provider: Provider, data: Value) -> Value {
        use Provider::*;
        let text = data.to_string();
        match provider {
            OpenAi => {
                json!({"status":"completed","usage":{"input_tokens":800,"output_tokens":220,"input_tokens_details":{"cached_tokens":120}},
                "output":[{"type":"message","content":[{"type":"output_text","text":text}]}]})
            }
            Anthropic => {
                json!({"stop_reason":"end_turn","usage":{"input_tokens":680,"cache_read_input_tokens":120,"output_tokens":220},
                "content":[{"type":"thinking","thinking":"private"},{"type":"text","text":text}]})
            }
            Gemini => {
                json!({"usageMetadata":{"promptTokenCount":800,"candidatesTokenCount":120,"thoughtsTokenCount":100,"totalTokenCount":1020},
                "candidates":[{"finishReason":"STOP","content":{"parts":[{"thought":true,"text":"private"},{"text":text}]}}]})
            }
            Kimi | Qwen | OpenRouter => {
                json!({"usage":{"prompt_tokens":800,"completion_tokens":220,"cost":0.008},
                "choices":[{"finish_reason":"stop","message":{"content":text,"reasoning_content":"private"}}]})
            }
        }
    }

    #[test]
    fn each_connection_validates_a_review_and_records_it_exactly_once() {
        let folder = tempfile::tempdir().unwrap();
        let db = Store::open(folder.path().into()).unwrap();
        let id = "b".repeat(64);
        let scope = scope(&id, 3, "en").unwrap();
        let facts = json!({"id":id});
        db.save_postmatch(&id, &facts, &facts).unwrap();
        for key in CONNECTIONS {
            let model = model::available(&db, key).unwrap();
            let review = prepare(&example(), 3, "en", &model).unwrap();
            let packet = answer_from(model.provider, reply(7));
            let run = record(&db, &id, &scope, &packet, &review, &model).unwrap();
            assert_eq!(run["model"], key);
            assert_eq!(run["review"], reply(7));
            assert_eq!(run["tracked"], true);
            assert_eq!(run["saved"], true);
            assert_eq!(run["usage"]["total"], 1020);
            assert!(!run.to_string().contains("private"));
            assert_eq!(
                run["usage"]["billedUsd"].is_number(),
                model.provider == Provider::OpenRouter
            );
        }
        let log = db.usage_summary("all").unwrap();
        assert_eq!(rows(&log).len(), CONNECTIONS.len());
        assert!(rows(&log).iter().all(|r| r["requests"] == 1
            && r["kind"] == "review"
            && r["input"] == 800
            && r["output"] == 220));
        assert_eq!(history(&db, &id, 3, "en").unwrap().len(), CONNECTIONS.len());
        assert_eq!(db.usage_summary("all").unwrap(), log);
        db.handle("clearStats", json!({})).unwrap();
        assert!(history(&db, &id, 3, "en").unwrap().is_empty());
        assert_eq!(db.usage_summary("all").unwrap(), log);
    }

    #[test]
    fn allow_only_completed_text_with_supplied_battle_references() {
        let review = prepare(&example(), 3, "en", &MODELS[0]).unwrap();
        let response = |id: u64| {
            json!({"status":"completed","output":[{"type":"reasoning"},
            {"type":"message","content":[{"type":"output_text","text":reply(id).to_string()}]}]})
        };
        assert_eq!(
            parse(&response(7), &review).unwrap()["advice"][0]["battle"],
            7
        );
        assert!(parse(&response(0), &review).is_ok());
        assert!(parse(&response(6), &review).is_err());
        assert_eq!(parse(&response(7), &review).unwrap(), reply(7));
        for path in [
            "/summary",
            "/macro/spending/note",
            "/macro/bases/grade",
            "/macro/production",
            "/advice/0/at",
            "/advice/0/signal",
            "/advice/0/why",
            "/advice/0/play",
            "/advice/0/tip",
            "/optimization/plan",
            "/optimization/checkpoint",
            "/optimization/steps/0/at",
            "/optimization/steps/0/why",
            "/optimization/steps/0/change",
            "/optimization/variants",
            "/optimization/variants/0/actions/1/seconds",
            "/optimization/variants/0/units/1/instruction",
        ] {
            let mut bad = response(7);
            let mut text = reply(7);
            *text.pointer_mut(path).unwrap() = json!(" ");
            bad["output"][1]["content"][0]["text"] = json!(text.to_string());
            assert!(parse(&bad, &review).is_err());
        }
        let mut incomplete = response(7);
        incomplete["status"] = json!("incomplete");
        assert!(parse(&incomplete, &review).is_err());
        assert!(parse(&json!({"status":"completed","output":[{"type":"message","content":[{"type":"refusal"}]}]}),&review).is_err());
    }

    fn packet(text: &Value) -> Value {
        json!({"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":text.to_string()}]}]})
    }

    #[test]
    fn only_a_selected_loss_can_request_or_display_a_way_out() {
        let mut text = reply(7);
        text["outlook"] = json!({"state":"critical","at":"3:30","verdict":"Behind on workers","hold":"Defend the ramp","risk":null});
        for locale in ["ru", "en", "de"] {
            for result in [json!("win"), json!("loss"), Value::Null, json!("tie")] {
                let mut game = example();
                game["players"][0]["result"] = result.clone();
                let r = prepare(&game, 3, locale, &MODELS[0]).unwrap();
                let schema = &r.request["text"]["format"]["schema"];
                assert_eq!(
                    schema["properties"].get("outlook").is_some(),
                    result == "loss"
                );
                assert_eq!(
                    rows(&schema["required"]).contains(&json!("outlook")),
                    result == "loss"
                );
                assert_eq!(
                    r.request["instructions"]
                        .as_str()
                        .unwrap()
                        .contains("outlook."),
                    result == "loss"
                );
                if result != "loss" {
                    assert_eq!(parse(&packet(&text), &r).unwrap(), reply(7));
                    continue;
                }
                assert_eq!(parse(&packet(&text), &r).unwrap(), text);
                assert!(parse(&packet(&reply(7)), &r).is_err());
                for key in ["at", "verdict", "hold", "risk", "state"] {
                    let mut bad = text.clone();
                    bad["outlook"][key] = json!(match key {
                        "at" => "0:02",
                        "state" => "doomed",
                        _ => " ",
                    });
                    assert!(parse(&packet(&bad), &r).is_err());
                }
            }
        }
    }

    #[test]
    fn anchor_the_decisions_to_the_game_even_with_imperfect_provider_output() {
        let mut game = example();
        let mut text = reply(7);
        let mut earlier = text["advice"][0].clone();
        earlier["at"] = json!("0:00");
        earlier["signal"] = json!("keep");
        text["advice"].as_array_mut().unwrap().push(earlier);
        let r = prepare(&game, 3, "en", &MODELS[0]).unwrap();
        let result = parse(&packet(&text), &r).unwrap();
        assert_eq!(result["advice"][0]["battle"], 0);
        assert_eq!(result["advice"][0]["signal"], "keep");
        assert_eq!(result["advice"][1]["battle"], 7);
        for at in ["99:00", "0:07", "3:80", "2:90", "03:30"] {
            text["advice"][0]["at"] = json!(at);
            assert!(parse(&packet(&text), &r).is_err());
        }
        game["battles"] = json!([]);
        game["economy"] = json!([]);
        let r = prepare(&game, 3, "en", &MODELS[0]).unwrap();
        assert!(r.times.contains(&"0:00".to_string()));
        assert!(!r.times.contains(&"999:99".to_string()));
    }

    fn duel(workers: u64, patch: &str) -> Value {
        let mut game = example();
        game["blizzard_map"] = json!(true);
        game["patch"] = json!(patch);
        game["players"][1]["race"] = json!("Zerg");
        let mut timeline = vec![];
        for n in 0..workers {
            for (pid, race_worker) in [(3, "SCV"), (4, "Drone")] {
                timeline.push(json!({"tick":0,"kind":"spawn","owner_pid":pid,"tag":pid*100+n,"unit":race_worker,"ready":true}));
            }
        }
        timeline.extend([
            json!({"tick":130,"kind":"spawn","owner_pid":4,"tag":11,"unit":"Extractor","ready":false,"category":"building"}),
            json!({"tick":132,"kind":"death","owner_pid":4,"tag":11,"unit":"Extractor","ready":false,"category":"building"}),
            json!({"tick":655,"kind":"spawn","owner_pid":4,"tag":12,"unit":"Extractor","ready":false,"category":"building"}),
            json!({"tick":861,"kind":"ready","owner_pid":4,"tag":12,"unit":"Extractor","ready":true,"category":"building"}),
            json!({"tick":1140,"kind":"upgrade","owner_pid":3,"upgrade":"Private name"}),
            json!({"tick":1700,"kind":"upgrade","owner_pid":3,"upgrade":"Stimpack"}),
            json!({"tick":1800,"kind":"spawn","owner_pid":3,"team":0,"tag":9,"unit":"SiegeTank","category":"army","ready":true}),
            json!({"tick":2010,"kind":"type","owner_pid":3,"team":0,"tag":9,"unit":"SiegeTankSieged","category":"army","ready":true}),
            json!({"tick":2100,"kind":"death","owner_pid":3,"team":0,"tag":9,"unit":"SiegeTankSieged","category":"army","ready":true}),
            json!({"tick":2100,"kind":"spawn","owner_pid":3,"team":0,"tag":10,"unit":"Marine","category":"army","ready":true})
        ]);
        game["story"]["events"] = json!(timeline);
        game
    }

    fn rating_game() -> Value {
        let mut game = duel(12, "5.0.17");
        let mut samples = vec![];
        for (i, p) in game["players"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .enumerate()
        {
            p["region"] = json!("EU");
            p["human"] = json!(true);
            p["apm"] = json!(135 + 18 * i);
            p["replay_mmr"] = json!(9137 - 354 * i);
            p["opening_mechanics"] = json!({"estimate":4000 + 600*i,"spaced_commands":121});
            p["trade"] = json!({"tick":5000,"destroyed":1000 + i*200,"lost":1200-i*200});
            for n in 0..15 {
                samples.push(json!({"pid":p["pid"],"tick":n*100,"workers":12+n,
                    "mineral_rate":480+30*n,"gas_rate":10*n,"used":(12+n)*4096,"cap":15*4096}));
            }
        }
        samples.sort_by_key(|s| s["tick"].as_u64());
        game["economy"] = json!(samples);
        game
    }

    #[test]
    fn blind_assessment_ignores_recorded_mmr_and_rejoins_the_selected_seat_locally() {
        let mut game = rating_game();
        let review = prepare(&game, 4, "ru", &MODELS[0]).unwrap();
        let input: Value = serde_json::from_str(review.request["input"].as_str().unwrap()).unwrap();
        let metrics = &input["performance"]["players"];
        assert_eq!(metrics["you"]["apm"], 153);
        assert_eq!(metrics["opponent_1"]["apm"], 135);
        assert_eq!(metrics["you"]["at_cap_samples"], json!([12, 15]));
        assert_eq!(metrics["you"]["peak_workers"], 26);
        assert_eq!(metrics["you"]["peak_income_mg_per_min"], 1040);
        assert_eq!(metrics["you"]["resource_trade"]["destroyed"], 1200);
        assert!(metrics["you"].get("estimate_allowed").is_none());
        assert!(
            input["performance"]
                .get("league_floors_silver_to_master")
                .is_none()
        );
        let fields = &review.request["text"]["format"]["schema"]["properties"]["player_levels"]["properties"]
            ["you"];
        assert_eq!(fields["properties"].as_object().unwrap().len(), 2);
        assert!(fields["properties"].get("estimate").is_none());
        assert_eq!(metrics["opponent_1"]["workers_lost"], 1);
        let wire = review.request.to_string();
        for secret in [
            "Private person",
            "Someone",
            "replay_mmr",
            "9137",
            "8783",
            "opening_mechanics",
            "spaced_commands",
        ] {
            assert!(!wire.contains(secret));
        }
        game["players"][0]["replay_mmr"] = json!(1714);
        game["players"][1]
            .as_object_mut()
            .unwrap()
            .remove("replay_mmr");
        game["players"][1]["name"] = json!("Another player");
        game["players"][1]["opening_mechanics"]["estimate"] = json!(1900);
        assert_eq!(
            wire,
            prepare(&game, 4, "ru", &MODELS[0])
                .unwrap()
                .request
                .to_string()
        );

        let mut answer = reply(7);
        let assess = json!({"evidence":"Economy and trades","uncertainty":"Short window"});
        answer["player_levels"] = json!({"you":assess,"opponent_1":assess});
        let response = |a: &Value| json!({"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":a.to_string()}]}]});
        let parsed = parse(&response(&answer), &review).unwrap();
        assert_eq!(parsed["player_levels"]["method"], "mechanics-4m");
        let seats = &parsed["player_levels"]["players"];
        assert_eq!(seats[0]["pid"], 3);
        assert_eq!(seats[0]["role"], "opponent_1");
        assert_eq!(seats[0]["band"]["league"], "diamond");
        assert_eq!(seats[1]["pid"], 4);
        assert_eq!(seats[1]["role"], "you");
        // The score was frozen locally at request creation.
        assert_eq!(seats[1]["estimate"], 4600);
        assert_eq!(
            seats[1]["band"],
            json!({"confidence":"low","league":"master","low":4100,"high":5100})
        );
        // Even a provider ignoring the schema cannot change a duel rating.
        answer["player_levels"]["you"]["estimate"] = json!(9000);
        assert_eq!(parse(&response(&answer), &review).unwrap(), parsed);
        let mut cn = game.clone();
        for player in cn["players"].as_array_mut().unwrap() {
            player["region"] = json!("CN");
        }
        let other = prepare(&cn, 4, "ru", &MODELS[0]).unwrap();
        let assessed = parse(&response(&answer), &other).unwrap();
        let cn_player = &assessed["player_levels"]["players"][1];
        assert_eq!(cn_player["estimate"], 1900);
        assert!(cn_player["band"]["league"].is_null());
        for id in [
            "gpt-6.3-astra",
            "gpt-6.2-sol",
            "openrouter:openai/gpt-6.3-astra",
        ] {
            let other = prepare(&game, 4, "de", &model::find(id).unwrap()).unwrap();
            let levels = parse(&response(&answer), &other).unwrap()["player_levels"].clone();
            assert_eq!(levels["players"][1]["estimate"], 1900);
        }
        for (path, v) in [
            ("/game_seconds", json!(239)),
            ("/patch", json!("5.0.16")),
            ("/players/1/opening_mechanics", Value::Null),
            ("/players/1/opening_mechanics/estimate", json!(2450)),
            ("/story/events/1/ready", json!(false)),
        ] {
            let mut short = game.clone();
            *short.pointer_mut(path).unwrap() = v;
            if path == "/game_seconds" {
                // This synthetic replay runs at 10 Hz. Preserve the 3:30 fight.
                short["elapsed_gameloops"] = json!(2390);
            }
            let other = prepare(&short, 4, "ru", &MODELS[0]).unwrap();
            let sparse = parse(&response(&answer), &other).unwrap();
            assert!(
                sparse["player_levels"]["players"][1].get("band").is_none(),
                "{path}"
            );
        }
        answer["player_levels"]
            .as_object_mut()
            .unwrap()
            .remove("opponent_1");
        assert!(parse(&response(&answer), &review).is_err());
    }

    #[test]
    fn unsupported_levels_do_not_block_the_build_review() {
        for (path, v, reason) in [
            ("/blizzard_map", json!(false), "format"),
            ("/game_seconds", json!(179), "short"),
            ("/players/0/human", json!(false), "computer"),
            ("/players/1/human", Value::Null, "metadata"),
            ("/players/1/race", Value::Null, "race"),
            ("/players/0/region", json!("KR"), "region"),
        ] {
            let mut game = rating_game();
            *game.pointer_mut(path).unwrap() = v;
            let review = prepare(&game, 3, "en", &MODELS[0]).unwrap();
            let input: Value =
                serde_json::from_str(review.request["input"].as_str().unwrap()).unwrap();
            assert_eq!(input["performance"], json!({"unavailable":reason}));
            let fields = &review.request["text"]["format"]["schema"]["properties"];
            assert!(fields.get("player_levels").is_none());
            assert!(fields["optimization"].is_object());
        }
    }

    #[test]
    fn skill_uses_matching_rules_only_and_preserves_real_milestones() {
        let game = duel(12, "5.0.17");
        let terra = prepare(&game, 3, "ru", &MODELS[2]).unwrap();
        let instructions = terra.request["instructions"].as_str().unwrap();
        assert!(instructions.contains("Russian") && instructions.contains("5.0.17"));
        // A Siege Tank does not establish a Hellion/Banshee into 3 CC opening.
        assert!(!instructions.contains("Optional 12-worker"));
        let input: Value = serde_json::from_str(terra.request["input"].as_str().unwrap()).unwrap();
        assert_eq!(input["matchup"], "TvZ");
        assert_eq!(input["your_workers"]["start"], 12);
        assert_eq!(
            input["opponent_timing"]["completed_construction"],
            json!([{"type":"Extractor","start":"1:06","ready":"1:26"}])
        );
        assert_eq!(
            input["your_timing"]["upgrade_completions"],
            json!({"Stimpack":"2:50"})
        );
        assert_eq!(
            input["selected_engagements"][0]["whole_map_army_before"],
            json!({"you":{"SiegeTankSieged":1}})
        );
        assert_eq!(input["selected_engagements"][0]["from"], "3:30");
        assert!(!input.to_string().contains("Private"));
        assert_eq!(
            terra.request["text"]["format"]["schema"]["properties"]["advice"]["items"]["properties"]
                ["battle"]["enum"],
            json!([0, 7])
        );
        for model in MODELS {
            let other = prepare(&game, 3, "ru", model).unwrap().request;
            assert_eq!(other["input"], terra.request["input"]);
            assert_eq!(other["instructions"], terra.request["instructions"]);
            assert_eq!(other["model"], model.id);
        }
        let eight = prepare(&duel(8, "5.0.16"), 3, "en", &MODELS[1]).unwrap();
        let prompt = eight.request["instructions"].as_str().unwrap();
        assert!(
            prompt.contains("English")
                && prompt.contains("eight-worker")
                && !prompt.contains("1:38")
        );
        for mut other in [
            duel(8, "5.0.17"),
            duel(12, "5.0.16"),
            duel(12, "Unknown mod"),
        ] {
            let payload = prepare(&other, 3, "ru", &MODELS[1])
                .unwrap()
                .request
                .to_string();
            assert!(!payload.contains("1:38") && !payload.contains("Unknown mod"));
            other["blizzard_map"] = json!(false);
            other["patch"] = json!("5.0.17");
            let arcade = prepare(&other, 3, "en", &MODELS[0])
                .unwrap()
                .request
                .to_string();
            assert!(!arcade.contains("TvZ") && !arcade.contains("opponent_timing"));
        }
    }

    #[test]
    fn localized_reviews_use_only_relevant_game_terms() {
        let game = duel(12, "5.0.17");
        let ru = prepare(&game, 3, "ru", &MODELS[0]).unwrap().request;
        let instructions = ru["instructions"].as_str().unwrap();
        assert!(instructions.contains("SiegeTankSieged=танк в осаде"));
        assert!(!instructions.contains("Medivac=медивак"));
        assert!(!instructions.contains("Private name"));
        let en = prepare(&game, 3, "en", &MODELS[0]).unwrap().request;
        assert!(
            !en["instructions"]
                .as_str()
                .unwrap()
                .contains("танк в осаде")
        );
        assert_eq!(en["input"], ru["input"]);
        let de = prepare(&game, 3, "de", &MODELS[0]).unwrap().request;
        assert_eq!(en["input"], de["input"]);
        let german = de["instructions"].as_str().unwrap();
        assert!(
            german.contains("WBF")
                && german.contains("SiegeTankSieged=Belagerungspanzer im Belagerungsmodus")
        );
        assert!(!german.contains("Medivac=") && !german.contains("Private name"));
        for (request, wanted) in [(&ru, "Russian"), (&en, "English"), (&de, "German")] {
            let text = request["instructions"].as_str().unwrap();
            assert!(text.contains(&format!("exclusively in {wanted}")));
            assert!(text.contains("Vary the wording with the actual cause"));
            assert!(!text.to_lowercase().contains("ахов"));
            assert_eq!(
                text.chars().any(|c| ('а'..='я').contains(&c)),
                wanted == "Russian"
            );
        }
    }

    #[test]
    fn history_and_preferences_persist_without_secrets_or_crossing_scope() {
        let profile = tempfile::tempdir().unwrap();
        let open = || Store::open(profile.path().to_owned()).unwrap();
        let store = open();
        let id = "b".repeat(64);
        let scope = scope(&id, 3, "ru").unwrap();
        let initial = preferences(&store).unwrap();
        assert_eq!(initial["model"], "gpt-5.4-mini");
        assert!(initial["language"].is_null());
        for invalid in [
            json!({"model":"bogus","language":"ru"}),
            json!({"model":"gpt-6-luna","language":"unsupported"}),
        ] {
            assert!(save_preferences(&store, &invalid).is_err());
        }
        save_preferences(
            &store,
            &json!({"model":"gpt-6.1-terra","language":"ru","api_key":"Private string"}),
        )
        .unwrap();
        let facts = json!({"id":id});
        store.save_postmatch(&id, &facts, &facts).unwrap();
        let mut response = json!({"status":"completed","usage":{"input_tokens":800,"output_tokens":220,"input_tokens_details":{"cached_tokens":120}},
            "metadata":"Private string","output":[{"type":"message","content":[{"type":"output_text","text":
                reply(7).to_string()}]}]});
        let review = prepare(&example(), 3, "ru", &MODELS[1]).unwrap();
        let first = record(&store, &id, &scope, &response, &review, &MODELS[1]).unwrap();
        assert_eq!(first["trackerRevision"], 1);
        assert_eq!(first["usage"]["total"], 1020);
        assert_eq!(first["review"]["drill"], "Drill");
        assert_eq!(first["saved"], true);
        response["status"] = json!("incomplete");
        let invalid = record(&store, &id, &scope, &response, &review, &MODELS[2]).unwrap();
        assert!(invalid["review"].is_null());
        assert_eq!(invalid["usage"]["total"], 1020);
        drop(store);
        let store = open();
        assert_eq!(preferences(&store).unwrap()["model"], "gpt-6.1-terra");
        assert_eq!(preferences(&store).unwrap()["language"], "ru");
        assert!(
            !store
                .coach_preferences()
                .unwrap()
                .to_string()
                .contains("Private")
        );
        let runs = history(&store, &id, 3, "ru").unwrap();
        assert_eq!(runs, vec![invalid, first]);
        assert!(
            store
                .save_coach_run(
                    &id,
                    &format!("v1.1:{id}:3:ru"),
                    &json!({"skill":"v1.1","review":{"summary":"Original"}})
                )
                .unwrap()
        );
        assert_eq!(
            history(&store, &id, 3, "ru").unwrap()[2]["review"]["summary"],
            "Original"
        );
        assert!(
            store
                .save_coach_run(
                    &id,
                    &format!("v2.0:{id}:3:ru"),
                    &json!({"skill":"v2.0","review":{"decision":"Existing review"}})
                )
                .unwrap()
        );
        assert_eq!(
            history(&store, &id, 3, "ru").unwrap()[2]["review"]["decision"],
            "Existing review"
        );
        assert!(
            store
                .save_coach_run(
                    &id,
                    &format!("v2.1:{id}:3:ru"),
                    &json!({"skill":"v2.1","review":{"summary":"Old verdict"}})
                )
                .unwrap()
        );
        assert_eq!(
            history(&store, &id, 3, "ru").unwrap()[2]["review"]["summary"],
            "Old verdict"
        );
        assert!(
            store
                .save_coach_run(
                    &id,
                    &format!("v2.2:{id}:3:ru"),
                    &json!({"skill":"v2.2","review":{"summary":"Original opening"}})
                )
                .unwrap()
        );
        assert_eq!(
            history(&store, &id, 3, "ru").unwrap()[2]["review"]["summary"],
            "Original opening"
        );
        assert!(
            store
                .save_coach_run(
                    &id,
                    &format!("v2.3:{id}:3:ru"),
                    &json!({"skill":"v2.3","review":{"summary":"Original build plan"}})
                )
                .unwrap()
        );
        assert_eq!(
            history(&store, &id, 3, "ru").unwrap()[2]["review"]["summary"],
            "Original build plan"
        );
        assert!(
            store
                .save_coach_run(
                    &id,
                    &format!("v2.4:{id}:3:ru"),
                    &json!({"skill":"v2.4","review":{"summary":"Original variants"}})
                )
                .unwrap()
        );
        assert_eq!(
            history(&store, &id, 3, "ru").unwrap()[2]["review"]["summary"],
            "Original variants"
        );
        assert!(
            store
                .save_coach_run(
                    &id,
                    &format!("v3.0:{id}:3:ru"),
                    &json!({"skill":"v3.0","review":{"summary":"Original v3"}})
                )
                .unwrap()
        );
        assert_eq!(
            history(&store, &id, 3, "ru").unwrap()[2]["review"]["summary"],
            "Original v3"
        );
        assert!(!json!(runs).to_string().contains("Private"));
        assert!(history(&store, &id, 3, "en").unwrap().is_empty());
        assert!(history(&store, &id, 4, "ru").unwrap().is_empty());
        assert!(
            history(&store, &"a".repeat(64), 3, "ru")
                .unwrap()
                .is_empty()
        );
        store.handle("clearStats", json!({})).unwrap();
        assert!(history(&store, &id, 3, "ru").unwrap().is_empty());
        assert_eq!(
            record(&store, &id, &scope, &response, &review, &MODELS[1]).unwrap()["saved"],
            false
        );
        assert!(history(&store, &id, 3, "ru").unwrap().is_empty());
        assert_eq!(preferences(&store).unwrap()["language"], "ru");
    }
}
