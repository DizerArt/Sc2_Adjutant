//! Native lifecycle, bounded SC2 HTTP polling and replay-watcher orchestration.
//!
//! Complex opponent identity/enrichment/replay reconciliation deliberately uses
//! the incumbent domain compatibility adapter until native parity is proven.

use crate::replay::{ReplayRunner, scan_replays};
use crate::storage::Store;
use chrono::{DateTime, SecondsFormat, Utc};
use regex::Regex;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::task::JoinHandle;

pub type EventSink = Arc<dyn Fn(&str, Value) + Send + Sync>;

#[derive(Clone, Copy)]
enum Operation {
    Monitor(u64),
    Watcher(u64),
}

fn require_generation(current: u64, expected: u64) -> Result<(), String> {
    if current == expected {
        Ok(())
    } else {
        Err("Operation was cancelled.".into())
    }
}

struct Inner {
    lifecycle_generation: Mutex<u64>,
    shutting_down: std::sync::atomic::AtomicBool,
    // A stop/reload takes this lock before returning. A completed helper may
    // commit only while holding the matching generation lock, so an aborted
    // task cannot write an old snapshot after stop/restart.
    monitor_generation: Mutex<u64>,
    watcher_generation: Mutex<u64>,
    monitoring: Mutex<Value>,
    watcher: Mutex<Value>,
    monitor_task: Mutex<Option<JoinHandle<()>>>,
    watcher_task: Mutex<Option<JoinHandle<()>>>,
    autostart_task: Mutex<Option<JoinHandle<()>>>,
    voice_task: Mutex<Option<JoinHandle<()>>>,
    announced_session: Mutex<Option<String>>,
    poller: Mutex<SessionTracker>,
    sync_in_flight: std::sync::atomic::AtomicBool,
    postmatch_generation: Mutex<u64>,
    postmatch_task: Mutex<Option<JoinHandle<()>>>,
    postmatch: Mutex<Value>,
    #[cfg(windows)]
    positions: crate::motion::Service,
    #[cfg(windows)]
    auto_watch: Mutex<Option<crate::motion::AutoWatch>>,
}
#[derive(Clone)]
pub struct Runtime {
    pub operation_gate: Arc<tokio::sync::Mutex<()>>,
    store: Arc<Store>,
    replay: ReplayRunner,
    events: EventSink,
    client: reqwest::Client,
    network_enabled: bool,
    review_replays: Option<PathBuf>,
    inner: Arc<Inner>,
}

impl Runtime {
    pub fn new(store: Arc<Store>, replay: ReplayRunner, events: EventSink) -> Result<Self, String> {
        let latest = store.postmatch_latest()?;
        let postmatch = if latest["id"].as_str().is_some_and(|s| s.len() == 64) {
            json!({"status":"ready","id":latest["id"],"matchId":latest["matchId"],"startedAt":latest["startedAt"]})
        } else {
            json!({"status":"empty"})
        };
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(1))
            .timeout(Duration::from_secs(1))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self {
            operation_gate: Arc::new(tokio::sync::Mutex::new(())),
            store,
            replay,
            events,
            client,
            network_enabled: true,
            review_replays: None,
            inner: Arc::new(Inner {
                lifecycle_generation: Mutex::new(0),
                shutting_down: std::sync::atomic::AtomicBool::new(false),
                monitor_generation: Mutex::new(0),
                watcher_generation: Mutex::new(0),
                monitoring: Mutex::new(json!({"running":false})),
                watcher: Mutex::new(json!({"running":false})),
                monitor_task: Mutex::new(None),
                watcher_task: Mutex::new(None),
                autostart_task: Mutex::new(None),
                voice_task: Mutex::new(None),
                announced_session: Mutex::new(None),
                poller: Mutex::new(SessionTracker::default()),
                sync_in_flight: std::sync::atomic::AtomicBool::new(false),
                postmatch_generation: Mutex::new(0),
                postmatch_task: Mutex::new(None),
                postmatch: Mutex::new(postmatch),
                #[cfg(windows)]
                positions: crate::motion::Service::default(),
                #[cfg(windows)]
                auto_watch: Mutex::new(None),
            }),
        })
    }

    pub async fn dispatch(&self, command: &str, payload: Value) -> Option<Result<Value, String>> {
        if self
            .inner
            .shutting_down
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            return Some(Err("Application is shutting down.".into()));
        }
        Some(match command {
            "startMonitoring" => self.start_monitoring(),
            "stopMonitoring" => Ok(self.stop_monitoring()),
            "getMonitoringStatus" => Ok(self.monitoring_status()),
            "startReplayWatcher" => self.start_watcher(),
            "stopReplayWatcher" => Ok(self.stop_watcher()),
            "getReplayWatcherStatus" => Ok(self.watcher_status()),
            "getDiagnostics" => self.diagnostics().await,
            "getMatchDetails" => self.match_details(payload).await,
            #[cfg(any(feature = "desktop", test))]
            "matchBuilds" => self.match_builds(payload).await,
            "syncReplays" => self.sync_replays(payload).await,
            "clearStats" => {
                let _gate = self.operation_gate.lock().await;
                self.cancel_postmatch(true);
                #[cfg(windows)]
                if self.clear_position_cache().is_err() {
                    return Some(Err("position_cache".into()));
                }
                self.store.handle("clearStats", payload)
            }
            "getPostmatchStatus" => Ok(self.postmatch_status()),
            "getPostmatchData" => self.postmatch_data().map(|v| v.unwrap_or(Value::Null)),
            "getAnalysisData" => {
                self.analysis_data(payload["id"].as_str().unwrap_or_default())
                    .await
            }
            "prepareLatestAnalysis" => {
                if !payload.is_null() {
                    Err("Unexpected parameters for latest replay".into())
                } else {
                    let _gate = self.operation_gate.lock().await;
                    let runtime = self.clone();
                    tokio::task::spawn_blocking(move || runtime.prepare_latest_analysis())
                        .await
                        .unwrap_or_else(|_| Err("replay_missing".into()))
                }
            }
            "preparePostmatch" => {
                if payload.as_object().is_none_or(|p| p.len() != 1)
                    || !payload["matchId"].is_string()
                {
                    Err("Choose a saved match for post-match analysis".into())
                } else {
                    let _gate = self.operation_gate.lock().await;
                    let runtime = self.clone();
                    tokio::task::spawn_blocking(move || {
                        runtime.prepare_postmatch(payload["matchId"].as_str().unwrap())
                    })
                    .await
                    .unwrap_or_else(|_| Err("replay_missing".into()))
                }
            }
            _ => return None,
        })
    }

    pub fn without_network(mut self) -> Self {
        self.network_enabled = false;
        self
    }

    pub fn for_visual_review(mut self) -> Result<Self, String> {
        let expected = self.store.root().join("fixtures/replays");
        let root = expected
            .canonicalize()
            .map_err(|_| "Prepare the visual review replay fixtures first")?;
        if root != expected {
            return Err("Visual review replays must stay inside the marked profile".into());
        }
        self.store.save_settings(json!({"replayDirectory":root}))?;
        self.network_enabled = false;
        self.review_replays = Some(root);
        Ok(self)
    }

    pub fn validate_review_settings(&self, input: &Value) -> Result<(), String> {
        if let Some(root) = &self.review_replays
            && let Some(value) = input.get("replayDirectory")
        {
            let normalized = |s: &str| {
                s.trim_start_matches(r"\\?\")
                    .trim_end_matches(['\\', '/'])
                    .replace('/', "\\")
            };
            if !value.as_str().is_some_and(|s| {
                normalized(s).eq_ignore_ascii_case(&normalized(&root.to_string_lossy()))
            }) {
                return Err("Visual review uses only its own fixtures/replays folder".into());
            }
        }
        Ok(())
    }

    pub(crate) fn configured_replay_directory(&self, settings: &Value) -> Option<PathBuf> {
        self.review_replays
            .clone()
            .or_else(|| replay_directory(settings))
    }

    fn validate_review_replay(&self, path: &Path) -> Result<(), String> {
        if let Some(root) = &self.review_replays
            && (!crate::replay::standard_path(path).starts_with(crate::replay::standard_path(root))
                || !path.canonicalize().is_ok_and(|file| file.starts_with(root)))
        {
            return Err("Visual review reads only its own replay fixtures".into());
        }
        Ok(())
    }

    #[cfg(any(feature = "desktop", test))]
    pub(crate) fn history_replay(&self, request: &Value) -> Result<PathBuf, String> {
        let id = request["matchId"].as_str().ok_or("replay_missing")?;
        let record = self.store.record("matches", id)?.ok_or("replay_missing")?;
        let path = crate::reveal::saved_path(&record, request)?;
        self.validate_review_replay(&path)?;
        let directory = self.configured_replay_directory(&self.store.settings()?);
        let file = crate::reveal::locate(&path, directory.as_deref())?;
        self.validate_review_replay(&file)?;
        Ok(file)
    }

    pub fn monitoring_status(&self) -> Value {
        self.inner
            .monitoring
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn watcher_status(&self) -> Value {
        self.inner
            .watcher
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
    pub fn postmatch_status(&self) -> Value {
        let mut status = self
            .inner
            .postmatch
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        status["available"] = json!(status["status"] == "ready");
        status
    }
    pub fn postmatch_data(&self) -> Result<Option<Value>, String> {
        let status = self.postmatch_status();
        if status["available"] != true {
            return Ok(None);
        }
        let id = status["id"]
            .as_str()
            .ok_or("Post-match identity is unavailable")?;
        let Some(facts) = self.store.postmatch_facts(id)? else {
            return Ok(None);
        };
        let mut facts = crate::postmatch::sanitize(&facts, id)?;
        if let Some(map_sha) = facts["map_sha256"].as_str() {
            facts["map_background"] = crate::map_background::cached(self.store.root(), map_sha)
                .unwrap_or_else(|_| crate::map_background::unavailable());
        }
        facts["startedAt"] = status["startedAt"].clone();
        Ok(Some(facts))
    }
    #[cfg(all(windows, feature = "desktop"))]
    pub(crate) fn feedback_source(&self, id: &str) -> Option<PathBuf> {
        let current = self.postmatch_status();
        if current["status"] != "ready" || current["id"] != id {
            return None;
        }
        self.inner.positions.selected_source(id)
    }
    pub async fn analysis_data(&self, id: &str) -> Result<Value, String> {
        if id.is_empty() || self.postmatch_status()["id"] != id {
            return Err("replay_changed".into());
        }
        let runtime = self.clone();
        let data = tokio::task::spawn_blocking(move || {
            runtime
                .postmatch_data()?
                .map(crate::analysis::project)
                .ok_or_else(|| "replay_changed".to_string())
        })
        .await
        .map_err(|_| "analysis_failed")?
        .map_err(|_| "analysis_failed")?;
        if data["id"] != id || self.postmatch_status()["id"] != id {
            return Err("replay_changed".into());
        }
        Ok(data)
    }
    #[cfg(windows)]
    pub fn position_command(&self, command: &str, id: &str) -> Result<Value, String> {
        // Serialise selection/start so a late click cannot start or publish data
        // for the previous game when a different replay is being opened.
        let _guard = self
            .inner
            .postmatch_generation
            .lock()
            .map_err(|_| "replay_changed")?;
        let current = self.postmatch_status();
        if self
            .inner
            .shutting_down
            .load(std::sync::atomic::Ordering::SeqCst)
            || current["status"] != "ready"
            || current["id"] != id
            || id.len() != 64
        {
            return Err("replay_changed".into());
        }
        let positions = &self.inner.positions;
        match command {
            "refinePositions" => {
                let linked = current["matchId"]
                    .as_str()
                    .and_then(|match_id| self.store.record("matches", match_id).ok().flatten())
                    .and_then(|record| record["replayPath"].as_str().map(PathBuf::from))
                    .filter(|p| {
                        p.is_absolute()
                            && self.validate_review_replay(p).is_ok()
                            && crate::replay::validate_replay(p).is_ok()
                    });
                positions.start(
                    self.store.clone(),
                    self.replay.clone(),
                    id.to_owned(),
                    linked,
                )?;
            }
            "cancelPositions" => positions.cancel(id),
            "positionStatus" => {}
            _ => return Err("unavailable".into()),
        }
        Ok(positions.status(self.store.root(), id))
    }

    #[cfg(windows)]
    pub fn position_data(&self, id: &str) -> Result<Vec<u8>, String> {
        if self.postmatch_status()["id"] != id {
            return Err("replay_changed".into());
        }
        let result = crate::motion::load_cached(self.store.root(), id)?;
        if self.postmatch_status()["id"] != id {
            return Err("replay_changed".into());
        }
        Ok(result)
    }

    #[cfg(windows)]
    pub fn position_cache_stats(&self) -> Result<Value, String> {
        self.inner.positions.cache_stats(self.store.root())
    }

    #[cfg(windows)]
    pub fn clear_position_cache(&self) -> Result<(), String> {
        self.inner.positions.clear_cache(self.store.root())
    }

    // The existing replay watcher links matches only after the client API has
    // responded. Refinement is independent: users can leave monitoring off,
    // play offline or inspect another replay while a calculation finishes.
    #[cfg(windows)]
    pub(crate) fn apply_auto_refine_setting(&self) -> Result<(), String> {
        let mut slot = self.inner.auto_watch.lock().map_err(|e| e.to_string())?;
        let settings = self.store.settings()?;
        let root = (self.network_enabled
            && !self
                .inner
                .shutting_down
                .load(std::sync::atomic::Ordering::SeqCst)
            && settings["autoRefinePositions"] != false)
            .then(|| self.configured_replay_directory(&settings))
            .flatten();
        match (&*slot, &root) {
            (Some(current), Some(root)) if current.watches(root) => return Ok(()),
            (None, None) => return Ok(()),
            _ => {}
        }
        slot.take();
        let generation = self.inner.positions.stop_automatic();
        if let Some(root) = root {
            *slot = Some(crate::motion::AutoWatch::start(
                root,
                self.inner.positions.clone(),
                generation,
                self.store.clone(),
                self.replay.clone(),
            ));
        }
        Ok(())
    }

    fn cancel_postmatch(&self, clear: bool) {
        let mut slot = self
            .inner
            .postmatch_task
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut generation = self
            .inner
            .postmatch_generation
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *generation = generation.wrapping_add(1);
        #[cfg(windows)]
        self.inner.positions.clear_selection();
        if let Some(task) = slot.take() {
            task.abort();
        }
        if clear {
            *self
                .inner
                .postmatch
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = json!({"status":"empty"});
            let _ = self.store.clear_postmatch_latest();
        }
    }
    fn prepare_latest_analysis(&self) -> Result<Value, String> {
        let settings = self.store.settings()?;
        // Never discover the personal Accounts directory in the isolated smoke runtime.
        let directory = if self.network_enabled || self.review_replays.is_some() {
            self.configured_replay_directory(&settings)
        } else {
            settings["replayDirectory"].as_str().map(PathBuf::from)
        };
        let current = self.postmatch_status();
        let Some(game) =
            crate::latest_replay::resolve(self.store.records("matches")?, directory.as_deref())
        else {
            return Ok(current);
        };
        self.validate_review_replay(&game.path)?;
        let link = game.link;
        // Preserve the playhead, selected panel and active position job on a
        // trip to Settings. An outdated tracker still needs a one-time decode.
        if current["status"] == "ready"
            && current["matchId"].as_str() == link.as_ref().map(|(id, _)| id.as_str())
            && let Some(id) = current["id"].as_str()
            && crate::postmatch::fingerprint(&game.path).as_deref() == Ok(id)
            && let Some(facts) = self.store.postmatch_facts(id)?
            && crate::postmatch::tracker_current(&facts)
        {
            #[cfg(windows)]
            self.inner.positions.select(id, &game.path);
            return Ok(current);
        }
        let link = link
            .as_ref()
            .map(|(id, saved)| (id.as_str(), saved.clone()));
        self.prepare_postmatch_source(link, game.path)
    }
    fn prepare_postmatch(&self, match_id: &str) -> Result<Value, String> {
        if self
            .inner
            .shutting_down
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            return Err("Application is shutting down".into());
        }
        let record = self
            .store
            .record("matches", match_id)?
            .ok_or("replay_missing")?;
        let saved = record["replayPath"]
            .as_str()
            .filter(|p| !p.is_empty())
            .map(PathBuf::from)
            .ok_or("replay_missing")?;
        self.validate_review_replay(&saved)?;
        let directory = self.configured_replay_directory(&self.store.settings()?);
        let path = crate::reveal::locate(&saved, directory.as_deref())?;
        self.prepare_postmatch_source(Some((match_id, saved)), path)
    }
    /// Only the native file picker may provide this path; it never crosses renderer IPC.
    pub fn prepare_selected_postmatch(&self, selected: Option<&Path>) -> Result<Value, String> {
        match selected {
            Some(path) => self.prepare_postmatch_source(None, path.to_path_buf()),
            None => Ok(Value::Null),
        }
    }
    fn prepare_postmatch_source(
        &self,
        link: Option<(&str, PathBuf)>,
        path: PathBuf,
    ) -> Result<Value, String> {
        let match_id = link.as_ref().map(|(id, _)| *id);
        if self
            .inner
            .shutting_down
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            return Err("Application is shutting down".into());
        }
        if !path.is_absolute() {
            return Err("The match replay path must be absolute".into());
        }
        self.validate_review_replay(&path)?;
        crate::replay::validate_replay(&path)
            .map_err(|_| "The selected replay is unavailable or unsupported")?;
        let mut slot = self
            .inner
            .postmatch_task
            .lock()
            .map_err(|e| e.to_string())?;
        let generation = {
            let mut value = self
                .inner
                .postmatch_generation
                .lock()
                .map_err(|e| e.to_string())?;
            *value = value.wrapping_add(1);
            #[cfg(windows)]
            self.inner.positions.clear_selection();
            *self.inner.postmatch.lock().map_err(|e| e.to_string())? =
                json!({"status":"processing","matchId":match_id});
            *value
        };
        if let Some(task) = slot.take() {
            task.abort();
        }
        let runtime = self.clone();
        let match_id = match_id.map(str::to_string);
        let saved = link.map(|(_, file)| file);
        *slot = Some(tokio::spawn(async move {
            let outcome = runtime
                .produce_postmatch(match_id.as_deref(), saved.as_deref(), &path, generation)
                .await;
            if let Err(error) = outcome {
                runtime.publish_postmatch_failure(match_id.as_deref(), generation, &error);
            }
            (runtime.events)("postmatch-updated", runtime.postmatch_status());
        }));
        drop(slot);
        Ok(self.postmatch_status())
    }
    fn publish_postmatch_failure(&self, match_id: Option<&str>, generation: u64, error: &str) {
        let current = self
            .inner
            .postmatch_generation
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if *current != generation {
            return;
        }
        let settings = self.store.settings().unwrap_or(Value::Null);
        let language = settings["language"].as_str().unwrap_or("ru");
        let (code, message) = crate::postmatch::failure_message(error, language);
        *self
            .inner
            .postmatch
            .lock()
            .unwrap_or_else(|e| e.into_inner()) =
            json!({"status":"error","matchId":match_id,"errorCode":code,"error":message});
    }
    // Reading evidence does not select a review, run SC2 or send a request.
    #[cfg(any(feature = "desktop", test))]
    pub(crate) async fn tag_evidence(
        &self,
        request: &Value,
    ) -> Result<crate::coach::tags::Evidence, String> {
        let match_id = request["matchId"].as_str().ok_or("replay_missing")?;
        let opponent_id = request["opponentId"].as_str().ok_or("tags_changed")?;
        let record = self
            .store
            .record("matches", match_id)?
            .ok_or("replay_missing")?;
        if record["opponentId"] != opponent_id || record["opponentRace"] != request["race"] {
            return Err("tags_changed".into());
        }
        let opponent = self
            .store
            .record("opponents", opponent_id)?
            .ok_or("tags_changed")?;
        let settings = self.store.settings()?;
        let runtime = self.clone();
        let selection = json!({"matchId":match_id,"replayPath":record["replayPath"]});
        let path = tokio::task::spawn_blocking(move || runtime.history_replay(&selection))
            .await
            .map_err(|_| "replay_missing")??;
        let (id, facts) = self
            .read_replay_facts(&path)
            .await
            .map_err(|_| "tags_unsupported")?;
        tokio::task::spawn_blocking(move || {
            if crate::postmatch::fingerprint(&path)? != id {
                return Err("replay_changed".into());
            }
            crate::coach::tags::Evidence::build(
                &facts,
                &record,
                &opponent,
                settings["playerName"].as_str().unwrap_or_default(),
            )
        })
        .await
        .map_err(|_| "tags_unsupported")?
    }

    // Reading a build must never change the selected review, start SC2 or publish a replay.
    #[cfg(any(feature = "desktop", test))]
    async fn match_builds(&self, request: Value) -> Result<Value, String> {
        let runtime = self.clone();
        let path = tokio::task::spawn_blocking(move || runtime.history_replay(&request))
            .await
            .map_err(|_| "replay_missing")??;
        let (id, facts) = self.read_replay_facts(&path).await?;
        #[cfg(windows)]
        let root = self.store.root().to_path_buf();
        tokio::task::spawn_blocking(move || {
            if crate::postmatch::fingerprint(&path)? != id {
                return Err("replay_changed".into());
            }
            #[cfg(windows)]
            let cached = crate::motion::load_cached(&root, &id).ok();
            #[cfg(not(windows))]
            let cached: Option<Vec<u8>> = None;
            crate::match_build::choices(&facts, cached.as_deref())
        })
        .await
        .map_err(|_| "build_failed")?
    }

    async fn read_replay_facts(&self, path: &Path) -> Result<(String, Value), String> {
        let source = path.to_path_buf();
        let id = tokio::task::spawn_blocking(move || crate::postmatch::fingerprint(&source))
            .await
            .map_err(|e| format!("source: {e}"))?
            .map_err(|e| format!("source: {e}"))?;
        let cached = self
            .store
            .postmatch_facts(&id)
            .map_err(|e| format!("cache: {e}"))?;
        let decode = || async {
            let raw = self
                .replay
                .postmatch(path)
                .await
                .map_err(|e| format!("decode: {e}"))?;
            crate::postmatch::sanitize(&raw, &id).map_err(|e| format!("projection: {e}"))
        };
        let facts = match cached {
            None => decode().await?,
            Some(value) => {
                // Reopen the source once for newly decoded evidence (creation
                // abilities in v2, player metrics in v3, production in v4,
                // or an ambiguous balance patch in v5).
                // Keep a usable legacy map if its decoder is no longer available.
                if !crate::postmatch::tracker_current(&value)
                    && let Ok(fresh) = decode().await
                {
                    fresh
                } else {
                    crate::postmatch::sanitize(&value, &id).map_err(|e| format!("cache: {e}"))?
                }
            }
        };
        Ok((id, facts))
    }

    async fn produce_postmatch(
        &self,
        match_id: Option<&str>,
        saved: Option<&Path>,
        path: &Path,
        generation: u64,
    ) -> Result<(), String> {
        let (id, facts) = self.read_replay_facts(path).await?;
        if let Some(map_sha) = facts["map_sha256"].as_str() {
            let bank = self
                .replay
                .resources_root()
                .map(|root| root.join("map-bank"));
            // Background failure is independent from replay facts; public reads use only a validated cache.
            let _ = crate::map_background::resolve(
                self.store.root(),
                bank.as_deref(),
                &self.replay,
                map_sha,
            )
            .await;
        }
        // A source changed while decoding cannot be attributed to the fingerprint read before it.
        let source = path.to_path_buf();
        let after = tokio::task::spawn_blocking(move || crate::postmatch::fingerprint(&source))
            .await
            .map_err(|e| format!("source: {e}"))?
            .map_err(|e| format!("source: {e}"))?;
        if after != id {
            return Err("Replay changed while preparing facts".into());
        }
        let current = self
            .inner
            .postmatch_generation
            .lock()
            .map_err(|e| e.to_string())?;
        require_generation(*current, generation)?;
        if self
            .inner
            .shutting_down
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            return Err("Post-match analysis was cancelled".into());
        }
        if let Some(match_id) = match_id {
            let linked = self
                .store
                .record("matches", match_id)?
                .ok_or("Saved match was removed")?;
            if linked["replayPath"].as_str().map(Path::new) != saved {
                return Err("The match replay link changed during analysis".into());
            }
        }
        let started_at = Utc::now().timestamp_millis() as f64 / 1000.;
        let latest = json!({"id":id,"matchId":match_id,"startedAt":started_at});
        self.store
            .save_postmatch(&id, &facts, &latest)
            .map_err(|e| format!("storage: {e}"))?;
        #[cfg(windows)]
        self.inner.positions.select(&id, path);
        *self.inner.postmatch.lock().map_err(|e| e.to_string())? =
            json!({"status":"ready","id":id,"matchId":match_id,"startedAt":started_at});
        Ok(())
    }

    pub fn start_monitoring(&self) -> Result<Value, String> {
        let mut task = self.inner.monitor_task.lock().map_err(|e| e.to_string())?;
        if self
            .inner
            .shutting_down
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            return Err("Application is shutting down.".into());
        }
        if task.as_ref().is_some_and(|t| !t.is_finished()) {
            return Ok(self.monitoring_status());
        }
        let generation = {
            let mut generation = self
                .inner
                .monitor_generation
                .lock()
                .map_err(|e| e.to_string())?;
            *generation = generation.wrapping_add(1);
            let mut status = self.inner.monitoring.lock().map_err(|e| e.to_string())?;
            status["running"] = json!(true);
            *generation
        };
        let runtime = self.clone();
        *task = Some(tokio::spawn(async move {
            loop {
                if let Err(error) = runtime.poll_once(generation).await {
                    runtime.monitor_error(generation, &error);
                }
                let settings = runtime.store.settings().unwrap_or_else(|_| json!({}));
                let configured = std::env::var("SC2_ASSISTANT_POLL_INTERVAL_MS")
                    .ok()
                    .and_then(|value| value.parse::<u64>().ok())
                    .filter(|value| *value > 0)
                    .or_else(|| settings["pollingIntervalMs"].as_u64())
                    .unwrap_or(1000)
                    .clamp(100, 60_000);
                let active = runtime.monitoring_status()["currentSession"]["active"]
                    .as_bool()
                    .unwrap_or(false);
                let delay = if active {
                    configured
                } else {
                    (configured * 4).max(4000)
                };
                tokio::time::sleep(Duration::from_millis(delay)).await;
            }
        }));
        Ok(self.monitoring_status())
    }

    pub fn stop_monitoring(&self) -> Value {
        let mut task = self
            .inner
            .monitor_task
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut generation = self
            .inner
            .monitor_generation
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *generation = generation.wrapping_add(1);
        if let Some(task) = task.take() {
            task.abort();
        }
        self.cancel_voice();
        self.inner
            .monitoring
            .lock()
            .unwrap_or_else(|e| e.into_inner())["running"] = json!(false);
        self.monitoring_status()
    }

    /// Called only by the interactive desktop lifecycle, never by constructors/tests.
    pub fn start_autostart(&self) {
        let mut slot = self
            .inner
            .autostart_task
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if self
            .inner
            .shutting_down
            .load(std::sync::atomic::Ordering::SeqCst)
            || slot.as_ref().is_some_and(|t| !t.is_finished())
        {
            return;
        }
        #[cfg(windows)]
        let _ = self.apply_auto_refine_setting();
        let runtime = self.clone();
        *slot = Some(tokio::spawn(async move {
            loop {
                if runtime.read_game().await.is_ok() {
                    // The player's Accounts directory may first appear after
                    // the client was started. Do not reset a live watcher.
                    #[cfg(windows)]
                    let _ = runtime.apply_auto_refine_setting();
                    let _ = runtime.start_monitoring();
                    let _ = runtime.start_watcher();
                    break;
                }
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        }));
    }

    pub fn shutdown(&self) {
        self.inner
            .shutting_down
            .store(true, std::sync::atomic::Ordering::SeqCst);
        {
            let mut generation = self
                .inner
                .lifecycle_generation
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            *generation = generation.wrapping_add(1);
        }
        if let Some(task) = self
            .inner
            .autostart_task
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            task.abort();
        }
        self.stop_monitoring();
        self.stop_watcher();
        #[cfg(windows)]
        {
            self.inner
                .auto_watch
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take();
            self.inner.positions.stop_automatic();
        }
        self.cancel_postmatch(false);
    }

    pub fn reload_settings(&self) -> Result<(), String> {
        #[cfg(windows)]
        if self
            .inner
            .autostart_task
            .lock()
            .map_err(|e| e.to_string())?
            .is_some()
        {
            self.apply_auto_refine_setting()?;
        }
        // Restart live polling so a request started with the previous user or
        // region cannot commit after Settings has been saved.
        let monitoring = self.monitoring_status()["running"] == true;
        if monitoring {
            self.stop_monitoring();
        }
        *self.inner.poller.lock().map_err(|e| e.to_string())? = SessionTracker::default();
        self.cancel_voice();
        *self
            .inner
            .announced_session
            .lock()
            .map_err(|e| e.to_string())? = None;
        let was_running = self.watcher_status()["running"].as_bool().unwrap_or(false);
        if was_running {
            self.stop_watcher();
            self.start_watcher()?;
        }
        if monitoring {
            self.start_monitoring()?;
        }
        Ok(())
    }

    async fn read_sc2_document(&self, name: &str) -> Result<Value, String> {
        if !self.network_enabled {
            return Err("SC2 network access is disabled for isolated verification.".into());
        }
        let mut response = self
            .client
            .get(format!("http://127.0.0.1:6119/{name}"))
            .send()
            .await
            .map_err(|_| "Unable to read SC2 Client API".to_owned())?;
        if !response.status().is_success() {
            return Err(format!("SC2 Client API returned {}", response.status()));
        }
        let mut data = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|e| e.to_string())? {
            if data.len() + chunk.len() > 65_536 {
                return Err("SC2 Client API response exceeds 64 KiB.".into());
            }
            data.extend_from_slice(&chunk);
        }
        let payload: Value = serde_json::from_slice(&data)
            .map_err(|_| "SC2 Client API returned invalid JSON.".to_owned())?;
        Ok(payload)
    }

    async fn read_game(&self) -> Result<Value, String> {
        session_from_payload(&self.read_sc2_document("game").await?, Utc::now())
    }

    async fn poll_once(&self, generation: u64) -> Result<(), String> {
        let settings = self.store.settings()?;
        let session = self.read_game().await?;
        let (session, changed) = {
            let current = self
                .inner
                .monitor_generation
                .lock()
                .map_err(|e| e.to_string())?;
            require_generation(*current, generation)?;
            self.inner
                .poller
                .lock()
                .map_err(|e| e.to_string())?
                .observe(session)
        };
        let user_name = configured_user(&settings);
        {
            let current = self
                .inner
                .monitor_generation
                .lock()
                .map_err(|e| e.to_string())?;
            require_generation(*current, generation)?;
            let mut status = self.inner.monitoring.lock().map_err(|e| e.to_string())?;
            status["lastSampleAt"] = json!(crate::domain::now());
            if session["isActive"] == true
                && status["currentSession"]["id"] != session["id"]
                && let Some(object) = status.as_object_mut()
            {
                object.remove("lastSavedMatchId");
                object.remove("lastSavedAt");
                object.remove("lastDetectedOpponent");
            }
            status["currentSession"] = json!({
                "id":session["id"],"active":session["isActive"],"mode":session["mode"],
                "detectedAt":session["detectedAt"],"players":session["players"]
            });
            if let Some(object) = status.as_object_mut() {
                object.remove("lastError");
            }
        }
        if session["mode"] != "ranked-1v1"
            || session["isActive"] != true
            || has_final_result(&session)
        {
            self.cancel_voice();
        }
        if !changed || session["mode"] != "ranked-1v1" || session["isActive"] != true {
            return Ok(());
        }
        if find_user_index(
            session["players"].as_array().unwrap_or(&Vec::new()),
            &user_name,
        )
        .is_none()
        {
            return Err("Set SC2 name in Settings so the opponent can be identified.".into());
        }
        let result = self.domain_request("registerDetectedGame",json!({
            "session":session,"userName":user_name,"region":settings["region"].as_str().unwrap_or("unknown").to_uppercase()
        }), Some(Operation::Monitor(generation))).await?;
        if result.is_null() {
            return Ok(());
        }
        {
            let current = self
                .inner
                .monitor_generation
                .lock()
                .map_err(|e| e.to_string())?;
            require_generation(*current, generation)?;
            let mut status = self.inner.monitoring.lock().map_err(|e| e.to_string())?;
            status["lastDetectedOpponent"] = result["enrichedOpponent"]["nickname"].clone();
            status["lastSavedMatchId"] = result["match"]["id"].clone();
            // The UI can poll currentSession before the enrichment transaction finishes.
            status["lastSavedAt"] = session["detectedAt"].clone();
        }
        if !has_final_result(&session) {
            let age = session["startedAt"]
                .as_str()
                .and_then(parse_time)
                .map(|start| Utc::now().signed_duration_since(start).num_seconds());
            if age.is_none_or(|seconds| seconds <= 120) {
                // Exact domain result is used; no invented MMR or race fallback.
                let opponent = &result["enrichedOpponent"];
                let prior = &result["previousMeetings"];
                let nickname = opponent["revealedNickname"]
                    .as_str()
                    .or_else(|| opponent["nickname"].as_str());
                self.schedule_voice(generation,session["id"].as_str().unwrap_or("").to_owned(),json!({"kind":"opponent","data":{
                    "nickname":nickname,"race":result["match"]["opponentRace"],"mmr":opponent["mmrAtLastMatch"],
                    "encounters":prior["encounters"],"wins":prior["wins"],"losses":prior["losses"],
                    "strategyTags":crate::domain::strategy_tags_for_race(opponent,crate::domain::race(&result["match"]["opponentRace"])),
                    "notes":opponent["notes"]
                }}));
            }
        }
        Ok(())
    }

    fn monitor_error(&self, generation: u64, error: &str) {
        let current = self
            .inner
            .monitor_generation
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if *current != generation {
            return;
        }
        self.inner
            .monitoring
            .lock()
            .unwrap_or_else(|e| e.into_inner())["lastError"] = json!(error);
    }

    fn cancel_voice(&self) {
        if let Some(task) = self
            .inner
            .voice_task
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            task.abort();
        }
    }

    fn schedule_voice(&self, generation: u64, session_id: String, event: Value) {
        let current = self
            .inner
            .monitor_generation
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if *current != generation {
            return;
        }
        if self
            .inner
            .announced_session
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_deref()
            == Some(&session_id)
        {
            return;
        }
        self.cancel_voice();
        let runtime = self.clone();
        let task = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(1500)).await;
            let current = runtime
                .inner
                .monitor_generation
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if *current != generation {
                return;
            }
            let status = runtime.monitoring_status();
            if status["running"] != true
                || status["currentSession"]["active"] != true
                || status["currentSession"]["players"]
                    .as_array()
                    .is_some_and(|p| {
                        p.iter()
                            .any(|p| p["result"] == "Victory" || p["result"] == "Defeat")
                    })
            {
                return;
            }
            *runtime
                .inner
                .announced_session
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = Some(session_id);
            (runtime.events)("voice-speak", event);
        });
        *self
            .inner
            .voice_task
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(task);
    }

    pub fn start_watcher(&self) -> Result<Value, String> {
        let mut task = self.inner.watcher_task.lock().map_err(|e| e.to_string())?;
        if self
            .inner
            .shutting_down
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            return Err("Application is shutting down.".into());
        }
        if task.as_ref().is_some_and(|t| !t.is_finished()) {
            return Ok(self.watcher_status());
        }
        let directory = self.configured_replay_directory(&self.store.settings()?);
        let generation = {
            let mut generation = self
                .inner
                .watcher_generation
                .lock()
                .map_err(|e| e.to_string())?;
            *generation = generation.wrapping_add(1);
            *self.inner.watcher.lock().map_err(|e| e.to_string())? =
                json!({"running":true,"directory":directory});
            *generation
        };
        let runtime = self.clone();
        *task = Some(tokio::spawn(async move {
            let mut seen = HashSet::new();
            let mut snapshot_only = true;
            loop {
                let result = runtime
                    .watch_once(directory.clone(), &mut seen, snapshot_only, generation)
                    .await;
                if result.is_ok() {
                    snapshot_only = false;
                }
                if let Err(error) = result {
                    let current = runtime
                        .inner
                        .watcher_generation
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    if *current == generation {
                        runtime
                            .inner
                            .watcher
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())["lastError"] = json!(error);
                    }
                }
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        }));
        Ok(self.watcher_status())
    }

    pub fn stop_watcher(&self) -> Value {
        let mut task = self
            .inner
            .watcher_task
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut generation = self
            .inner
            .watcher_generation
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *generation = generation.wrapping_add(1);
        if let Some(task) = task.take() {
            task.abort();
        }
        self.inner.watcher.lock().unwrap_or_else(|e| e.into_inner())["running"] = json!(false);
        self.watcher_status()
    }

    async fn watch_once(
        &self,
        directory: Option<PathBuf>,
        seen: &mut HashSet<PathBuf>,
        snapshot_only: bool,
        generation: u64,
    ) -> Result<(), String> {
        let directory = directory.ok_or("Replay directory is not configured.")?;
        let files = tokio::task::spawn_blocking(move || scan_replays(&directory))
            .await
            .map_err(|e| e.to_string())??;
        let mut last_error = None;
        for file in files {
            let old_enough = parse_time(&file.modified_at)
                .is_some_and(|t| Utc::now().signed_duration_since(t).num_seconds() >= 10);
            if !old_enough || seen.contains(&file.path) {
                continue;
            }
            if snapshot_only {
                seen.insert(file.path);
                continue;
            }
            let settings = self.store.settings()?;
            let user_name = configured_user(&settings);
            let outcome = async {
                let metadata = self.replay.metadata(&file, &user_name).await?;
                self.domain_request(
                    "processReplay",
                    json!({"metadata":metadata,"userName":user_name,"region":settings["region"]}),
                    Some(Operation::Watcher(generation)),
                )
                .await
            }
            .await;
            let result = match outcome {
                Ok(result) => result,
                Err(error) => {
                    let current = self
                        .inner
                        .watcher_generation
                        .lock()
                        .map_err(|e| e.to_string())?;
                    require_generation(*current, generation)?;
                    last_error = Some(error);
                    // A bad/unsupported replay must not starve every later file.
                    continue;
                }
            };
            // Mark only successfully parsed files. A transient parser failure is retried.
            seen.insert(file.path.clone());
            let current = self
                .inner
                .watcher_generation
                .lock()
                .map_err(|e| e.to_string())?;
            require_generation(*current, generation)?;
            let mut status = self.inner.watcher.lock().map_err(|e| e.to_string())?;
            status["lastReplayPath"] = json!(file.path);
            status["lastLinkedMatchId"] = result["match"]["id"].clone();
            if let Some(object) = status.as_object_mut() {
                object.remove("lastError");
            }
        }
        match last_error {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }

    async fn domain_request(
        &self,
        command: &str,
        mut payload: Value,
        operation: Option<Operation>,
    ) -> Result<Value, String> {
        let _guard = self.operation_gate.lock().await;
        let lifecycle_generation = *self
            .inner
            .lifecycle_generation
            .lock()
            .map_err(|e| e.to_string())?;
        if self
            .inner
            .shutting_down
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            return Err("Application is shutting down.".into());
        }
        payload["settings"] = self.worker_settings()?;
        payload["records"] = json!({
            "opponents":self.store.records("opponents")?,"matches":self.store.records("matches")?,
            "candidates":self.store.records("candidates")?,"fixtures":self.store.records("fixtures")?,
            "sourceCache":self.store.source_cache()?
        });
        let response = self.replay.request(command, payload).await?;
        self.commit_domain_response(&response, operation, lifecycle_generation)
    }

    fn worker_settings(&self) -> Result<Value, String> {
        let mut settings = self.store.settings()?;
        if !self.network_enabled {
            settings["externalSourcesEnabled"] = json!(false);
            settings["externalSources"] = json!({"sc2Pulse":false,"localFixture":false});
        }
        Ok(settings)
    }

    fn commit_domain_response(
        &self,
        response: &Value,
        operation: Option<Operation>,
        lifecycle_generation: u64,
    ) -> Result<Value, String> {
        let result = response
            .get("result")
            .cloned()
            .ok_or("Domain compatibility worker omitted its result.")?;
        let current_lifecycle = self
            .inner
            .lifecycle_generation
            .lock()
            .map_err(|e| e.to_string())?;
        require_generation(*current_lifecycle, lifecycle_generation)?;
        let generation = match operation {
            Some(Operation::Monitor(expected)) => Some((
                self.inner
                    .monitor_generation
                    .lock()
                    .map_err(|e| e.to_string())?,
                expected,
            )),
            Some(Operation::Watcher(expected)) => Some((
                self.inner
                    .watcher_generation
                    .lock()
                    .map_err(|e| e.to_string())?,
                expected,
            )),
            None => None,
        };
        if let Some((current, expected)) = &generation {
            require_generation(**current, *expected)?;
        }
        self.store.replace_records_atomic(&response["records"])?;
        Ok(result)
    }

    async fn sync_replays(&self, request: Value) -> Result<Value, String> {
        use std::sync::atomic::Ordering;
        if self.inner.sync_in_flight.swap(true, Ordering::SeqCst) {
            return Err("Replay synchronization is already running.".into());
        }
        struct Reset<'a>(&'a std::sync::atomic::AtomicBool);
        impl Drop for Reset<'_> {
            fn drop(&mut self) {
                self.0.store(false, Ordering::SeqCst);
            }
        }
        let _reset = Reset(&self.inner.sync_in_flight);
        let mode = request["mode"]
            .as_str()
            .ok_or("Choose full or partial replay synchronization.")?;
        if mode != "full" && mode != "partial" {
            return Err("Choose full or partial replay synchronization.".into());
        }
        let limit = if mode == "partial" {
            request
                .get("limit")
                .map(|v| {
                    v.as_u64()
                        .filter(|n| *n > 0 && *n <= 100_000)
                        .ok_or("Replay limit must be a positive integer.")
                })
                .transpose()?
                .unwrap_or(25)
        } else {
            100_000
        };
        let settings = self.store.settings()?;
        let user_name = configured_user(&settings);
        if user_name.is_empty() {
            return Err("SC2 name is not configured.".into());
        }
        let directory = self
            .configured_replay_directory(&settings)
            .ok_or("Replay directory is not configured.")?;
        let files = tokio::task::spawn_blocking(move || scan_replays(&directory))
            .await
            .map_err(|e| e.to_string())??;
        let mut totals = json!({"scannedCount":files.len(),"inspectedCount":files.len().min(limit as usize),
            "processedCount":0,"importedCount":0,"linkedCount":0,"skippedExistingCount":0,"skippedUnsupportedCount":0,"failedCount":0});
        (self.events)("replays-sync-progress", totals.clone());
        for file in files.into_iter().take(limit as usize) {
            if self.inner.shutting_down.load(Ordering::SeqCst) {
                return Err("Replay synchronization was cancelled.".into());
            }
            let outcome = async {
                let metadata = self.replay.metadata(&file,&user_name).await?;
                self.domain_request("syncReplay",json!({"metadata":metadata,"file":{"path":file.path,"modifiedAt":file.modified_at},
                    "userName":user_name,"region":settings["region"]}),None).await
            }.await;
            match outcome {
                Ok(result) => {
                    for key in [
                        "importedCount",
                        "linkedCount",
                        "skippedExistingCount",
                        "skippedUnsupportedCount",
                        "failedCount",
                    ] {
                        totals[key] = json!(
                            totals[key].as_u64().unwrap_or(0) + result[key].as_u64().unwrap_or(0)
                        );
                    }
                }
                Err(_) => {
                    totals["failedCount"] = json!(totals["failedCount"].as_u64().unwrap_or(0) + 1)
                }
            }
            totals["processedCount"] = json!(totals["processedCount"].as_u64().unwrap_or(0) + 1);
            (self.events)("replays-sync-progress", totals.clone());
        }
        Ok(totals)
    }

    async fn match_details(&self, request: Value) -> Result<Value, String> {
        let id = request["matchId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("Match id is required.")?;
        let Some(record) = self.store.record("matches", id)? else {
            return Ok(json!({"details":null}));
        };
        let opponent = self.store.record(
            "opponents",
            record["opponentId"].as_str().unwrap_or_default(),
        )?;
        let mut details = json!({"match":record,"opponent":opponent,"mapName":record["map"].as_str().unwrap_or("Unknown map"),
            "playedAt":record["playedAt"],"durationSeconds":record["durationSeconds"],"replayPath":record["replayPath"],
            "players":[],"graphs":[],"buildOrders":[]});
        if let Some(path) = record["replayPath"].as_str().filter(|s| !s.is_empty()) {
            if let Err(error) = self.validate_review_replay(Path::new(path)) {
                details["parseError"] = json!(error);
                return Ok(json!({"details":details}));
            }
            let name = opponent.as_ref().and_then(|o| o["nickname"].as_str());
            match self.replay.analysis(Path::new(path), name).await {
                Ok(analysis) => {
                    for key in [
                        "players",
                        "graphs",
                        "buildOrders",
                        "averageApm",
                        "suspicion",
                        "parseError",
                    ] {
                        if let Some(value) = analysis.get(key) {
                            details[key] = value.clone();
                        }
                    }
                }
                Err(error) => details["parseError"] = json!(error),
            }
        }
        Ok(json!({"details":details}))
    }

    async fn diagnostics(&self) -> Result<Value, String> {
        let sc2 = match self.read_game().await {
            Ok(session) => {
                json!({"name":"SC2 Client API","status":if session["isActive"]==true {"ok"} else {"warning"},
                "message":"SC2 Client API is reachable.","details":{"mode":session["mode"],"players":session["players"]}})
            }
            Err(error) => json!({"name":"SC2 Client API","status":"error","message":error}),
        };
        let opponents = self.store.records("opponents")?;
        let matches = self.store.records("matches")?;
        let orphan = matches
            .iter()
            .filter(|m| !opponents.iter().any(|o| o["id"] == m["opponentId"]))
            .count();
        let drift = opponents
            .iter()
            .filter(|o| {
                o["encounters"].as_u64().unwrap_or(0)
                    != matches
                        .iter()
                        .filter(|m| m["opponentId"] == o["id"])
                        .count() as u64
            })
            .count();
        let settings = self.store.settings()?;
        let mut sources = Vec::new();
        if settings["externalSourcesEnabled"] == true {
            if settings["externalSources"]["sc2Pulse"] == true {
                sources.push("SC2Pulse");
            }
            if settings["externalSources"]["localFixture"] == true {
                sources.push("Local Fixture Source");
            }
        }
        let items = vec![
            sc2,
            json!({"name":"Local Storage","status":"ok","message":"SQLite store is available.","details":{"opponents":opponents.len(),"matches":matches.len()}}),
            json!({"name":"External Sources","status":if sources.is_empty(){"warning"}else{"ok"},"message":if sources.is_empty(){"External opponent sources are disabled or unconfigured."}else{"Configured adapters run only during explicit or live opponent processing."},"details":{"enabled":settings["externalSourcesEnabled"],"configuredSources":sources}}),
            json!({"name":"Stats Health","status":if orphan+drift>0{"warning"}else{"ok"},"message":format!("{} orphan matches; {} opponents with encounter drift.",orphan,drift)}),
            json!({"name":"Replay Parser","status":if self.replay.available(){"ok"}else{"error"},"message":if self.replay.available(){"Bundled compatibility decoder is available; native Rust decoder remains pending."}else{"Replay compatibility decoder is missing."}}),
        ];
        let overall = if items.iter().any(|v| v["status"] == "error") {
            "error"
        } else if items.iter().any(|v| v["status"] == "warning") {
            "warning"
        } else {
            "ok"
        };
        Ok(json!({"checkedAt":now(),"overallStatus":overall,"items":items}))
    }
}

pub fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}
fn parse_time(value: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|t| t.with_timezone(&Utc))
}
fn configured_user(settings: &Value) -> String {
    std::env::var("SC2_ASSISTANT_PLAYER_NAME")
        .ok()
        .unwrap_or_else(|| settings["playerName"].as_str().unwrap_or("").to_owned())
        .trim()
        .to_owned()
}

fn replay_directory(settings: &Value) -> Option<PathBuf> {
    if let Some(path) = settings["replayDirectory"]
        .as_str()
        .map(str::trim)
        .filter(|p| !p.is_empty())
    {
        return Some(PathBuf::from(path));
    }
    // The Windows Documents known folder may use OneDrive, a localized name
    // or a different drive. Prefer its actual location to guessed paths.
    find_replay_directory([
        dirs::document_dir(),
        std::env::var_os("USERPROFILE").map(|p| PathBuf::from(p).join("Documents")),
        std::env::var_os("OneDrive").map(|p| PathBuf::from(p).join("Documents")),
    ])
}

fn find_replay_directory(documents: [Option<PathBuf>; 3]) -> Option<PathBuf> {
    let roots = documents
        .into_iter()
        .flatten()
        .map(|p| p.join("StarCraft II"));
    // An empty StarCraft II folder must not hide an Accounts folder elsewhere.
    roots
        .clone()
        .map(|p| p.join("Accounts"))
        .chain(roots)
        .find(|p| p.is_dir())
}

pub fn normalize_identity(value: &str) -> String {
    let start = Regex::new(r"^(?:<[^>]+>\s*)+").unwrap();
    let end = Regex::new(r"(?:\s*<[^>]+>)+$").unwrap();
    let tag = Regex::new(r"#\d+$").unwrap();
    let value = start.replace_all(value, "");
    let value = end.replace_all(&value, "");
    tag.replace_all(&value, "").trim().to_lowercase()
}

fn find_user_index(players: &[Value], user: &str) -> Option<usize> {
    let key = normalize_identity(user);
    if !key.is_empty()
        && let Some(index) = players
            .iter()
            .position(|p| normalize_identity(p["name"].as_str().unwrap_or("")) == key)
    {
        return Some(index);
    }
    players.iter().position(|p| p["isUser"] == true)
}

pub fn session_from_payload(payload: &Value, detected: DateTime<Utc>) -> Result<Value, String> {
    static BATTLE_TAG: std::sync::LazyLock<Regex> =
        std::sync::LazyLock::new(|| Regex::new(r"^[^#\s]+#\d+$").unwrap());
    static TOON: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
        Regex::new(r"(?i)^[1-9][0-9]*-S2-[1-9][0-9]*-[1-9][0-9]*$").unwrap()
    });
    if !payload.is_object() {
        return Err("Unsupported SC2 Client API payload.".into());
    }
    let mut players = Vec::new();
    if let Some(raw) = payload["players"].as_array() {
        if raw.len() > 32 {
            return Err("SC2 Client API player list is too large.".into());
        }
        for player in raw {
            let name = ["name", "nickname", "displayName"]
                .into_iter()
                .find_map(|k| player[k].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let Some(name) = name else {
                continue;
            };
            let race = [
                "actualRace",
                "raceActual",
                "playedRace",
                "race",
                "selectedRace",
                "raceSelected",
                "type",
            ]
            .into_iter()
            .map(|k| normalize_race(player[k].as_str().unwrap_or("")))
            .find(|s| *s != "Unknown")
            .unwrap_or("Unknown");
            let result = player["result"]
                .as_str()
                .filter(|r| ["Victory", "Defeat", "Undecided"].contains(r))
                .unwrap_or("Unknown");
            let mut value = json!({"name":name,"race":race,"result":result});
            if let Some(is_user) = player["isUser"].as_bool() {
                value["isUser"] = json!(is_user);
            }
            if let Some(mmr) = [
                "mmr",
                "MMR",
                "rating",
                "ladderMmr",
                "ladderMMR",
                "oneVsOneMmr",
                "currentMmr",
            ]
            .into_iter()
            .find_map(|key| normalized_mmr(&player[key]))
            .or_else(|| find_mmr(player, 2))
            {
                value["mmr"] = json!(mmr);
            }
            if let Some(tag) = find_string(player, 3, &|key, s| {
                key.to_lowercase().contains("battle")
                    && key.to_lowercase().contains("tag")
                    && BATTLE_TAG.is_match(s)
            }) {
                value["battleTag"] = json!(tag);
            }
            // The realm is part of the Blizzard profile. A two-part
            // battlenet:: deep link uses a separate opaque account id.
            if let Some(toon) = find_string(player, 3, &|_, s| TOON.is_match(s)) {
                let parts: Vec<_> = toon.split('-').collect();
                value["profileLink"] = json!(format!(
                    "https://starcraft2.blizzard.com/profile/{}/{}/{}",
                    parts[0], parts[2], parts[3]
                ));
            } else if let Some(profile) = find_profile_link(player, 3) {
                value["profileLink"] = json!(profile);
            }
            players.push(value);
        }
    }
    let replay = payload["isReplay"].as_bool().unwrap_or(false);
    let mode = if replay || players.len() != 2 {
        "unsupported"
    } else {
        "ranked-1v1"
    };
    let started = payload["displayTime"]
        .as_f64()
        .filter(|n| n.is_finite() && *n <= 365.0 * 86400.0)
        .map(|seconds| {
            DateTime::from_timestamp(detected.timestamp() - seconds.max(0.0).floor() as i64, 0)
                .unwrap_or(detected)
                .to_rfc3339_opts(SecondsFormat::Millis, true)
        });
    let mut keys: Vec<_> = players
        .iter()
        .map(|p| {
            p["profileLink"]
                .as_str()
                .or_else(|| p["name"].as_str())
                .unwrap_or("")
                .trim()
                .to_lowercase()
        })
        .collect();
    keys.sort();
    let mut session = json!({"id":format!("{}:{}",keys.join("|"),started.as_deref().unwrap_or("no-start")),"isActive":!players.is_empty()&&!replay,"mode":mode,"players":players,"detectedAt":detected.to_rfc3339_opts(SecondsFormat::Millis,true)});
    if let Some(started) = started {
        session["startedAt"] = json!(started);
    }
    Ok(session)
}

fn normalize_race(value: &str) -> &'static str {
    match value.trim().to_ascii_lowercase().as_str() {
        "terran" | "terr" | "t" => "Terran",
        "protoss" | "prot" | "p" => "Protoss",
        "zerg" | "z" => "Zerg",
        "random" | "rand" | "r" => "Random",
        _ => "Unknown",
    }
}
fn find_mmr(value: &Value, depth: usize) -> Option<u64> {
    if let Some(array) = value.as_array() {
        return if depth > 0 {
            array.iter().find_map(|value| find_mmr(value, depth - 1))
        } else {
            None
        };
    }
    let object = value.as_object()?;
    for (key, candidate) in object {
        let key = key.to_ascii_lowercase();
        if key != "rating" && !key.ends_with("mmr") {
            continue;
        }
        if let Some(n) = normalized_mmr(candidate) {
            return Some(n);
        }
    }
    if depth > 0 {
        for candidate in object.values() {
            if let Some(n) = find_mmr(candidate, depth - 1) {
                return Some(n);
            }
        }
    }
    None
}
fn normalized_mmr(value: &Value) -> Option<u64> {
    value
        .as_f64()
        .or_else(|| value.as_str().and_then(|s| s.trim().parse().ok()))
        .filter(|n| n.is_finite() && *n > 0.0 && *n <= 1_000_000.0)
        .map(|n| n.round() as u64)
}
fn find_profile_link(value: &Value, depth: usize) -> Option<String> {
    let profile=Regex::new(r"(?i)battlenet:://starcraft/profile/\d+/\d+|https?://starcraft2\.blizzard\.com/profile/\d+/\d+/\d+").unwrap();
    find_string(value, depth, &|_, s| profile.is_match(s)).and_then(|s| {
        profile.find(&s).map(|m| {
            let found = m.as_str();
            if found.to_ascii_lowercase().starts_with("battlenet") {
                format!("battlenet{}", &found[9..])
            } else {
                found.to_owned()
            }
        })
    })
}
fn find_string(
    value: &Value,
    depth: usize,
    predicate: &dyn Fn(&str, &str) -> bool,
) -> Option<String> {
    if let Some(object) = value.as_object() {
        for (key, candidate) in object {
            if let Some(s) = candidate
                .as_str()
                .map(str::trim)
                .filter(|s| s.len() <= 2048 && predicate(key, s))
            {
                return Some(s.to_owned());
            }
        }
        if depth > 0 {
            for candidate in object.values() {
                if let Some(s) = find_string(candidate, depth - 1, predicate) {
                    return Some(s);
                }
            }
        }
    } else if depth > 0
        && let Some(array) = value.as_array()
    {
        for candidate in array {
            if let Some(s) = find_string(candidate, depth - 1, predicate) {
                return Some(s);
            }
        }
    }
    None
}
fn has_final_result(session: &Value) -> bool {
    session["players"].as_array().is_some_and(|players| {
        players
            .iter()
            .any(|p| p["result"] == "Victory" || p["result"] == "Defeat")
    })
}

#[derive(Default)]
pub struct SessionTracker {
    anchor: Option<(String, String, bool)>,
    last_event: Option<String>,
    previous_players: Vec<Value>,
    last_clock: Option<(DateTime<Utc>, Option<i64>)>,
}
impl SessionTracker {
    pub fn observe(&mut self, mut session: Value) -> (Value, bool) {
        if session["isActive"] != true || session["mode"] != "ranked-1v1" {
            *self = Self::default();
            return (session, false);
        }
        // Race, MMR and profile fields may arrive on separate /game polls.
        // They update the existing game, never its identity or start time.
        let mut players = session["players"].as_array().cloned().unwrap_or_default();
        let mut names: Vec<_> = players
            .iter()
            .map(|p| p["name"].as_str().unwrap_or("").trim().to_lowercase())
            .collect();
        names.sort();
        let key = names.join("|");
        let raw = session["startedAt"]
            .as_str()
            .unwrap_or_else(|| session["detectedAt"].as_str().unwrap_or(""))
            .to_owned();
        let final_result = has_final_result(&session);
        // /game can keep returning the previous result while SC2 is in its
        // menus. Its frozen displayTime would produce a new estimated start
        // after every restart. A result can only finish a game we saw live.
        // Archive sync can still import missed games from real replay files.
        if final_result && self.anchor.as_ref().is_none_or(|(old, _, _)| old != &key) {
            session["isActive"] = json!(false);
            return (session, false);
        }
        // displayTime can stay at zero during loading or stop on pause.
        // On consecutive polls only a clock reset is evidence of a rematch.
        // After a gap longer than the maximum polling period plus lookup
        // time, fall back to comparing the estimated start with the anchor.
        let clock = session["detectedAt"]
            .as_str()
            .and_then(parse_time)
            .map(|now| {
                let elapsed = session["startedAt"]
                    .as_str()
                    .and_then(parse_time)
                    .map(|start| (now - start).num_seconds());
                (now, elapsed)
            });
        let previous = std::mem::replace(&mut self.last_clock, clock);
        let fresh = self.anchor.as_ref().is_none_or(|(old, start, ended)| {
            if old != &key {
                return true;
            }
            if final_result {
                return false;
            }
            if !ended
                && let (Some((then, before)), Some((now, after))) = (previous, clock)
                && (0..=90).contains(&(now - then).num_seconds())
            {
                return before.zip(after).is_some_and(|(a, b)| a > b + 5);
            }
            parse_time(start)
                .zip(parse_time(&raw))
                .is_some_and(|(a, b)| (b - a).num_milliseconds().abs() > 5000)
        });
        if fresh {
            self.anchor = Some((key, raw, final_result));
            self.previous_players.clear();
            self.last_event = None;
        } else if final_result && let Some(anchor) = self.anchor.as_mut() {
            anchor.2 = true;
        }
        let Some((key, start, had_final)) = self.anchor.as_ref() else {
            return (session, false);
        };
        if names.len() == 2 && names[0] != names[1] {
            for player in &mut players {
                let Some(previous) = self
                    .previous_players
                    .iter()
                    .find(|p| p["name"] == player["name"])
                else {
                    continue;
                };
                if player["race"] == "Unknown"
                    || (player["race"] == "Random" && previous["race"] != "Unknown")
                {
                    player["race"] = previous["race"].clone();
                }
                for field in ["mmr", "profileLink", "battleTag", "isUser"] {
                    if player[field].is_null()
                        && !previous[field].is_null()
                        && (field != "mmr" || player["race"] == previous["race"])
                    {
                        player[field] = previous[field].clone();
                    }
                }
            }
        }
        session["startedAt"] = json!(start);
        session["id"] = json!(format!("{key}:{start}"));
        let mut result_keys: Vec<_> = players.iter().map(Value::to_string).collect();
        self.previous_players = players.clone();
        session["players"] = Value::Array(players);
        result_keys.sort();
        let event = format!("{}:{}", session["id"], result_keys.join("|"));
        let changed = (!*had_final || final_result) && self.last_event.as_deref() != Some(&event);
        if changed {
            self.last_event = Some(event);
        }
        (session, changed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn at(value: &str) -> DateTime<Utc> {
        parse_time(value).unwrap()
    }
    fn payload() -> Value {
        json!({"players":[{"name":"<TAG>Игрок","race":"Terran","isUser":true},{"name":"Enemy","race":"Zerg","MMR":"4300"}],"displayTime":100,"isReplay":false})
    }
    #[test]
    fn normalizes_real_fields_without_claiming_replays_or_team_games_are_ranked() {
        let mut raw = payload();
        let session = session_from_payload(&raw, at("2026-01-01T12:00:00Z")).unwrap();
        assert_eq!(session["players"][1]["mmr"], 4300);
        assert_eq!(session["mode"], "ranked-1v1");
        assert_eq!(session["startedAt"], "2026-01-01T11:58:20.000Z");
        assert_eq!(
            find_user_index(session["players"].as_array().unwrap(), "Игрок"),
            Some(0)
        );
        raw["isReplay"] = json!(true);
        let replay = session_from_payload(&raw, Utc::now()).unwrap();
        assert_eq!(replay["mode"], "unsupported");
        assert_eq!(replay["isActive"], false);
    }
    #[test]
    fn abbreviated_client_races_and_late_fields_update_the_same_live_game() {
        let mut tracker = SessionTracker::default();
        let mut raw = json!({"displayTime":12,"isReplay":false,"players":[
            {"id":1,"name":"Local","race":"Prot","type":"user","result":"Undecided"},
            {"id":2,"name":"Opponent","race":"Rand","type":"user","result":"Undecided"}
        ]});
        let mut observe = |payload: &Value, time: &str| {
            tracker.observe(session_from_payload(payload, at(time)).unwrap())
        };
        let (first, changed) = observe(&raw, "2026-01-01T12:00:00Z");
        assert!(changed);
        assert_eq!(first["players"][0]["race"], "Protoss");
        assert_eq!(first["players"][1]["race"], "Random");
        raw["players"][1]["race"] = json!("Terr");
        let (live, changed) = observe(&raw, "2026-01-01T12:00:01Z");
        assert!(changed);
        assert_eq!(live["players"][1]["race"], "Terran");
        assert!(live["players"][1]["mmr"].is_null());
        assert_eq!(live["id"], first["id"]);
        raw["players"][1]["mmr"] = json!(5123);
        assert!(observe(&raw, "2026-01-01T12:00:02Z").1);
        raw["players"][1] = json!({"name":"Opponent","result":"Undecided"});
        raw["players"].as_array_mut().unwrap().reverse();
        let (late, changed) = observe(&raw, "2026-01-01T12:00:03Z");
        assert!(!changed);
        assert_eq!(late["players"][0]["race"], "Terran");
        assert_eq!(late["players"][0]["mmr"], 5123);
        raw["players"][0]["race"] = json!("Random");
        raw["players"][0]["actualRace"] = json!("Zerg");
        let (new_game, changed) = observe(&raw, "2026-01-01T12:10:00Z");
        assert!(changed);
        assert_ne!(new_game["id"], first["id"]);
        assert_eq!(new_game["players"][0]["race"], "Zerg");
        assert!(new_game["players"][0]["mmr"].is_null());
    }
    #[test]
    fn paused_clock_and_late_race_keep_one_game_until_a_real_clock_reset() {
        let mut tracker = SessionTracker::default();
        let mut raw = payload();
        let sample = |tracker: &mut SessionTracker, raw: &Value, time: &str| {
            tracker.observe(session_from_payload(raw, at(time)).unwrap())
        };
        raw["displayTime"] = json!(0);
        raw["players"][1]["race"] = json!("Unknown");
        let (first, _) = sample(&mut tracker, &raw, "2026-01-01T12:00:00Z");
        raw["players"][1]["race"] = json!("Terr");
        let (loaded, changed) = sample(&mut tracker, &raw, "2026-01-01T12:00:08Z");
        assert!(changed);
        assert_eq!(loaded["id"], first["id"]);
        assert_eq!(loaded["players"][1]["race"], "Terran");
        raw["displayTime"] = json!(60);
        let (running, changed) = sample(&mut tracker, &raw, "2026-01-01T12:01:08Z");
        assert!(!changed);
        let (paused, changed) = sample(&mut tracker, &raw, "2026-01-01T12:01:20Z");
        assert!(!changed);
        assert_eq!(paused["id"], running["id"]);
        raw["displayTime"] = json!(1);
        raw["players"][1] = json!({"name":"Enemy","race":"Prot"});
        let (rematch, changed) = sample(&mut tracker, &raw, "2026-01-01T12:01:31Z");
        assert!(changed);
        assert_ne!(rematch["id"], first["id"]);
        assert!(rematch["players"][1]["mmr"].is_null());
    }

    #[test]
    fn stable_session_survives_timer_jitter_but_accepts_final_result_once() {
        let mut tracker = SessionTracker::default();
        let mut raw = payload();
        let (first, changed) =
            tracker.observe(session_from_payload(&raw, at("2026-01-01T12:00:00Z")).unwrap());
        assert!(changed);
        raw["displayTime"] = json!(101);
        let (next, changed) =
            tracker.observe(session_from_payload(&raw, at("2026-01-01T12:00:02Z")).unwrap());
        assert!(!changed);
        assert_eq!(first["id"], next["id"]);
        raw["players"][0]["result"] = json!("Victory");
        assert!(
            tracker
                .observe(session_from_payload(&raw, at("2026-01-01T12:00:02Z")).unwrap())
                .1
        );
        assert!(
            !tracker
                .observe(session_from_payload(&raw, at("2026-01-01T12:00:03Z")).unwrap())
                .1
        );
        raw["players"][0]["result"] = json!("Undecided");
        assert!(
            !tracker
                .observe(session_from_payload(&raw, at("2026-01-01T12:00:03Z")).unwrap())
                .1
        );
    }
    #[test]
    fn a_stale_result_cannot_create_a_match_after_startup_or_reset() {
        let mut tracker = SessionTracker::default();
        let mut raw = payload();
        raw["displayTime"] = json!(422);
        raw["players"][0]["result"] = json!("Defeat");
        raw["players"][1]["result"] = json!("Victory");
        let sample = |tracker: &mut SessionTracker, raw: &Value, time: &str| {
            tracker.observe(session_from_payload(raw, at(time)).unwrap())
        };
        for time in ["2026-01-01T12:00:00Z", "2026-01-01T14:10:22Z"] {
            let (stale, changed) = sample(&mut tracker, &raw, time);
            assert!(!changed);
            assert_eq!(stale["isActive"], false);
        }
        // Same players, races and result in an actual rematch still count.
        let mut live = raw.clone();
        live["displayTime"] = json!(2);
        for p in live["players"].as_array_mut().unwrap() {
            p["result"] = json!("Undecided");
        }
        let (start, changed) = sample(&mut tracker, &live, "2026-01-01T14:11:00Z");
        assert!(changed);
        let mut unrelated = raw.clone();
        unrelated["players"][1]["name"] = json!("Someone else");
        assert!(!sample(&mut tracker, &unrelated, "2026-01-01T14:11:01Z").1);
        let (finish, changed) = sample(&mut tracker, &raw, "2026-01-01T14:18:00Z");
        assert!(changed);
        assert_eq!(finish["id"], start["id"]);
        assert!(!sample(&mut tracker, &json!({}), "2026-01-01T14:19:00Z").1);
        assert!(!sample(&mut tracker, &raw, "2026-01-01T14:30:00Z").1);
    }
    #[test]
    fn malformed_payload_does_not_become_an_active_match() {
        assert!(session_from_payload(&Value::Null, Utc::now()).is_err());
        assert_eq!(
            session_from_payload(&json!({}), Utc::now()).unwrap()["isActive"],
            false
        );
    }

    #[test]
    fn full_client_toon_keeps_realm_and_overrides_opaque_link() {
        let mut raw = payload();
        raw["players"][1]["profile"] = json!("battlenet:://starcraft/profile/2/12345");
        raw["players"][1]["ladder"] = json!({"toon":"2-S2-2-16215737210316521472"});
        raw["players"][0]["toon"] = json!("0-S2-0-0");
        let session = session_from_payload(&raw, Utc::now()).unwrap();
        assert_eq!(
            session["players"][1]["profileLink"],
            "https://starcraft2.blizzard.com/profile/2/2/16215737210316521472"
        );
        assert!(session["players"][0]["profileLink"].is_null());
    }

    #[test]
    fn profile_links_match_incumbent_substring_and_case_normalization() {
        let mut raw = payload();
        raw["players"][1]["profile"] = json!("Player BATTLEnet:://starcraft/profile/2/12345 (EU)");
        raw["players"][1]["ladder"] = json!({"currentRankedMMR":"4567"});
        raw["players"][1].as_object_mut().unwrap().remove("MMR");
        let session = session_from_payload(&raw, Utc::now()).unwrap();
        assert_eq!(
            session["players"][1]["profileLink"],
            "battlenet:://starcraft/profile/2/12345"
        );
        assert_eq!(session["players"][1]["mmr"], 4567);
    }

    fn isolated_runtime() -> (tempfile::TempDir, Runtime) {
        let directory = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::open(directory.path().to_path_buf()).unwrap());
        let runtime = Runtime::new(
            store,
            ReplayRunner::new(
                PathBuf::from("missing-node"),
                PathBuf::from("missing-worker"),
            ),
            Arc::new(|_, _| {}),
        )
        .unwrap();
        (directory, runtime)
    }

    fn changed_snapshot() -> Value {
        json!({"result":{"changed":true},"records":{"opponents":[{"id":"opponent","nickname":"from-worker"}],"matches":[],"candidates":[]}})
    }

    #[test]
    fn redirected_documents_and_explicit_replay_folder_are_respected() {
        let dir = tempfile::tempdir().unwrap();
        let docs = dir.path().join("Мои документы");
        let guess = dir.path().join("Documents");
        let known = docs.join("StarCraft II/Accounts");
        let backup = guess.join("StarCraft II/Accounts");
        std::fs::create_dir_all(backup.parent().unwrap()).unwrap();
        std::fs::create_dir_all(&known).unwrap();
        let roots = [Some(docs), Some(guess), None];
        assert_eq!(find_replay_directory(roots.clone()).unwrap(), known);
        std::fs::create_dir_all(&backup).unwrap();
        assert_eq!(find_replay_directory(roots).unwrap(), known);
        assert_eq!(
            replay_directory(&json!({"replayDirectory":backup})).unwrap(),
            backup
        );
    }

    #[tokio::test]
    async fn local_tags_use_linked_facts_without_changing_the_review_or_writing_without_consent() {
        let (directory, runtime) = isolated_runtime();
        let file = directory.path().join("Überprüfung.SC2Replay");
        std::fs::write(&file, b"tagged fixture").unwrap();
        let id = crate::postmatch::fingerprint(&file).unwrap();
        let mut raw = serde_json::from_str::<Value>(include_str!(
            "../../tests/fixtures/postmatch-review.json"
        ))
        .unwrap()["payload"]
            .clone();
        raw["story"]["tracker_revision"] = json!(crate::postmatch::TRACKER_REVISION);
        raw["players"][0]["race"] = json!("Terran");
        raw["players"][1]["race"] = json!("Protoss");
        raw["story"]["events"][10]["upgrade"] = json!("BansheeCloak");
        let facts = crate::postmatch::sanitize(&raw, &id).unwrap();
        runtime
            .store
            .save_postmatch(&id, &facts, &json!({"id":id,"startedAt":1}))
            .unwrap();
        let original = json!({"id":"player","nickname":raw["players"][0]["name"],"race":"Terran","strategyTags":["keep, comma"]});
        runtime
            .store
            .save_record("opponents", original.clone())
            .unwrap();
        runtime
            .store
            .save_record(
                "matches",
                json!({"id":"m1","opponentId":"player","opponentRace":"Terran","replayPath":file}),
            )
            .unwrap();
        let request = json!({"matchId":"m1","opponentId":"player","race":"Terran"});
        let before = runtime.postmatch_status();
        let latest = runtime.store.postmatch_latest().unwrap();
        for field in ["opponentId", "race", "matchId"] {
            let mut changed = request.clone();
            changed[field] = json!("unrelated");
            assert!(runtime.tag_evidence(&changed).await.is_err());
        }
        let result = runtime.tag_evidence(&request).await.unwrap().local();
        assert_eq!(
            result,
            json!({"suggestions":[{"id":"earlyCloak","second":313}]})
        );
        assert_eq!(runtime.postmatch_status(), before);
        assert_eq!(runtime.store.postmatch_latest().unwrap(), latest);
        assert_eq!(
            runtime.store.record("opponents", "player").unwrap(),
            Some(original.clone())
        );
        let edit = json!({"opponentId":"player","race":"Terran","expected":original["strategyTags"],
            "suggestions":[result["suggestions"][0]["id"]]});
        runtime
            .store
            .handle("editStrategyTags", edit.clone())
            .unwrap();
        assert!(runtime.store.handle("editStrategyTags", edit).is_err());
        assert_eq!(
            runtime
                .store
                .record("opponents", "player")
                .unwrap()
                .unwrap()["strategyTags"],
            json!(["keep, comma", "@earlyCloak"])
        );
    }

    #[test]
    fn replay_link_is_limited_to_the_selected_match_and_its_file() {
        let (directory, runtime) = isolated_runtime();
        let file = directory.path().join("Мой матч, часть 1.SC2Replay");
        std::fs::write(&file, b"fixture").unwrap();
        runtime
            .store
            .save_record("matches", json!({"id":"m1","replayPath":file}))
            .unwrap();
        let request = json!({"matchId":"m1","replayPath":file});
        assert_eq!(
            runtime.history_replay(&request).unwrap(),
            file.canonicalize().unwrap()
        );
        assert!(
            runtime
                .history_replay(&json!({"matchId":"m2","replayPath":file}))
                .is_err()
        );
        assert!(
            runtime
                .history_replay(&json!({"matchId":"m1","replayPath":"other.SC2Replay"}))
                .is_err()
        );
    }

    #[test]
    fn public_postmatch_failures_are_distinct_safe_and_cannot_override_a_new_generation() {
        let (_directory, runtime) = isolated_runtime();
        let mut codes = HashSet::new();
        for error in [
            "decode: Replay analysis timed out after 45 seconds.",
            "decode: Replay analysis requires a supported modern scaled Faster game clock",
            "projection: Invalid post-match numeric fact C:/private/source.SC2Replay",
            "storage: disk error C:/private/profile.sqlite",
        ] {
            runtime.publish_postmatch_failure(None, 0, error);
            let status = runtime.postmatch_status();
            assert_eq!(status["status"], "error");
            assert!(codes.insert(status["errorCode"].as_str().unwrap().to_string()));
            assert!(!status.to_string().contains("private"));
            assert!(!status.to_string().contains("SC2Replay"));
        }
        *runtime.inner.postmatch_generation.lock().unwrap() = 1;
        let ready = json!({"status":"ready","id":"new"});
        *runtime.inner.postmatch.lock().unwrap() = ready.clone();
        runtime.publish_postmatch_failure(Some("old"), 0, "decode: timed out");
        assert_eq!(*runtime.inner.postmatch.lock().unwrap(), ready);
    }

    #[tokio::test]
    async fn selected_replay_uses_owned_cache_without_inventing_an_opponent_or_match() {
        let (directory, runtime) = isolated_runtime();
        let path = directory.path().join("team-game.SC2Replay");
        let original = b"synthetic source fixture; never a user replay";
        std::fs::write(&path, original).unwrap();
        let id = crate::postmatch::fingerprint(&path).unwrap();
        let fixture = serde_json::from_str::<Value>(include_str!(
            "../../tests/fixtures/postmatch-review.json"
        ))
        .unwrap()["payload"]
            .clone();
        let facts = crate::postmatch::sanitize(&fixture, &id).unwrap();
        runtime
            .store
            .save_postmatch(
                &id,
                &facts,
                &json!({"id":id,"matchId":null,"startedAt":1000}),
            )
            .unwrap();
        let before = runtime.postmatch_status();
        assert!(runtime.prepare_selected_postmatch(None).unwrap().is_null());
        assert_eq!(runtime.postmatch_status(), before);
        let processing = runtime.prepare_selected_postmatch(Some(&path)).unwrap();
        assert_eq!(processing["status"], "processing");
        assert!(processing["matchId"].is_null());
        let task = runtime.inner.postmatch_task.lock().unwrap().take().unwrap();
        task.await.unwrap();
        assert_eq!(runtime.postmatch_status()["status"], "ready");
        assert_eq!(runtime.postmatch_status()["id"], id);
        assert!(runtime.store.records("matches").unwrap().is_empty());
        assert!(runtime.store.records("opponents").unwrap().is_empty());
        assert_eq!(std::fs::read(&path).unwrap(), original);
        assert!(!runtime.postmatch_status().to_string().contains("SC2Replay"));
        let reopened = Runtime::new(
            runtime.store.clone(),
            ReplayRunner::new(PathBuf::from("missing"), PathBuf::from("missing")),
            Arc::new(|_, _| {}),
        )
        .unwrap();
        assert_eq!(reopened.postmatch_status()["id"], id);
        assert!(reopened.postmatch_status()["matchId"].is_null());
    }

    #[tokio::test]
    async fn analysis_navigation_chooses_last_game_and_keeps_an_already_current_selection() {
        let (directory, runtime) = isolated_runtime();
        let root = directory.path().join("test-replays");
        std::fs::create_dir_all(&root).unwrap();
        runtime
            .store
            .save_settings(json!({"replayDirectory":root}))
            .unwrap();
        let latest = || runtime.dispatch("prepareLatestAnalysis", Value::Null);
        assert!(
            runtime
                .dispatch(
                    "prepareLatestAnalysis",
                    json!({"replayPath":"new.SC2Replay"})
                )
                .await
                .unwrap()
                .is_err()
        );
        assert_eq!(latest().await.unwrap().unwrap()["status"], "empty");

        let mut ids = Vec::new();
        for (key, day) in [("latest", 22), ("other", 10)] {
            let path = root.join(format!("{key}.SC2Replay"));
            std::fs::write(&path, key).unwrap();
            let id = crate::postmatch::fingerprint(&path).unwrap();
            let mut raw = serde_json::from_str::<Value>(include_str!(
                "../../tests/fixtures/postmatch-review.json"
            ))
            .unwrap()["payload"]
                .clone();
            raw["story"]["tracker_revision"] = json!(crate::postmatch::TRACKER_REVISION);
            let facts = crate::postmatch::sanitize(&raw, &id).unwrap();
            runtime
                .store
                .save_postmatch(&id, &facts, &json!({"id":id,"startedAt":1}))
                .unwrap();
            runtime
                .store
                .save_record(
                    "matches",
                    json!({
                        "id":key,"replayPath":path,"playedAt":format!("2026-03-{day}T08:20:00Z")
                    }),
                )
                .unwrap();
            ids.push(id);
        }
        let history = runtime
            .dispatch("preparePostmatch", json!({"matchId":"other"}))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(history["matchId"], "other");
        let job = runtime.inner.postmatch_task.lock().unwrap().take().unwrap();
        job.await.unwrap();
        assert_eq!(runtime.postmatch_status()["id"], ids[1]);
        let result = latest().await.unwrap().unwrap();
        assert_eq!(result["matchId"], "latest");
        let job = runtime.inner.postmatch_task.lock().unwrap().take().unwrap();
        job.await.unwrap();
        let selected = runtime.postmatch_status();
        assert_eq!(selected["id"], ids[0]);
        assert_eq!(selected, latest().await.unwrap().unwrap());
        assert!(runtime.inner.postmatch_task.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn history_and_explorer_resolve_the_same_moved_file_without_rewriting_history() {
        let (directory, runtime) = isolated_runtime();
        let root = directory.path().join("Accounts");
        let folder = root.join("1/Replays/Multiplayer");
        std::fs::create_dir_all(&folder).unwrap();
        let name = "Храм, тест (9).SC2Replay";
        let saved = directory.path().join("old").join(name);
        let source = folder.join(name);
        let original = b"synthetic moved file";
        std::fs::write(&source, original).unwrap();
        runtime
            .store
            .save_settings(json!({"replayDirectory":root}))
            .unwrap();
        runtime
            .store
            .save_record("matches", json!({"id":"moved","replayPath":saved}))
            .unwrap();
        let id = crate::postmatch::fingerprint(&source).unwrap();
        let fixture: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/postmatch-review.json"))
                .unwrap();
        let facts = crate::postmatch::sanitize(&fixture["payload"], &id).unwrap();
        runtime
            .store
            .save_postmatch(&id, &facts, &json!({"id":id,"startedAt":1}))
            .unwrap();
        let request = json!({"matchId":"moved","replayPath":saved});
        assert_eq!(
            runtime.history_replay(&request).unwrap(),
            source.canonicalize().unwrap()
        );
        // The renderer must use an existing match id, never a caller-supplied path.
        assert!(
            runtime
                .dispatch("preparePostmatch", request.clone())
                .await
                .unwrap()
                .is_err()
        );
        let open = || runtime.dispatch("preparePostmatch", json!({"matchId":"moved"}));
        assert_eq!(open().await.unwrap().unwrap()["status"], "processing");
        let task = runtime.inner.postmatch_task.lock().unwrap().take().unwrap();
        task.await.unwrap();
        assert_eq!(runtime.postmatch_status()["matchId"], "moved");
        assert_eq!(runtime.analysis_data(&id).await.unwrap()["id"], id);
        assert_eq!(
            runtime.store.record("matches", "moved").unwrap().unwrap()["replayPath"],
            json!(saved)
        );
        assert_eq!(std::fs::read(&source).unwrap(), original);
        std::fs::write(root.join(name), b"duplicate").unwrap();
        assert_eq!(
            runtime.history_replay(&request).unwrap_err(),
            "replay_ambiguous"
        );
        assert_eq!(open().await.unwrap().unwrap_err(), "replay_ambiguous");
        assert_eq!(runtime.postmatch_status()["id"], id);
    }

    #[test]
    fn selected_replay_rejects_paths_outside_review_boundary_before_touching_analysis() {
        let (directory, runtime) = isolated_runtime();
        std::fs::create_dir_all(directory.path().join("fixtures/replays")).unwrap();
        let runtime = runtime.for_visual_review().unwrap();
        let outside = directory.path().join("outside.SC2Replay");
        std::fs::write(&outside, b"synthetic unchanged").unwrap();
        assert!(
            runtime
                .prepare_selected_postmatch(Some(&outside))
                .unwrap_err()
                .contains("only its own")
        );
        assert!(
            runtime
                .prepare_selected_postmatch(Some(Path::new("relative.SC2Replay")))
                .is_err()
        );
        assert_eq!(runtime.postmatch_status()["status"], "empty");
        assert_eq!(std::fs::read(outside).unwrap(), b"synthetic unchanged");
    }

    #[tokio::test]
    async fn clear_stats_cancels_postmatch_and_clears_the_cache_across_restarts() {
        let (directory, runtime) = isolated_runtime();
        let id = "d".repeat(64);
        let fixture = serde_json::from_str::<Value>(include_str!(
            "../../tests/fixtures/postmatch-review.json"
        ))
        .unwrap()["payload"]
            .clone();
        let facts = crate::postmatch::sanitize(&fixture, &id).unwrap();
        runtime
            .store
            .save_postmatch(
                &id,
                &facts,
                &json!({"id":id,"matchId":"m1","startedAt":1000}),
            )
            .unwrap();
        *runtime.inner.postmatch.lock().unwrap() =
            json!({"status":"ready","id":id,"matchId":"m1","startedAt":1000});
        assert!(runtime.postmatch_data().unwrap().is_some());
        runtime
            .dispatch("clearStats", Value::Null)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(runtime.postmatch_status()["status"], "empty");
        assert!(runtime.postmatch_data().unwrap().is_none());
        assert!(runtime.store.postmatch_facts(&id).unwrap().is_none());
        let reopened = Runtime::new(
            Arc::new(Store::open(directory.path().to_path_buf()).unwrap()),
            ReplayRunner::new(PathBuf::from("missing"), PathBuf::from("missing")),
            Arc::new(|_, _| {}),
        )
        .unwrap();
        assert_eq!(reopened.postmatch_status()["status"], "empty");
    }

    #[test]
    fn isolated_runtime_cannot_enable_external_worker_sources_through_settings() {
        let (_directory, runtime) = isolated_runtime();
        runtime.store.save_settings(json!({"externalSourcesEnabled":true,"externalSources":{"sc2Pulse":true,"localFixture":true}})).unwrap();
        let runtime = runtime.without_network();
        let settings = runtime.worker_settings().unwrap();
        assert_eq!(settings["externalSourcesEnabled"], false);
        assert_eq!(settings["externalSources"]["sc2Pulse"], false);
        assert_eq!(settings["externalSources"]["localFixture"], false);
        assert_eq!(
            runtime.store.settings().unwrap()["externalSourcesEnabled"],
            true
        );
    }

    #[test]
    fn visual_review_never_uses_personal_replay_fallback_or_edited_settings() {
        let (_directory, runtime) = isolated_runtime();
        let owned = runtime.store.root().join("fixtures/replays");
        std::fs::create_dir_all(&owned).unwrap();
        let runtime = runtime.for_visual_review().unwrap();
        assert_eq!(
            runtime.configured_replay_directory(&json!({"replayDirectory":"C:/personal/replays"})),
            Some(owned.clone())
        );
        assert!(
            runtime
                .validate_review_settings(&json!({"replayDirectory":"C:/personal/replays"}))
                .is_err()
        );
        assert!(
            runtime
                .validate_review_settings(&json!({"replayDirectory":owned}))
                .is_ok()
        );
        let outside = runtime.store.root().join("outside.SC2Replay");
        std::fs::write(&outside, b"read-only fixture").unwrap();
        assert!(runtime.validate_review_replay(&outside).is_err());
        let inside = owned.join("inside.SC2Replay");
        std::fs::write(&inside, b"read-only fixture").unwrap();
        assert!(runtime.validate_review_replay(&inside).is_ok());
        assert!(
            runtime
                .validate_review_replay(&crate::replay::standard_path(&inside))
                .is_ok()
        );
        assert!(
            runtime
                .validate_review_replay(&owned.join("../../outside.SC2Replay"))
                .is_err()
        );
        assert_eq!(std::fs::read(&outside).unwrap(), b"read-only fixture");
    }

    #[tokio::test]
    async fn stopped_monitor_cannot_commit_inflight_worker_result_or_change_status() {
        let (_directory, runtime) = isolated_runtime();
        runtime.inner.monitoring.lock().unwrap()["running"] = json!(true);
        runtime.stop_monitoring();
        assert!(
            runtime
                .commit_domain_response(&changed_snapshot(), Some(Operation::Monitor(0)), 0)
                .is_err()
        );
        runtime.monitor_error(0, "stale error");
        assert_eq!(
            runtime.store.records("opponents").unwrap(),
            Vec::<Value>::new()
        );
        assert_eq!(runtime.monitoring_status(), json!({"running":false}));
    }

    #[tokio::test]
    async fn stopped_watcher_and_shutdown_invalidate_old_snapshots() {
        let (_directory, runtime) = isolated_runtime();
        runtime.stop_watcher();
        assert!(
            runtime
                .commit_domain_response(&changed_snapshot(), Some(Operation::Watcher(0)), 0)
                .is_err()
        );
        runtime.shutdown();
        assert!(
            runtime
                .commit_domain_response(&changed_snapshot(), None, 0)
                .is_err()
        );
        assert!(runtime.start_monitoring().is_err());
        assert!(runtime.start_watcher().is_err());
        assert!(runtime.store.records("opponents").unwrap().is_empty());
    }

    #[tokio::test]
    async fn malformed_worker_snapshot_rolls_back_all_collections() {
        let (_directory, runtime) = isolated_runtime();
        runtime
            .store
            .save_record("opponents", json!({"id":"kept","nickname":"preserved"}))
            .unwrap();
        let mut response = changed_snapshot();
        response["records"]["matches"] = json!([{"playedAt":"missing-id"}]);
        assert!(runtime.commit_domain_response(&response, None, 0).is_err());
        assert_eq!(runtime.store.records("opponents").unwrap()[0]["id"], "kept");
    }

    #[tokio::test]
    async fn reload_invalidates_both_live_generations_and_resets_identity_tracker() {
        let (_directory, runtime) = isolated_runtime();
        runtime.start_monitoring().unwrap();
        runtime.start_watcher().unwrap();
        let old_monitor = *runtime.inner.monitor_generation.lock().unwrap();
        let old_watcher = *runtime.inner.watcher_generation.lock().unwrap();
        runtime.reload_settings().unwrap();
        assert_ne!(
            *runtime.inner.monitor_generation.lock().unwrap(),
            old_monitor
        );
        assert_ne!(
            *runtime.inner.watcher_generation.lock().unwrap(),
            old_watcher
        );
        assert!(
            runtime
                .commit_domain_response(
                    &changed_snapshot(),
                    Some(Operation::Monitor(old_monitor)),
                    0
                )
                .is_err()
        );
        assert!(
            runtime
                .commit_domain_response(
                    &changed_snapshot(),
                    Some(Operation::Watcher(old_watcher)),
                    0
                )
                .is_err()
        );
        runtime.shutdown();
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn auto_watch_observes_new_files_without_switching_analysis_or_starting_live_monitor() {
        let (directory, runtime) = isolated_runtime();
        let replays = directory.path().join("Multiplayer");
        std::fs::create_dir(&replays).unwrap();
        let archived = replays.join("old.SC2Replay");
        std::fs::write(&archived, b"prior").unwrap();
        let old_id = crate::postmatch::fingerprint(&archived).unwrap();
        runtime
            .store
            .save_settings(json!({"replayDirectory":replays}))
            .unwrap();
        let before = runtime.postmatch_status();
        // Exercise the interactive settings hook without contacting SC2's
        // live game API. This fixture has no parser and can never launch SC2.
        *runtime.inner.autostart_task.lock().unwrap() = Some(tokio::spawn(async {}));
        runtime.reload_settings().unwrap();
        assert!(runtime.inner.auto_watch.lock().unwrap().is_some());
        tokio::time::sleep(Duration::from_millis(650)).await;
        let path = replays.join("new.SC2Replay");
        std::fs::write(&path, b"new file").unwrap();
        let id = crate::postmatch::fingerprint(&path).unwrap();
        // Saving an unrelated setting cannot reset the discovery cutoff.
        runtime
            .store
            .save_settings(json!({"language":"en"}))
            .unwrap();
        runtime.reload_settings().unwrap();
        let status = |key| runtime.inner.positions.status(runtime.store.root(), key);
        tokio::time::timeout(Duration::from_secs(10), async {
            while status(&id)["status"] != "error" {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .expect("the bundled parser should be requested for the new file");
        assert_eq!(status(&id)["code"], "game_version");
        assert_eq!(status(&old_id)["status"], "idle");
        assert_eq!(runtime.postmatch_status(), before);
        assert_eq!(runtime.watcher_status()["running"], false);
        assert_eq!(runtime.monitoring_status()["running"], false);
        runtime
            .store
            .save_settings(json!({"autoRefinePositions":false}))
            .unwrap();
        runtime.reload_settings().unwrap();
        assert!(runtime.inner.auto_watch.lock().unwrap().is_none());
        runtime
            .store
            .save_settings(json!({"autoRefinePositions":true}))
            .unwrap();
        runtime
            .clone()
            .without_network()
            .apply_auto_refine_setting()
            .unwrap();
        assert!(runtime.inner.auto_watch.lock().unwrap().is_none());
        runtime.reload_settings().unwrap();
        assert!(runtime.inner.auto_watch.lock().unwrap().is_some());
        runtime.shutdown();
        assert!(runtime.inner.auto_watch.lock().unwrap().is_none());
    }

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "Set SC2_POSITION_TEST_REPLAY to a compatible file. Starts an installed private SC2 instance."]
    async fn local_auto_position_capture() {
        let source = PathBuf::from(std::env::var_os("SC2_POSITION_TEST_REPLAY").unwrap());
        assert!(source.is_absolute());
        let id = crate::postmatch::fingerprint(&source).unwrap();
        let (directory, mut runtime) = isolated_runtime();
        let resources = Path::new(env!("CARGO_MANIFEST_DIR")).join("../resources/compose-runtime");
        runtime.replay =
            ReplayRunner::new(resources.join("node.exe"), resources.join("worker.mjs"));
        let replays = directory.path().join("Multiplayer");
        std::fs::create_dir(&replays).unwrap();
        runtime
            .store
            .save_settings(json!({"replayDirectory":replays}))
            .unwrap();
        let previous = runtime.postmatch_status();
        let saved = runtime.store.postmatch_latest().unwrap();
        runtime.apply_auto_refine_setting().unwrap();
        tokio::time::sleep(Duration::from_millis(700)).await;
        let started = std::time::Instant::now();
        std::fs::write(
            replays.join("fixture.SC2Replay"),
            std::fs::read(&source).unwrap(),
        )
        .unwrap();
        let mut observed = false;
        tokio::time::timeout(Duration::from_secs(1200), async {
            loop {
                let status = runtime.inner.positions.status(runtime.store.root(), &id);
                match status["status"].as_str() {
                    Some("running") if !observed => {
                        eprintln!("Detected new replay after {:?}", started.elapsed());
                        observed = true;
                    }
                    Some("ready") => break,
                    Some("error") => panic!("automatic capture failed {status}"),
                    _ => {}
                }
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        })
        .await
        .unwrap();
        assert!(observed);
        assert_eq!(runtime.postmatch_status(), previous);
        assert_eq!(runtime.store.postmatch_latest().unwrap(), saved);
        let stats = runtime.position_cache_stats().unwrap();
        let bytes = crate::motion::load_cached(runtime.store.root(), &id).unwrap();
        eprintln!(
            "Completed after {:?}, cache {stats}, raw {} bytes",
            started.elapsed(),
            bytes.len()
        );
        assert_eq!(stats["count"], 1);
        assert!(stats["bytes"].as_u64().unwrap() > 0);
        assert_eq!(stats["active"], false);
        runtime.clear_position_cache().unwrap();
        assert_eq!(runtime.position_cache_stats().unwrap()["count"], 0);
        assert_eq!(crate::postmatch::fingerprint(&source).unwrap(), id);
        runtime.shutdown();
    }

    #[tokio::test]
    async fn unsupported_replay_does_not_starve_later_files() {
        let (directory, mut runtime) = isolated_runtime();
        let helper = directory.path().join("worker.cjs");
        let node_name = if cfg!(windows) { "node.exe" } else { "node" };
        let node = std::env::var_os("PATH")
            .and_then(|paths| {
                std::env::split_paths(&paths)
                    .map(|path| path.join(node_name))
                    .find(|path| path.is_file())
            })
            .expect("Node development dependency is required");
        std::fs::write(&helper,r#"let input=''; process.stdin.on('data',b=>input+=b); process.stdin.on('end',()=>{ const r=JSON.parse(input); if(r.command==='metadata'&&r.payload.file.path.includes('bad.SC2Replay')) { process.stdout.write(JSON.stringify({ok:false,error:'Unsupported build'})); } else if(r.command==='metadata') { process.stdout.write(JSON.stringify({ok:true,result:{replayPath:r.payload.file.path}})); } else { process.stdout.write(JSON.stringify({ok:true,result:{result:{match:{id:'linked'}},records:r.payload.records}})); } });"#).unwrap();
        runtime.replay = ReplayRunner::new(node, helper);
        let replays = directory.path().join("replays");
        std::fs::create_dir(&replays).unwrap();
        for name in ["bad.SC2Replay", "good.SC2Replay"] {
            let path = replays.join(name);
            std::fs::write(&path, b"read-only-source").unwrap();
            let file = std::fs::OpenOptions::new().write(true).open(path).unwrap();
            file.set_times(
                std::fs::FileTimes::new()
                    .set_modified(std::time::SystemTime::now() - Duration::from_secs(30)),
            )
            .unwrap();
        }
        let mut seen = HashSet::new();
        let error = runtime
            .watch_once(Some(replays.clone()), &mut seen, false, 0)
            .await
            .unwrap_err();
        assert_eq!(error, "Unsupported build");
        assert!(!seen.contains(&replays.join("bad.SC2Replay").canonicalize().unwrap()));
        assert!(seen.contains(&replays.join("good.SC2Replay").canonicalize().unwrap()));
        assert_eq!(runtime.watcher_status()["lastLinkedMatchId"], "linked");
        assert_eq!(
            std::fs::read(replays.join("good.SC2Replay")).unwrap(),
            b"read-only-source"
        );
    }
}
