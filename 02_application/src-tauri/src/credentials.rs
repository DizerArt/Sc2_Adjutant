//! Credentials belong to the current Windows user and the selected local profile.
//! No environment fallback. Only an explicit save can populate this store.
use crate::{coach::Provider, storage::Store};
use zeroize::Zeroizing;

#[cfg(windows)]
fn transform(data: &[u8], protect: bool) -> Result<Zeroizing<Vec<u8>>, String> {
    use std::{ptr, slice};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
        },
    };
    use zeroize::Zeroize;

    if data.is_empty() || data.len() > 16384 {
        return Err("key_locked".into());
    }
    let input = CRYPT_INTEGER_BLOB {
        cbData: data.len() as u32,
        pbData: data.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    // SAFETY: DPAPI reads the input only for this call and allocates an independent
    // output via LocalAlloc. No machine scope or UI prompt is requested.
    let ok = unsafe {
        if protect {
            CryptProtectData(
                &input,
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                ptr::null_mut(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
    };
    if ok == 0 || output.pbData.is_null() {
        return Err(if protect { "key_store" } else { "key_locked" }.into());
    }
    // SAFETY: the successful call owns exactly cbData bytes. Clear the native
    // buffer before releasing it, including on the decryption path.
    let copy = unsafe {
        let bytes = slice::from_raw_parts_mut(output.pbData, output.cbData as usize);
        let copy = Zeroizing::new(bytes.to_vec());
        bytes.zeroize();
        LocalFree(output.pbData.cast());
        copy
    };
    Ok(copy)
}

#[cfg(not(windows))]
fn transform(_: &[u8], _: bool) -> Result<Zeroizing<Vec<u8>>, String> {
    Err("key_unsupported".into())
}

fn valid(provider: Provider, value: &[u8]) -> bool {
    use Provider::*;
    if !(20..=512).contains(&value.len()) || !value.iter().all(|c| c.is_ascii_graphic()) {
        return false;
    }
    // Reject recognizable cross-provider mistakes before sending anything.
    // Several vendors share the generic sk- prefix, so it cannot identify them.
    if value.starts_with(b"sk-or-") {
        return provider == OpenRouter;
    }
    if value.starts_with(b"sk-ant-") {
        return provider == Anthropic;
    }
    if value.starts_with(b"sk-kimi-") {
        return provider == Kimi;
    }
    match provider {
        Gemini => value.starts_with(b"AIza") || value.starts_with(b"AQ."),
        OpenAi | Kimi | Qwen => {
            value.starts_with(b"sk-")
                && (provider == OpenAi
                    || !(value.starts_with(b"sk-proj-") || value.starts_with(b"sk-svcacct-")))
        }
        _ => false,
    }
}

pub fn load(store: &Store, provider: Provider) -> Result<Zeroizing<Vec<u8>>, String> {
    let sealed = store.encrypted_key(provider.id())?.ok_or("key_missing")?;
    let data = transform(&sealed, false)?;
    let value: &[u8] = match data.iter().position(|&b| b == 0) {
        Some(i) if &data[..i] == provider.id().as_bytes() => &data[i + 1..],
        // Existing OpenAI blobs predate per-provider storage.
        None if provider == Provider::OpenAi => &data,
        _ => return Err("key_locked".into()),
    };
    if !valid(provider, value) {
        return Err("key_locked".into());
    }
    Ok(Zeroizing::new(value.to_vec()))
}

pub fn status(store: &Store, provider: Provider) -> Result<&'static str, String> {
    match load(store, provider) {
        Ok(_) => Ok("saved"),
        Err(message) if message == "key_missing" => Ok("empty"),
        Err(message) if message == "key_locked" => Ok("locked"),
        Err(message) => Err(message),
    }
}

pub fn save(store: &Store, provider: Provider, input: Zeroizing<String>) -> Result<(), String> {
    let key = input.trim().as_bytes();
    if !valid(provider, key) {
        return Err("key_invalid".into());
    }
    let mut scoped = Zeroizing::new(provider.id().as_bytes().to_vec());
    scoped.push(0);
    scoped.extend_from_slice(key);
    let sealed = transform(&scoped, true)?;
    if transform(&sealed, false)?.as_slice() != scoped.as_slice() {
        return Err("key_store".into());
    }
    store.replace_encrypted_key(provider.id(), Some(&sealed))
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    #[test]
    fn provider_keys_are_separate_and_legacy_openai_is_preserved() {
        use Provider::*;
        let dir = tempfile::tempdir().unwrap();
        let db = Store::open(dir.path().into()).unwrap();
        let sample = format!("sk-test-{}", uuid::Uuid::new_v4());
        let sealed = transform(sample.as_bytes(), true).unwrap();
        db.replace_encrypted_key("openai", Some(&sealed)).unwrap();
        assert_eq!(load(&db, OpenAi).unwrap().as_slice(), sample.as_bytes());
        for (p, prefix) in [
            (Anthropic, "sk-ant-api03-"),
            (Gemini, "AIza"),
            (Kimi, "sk-kimi-"),
            (Qwen, "sk-"),
            (OpenRouter, "sk-or-v1-"),
        ] {
            let key = format!("{prefix}{}", uuid::Uuid::new_v4());
            save(&db, p, Zeroizing::new(key.clone())).unwrap();
            assert_eq!(load(&db, p).unwrap().as_slice(), key.as_bytes());
            assert!(!db.settings().unwrap().to_string().contains(&key));
        }
        let blob = db.encrypted_key("qwen").unwrap().unwrap();
        db.replace_encrypted_key("kimi", Some(&blob)).unwrap();
        assert_eq!(status(&db, Kimi).unwrap(), "locked");
        db.replace_encrypted_key("qwen", None).unwrap();
        assert_eq!(status(&db, Qwen).unwrap(), "empty");
        assert_eq!(load(&db, OpenAi).unwrap().as_slice(), sample.as_bytes());
        assert_eq!(status(&db, OpenRouter).unwrap(), "saved");
        assert!(!valid(OpenAi, b"sk-or-v1-this-should-never-cross"));
        assert!(!valid(Qwen, b"sk-proj-this-should-never-cross"));
    }

    #[test]
    fn encrypted_only_and_recoverable_across_restarts() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().into()).unwrap();
        assert_eq!(status(&store, Provider::OpenAi).unwrap(), "empty");
        let sample = format!("sk-test-{}", uuid::Uuid::new_v4());
        save(&store, Provider::OpenAi, Zeroizing::new(sample.clone())).unwrap();
        let mut blob = store.encrypted_key("openai").unwrap().unwrap();
        assert!(!blob.windows(sample.len()).any(|x| x == sample.as_bytes()));
        assert!(!store.settings().unwrap().to_string().contains(&sample));
        assert!(
            save(
                &store,
                Provider::OpenAi,
                Zeroizing::new("invalid".to_owned())
            )
            .is_err()
        );
        drop(store);
        let store = Store::open(dir.path().into()).unwrap();
        assert_eq!(status(&store, Provider::OpenAi).unwrap(), "saved");
        assert_eq!(
            load(&store, Provider::OpenAi).unwrap().as_slice(),
            sample.as_bytes()
        );
        blob[0] ^= 0x80;
        store.replace_encrypted_key("openai", Some(&blob)).unwrap();
        assert_eq!(status(&store, Provider::OpenAi).unwrap(), "locked");
        save(
            &store,
            Provider::OpenAi,
            Zeroizing::new(format!("sk-test-{}", uuid::Uuid::new_v4())),
        )
        .unwrap();
        assert_ne!(
            load(&store, Provider::OpenAi).unwrap().as_slice(),
            sample.as_bytes()
        );
        store.replace_encrypted_key("openai", None).unwrap();
        assert_eq!(status(&store, Provider::OpenAi).unwrap(), "empty");
        drop(store);
        for file in std::fs::read_dir(dir.path()).unwrap().flatten() {
            if file.path().is_file() {
                let bytes = std::fs::read(file.path()).unwrap();
                assert!(!bytes.windows(sample.len()).any(|x| x == sample.as_bytes()));
            }
        }
    }
}
