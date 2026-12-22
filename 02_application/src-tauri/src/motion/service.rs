use super::{Error, Header, Progress, cache, simulate};
use crate::{replay::ReplayRunner, storage::Store};
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, atomic::Ordering};

impl Error {
    fn missing_build(self) -> Option<u32> {
        match self {
            Self::BuildMissing(build) => Some(build),
            _ => None,
        }
    }

    fn code(self) -> &'static str {
        match self {
            Self::GameMissing => "game_missing",
            Self::Version => "game_version",
            Self::BuildMissing(_) => "game_build",
            Self::Launch => "game_launch",
            Self::Map => "game_map",
            Self::Timeout => "game_timeout",
            Self::Stream => "game_stream",
            Self::Cancelled => "cancelled",
            Self::Mismatch => "game_mismatch",
            Self::Source => "position_source",
            Self::Cache => "position_cache",
            Self::TooLarge => "position_limit",
        }
    }
}

const RECENT_RESULTS: usize = 32;
const AUTO_QUEUE_LIMIT: usize = 32;

struct Job {
    id: String,
    source: PathBuf,
    automatic: bool,
}

struct Active {
    id: String,
    automatic: bool,
    progress: Arc<Progress>,
}

#[derive(Default)]
struct State {
    // All paths come from a native selection, a validated history record or
    // the configured scanner. Never pass a source path through view IPC.
    selected: Option<(String, PathBuf)>,
    active: Option<Active>,
    queue: VecDeque<Job>,
    // A user cancellation also suppresses a late notification for this replay.
    // The user can retry any failed or cancelled job manually.
    recent: VecDeque<(String, Option<Error>)>,
    generation: u64,
    ignore_before: Option<i64>,
}

type Work = (Job, Arc<Progress>);

impl State {
    fn remember(&mut self, id: String, error: Option<Error>) {
        self.recent.retain(|(key, _)| *key != id);
        self.recent.push_front((id, error));
        self.recent.truncate(RECENT_RESULTS);
    }

    fn cancel_if(&mut self, filter: impl Fn(&str, bool) -> bool) {
        if let Some(active) = &self.active
            && filter(&active.id, active.automatic)
        {
            active.progress.stop();
            self.remember(active.id.clone(), None);
        }
        let mut removed = Vec::new();
        self.queue.retain(|job| {
            if filter(&job.id, job.automatic) {
                removed.push(job.id.clone());
                return false;
            }
            true
        });
        for id in removed {
            self.remember(id, None);
        }
    }

    fn contains(&self, id: &str) -> bool {
        self.active.as_ref().is_some_and(|job| job.id == id)
            || self.queue.iter().any(|job| job.id == id)
    }

    fn enqueue(&mut self, job: Job) -> Option<Work> {
        if self.contains(&job.id) {
            return None;
        }
        if job.automatic {
            if self.queue.len() >= AUTO_QUEUE_LIMIT
                || self.recent.iter().any(|(id, _)| *id == job.id)
            {
                return None;
            }
            self.queue.push_back(job);
        } else {
            // Let the current game finish; an explicit request is next in line.
            self.recent.retain(|(id, _)| *id != job.id);
            self.queue.push_front(job);
        }
        self.next()
    }

    fn next(&mut self) -> Option<Work> {
        if self.active.is_some() {
            return None;
        }
        let job = self.queue.pop_front()?;
        let progress = Arc::new(Progress::default());
        self.active = Some(Active {
            id: job.id.clone(),
            automatic: job.automatic,
            progress: progress.clone(),
        });
        Some((job, progress))
    }

    fn finish(&mut self, result: super::Result<cache::Pending>) -> Option<Work> {
        let active = self.active.take()?;
        // Completion, cancellation, and cache reset share this lock. The SC2
        // child has exited before a second job may start.
        if active.progress.check().is_ok() {
            let error = result.and_then(|pending| pending.commit()).err();
            self.remember(active.id, error);
        }
        self.next()
    }
}

#[derive(Default, Clone)]
pub(crate) struct Service(Arc<Mutex<State>>);

impl Service {
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn clear_selection(&self) {
        let mut state = self.state();
        state.selected = None;
        state.cancel_if(|_, auto| !auto);
    }

    pub fn stop_automatic(&self) -> u64 {
        let mut state = self.state();
        state.generation = state.generation.wrapping_add(1);
        state.cancel_if(|_, auto| auto);
        state.generation
    }

    pub fn clear_cache(&self, root: &Path) -> Result<(), String> {
        let mut state = self.state();
        state.cancel_if(|_, _| true);
        state.recent.clear();
        // Reject newly delivered results of scans started before this reset.
        // Leave the selected source available for manual re-calculation.
        state.ignore_before = Some(chrono::Utc::now().timestamp_millis());
        cache::clear_cache(root).map_err(|_| "position_cache".into())
    }

    pub fn cache_stats(&self, root: &Path) -> Result<Value, String> {
        let state = self.state();
        let (count, bytes) = cache::stats(root).map_err(|_| "position_cache")?;
        let active = state.active.as_ref();
        Ok(json!({
            "count": count, "bytes": bytes, "active": active.is_some(), "queued": state.queue.len(),
            "percent": active.map_or(0, |a| a.progress.percent.load(Ordering::Acquire)),
            "automatic": active.is_some_and(|a| a.automatic),
        }))
    }

    pub fn select(&self, id: &str, path: &Path) {
        self.state().selected = Some((id.to_owned(), path.to_owned()));
    }

    #[cfg(feature = "desktop")]
    pub(crate) fn selected_source(&self, id: &str) -> Option<PathBuf> {
        self.state()
            .selected
            .as_ref()
            .filter(|(k, _)| k == id)
            .map(|(_, path)| path.clone())
    }

    pub fn status(&self, root: &Path, id: &str) -> Value {
        let state = self.state();
        if let Some(active) = &state.active
            && active.id == id
        {
            if active.progress.check().is_err() {
                return json!({"status":"stopping"});
            }
            return json!({"status":"running","percent":active.progress.percent.load(Ordering::Acquire)});
        }
        if state.queue.iter().any(|job| job.id == id) {
            return json!({"status":"queued"});
        }
        if let Some((_, Some(err))) = state.recent.iter().find(|(key, _)| key == id) {
            return json!({"status":"error","code":err.code(),"build":err.missing_build()});
        }
        if cache::available(root, id) {
            json!({"status":"ready"})
        } else {
            json!({"status":"idle"})
        }
    }

    pub fn cancel(&self, id: &str) {
        self.state().cancel_if(|key, _| key == id);
    }

    pub fn start(
        &self,
        store: Arc<Store>,
        runner: ReplayRunner,
        id: String,
        linked: Option<PathBuf>,
    ) -> Result<(), String> {
        let mut state = self.state();
        if state.contains(&id) {
            return Ok(());
        }
        let source = state
            .selected
            .as_ref()
            .filter(|(k, _)| *k == id)
            .map(|(_, p)| p.clone())
            .or(linked)
            .ok_or("position_source")?;
        if let Some(work) = state.enqueue(Job {
            id,
            source,
            automatic: false,
        }) {
            self.run(store, runner, work);
        }
        Ok(())
    }

    pub(super) fn automatic(
        &self,
        store: &Arc<Store>,
        runner: &ReplayRunner,
        generation: u64,
        file: super::discovery::Finished,
    ) {
        let mut state = self.state();
        if state.generation != generation
            || state
                .ignore_before
                .is_some_and(|cutoff| file.modified <= cutoff)
            || cache::available(store.root(), &file.id)
        {
            return;
        }
        if let Some(work) = state.enqueue(Job {
            id: file.id,
            source: file.path,
            automatic: true,
        }) {
            self.run(store.clone(), runner.clone(), work);
        }
    }

    fn run(&self, store: Arc<Store>, runner: ReplayRunner, mut work: Work) {
        let service = self.clone();
        tokio::spawn(async move {
            loop {
                let (job, progress) = work;
                let result = calculate(&store, &runner, job, progress).await;
                let Some(next) = service.state().finish(result) else {
                    return;
                };
                work = next;
            }
        });
    }
}

// Read facts independently of the visible Analysis tab. An automatic job must
// never change postmatch-latest, save an opponent or fetch external sources.
async fn calculate(
    store: &Arc<Store>,
    runner: &ReplayRunner,
    job: Job,
    progress: Arc<Progress>,
) -> super::Result<cache::Pending> {
    let source = job.source;
    let id = job.id;
    let prepare = async {
        progress.check()?;
        crate::replay::validate_replay(&source).map_err(|_| Error::Source)?;
        let header = Header::read(runner, &source).await?;
        progress.check()?;
        // Do not decode a whole match, start a different version or request a
        // download when the required SC2 build is not installed.
        super::windows::game(header.build)?;
        let store = store.clone();
        let key = id.clone();
        let cached = tokio::task::spawn_blocking(move || store.postmatch_facts(&key))
            .await
            .map_err(|_| Error::Cache)?
            .map_err(|_| Error::Cache)?;
        let data = match cached {
            Some(data) => data,
            None => runner.postmatch(&source).await.map_err(|_| Error::Source)?,
        };
        Ok((header, data))
    };
    // Dropping a parsing future terminates its owned helper. Never drop a
    // running SC2 simulation until it has acknowledged stop and released the job.
    let (header, raw) = tokio::select! {
        _ = progress.cancelled.notified() => return Err(Error::Cancelled),
        result = prepare => result?,
    };
    let root = store.root().to_path_buf();
    let capture = move || {
        progress.check()?;
        let data = crate::postmatch::sanitize(&raw, &id).map_err(|_| Error::Source)?;
        drop(raw);
        let bytes = simulate(&source, &data, header, &progress)?;
        progress.check()?;
        cache::Pending::prepare(&root, &id, &bytes)
    };
    tokio::task::spawn_blocking(move || {
        if job.automatic {
            super::windows::below_normal(capture)
        } else {
            capture()
        }
    })
    .await
    .map_err(|_| Error::Stream)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::motion::discovery::Finished;

    fn job(label: &str, automatic: bool) -> Job {
        Job {
            id: label.repeat(64),
            source: format!("{label}.SC2Replay").into(),
            automatic,
        }
    }

    #[test]
    fn switching_replays_cancels_the_old_manual_job_and_releases_the_manual_path() {
        let service = Service::default();
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let id = "b".repeat(64);
        service.select(&id, &root.join("selected.SC2Replay"));
        let (_, progress) = service.state().enqueue(job("b", false)).unwrap();
        progress.percent.store(15, Ordering::Release);
        service.cancel("other");
        assert_eq!(
            service.status(root, &id),
            json!({"status":"running","percent":15})
        );
        service.clear_selection();
        assert!(matches!(progress.check(), Err(Error::Cancelled)));
        assert!(service.state().selected.is_none());
        assert_eq!(service.status(root, &id)["status"], "stopping");
        assert!(service.state().finish(Err(Error::Stream)).is_none());
        assert_eq!(service.status(root, &id)["status"], "idle");
    }

    #[test]
    fn automatic_jobs_survive_navigation_are_deduplicated_and_never_overlap() {
        let service = Service::default();
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let (_, progress) = service.state().enqueue(job("a", true)).unwrap();
        progress.percent.store(35, Ordering::Release);
        assert!(service.state().enqueue(job("a", true)).is_none());
        assert!(service.state().enqueue(job("b", true)).is_none());
        assert!(service.state().enqueue(job("b", true)).is_none());
        assert!(service.state().enqueue(job("c", false)).is_none());
        assert_eq!(service.status(root, &"c".repeat(64))["status"], "queued");
        service.clear_selection();
        assert!(progress.check().is_ok());
        assert_eq!(service.status(root, &"c".repeat(64))["status"], "idle");
        assert_eq!(service.status(root, &"b".repeat(64))["status"], "queued");
        assert_eq!(
            service.cache_stats(root).unwrap(),
            json!({"active":true,"automatic":true,"queued":1,"percent":35,"count":0,"bytes":0})
        );
        let (next, _) = service
            .state()
            .finish(Err(Error::BuildMissing(123)))
            .unwrap();
        assert_eq!(next.id, "b".repeat(64));
        assert_eq!(
            service.status(root, &"a".repeat(64)),
            json!({"status":"error","code":"game_build","build":123})
        );
        assert_eq!(service.status(root, &next.id)["status"], "running");
        assert!(service.state().finish(Err(Error::Cache)).is_none());
        assert!(service.state().enqueue(job("a", false)).is_some());
    }

    #[test]
    fn manual_request_gets_the_next_slot_and_toggle_only_cancels_automatic_jobs() {
        let service = Service::default();
        let mut state = service.state();
        let (_, first) = state.enqueue(job("a", true)).unwrap();
        assert!(state.enqueue(job("b", true)).is_none());
        assert!(state.enqueue(job("c", false)).is_none());
        assert!(first.check().is_ok());
        let (job, manual) = state.finish(Err(Error::Source)).unwrap();
        assert_eq!(job.id, "c".repeat(64));
        drop(state);
        service.stop_automatic();
        assert!(manual.check().is_ok());
        assert!(service.state().queue.is_empty());
    }

    #[test]
    fn cancellation_and_cache_reset_win_over_late_scans_and_writes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let store = Arc::new(Store::open(root.to_owned()).unwrap());
        let runner = ReplayRunner::new("missing".into(), "missing".into());
        let service = Service::default();
        let id = "a".repeat(64);
        let file = |ms| Finished {
            path: root.join("sample.SC2Replay"),
            id: id.clone(),
            modified: ms,
        };
        let epoch = service.stop_automatic();
        service.automatic(&store, &runner, epoch - 1, file(i64::MAX));
        assert!(service.state().active.is_none());
        cache::Pending::prepare(root, &id, b"POS2abcdefghijklmnop")
            .unwrap()
            .commit()
            .unwrap();
        service.automatic(&store, &runner, epoch, file(i64::MAX));
        assert!(service.state().active.is_none());
        assert_eq!(service.cache_stats(root).unwrap()["count"], 1);
        let (_, progress) = service.state().enqueue(job("a", true)).unwrap();
        assert!(service.state().enqueue(job("b", true)).is_none());
        service.cancel(&"b".repeat(64));
        assert!(service.state().queue.is_empty());
        assert!(service.state().enqueue(job("b", true)).is_none());
        assert!(service.state().queue.is_empty());
        service.select(&id, &root.join("selected.SC2Replay"));
        let pending = cache::Pending::prepare(root, &id, b"POS2replacement_data").unwrap();
        service.clear_cache(root).unwrap();
        assert!(progress.check().is_err());
        assert!(service.state().finish(Ok(pending)).is_none());
        service.automatic(&store, &runner, epoch, file(1));
        assert_eq!(service.status(root, &id)["status"], "idle");
        assert!(service.state().selected.is_some());
        assert_eq!(service.cache_stats(root).unwrap()["count"], 0);
        assert!(
            std::fs::read_dir(root.join("unit-positions"))
                .unwrap()
                .next()
                .is_none()
        );
    }
}
