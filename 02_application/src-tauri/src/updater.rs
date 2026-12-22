//! Stable Windows Compose releases only. The webview never supplies a URL, key,
//! installer path, version or signature. Electron shares this repository.
use reqwest::{Client, Response};
use semver::Version;
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;
use tauri::Emitter;
use tauri_plugin_updater::UpdaterExt;

const RELEASES: &str = "https://api.github.com/repos/DizerArt/Sc2_Adjutant/releases";
const DOWNLOADS: &str = "https://github.com/DizerArt/Sc2_Adjutant/releases/download";
const RELEASE_TAG: &str = "sc2adjutant-v";
const LEGACY_TAG: &str = "compose-v";
const MAX_INSTALLER: u64 = 1_500 * 1024 * 1024;
const MAX_SIGNATURE: u64 = 4096;
const UNAVAILABLE: &str = "update_unavailable";
const INVALID: &str = "update_invalid";
const FAILED: &str = "update_failed";

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    draft: bool,
    prerelease: bool,
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    size: u64,
    state: String,
}

struct Candidate {
    version: Version,
    url: String,
    size: u64,
    signature_size: u64,
}

fn candidate(release: Release, current: &Version) -> Option<Candidate> {
    if release.draft || release.prerelease {
        return None;
    }
    // Both channels use the same signed NSIS bundle. Never accept Electron's v* tags.
    let prefix = [RELEASE_TAG, LEGACY_TAG]
        .into_iter()
        .find(|prefix| release.tag_name.starts_with(prefix))?;
    let version = Version::parse(release.tag_name.strip_prefix(prefix)?).ok()?;
    if &version <= current || !version.pre.is_empty() || !version.build.is_empty() {
        return None;
    }
    let installer = format!("SC2-Adjutant-Compose-{version}-x64-setup.exe");
    let size_of = |name: &str, limit| {
        release
            .assets
            .iter()
            .find(|asset| {
                asset.name == name && asset.state == "uploaded" && (1..=limit).contains(&asset.size)
            })
            .map(|asset| asset.size)
    };
    Some(Candidate {
        size: size_of(&installer, MAX_INSTALLER)?,
        signature_size: size_of(&format!("{installer}.sig"), MAX_SIGNATURE)?,
        url: format!("{DOWNLOADS}/{prefix}{version}/{installer}"),
        version,
    })
}

fn client() -> Result<Client, &'static str> {
    Client::builder()
        .user_agent(concat!("SC2-Adjutant-Compose/", env!("CARGO_PKG_VERSION")))
        .https_only(true)
        .connect_timeout(Duration::from_secs(8))
        .read_timeout(Duration::from_secs(35))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            let url = attempt.url();
            if attempt.previous().len() < 5
                && url.scheme() == "https"
                && matches!(
                    url.host_str(),
                    Some(
                        "github.com"
                            | "api.github.com"
                            | "release-assets.githubusercontent.com"
                            | "objects.githubusercontent.com"
                    )
                )
            {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .build()
        .map_err(|_| UNAVAILABLE)
}

// Bound both declared and actual data. GitHub may provide a chunked response.
async fn read_bounded(
    mut response: Response,
    limit: u64,
    exact: bool,
    mut progress: impl FnMut(u64),
) -> Result<Vec<u8>, &'static str> {
    if !response.status().is_success() {
        return Err(UNAVAILABLE);
    }
    if response
        .content_length()
        .is_some_and(|n| n > limit || (exact && n != limit))
    {
        return Err(INVALID);
    }
    let mut bytes = Vec::new();
    if exact {
        bytes
            .try_reserve_exact(limit as usize)
            .map_err(|_| FAILED)?;
    }
    while let Some(chunk) = response.chunk().await.map_err(|_| UNAVAILABLE)? {
        if (bytes.len() + chunk.len()) as u64 > limit {
            return Err(INVALID);
        }
        bytes.extend_from_slice(&chunk);
        progress(bytes.len() as u64);
    }
    if exact && bytes.len() as u64 != limit {
        return Err(INVALID);
    }
    Ok(bytes)
}

async fn latest(http: &Client, current: &Version) -> Result<Option<Candidate>, &'static str> {
    let mut best: Option<Candidate> = None;
    // Keep requests bounded even when the shared repository grows very large.
    for page in 1..=5 {
        let response = http
            .get(format!("{RELEASES}?per_page=100&page={page}"))
            .timeout(Duration::from_secs(18))
            .send()
            .await
            .map_err(|_| UNAVAILABLE)?;
        let bytes = read_bounded(response, 12 * 1024 * 1024, false, |_| {}).await?;
        let releases: Vec<Release> = serde_json::from_slice(&bytes).map_err(|_| UNAVAILABLE)?;
        let count = releases.len();
        for update in releases.into_iter().filter_map(|r| candidate(r, current)) {
            if best.as_ref().is_none_or(|old| old.version < update.version) {
                best = Some(update);
            }
        }
        if count < 100 {
            break;
        }
    }
    Ok(best)
}

// Use Tauri's native version comparator and its signed-version verification.
// No updater commands or shell permissions are granted to the frontend.
fn signed_update<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    release: &Candidate,
    signature: &str,
) -> Result<tauri_plugin_updater::Update, &'static str> {
    app.updater_builder()
        .endpoints(vec![RELEASES.parse().map_err(|_| FAILED)?])
        .map_err(|_| FAILED)?
        .restart_after_install(true)
        .build()
        .map_err(|_| FAILED)?
        .restore_update(json!({
            "version": release.version.to_string(),
            "url": release.url,
            "signature": signature.trim(),
        }))
        .map_err(|_| INVALID)?
        .ok_or(INVALID)
}

pub async fn check(app: &tauri::AppHandle, offline: bool, install: bool) -> Result<Value, String> {
    let can_install = cfg!(all(
        target_os = "windows",
        target_arch = "x86_64",
        not(debug_assertions)
    ));
    if offline {
        return Ok(json!({"status":"offline"}));
    }
    let http = client()?;
    let Some(release) = latest(&http, &app.package_info().version).await? else {
        return Ok(json!({"status":"current","canInstall":can_install}));
    };
    if !install || !can_install {
        return Ok(
            json!({"status":"available", "version": release.version.to_string(),
            "bytes":release.size, "canInstall":can_install}),
        );
    }
    let response = http
        .get(format!("{}.sig", release.url))
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|_| UNAVAILABLE)?;
    let signature = read_bounded(response, release.signature_size, true, |_| {}).await?;
    let update = signed_update(
        app,
        &release,
        std::str::from_utf8(&signature).map_err(|_| INVALID)?,
    )?;
    let response = http
        .get(&release.url)
        .timeout(Duration::from_secs(30 * 60))
        .send()
        .await
        .map_err(|_| UNAVAILABLE)?;
    let mut last = None;
    let bytes = read_bounded(response, release.size, true, |n| {
        let percent = n * 100 / release.size;
        if last != Some(percent) {
            last = Some(percent);
            let _ = app.emit_to("main", "compose-update-progress", percent);
        }
    })
    .await?;
    // install() verifies the full byte buffer and the announced version before
    // extracting or starting anything. Windows exits after a successful launch.
    tauri::async_runtime::spawn_blocking(move || update.install(bytes))
        .await
        .map_err(|_| FAILED)?
        .map_err(|error| {
            use tauri_plugin_updater::Error;
            match error {
                Error::Io(_) => FAILED,
                _ => INVALID,
            }
        })?;
    Ok(json!({"status":"installing"}))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn release(version: &str) -> Release {
        let name = format!("SC2-Adjutant-Compose-{version}-x64-setup.exe");
        serde_json::from_value(json!({
            "tag_name":format!("{RELEASE_TAG}{version}"),"draft":false,"prerelease":false,
            "assets":[{"name":name, "size":16384,"state":"uploaded"},
                {"name":format!("{name}.sig"), "size":420, "state":"uploaded"}]
        }))
        .unwrap()
    }

    #[test]
    fn only_a_newer_complete_stable_compose_pair_is_eligible() {
        let current = Version::new(1, 1, 11);
        let mut electron = release("2.0.0");
        electron.tag_name = "v2.0.0".into();
        let mut draft = release("2.0.0");
        draft.draft = true;
        let mut prerelease = release("2.0.0");
        prerelease.prerelease = true;
        let mut unsigned = release("2.0.0");
        unsigned.assets.pop();
        let mut bad = release("2.0.0");
        bad.assets[0].size = MAX_INSTALLER + 1;
        let mut incomplete = release("2.0.0");
        incomplete.assets[1].state = "starter".into();
        let mut mismatched = release("2.0.0");
        mismatched.assets[1].name = "old.sig".into();
        for r in [
            electron,
            draft,
            prerelease,
            unsigned,
            bad,
            incomplete,
            mismatched,
            release("1.1.11"),
            release("1.1.0"),
            release("2.0.0-rc.3"),
            release("2.0.0+build"),
            release("2.0.0/../fake"),
        ] {
            assert!(candidate(r, &current).is_none());
        }
        let mut legacy = release("1.1.12");
        legacy.tag_name = "compose-v1.1.12".into();
        let update = candidate(legacy, &current).unwrap();
        assert_eq!(
            update.url,
            format!("{DOWNLOADS}/compose-v1.1.12/SC2-Adjutant-Compose-1.1.12-x64-setup.exe")
        );
    }

    #[test]
    fn official_release_uses_the_exact_tag_for_both_downloads() {
        let previous = Version::new(1, 1, 11);
        let current = Version::new(2, 0, 0);
        let first = candidate(release("2.0.0"), &previous).unwrap();
        assert_eq!(
            first.url,
            format!("{DOWNLOADS}/sc2adjutant-v2.0.0/SC2-Adjutant-Compose-2.0.0-x64-setup.exe")
        );
        assert!(candidate(release("2.0.0"), &current).is_none());
        let next = candidate(release("2.0.1"), &current).unwrap();
        assert_eq!(
            format!("{}.sig", next.url),
            format!("{DOWNLOADS}/sc2adjutant-v2.0.1/SC2-Adjutant-Compose-2.0.1-x64-setup.exe.sig")
        );
        for tag in [
            "v2.0.1",
            "sc2adjutant-v2.0.1/extra",
            "other-sc2adjutant-v2.0.1",
        ] {
            let mut unrelated = release("2.0.1");
            unrelated.tag_name = tag.into();
            assert!(candidate(unrelated, &current).is_none());
        }
    }

    #[cfg(feature = "updater-test")]
    fn verification_app() -> tauri::App<tauri::test::MockRuntime> {
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        let config: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(env!("CARGO_PKG_VERSION"), config["version"]);
        context
            .config_mut()
            .plugins
            .0
            .insert("updater".to_string(), config["plugins"]["updater"].clone());
        tauri::test::mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(context)
            .unwrap()
    }

    #[cfg(feature = "updater-test")]
    #[test]
    #[ignore = "requires npm run signing:check on the release workstation"]
    fn verifies_local_signature_and_rejects_modified_file_and_version() {
        let app = verification_app();
        let signature =
            std::fs::read_to_string("../.compose-test-data/signing/proof.bin.sig").unwrap();
        let mut bytes = std::fs::read("../.compose-test-data/signing/proof.bin").unwrap();
        let candidate_for = |v| candidate(release(v), &Version::new(1, 1, 11)).unwrap();
        let update = signed_update(app.handle(), &candidate_for("999.0.0"), &signature).unwrap();
        update.verify(&bytes).unwrap();
        let wrong_version =
            signed_update(app.handle(), &candidate_for("999.0.1"), &signature).unwrap();
        assert!(wrong_version.verify(&bytes).is_err());
        bytes[0] ^= 1;
        assert!(update.verify(&bytes).is_err());
        if let Ok(version) = std::env::var("SC2_VERIFY_LOCAL_RELEASE") {
            assert_eq!(version, env!("CARGO_PKG_VERSION"));

            let name = format!("SC2-Adjutant-Compose-{version}-x64-setup.exe");
            let dir =
                std::path::PathBuf::from("../release").join(format!("{RELEASE_TAG}{version}"));
            let mut manifest = release(&version);
            for asset in &mut manifest.assets {
                asset.size = std::fs::metadata(dir.join(&asset.name)).unwrap().len();
            }
            let candidate = candidate(manifest, &Version::new(0, 0, 0)).unwrap();
            let signature = std::fs::read_to_string(dir.join(format!("{name}.sig"))).unwrap();
            let bytes = std::fs::read(dir.join(name)).unwrap();
            assert!(bytes.starts_with(b"MZ"));
            signed_update(app.handle(), &candidate, &signature)
                .unwrap()
                .verify(&bytes)
                .unwrap();
        }
        println!("COMPOSE_SIGNATURE_VERIFIED");
    }

    #[cfg(feature = "updater-test")]
    #[tokio::test]
    #[ignore = "downloads the latest public installer and verifies the signed version without installing"]
    async fn verify_published_release() {
        use sha2::{Digest, Sha256};

        let http = client().unwrap();
        let version = Version::parse(env!("CARGO_PKG_VERSION")).unwrap();
        let published = latest(&http, &Version::new(0, 0, 0))
            .await
            .unwrap()
            .expect("public release");
        assert_eq!(published.version, version);
        assert!(latest(&http, &version).await.unwrap().is_none());
        let signature = http
            .get(format!("{}.sig", published.url))
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .unwrap();
        let signature = read_bounded(signature, published.signature_size, true, |_| {})
            .await
            .unwrap();
        let response = http
            .get(&published.url)
            .timeout(Duration::from_secs(30 * 60))
            .send()
            .await
            .unwrap();
        let bytes = read_bounded(response, published.size, true, |_| {})
            .await
            .unwrap();
        assert!(bytes.starts_with(b"MZ"));
        let app = verification_app();
        signed_update(
            app.handle(),
            &published,
            std::str::from_utf8(&signature).unwrap(),
        )
        .unwrap()
        .verify(&bytes)
        .unwrap();
        println!("Verified {} bytes from {}", bytes.len(), published.url);
        println!("SHA256 {:x}", Sha256::digest(&bytes));
    }

    #[tokio::test]
    #[ignore = "reads the public GitHub release list, never installs"]
    async fn read_public_channel() {
        let current = Version::parse(env!("CARGO_PKG_VERSION")).unwrap();
        let latest = latest(&client().unwrap(), &current).await.unwrap();
        println!("Available Compose version: {:?}", latest.map(|x| x.version));
    }
}
