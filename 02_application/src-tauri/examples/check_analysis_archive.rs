//! Opt-in offline regression check. Reads only the explicit replay tree, stores
//! derived terrain in a temporary directory, prints aggregate counts only.
use sc2_compose_core::{
    analysis, map_background, postmatch,
    replay::{ReplayRunner, scan_replays},
};
use serde_json::json;
use std::{collections::BTreeMap, path::PathBuf};

struct Counts {
    hash: Option<String>,
    encounters: usize,
    losses: usize,
    production: [usize; 3],
}

async fn check(runner: ReplayRunner, file: PathBuf) -> Result<Counts, &'static str> {
    let id = postmatch::fingerprint(&file).map_err(|_| "source_error")?;
    let decoded = runner.postmatch(&file).await;
    if postmatch::fingerprint(&file).as_ref() != Ok(&id) {
        return Err("source_changed");
    }
    let decoded = decoded.map_err(|e| postmatch::failure_message(&e, "en").0)?;
    let sanitized = postmatch::sanitize(&decoded, &id).map_err(|_| "invalid_projection")?;
    let hash = sanitized["map_sha256"].as_str().map(str::to_owned);
    let loss_count = decoded["events"].as_array().ok_or("missing_losses")?.len();
    drop(decoded);
    let data = analysis::project(sanitized);
    let fights = data["battles"].as_array().ok_or("missing_timeline")?;
    let mut counted = vec![false; loss_count];
    for (i, battle) in fights.iter().enumerate() {
        let start = battle["start"].as_u64().ok_or("bad_time")?;
        let end = battle["end"].as_u64().ok_or("bad_time")?;
        if battle["id"] != i + 1
            || start > end
            || end > data["elapsed_gameloops"].as_u64().ok_or("bad_clock")?
        {
            return Err("invalid_engagement");
        }
        for item in battle["losses"].as_array().ok_or("bad_losses")? {
            let idx = item.as_u64().ok_or("bad_index")? as usize;
            if idx >= loss_count || counted[idx] {
                return Err("duplicate_or_unknown_loss");
            }
            let tick = data["events"][idx]["tick"].as_u64().ok_or("bad_time")?;
            if !(start..=end).contains(&tick) {
                return Err("loss_outside_engagement");
            }
            counted[idx] = true;
        }
    }
    if counted.contains(&false) {
        return Err("omitted_loss");
    }
    let orders = data["story"]["production"]
        .as_array()
        .ok_or("missing_production")?;
    let mut production = [0; 3];
    for order in orders {
        let index = match order["kind"].as_str() {
            Some("unit") => 0,
            Some("upgrade") => 1,
            Some("building") => 2,
            _ => return Err("unknown_order"),
        };
        production[index] += 1;
    }
    Ok(Counts {
        hash,
        production,
        encounters: fights.len(),
        losses: loss_count,
    })
}

#[tokio::main(worker_threads = 3)]
async fn main() -> Result<(), &'static str> {
    let root = std::env::args_os()
        .nth(1)
        .map(PathBuf::from)
        .filter(|path| path.is_absolute() && path.is_dir())
        .ok_or("Pass an absolute local replay folder")?;
    let assets = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../resources");
    let worker = assets.join("compose-runtime");
    let runner = ReplayRunner::new(worker.join("node.exe"), worker.join("worker.mjs"));
    if !runner.available() {
        return Err("Build the replay worker first");
    }
    let profile = tempfile::tempdir().map_err(|_| "No temporary profile")?;
    let files = scan_replays(&root).map_err(|_| "Scan failed")?;
    let mut pending = tokio::task::JoinSet::new();
    let mut results = Vec::new();
    let mut failures = BTreeMap::new();
    let mut terrain = BTreeMap::new();
    let mut seen = BTreeMap::new();
    let (mut encounters, mut losses) = (0, 0);
    let mut with_production = [0; 3];
    let count = files.len();
    let mut todo = files.into_iter();
    for done in 1..=count {
        while pending.len() < 3 {
            let Some(file) = todo.next() else { break };
            pending.spawn(check(runner.clone(), file.path));
        }
        match pending
            .join_next()
            .await
            .ok_or("Missing task")?
            .map_err(|_| "Worker task failed")?
        {
            Ok(row) => {
                encounters += row.encounters;
                losses += row.losses;
                for (games, count) in with_production.iter_mut().zip(row.production) {
                    if count > 0 {
                        *games += 1;
                    }
                }
                results.push(row.hash);
            }
            Err(kind) => *failures.entry(kind).or_insert(0_usize) += 1,
        }
        if done % 100 == 0 {
            eprintln!("Validated {done}/{count}");
        }
    }
    for hash in &results {
        let kind = if let Some(hash) = hash {
            if let Some(kind) = seen.get(hash) {
                *kind
            } else {
                let info = map_background::resolve(
                    profile.path(),
                    Some(&assets.join("map-bank")),
                    &runner,
                    hash,
                )
                .await;
                let kind = match info["source_kind"].as_str() {
                    Some("editor-export") => "editor",
                    Some("minimap") => "minimap",
                    _ => "grid",
                };
                seen.insert(hash, kind);
                kind
            }
        } else {
            "grid"
        };
        *terrain.entry(kind).or_insert(0_usize) += 1;
    }
    println!(
        "{}",
        json!({"checked":count,"valid":results.len(),"losses":losses,"episodes":encounters,"gamesWithOrders":{"units":with_production[0],"upgrades":with_production[1],"buildings":with_production[2]},"terrain":terrain,"failures":failures})
    );
    if count == 0 || failures.keys().any(|kind| *kind != "empty_match") {
        return Err("Replay validation failed");
    }
    Ok(())
}
