//! Resolve a saved match before handing an exact file identity to Explorer.
#[cfg(any(feature = "desktop", test))]
use serde_json::Value;
use std::path::{Path, PathBuf};

const MISSING: &str = "replay_missing";
const AMBIGUOUS: &str = "replay_ambiguous";

#[cfg(any(feature = "desktop", test))]
pub fn saved_path(record: &Value, request: &Value) -> Result<PathBuf, String> {
    let path = record["replayPath"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or(MISSING)?;
    if !request["matchId"].is_string()
        || request["matchId"] != record["id"]
        || request["replayPath"] != path
        || path.contains('\0')
    {
        return Err(MISSING.into());
    }
    Ok(PathBuf::from(path))
}

pub fn locate(saved: &Path, directory: Option<&Path>) -> Result<PathBuf, String> {
    if !saved
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("SC2Replay"))
    {
        return Err(MISSING.into());
    }
    // A replay can still be located even if the decoder can't read its contents.
    if saved.is_absolute() && saved.is_file() {
        return saved.canonicalize().map_err(|_| MISSING.into());
    }
    // The SC2 directory may have changed since the match was imported. Never
    // pick the first of several same-named files or rewrite the stored match.
    let name = saved.file_name().ok_or(MISSING)?;
    let root = directory.filter(|root| root.is_absolute()).ok_or(MISSING)?;
    let mut candidates = crate::replay::scan_replays(root)
        .map_err(|_| MISSING)?
        .into_iter()
        .filter(|f| {
            f.path
                .file_name()
                .is_some_and(|n| n.eq_ignore_ascii_case(name))
        });
    let file = candidates.next().ok_or(MISSING)?;
    if candidates.next().is_some() {
        return Err(AMBIGUOUS.into());
    }
    Ok(file.path)
}

#[cfg(all(windows, any(feature = "desktop", test)))]
mod windows_shell {
    use super::*;
    use std::{os::windows::ffi::OsStrExt, ptr};
    use windows_sys::Win32::{
        Foundation::RPC_E_CHANGED_MODE,
        System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx, CoTaskMemFree, CoUninitialize},
        UI::Shell::{Common::ITEMIDLIST, SHParseDisplayName},
    };

    const UNAVAILABLE: &str = "replay_shell";

    struct Apartment(bool);
    impl Drop for Apartment {
        fn drop(&mut self) {
            if self.0 {
                // SAFETY: balances exactly one S_OK or S_FALSE on this thread.
                unsafe { CoUninitialize() };
            }
        }
    }

    struct Item(*mut ITEMIDLIST);
    impl Drop for Item {
        fn drop(&mut self) {
            // SAFETY: SHParseDisplayName transferred ownership of the PIDL to us.
            unsafe { CoTaskMemFree(self.0.cast()) };
        }
    }

    fn with_item(path: &Path, action: impl FnOnce(*const ITEMIDLIST) -> i32) -> Result<(), String> {
        let path = crate::replay::standard_path(path);
        let wide: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
        // SAFETY: COM is initialized and released inside the same synchronous
        // call. A worker already in a different apartment remains owned by it.
        let hr = unsafe { CoInitializeEx(ptr::null(), COINIT_APARTMENTTHREADED as u32) };
        if hr < 0 && hr != RPC_E_CHANGED_MODE {
            return Err(UNAVAILABLE.into());
        }
        let _apartment = Apartment(hr >= 0);
        let mut item = ptr::null_mut();
        // SAFETY: wide is NUL terminated, item is an initialized OUT pointer.
        let hr = unsafe {
            SHParseDisplayName(
                wide.as_ptr(),
                ptr::null_mut(),
                &mut item,
                0,
                ptr::null_mut(),
            )
        };
        if hr < 0 || item.is_null() {
            return Err(UNAVAILABLE.into());
        }
        let item = Item(item);
        if action(item.0) < 0 {
            return Err(UNAVAILABLE.into());
        }
        Ok(())
    }

    #[cfg(feature = "desktop")]
    pub fn select_file(path: &Path) -> Result<(), String> {
        use windows_sys::Win32::UI::Shell::SHOpenFolderAndSelectItems;
        // SAFETY: with_item keeps the absolute PIDL alive. A zero child count
        // selects this item in its parent directory without opening the replay.
        with_item(path, |item| unsafe {
            SHOpenFolderAndSelectItems(item, 0, ptr::null(), 0)
        })
    }

    #[cfg(test)]
    #[test]
    fn shell_resolves_the_precise_unicode_file_without_opening_a_window() {
        use windows_sys::Win32::UI::Shell::{GPFIDL_DEFAULT, SHGetPathFromIDListEx};
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("Ледяная карта, 2 (игра #5).SC2Replay");
        std::fs::write(&file, b"fixture").unwrap();
        let canonical = file.canonicalize().unwrap();
        let mut result = [0u16; 4096];
        with_item(&canonical, |item| {
            // SAFETY: the PIDL is live and the buffer length is in UTF-16 units.
            let ok = unsafe {
                SHGetPathFromIDListEx(
                    item,
                    result.as_mut_ptr(),
                    result.len() as u32,
                    GPFIDL_DEFAULT,
                )
            };
            if ok == 0 { -1 } else { 0 }
        })
        .unwrap();
        let end = result.iter().position(|u| *u == 0).unwrap();
        assert_eq!(
            PathBuf::from(String::from_utf16(&result[..end]).unwrap())
                .canonicalize()
                .unwrap(),
            canonical
        );
    }
}

#[cfg(all(windows, feature = "desktop"))]
pub use windows_shell::select_file;

#[cfg(all(not(windows), feature = "desktop"))]
pub fn select_file(_: &Path) -> Result<(), String> {
    Err("replay_shell".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn matches_are_authoritative_for_replay_paths() {
        let record = json!({"id":"m1","replayPath":"A.SC2Replay"});
        assert!(saved_path(&record, &json!({"matchId":"m1","replayPath":"A.SC2Replay"})).is_ok());
        assert!(saved_path(&record, &json!({"matchId":"m2","replayPath":"A.SC2Replay"})).is_err());
        assert!(saved_path(&record, &json!({"matchId":"m1","replayPath":"B.SC2Replay"})).is_err());
        assert!(saved_path(&record, &json!({"replayPath":"A.SC2Replay"})).is_err());
        assert!(saved_path(&record, &json!({})).is_err());
    }

    #[test]
    fn original_wins_and_relocation_requires_one_unique_name() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("Карта, 1.SC2Replay");
        let archive = root.path().join("новая папка");
        std::fs::create_dir(&archive).unwrap();
        let moved = archive.join("Карта, 1.sc2replay");
        let other = root.path().join("Карта, 2.SC2Replay");
        std::fs::write(&other, b"other").unwrap();
        assert_eq!(locate(&path, Some(root.path())).unwrap_err(), MISSING);
        std::fs::write(&moved, b"replay").unwrap();
        assert_eq!(
            locate(&path, Some(root.path())).unwrap(),
            moved.canonicalize().unwrap()
        );
        std::fs::write(&path, b"original").unwrap();
        assert_eq!(
            locate(&path, Some(root.path())).unwrap(),
            path.canonicalize().unwrap()
        );
        assert_eq!(
            locate(Path::new("Карта, 1.SC2Replay"), Some(root.path())).unwrap_err(),
            AMBIGUOUS
        );
        assert!(locate(Path::new("random.exe"), Some(root.path())).is_err());
    }
}
