//! One explicitly selected replay, held only while its feedback form is open.
//! The WebView gets a name for display and a random ticket, never file bytes
//! or paths. No renderer-provided file path is accepted.
use super::{STANDARD, Uuid, Value, json};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::{path::Path, sync::Mutex};

const LIMIT: usize = 1024 * 1024;
const INVALID: &str = "feedback_replay";

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Consent {
    #[serde(skip_serializing)]
    pub ticket: String,
    pub consent: bool,
    #[serde(skip_deserializing)]
    pub data: String,
}

#[derive(Default)]
pub(crate) struct ReplaySlot(Mutex<Option<(String, Vec<u8>)>>);

impl ReplaySlot {
    pub(crate) fn pick(&self, path: &Path, expected: Option<&str>) -> Result<Value, &'static str> {
        crate::replay::validate_replay(path).map_err(|_| INVALID)?;
        if path.metadata().map_err(|_| INVALID)?.len() > LIMIT as u64 {
            return Err("feedback_replay_size");
        }
        let mut bytes = Vec::new();
        let id =
            crate::postmatch::fingerprint_and_read(path, Some(&mut bytes)).map_err(|_| INVALID)?;
        if !valid_replay(&bytes) {
            return Err(INVALID);
        }
        if expected.is_some_and(|match_id| match_id != id) {
            return Err("feedback_replay_changed");
        }
        let ticket = Uuid::new_v4().to_string();
        let name = path
            .file_name()
            .and_then(|v| v.to_str())
            .unwrap_or("match.SC2Replay");
        let info = json!({"ticket":ticket,"name":name,"size":bytes.len()});
        *self.0.lock().map_err(|_| INVALID)? = Some((ticket, bytes));
        Ok(info)
    }

    pub(super) fn fill(&self, replay: &mut Consent) -> Result<(), &'static str> {
        let saved = self.0.lock().map_err(|_| INVALID)?;
        let (_, bytes) = saved
            .as_ref()
            .filter(|(id, _)| replay.consent && *id == replay.ticket)
            .ok_or(INVALID)?;
        replay.data = STANDARD.encode(bytes);
        Ok(())
    }

    pub(crate) fn clear(&self, ticket: &str) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if state.as_ref().is_some_and(|(id, _)| id == ticket) {
            *state = None;
        }
    }
}

// Check the public SC2 signature and outer archive size. Table bounds are
// checked again at the receiver. Neither side expands the archive.
fn valid_replay(bytes: &[u8]) -> bool {
    if !(64..=LIMIT).contains(&bytes.len()) || !bytes.starts_with(b"MPQ\x1b") {
        return false;
    }
    let word = |pos: usize| u32::from_le_bytes(bytes[pos..pos + 4].try_into().unwrap()) as usize;
    let (size, offset, used) = (word(4), word(8), word(12));
    let marker = b"StarCraft II replay";
    if offset > bytes.len() - 32
        || used < marker.len()
        || used > size
        || size > offset
        || used > offset.saturating_sub(16)
    {
        return false;
    }
    bytes[16..16 + used.min(128)]
        .windows(marker.len())
        .any(|s| s == marker)
        && bytes[offset..].starts_with(b"MPQ\x1a")
        && (32..=bytes.len() - offset).contains(&word(offset + 4))
        && word(offset + 8) == bytes.len() - offset
}

#[cfg(test)]
pub(super) fn synthetic() -> Vec<u8> {
    let mut bytes = vec![0; 4096];
    bytes[..4].copy_from_slice(b"MPQ\x1b");
    bytes[21..40].copy_from_slice(b"StarCraft II replay");
    bytes[1024..1028].copy_from_slice(b"MPQ\x1a");
    for (at, value) in [
        (4, 512u32),
        (8, 1024),
        (12, 115),
        (1028, 208),
        (1032, 3072),
        (1040, 512),
        (1044, 1024),
        (1048, 32),
        (1052, 17),
    ] {
        bytes[at..at + 4].copy_from_slice(&value.to_le_bytes());
    }
    bytes
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "read-only check of local files in ADJUTANT_TEST_REPLAYS, no network"]
    fn local_replays_round_trip_without_exposing_paths() {
        let Some(roots) = std::env::var_os("ADJUTANT_TEST_REPLAYS") else {
            return;
        };
        let slot = ReplaySlot::default();
        let mut count = 0;
        for root in std::env::split_paths(&roots) {
            let files = crate::replay::scan_replays(&root).unwrap();
            assert!(!files.is_empty());
            for file in files {
                let expected = crate::postmatch::fingerprint(&file.path).unwrap();
                if file.path.metadata().unwrap().len() > LIMIT as u64 {
                    assert_eq!(
                        slot.pick(&file.path, Some(&expected)),
                        Err("feedback_replay_size")
                    );
                    continue;
                }
                let picked = slot.pick(&file.path, Some(&expected)).unwrap();
                let mut selected = Consent {
                    ticket: picked["ticket"].as_str().unwrap().into(),
                    consent: true,
                    data: String::new(),
                };
                slot.fill(&mut selected).unwrap();
                assert!(
                    STANDARD.decode(&selected.data).unwrap() == std::fs::read(&file.path).unwrap()
                );
                assert!(
                    !serde_json::to_value(&selected)
                        .unwrap()
                        .as_object()
                        .unwrap()
                        .contains_key("ticket")
                );
                slot.clear(&selected.ticket);
                count += 1;
            }
        }
        assert!(count > 0);
        println!("Local replay attachment round trips: {count}");
    }

    #[test]
    fn attachments_are_specific_to_the_selection_and_remain_unchanged() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("my replay.SC2Replay");
        let bytes = synthetic();
        std::fs::write(&path, &bytes).unwrap();
        let slot = ReplaySlot::default();
        assert_eq!(
            slot.pick(&path, Some("another game")),
            Err("feedback_replay_changed")
        );
        let expected = crate::postmatch::fingerprint(&path).unwrap();
        let first = slot.pick(&path, Some(&expected)).unwrap();
        assert_eq!(first["name"], "my replay.SC2Replay");
        assert_eq!(first["size"], bytes.len());
        assert_eq!(first.as_object().unwrap().len(), 3);
        let mut selected = Consent {
            ticket: first["ticket"].as_str().unwrap().into(),
            consent: false,
            data: String::new(),
        };
        assert!(slot.fill(&mut selected).is_err());
        selected.consent = true;
        std::fs::write(&path, b"replaced").unwrap();
        slot.fill(&mut selected).unwrap();
        assert_eq!(STANDARD.decode(&selected.data).unwrap(), bytes);
        assert!(slot.pick(&path, None).is_err());
        std::fs::write(&path, synthetic()).unwrap();
        let second = slot.pick(&path, None).unwrap();
        assert!(slot.fill(&mut selected).is_err());
        slot.clear(&selected.ticket);
        selected.ticket = second["ticket"].as_str().unwrap().into();
        assert!(slot.fill(&mut selected).is_ok());
        slot.clear(&selected.ticket);
        assert!(slot.fill(&mut selected).is_err());
    }
    #[test]
    fn ignores_oversized_and_truncated_containers() {
        let bytes = synthetic();
        for size in [0, 63, 64, 127, 1024, 1056, 4095] {
            assert!(!valid_replay(&bytes[..size]));
        }
        for index in [0, 4, 8, 12, 21, 1024, 1028, 1032] {
            let mut bad = bytes.clone();
            bad[index..index + 4].fill(255);
            assert!(!valid_replay(&bad));
        }
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("huge.SC2Replay");
        std::fs::write(&path, vec![0; LIMIT + 1]).unwrap();
        assert_eq!(
            ReplaySlot::default().pick(&path, None),
            Err("feedback_replay_size")
        );
    }
}
