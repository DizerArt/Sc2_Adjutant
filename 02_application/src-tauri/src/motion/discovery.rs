//! Automatic processing watches the replay directory, not the current selection
//! or the live SC2 API. A disabled or isolated profile never starts this task.
use super::{Service, windows::Changes};
use crate::{
    replay::{ReplayRunner, scan_replays},
    storage::Store,
};
use chrono::{DateTime, Utc};
use std::collections::HashMap;
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::task::JoinHandle;
use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

const POLL: Duration = Duration::from_millis(500);
const SETTLE: Duration = Duration::from_secs(1);

pub(super) struct Finished {
    pub id: String,
    pub path: PathBuf,
    pub modified: i64,
}

struct Candidate {
    modified: i64,
    length: u64,
    first_seen: Instant,
    done: bool,
}

struct Folder {
    root: PathBuf,
    since: i64,
    candidates: HashMap<PathBuf, Candidate>,
}

impl Folder {
    fn new(root: PathBuf) -> Self {
        Self {
            root,
            since: Utc::now().timestamp_millis(),
            candidates: HashMap::new(),
        }
    }

    fn pending(&self) -> bool {
        self.candidates.values().any(|c| !c.done)
    }

    // Only files *written* since the watcher was enabled are eligible. This
    // excludes prior games, including a replay that was still very recent at
    // startup or old ones copied in bulk with their original timestamps.
    fn scan(&mut self, now: Instant) -> Result<Vec<Finished>, String> {
        let files = scan_replays(&self.root)?;
        let until = Utc::now().timestamp_millis();
        let mut current = HashMap::new();
        let mut finished = Vec::new();
        for file in files {
            let Ok(timestamp) = DateTime::parse_from_rfc3339(&file.modified_at) else {
                continue;
            };
            let modified = timestamp.timestamp_millis();
            // scan_replays orders files newest first.
            if modified <= self.since {
                break;
            }
            if modified > until {
                continue;
            }
            let path = file.path;
            let Ok(meta) = path.symlink_metadata() else {
                continue;
            };
            let length = meta.len();
            if !meta.is_file() || length == 0 {
                continue;
            }
            let mut item = self
                .candidates
                .remove(&path)
                .filter(|old| old.modified == modified && old.length == length)
                .unwrap_or(Candidate {
                    modified,
                    length,
                    first_seen: now,
                    done: false,
                });
            let stable = now.saturating_duration_since(item.first_seen);
            if !item.done && stable >= SETTLE {
                if let Some(id) = stable_id(&path, &item) {
                    finished.push(Finished {
                        id,
                        path: path.clone(),
                        modified,
                    });
                    item.done = true;
                } else if stable >= Duration::from_secs(45) {
                    // A locked or invalid file should not keep the scanner
                    // busy forever. A change in length or mtime re-arms it.
                    item.done = true;
                }
            }
            current.insert(path, item);
        }
        self.candidates = current;
        Ok(finished)
    }
}

fn stable_id(path: &Path, expected: &Candidate) -> Option<String> {
    crate::replay::validate_replay(path).ok()?;
    // Refuse existing writers and exclude changes while hashing. The job
    // verifies the same content id on the bytes sent to our own SC2 child.
    let file = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(path)
        .ok()?;
    let meta = file.metadata().ok()?;
    let modified: DateTime<Utc> = meta.modified().ok()?.into();
    if modified.timestamp_millis() != expected.modified || meta.len() != expected.length {
        return None;
    }
    crate::postmatch::fingerprint(path).ok()
}

pub(crate) struct AutoWatch {
    root: PathBuf,
    task: JoinHandle<()>,
}

impl AutoWatch {
    pub fn watches(&self, path: &Path) -> bool {
        self.root == path && !self.task.is_finished()
    }

    pub fn start(
        root: PathBuf,
        service: Service,
        generation: u64,
        store: Arc<Store>,
        runner: ReplayRunner,
    ) -> Self {
        let mut folder = Folder::new(root.clone());
        let task = tokio::spawn(async move {
            let mut changes = Changes::open(&folder.root);
            let mut last = None::<Instant>;
            loop {
                // A notification is checked without blocking the async worker.
                // Reconcile occasionally for missed events and poll as a fallback
                // on file systems without directory notifications.
                let changed = match changes.as_ref().map(Changes::changed) {
                    Some(Ok(changed)) => changed,
                    Some(Err(_)) => {
                        changes = None;
                        true
                    }
                    None => false,
                };
                let fallback = if changes.is_some() { 60 } else { 5 };
                if changed
                    || (folder.pending() && last.is_some_and(|t| t.elapsed() >= SETTLE))
                    || last.is_none_or(|t| t.elapsed() >= Duration::from_secs(fallback))
                {
                    let scanned = tokio::task::spawn_blocking(move || {
                        let found = super::windows::below_normal(|| folder.scan(Instant::now()));
                        (folder, found)
                    })
                    .await;
                    let Ok((returned, result)) = scanned else {
                        return;
                    };
                    folder = returned;
                    last = Some(Instant::now());
                    if let Ok(files) = result {
                        if changes.is_none() {
                            changes = Changes::open(&folder.root);
                        }
                        for file in files {
                            service.automatic(&store, &runner, generation, file);
                        }
                    } else {
                        changes = None;
                        folder.candidates.clear();
                    }
                }
                tokio::time::sleep(POLL).await;
            }
        });
        Self { root, task }
    }
}

impl Drop for AutoWatch {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, time::SystemTime};

    #[test]
    fn only_a_new_stable_regular_replay_can_leave_the_folder() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let games = root.join("Multiplayer");
        fs::create_dir(&games).unwrap();
        let old = games.join("archive.SC2Replay");
        fs::write(&old, b"old game").unwrap();
        let file = fs::OpenOptions::new().write(true).open(&old).unwrap();
        file.set_times(
            fs::FileTimes::new().set_modified(SystemTime::now() - Duration::from_secs(60)),
        )
        .unwrap();
        drop(file);
        fs::write(games.join("not.txt"), b"unrelated").unwrap();
        fs::write(games.join("empty.SC2Replay"), b"").unwrap();
        let replay = games.join("Новая карта (2).SC2Replay");
        let mut folder = Folder::new(root.to_owned());
        folder.since -= 10_000;
        let start = Instant::now();
        assert!(folder.scan(start).unwrap().is_empty());
        assert!(!folder.pending());

        fs::write(&replay, b"first").unwrap();
        assert!(folder.scan(start).unwrap().is_empty());
        assert!(folder.pending());
        fs::write(&replay, b"first plus rest").unwrap();
        assert!(folder.scan(start + SETTLE).unwrap().is_empty());
        // Unchanged metadata alone is insufficient while SC2 is still writing.
        let writer = fs::OpenOptions::new().write(true).open(&replay).unwrap();
        assert!(folder.scan(start + SETTLE * 2).unwrap().is_empty());
        drop(writer);
        let finished = folder.scan(start + SETTLE * 3).unwrap();
        assert_eq!(finished.len(), 1);
        assert_eq!(finished[0].path, replay.canonicalize().unwrap());
        assert_eq!(
            finished[0].id,
            crate::postmatch::fingerprint(&replay).unwrap()
        );
        assert!(!folder.pending());
        assert!(folder.scan(start + SETTLE * 4).unwrap().is_empty());

        fs::write(&replay, b"different contents in a reused file").unwrap();
        assert!(folder.scan(start + SETTLE * 5).unwrap().is_empty());
        let next = folder.scan(start + SETTLE * 6).unwrap();
        assert_eq!(next.len(), 1);
        assert_ne!(next[0].id, finished[0].id);
    }
}
