//! Resolve the most recent game without trusting a file name supplied by the UI.
use crate::replay::{ReplayFile, scan_replays, validate_replay};
use chrono::{DateTime, Utc};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

#[derive(Debug)]
pub(crate) struct Latest {
    pub path: PathBuf,
    pub link: Option<(String, PathBuf)>,
}

fn path_key(path: &Path) -> String {
    let path = path.to_string_lossy();
    if cfg!(windows) {
        path.trim_start_matches(r"\\?\")
            .replace('/', "\\")
            .to_lowercase()
    } else {
        path.into_owned()
    }
}

fn at(value: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|d| d.with_timezone(&Utc))
}

pub(crate) fn resolve(records: Vec<Value>, directory: Option<&Path>) -> Option<Latest> {
    let files = directory
        .filter(|root| root.is_absolute())
        .and_then(|root| scan_replays(root).ok())
        .unwrap_or_default();
    let mut by_name: HashMap<String, Option<&ReplayFile>> = HashMap::new();
    for file in &files {
        if let Some(name) = file.path.file_name() {
            by_name
                .entry(name.to_string_lossy().to_lowercase())
                .and_modify(|f| *f = None)
                .or_insert(Some(file));
        }
    }
    let mut history: Vec<_> = records
        .iter()
        .filter_map(|record| {
            let path = Path::new(record["replayPath"].as_str()?);
            let id = record["id"].as_str()?;
            let played = at(record["playedAt"].as_str().unwrap_or_default());
            (!path.as_os_str().is_empty() && !id.is_empty()).then_some((played, id, path))
        })
        .collect();
    // Copies of old replays can have new filesystem timestamps. For known
    // games the date in match history takes precedence.
    history.sort_by_key(|(played, _, _)| std::cmp::Reverse(*played));
    let known: HashSet<_> = history.iter().map(|(_, _, path)| path_key(path)).collect();
    let linked = history.into_iter().find_map(|(played, id, saved)| {
        let path = if saved.is_absolute() && validate_replay(saved).is_ok() {
            saved.to_path_buf()
        } else {
            // Same rule as Reveal in Explorer: only a unique relocated file.
            let name = saved.file_name()?.to_string_lossy().to_lowercase();
            let moved = by_name.get(&name)?.as_ref()?;
            validate_replay(&moved.path).ok()?;
            moved.path.clone()
        };
        let time = played.or_else(|| {
            Some(DateTime::<Utc>::from(
                path.metadata().ok()?.modified().ok()?,
            ))
        });
        Some((
            time,
            Latest {
                path,
                link: Some((id.into(), saved.into())),
            },
        ))
    });
    // The game can finish while the watcher is off, or before the history
    // transaction commits. Scanning file metadata does not import history.
    let selected_key = linked.as_ref().map(|(_, game)| path_key(&game.path));
    for file in &files {
        if linked
            .as_ref()
            .is_some_and(|(time, _)| at(&file.modified_at) <= *time)
        {
            break;
        }
        let key = path_key(&file.path);
        if selected_key.as_ref() != Some(&key)
            && !known.contains(&key)
            && validate_replay(&file.path).is_ok()
        {
            return Some(Latest {
                path: file.path.clone(),
                link: None,
            });
        }
    }
    linked.map(|(_, game)| game)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn history_beats_touched_old_files_and_ignores_missing_or_incomplete_games() {
        let root = tempfile::tempdir().unwrap();
        let latest = root.path().join("latest.SC2Replay");
        let old = root.path().join("old.SC2Replay");
        std::fs::write(&latest, b"latest").unwrap();
        std::fs::write(&old, b"touched").unwrap();
        std::fs::write(root.path().join("unfinished.SC2Replay"), b"").unwrap();
        let records = vec![
            json!({"id":"missing","replayPath":root.path().join("gone.SC2Replay"),"playedAt":"2026-03-01T10:00:00Z"}),
            json!({"id":"old","replayPath":old,"playedAt":"2026-01-01T10:00:00Z"}),
            json!({"id":"live","playedAt":"2026-03-02T10:00:00Z"}),
            json!({"id":"last","replayPath":latest,"playedAt":"2026-02-01T10:00:00Z"}),
        ];
        let game = resolve(records, Some(root.path())).unwrap();
        assert_eq!(game.path, latest);
        assert_eq!(game.link.unwrap().0, "last");
    }

    #[test]
    fn includes_new_games_before_import_and_finds_moved_history() {
        let root = tempfile::tempdir().unwrap();
        let moved = root.path().join("real.SC2Replay");
        std::fs::write(&moved, b"recorded").unwrap();
        let records = vec![
            json!({"id":"one","replayPath":"old/real.SC2Replay","playedAt":"2020-01-01T12:00:00Z"}),
        ];
        assert_eq!(
            resolve(records.clone(), Some(root.path()))
                .unwrap()
                .link
                .unwrap()
                .0,
            "one"
        );
        std::fs::File::options()
            .write(true)
            .open(&moved)
            .unwrap()
            .set_times(std::fs::FileTimes::new().set_modified(
                std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_600_000_000),
            ))
            .unwrap();
        let latest = root.path().join("new.SC2Replay");
        std::fs::write(&latest, b"before watcher").unwrap();
        let game = resolve(records, Some(root.path())).unwrap();
        assert_eq!(game.path, latest.canonicalize().unwrap());
        assert!(game.link.is_none());
        assert!(resolve(vec![], None).is_none());
    }
}
