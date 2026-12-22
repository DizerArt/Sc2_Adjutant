//! Local replay simulation. The webview gets only a content id,
//! progress, and compact position/production data. It cannot supply paths or ports.
mod cache;
mod client;
mod discovery;
mod production;
mod protocol;
mod service;
mod tracks;
mod windows;
pub(crate) use discovery::AutoWatch;
pub(crate) use service::Service;

use crate::replay::{ReplayRunner, standard_path};
use serde_json::Value;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

pub(crate) fn load_cached(root: &Path, id: &str) -> std::result::Result<Vec<u8>, String> {
    cache::load(root, id).map_err(|_| "position_cache".into())
}

#[derive(Debug, Clone, Copy)]
enum Error {
    GameMissing,
    BuildMissing(u32),
    Version,
    Launch,
    Map,
    Cancelled,
    Timeout,
    Stream,
    Mismatch,
    Source,
    Cache,
    TooLarge,
}
type Result<T> = std::result::Result<T, Error>;

struct Header {
    build: u32,
    version: String,
    duration: u32,
}
impl Header {
    async fn read(runner: &ReplayRunner, path: &Path) -> Result<Self> {
        let v = runner
            .request(
                "positionHeader",
                serde_json::json!({"replayPath":standard_path(path)}),
            )
            .await
            .map_err(|_| Error::Version)?;
        let number = |key: &str| {
            v[key]
                .as_u64()
                .and_then(|n| u32::try_from(n).ok())
                .filter(|n| *n > 0)
                .ok_or(Error::Version)
        };
        Ok(Self {
            build: number("build")?,
            version: v["version"].as_str().ok_or(Error::Version)?.to_owned(),
            duration: number("duration")?,
        })
    }
}

#[derive(Default)]
struct Progress {
    cancel: AtomicBool,
    percent: AtomicU32,
    cancelled: tokio::sync::Notify,
}
impl Progress {
    fn stop(&self) {
        self.cancel.store(true, Ordering::Release);
        self.cancelled.notify_one();
    }

    fn check(&self) -> Result<()> {
        if self.cancel.load(Ordering::Acquire) {
            return Err(Error::Cancelled);
        }
        Ok(())
    }
}

fn simulate(path: &Path, data: &Value, header: Header, progress: &Progress) -> Result<Vec<u8>> {
    progress.check()?;
    let mut bytes = Vec::new();
    if crate::postmatch::fingerprint_and_read(path, Some(&mut bytes)).map_err(|_| Error::Source)?
        != data["id"]
    {
        return Err(Error::Source);
    }
    let mut tracks = tracks::Tracks::new(data, header.duration)?;
    progress.check()?;
    let mut client = client::Client::open(header.build, &header.version, bytes, &progress.cancel)?;
    let mut orders = client
        .catalog()?
        .map(|catalog| production::Recorder::new(catalog, data));
    let completed = client.capture(header.duration, |frame| {
        if let Some(ref mut orders) = orders {
            orders.insert(&frame);
        }
        let tick = frame.tick;
        tracks.insert(frame)?;
        progress.percent.store(
            1 + (u64::from(tick) * 97 / u64::from(header.duration)) as u32,
            Ordering::Release,
        );
        Ok(())
    })?;
    drop(client);
    progress.check()?;
    progress.percent.store(99, Ordering::Release);
    let mut bytes = tracks.finish(completed)?;
    if let Some(orders) = orders {
        orders.append(&mut bytes);
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    #[ignore = "Set SC2_POSITION_TEST_REPLAY to an absolute path. Starts a private SC2 instance."]
    async fn local_sc2_capture() {
        let path = std::path::PathBuf::from(std::env::var_os("SC2_POSITION_TEST_REPLAY").unwrap());
        assert!(path.is_absolute());
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../resources/compose-runtime");
        let parser = ReplayRunner::new(root.join("node.exe"), root.join("worker.mjs"));
        let header = Header::read(&parser, &path).await.unwrap();
        let id = crate::postmatch::fingerprint(&path).unwrap();
        let raw = parser.postmatch(&path).await.unwrap();
        let data = crate::analysis::project(crate::postmatch::sanitize(&raw, &id).unwrap());
        let time = std::time::Instant::now();
        let bytes = simulate(&path, &data, header, &Progress::default()).unwrap();
        let temp = tempfile::tempdir().unwrap();
        cache::Pending::prepare(temp.path(), &id, &bytes)
            .unwrap()
            .commit()
            .unwrap();
        let saved = cache::load(temp.path(), &id).unwrap();
        assert_eq!(saved, bytes);
        let size = temp
            .path()
            .join("unit-positions")
            .join(format!("{id}.pos"))
            .metadata()
            .unwrap()
            .len();
        eprintln!(
            "Verified {} bytes, {} on disk, elapsed {:?}",
            bytes.len(),
            size,
            time.elapsed()
        );
        assert_eq!(crate::postmatch::fingerprint(&path).unwrap(), id);
    }
}
