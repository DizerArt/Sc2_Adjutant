//! Per-profile, versioned coordinate cache. No paths, replay bytes, names,
//! commands or image data. One atomic replace, only after the final observation.
use super::{Error, Result};
use flate2::{Compression, read::ZlibDecoder, write::ZlibEncoder};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};
use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;

pub(super) const MAX_BYTES: usize = 64 * 1024 * 1024;
pub(super) const MAX_POINTS: usize = 16 * 1024 * 1024;
pub(super) const MAGIC: &[u8; 4] = b"POS2";

fn path(root: &Path, id: &str) -> Result<PathBuf> {
    if id.len() != 64 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(Error::Source);
    }
    Ok(root.join("unit-positions").join(format!("{id}.pos")))
}

fn ordinary(path: &Path) -> bool {
    path.symlink_metadata()
        .is_ok_and(|meta| meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0)
}

fn local_file(path: &Path) -> bool {
    path.parent().is_some_and(ordinary) && ordinary(path) && path.is_file()
}

// Settings must count exactly the files it can remove. Never follow links or
// include unrelated files, pending writes, or nested directories in either action.
fn visit(
    root: &Path,
    mut apply: impl FnMut(std::fs::DirEntry) -> std::io::Result<()>,
) -> std::io::Result<()> {
    let dir = root.join("unit-positions");
    if !dir.try_exists()? {
        return Ok(());
    }
    if !ordinary(&dir) {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    let dir = dir.canonicalize()?;
    if dir.parent() != Some(root.canonicalize()?.as_path())
        || dir.file_name() != Some("unit-positions".as_ref())
    {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let metadata = entry.metadata()?;
        if !metadata.is_file() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            continue;
        }
        let name = entry.file_name();
        if let Some(id) = name.to_str().and_then(|v| v.strip_suffix(".pos"))
            && path(root, id).is_ok()
        {
            apply(entry)?;
        }
    }
    Ok(())
}

pub(super) fn clear_cache(root: &Path) -> std::io::Result<()> {
    visit(root, |entry| std::fs::remove_file(entry.path()))
}

pub(super) fn stats(root: &Path) -> std::io::Result<(u64, u64)> {
    let (mut count, mut bytes) = (0, 0);
    visit(root, |entry| {
        count += 1;
        bytes += entry.metadata()?.len();
        Ok(())
    })?;
    Ok((count, bytes))
}

pub(super) fn available(root: &Path, id: &str) -> bool {
    path(root, id).is_ok_and(|p| local_file(&p))
}

fn digest(id: &str, data: &[u8]) -> [u8; 32] {
    Sha256::new()
        .chain_update(id.as_bytes())
        .chain_update(data)
        .finalize()
        .into()
}

pub(super) fn load(root: &Path, id: &str) -> Result<Vec<u8>> {
    let path = path(root, id)?;
    if !local_file(&path) {
        return Err(Error::Cache);
    }
    let f = std::fs::File::open(path).map_err(|_| Error::Cache)?;
    let meta = f.metadata().map_err(|_| Error::Cache)?;
    if !meta.is_file() || meta.len() > (MAX_BYTES + 1024 * 1024) as u64 {
        return Err(Error::Cache);
    }
    let mut f = std::io::BufReader::new(f);
    let mut checksum = [0u8; 32];
    f.read_exact(&mut checksum).map_err(|_| Error::Cache)?;
    let mut bytes = Vec::new();
    ZlibDecoder::new(f)
        .take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| Error::Cache)?;
    if bytes.len() > MAX_BYTES
        || bytes.len() < 16
        || !bytes.starts_with(MAGIC)
        || digest(id, &bytes) != checksum
    {
        return Err(Error::Cache);
    }
    Ok(bytes)
}

pub(super) struct Pending {
    temp: tempfile::NamedTempFile,
    path: PathBuf,
}

impl Pending {
    pub(super) fn prepare(root: &Path, id: &str, bytes: &[u8]) -> Result<Self> {
        if bytes.len() > MAX_BYTES {
            return Err(Error::TooLarge);
        }
        let path = path(root, id)?;
        let folder = path.parent().ok_or(Error::Cache)?;
        std::fs::create_dir_all(folder).map_err(|_| Error::Cache)?;
        if !ordinary(folder) {
            return Err(Error::Cache);
        }
        let mut temp = tempfile::NamedTempFile::new_in(folder).map_err(|_| Error::Cache)?;
        temp.write_all(&digest(id, bytes))
            .map_err(|_| Error::Cache)?;
        let mut encoder = ZlibEncoder::new(&mut temp, Compression::fast());
        encoder.write_all(bytes).map_err(|_| Error::Cache)?;
        encoder.finish().map_err(|_| Error::Cache)?;
        temp.as_file().sync_all().map_err(|_| Error::Cache)?;
        Ok(Self { temp, path })
    }
    pub(super) fn commit(self) -> Result<()> {
        self.temp.persist(self.path).map_err(|_| Error::Cache)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_complete_matching_cache_is_published() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let a = "a".repeat(64);
        let b = "b".repeat(64);
        let data = b"POS2abcdefghijklmnop";
        assert!(path(root, &"../private".repeat(10)).is_err());
        let next = Pending::prepare(root, &a, data).unwrap();
        assert!(!available(root, &a));
        next.commit().unwrap();
        assert_eq!(load(root, &a).unwrap(), data);
        drop(Pending::prepare(root, &a, b"POS2xyzabcdefghijk").unwrap());
        assert_eq!(load(root, &a).unwrap(), data);
        let file = path(root, &a).unwrap();
        std::fs::copy(&file, path(root, &b).unwrap()).unwrap();
        assert!(load(root, &b).is_err());
        std::fs::write(&file, b"broken").unwrap();
        assert!(load(root, &a).is_err());
        let other = root.join("unit-positions").join("unrelated.pos");
        std::fs::write(&other, b"other").unwrap();
        let nested = root.join("unit-positions").join("archive");
        std::fs::create_dir(&nested).unwrap();
        let saved = nested.join(format!("{a}.pos"));
        std::fs::write(&saved, b"saved").unwrap();
        let expected =
            file.metadata().unwrap().len() + path(root, &b).unwrap().metadata().unwrap().len();
        assert_eq!(stats(root).unwrap(), (2, expected));
        clear_cache(root).unwrap();
        assert_eq!(stats(root).unwrap(), (0, 0));
        assert!(saved.is_file());
        assert!(!available(root, &a) && !available(root, &b));
        assert!(other.is_file());
    }
}
