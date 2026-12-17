//! server/fileCache.ts (ACH-257, ported for ACH-570): files read again only when they change on disk.
//! soul.md, memory.md, user.md and the project notes and decisions were read and parsed on every
//! prompt. A file's stamp is its inode, size and modification time in nanoseconds, taken before it is
//! read: a write that lands between the stat and the read leaves the old stamp on the new text, so the
//! next call reads it again; never the other way round. Hand edits and other processes are seen the
//! moment they land.

use std::any::Any;
use std::collections::HashMap;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

/// A file modified this recently may change again within the same mtime tick on a filesystem with
/// coarse times (ext4 on Linux CI), with its stamp unchanged: such a read is not kept ("racy clean",
/// as git does).
pub const RACY_MS: f64 = 50.0;

/// A file's stamp, and when it was last modified.
#[derive(Clone, Debug, PartialEq)]
pub struct Stamp {
    pub stamp: String,
    pub mtime_ms: f64,
}

/// The file's stamp: inode, size and mtime in ns; None when it does not exist (or cannot be looked at).
pub fn file_stamp(file: &Path) -> Option<Stamp> {
    let meta = std::fs::metadata(file).ok()?;
    #[cfg(unix)]
    let (inode, ns) = {
        use std::os::unix::fs::MetadataExt;
        (meta.ino(), i128::from(meta.mtime()) * 1_000_000_000 + i128::from(meta.mtime_nsec()))
    };
    #[cfg(not(unix))]
    let (inode, ns) = {
        let at = meta.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?;
        (0u64, at.as_nanos() as i128)
    };
    Some(Stamp { stamp: format!("{inode}:{}:{ns}", meta.len()), mtime_ms: (ns / 1_000_000) as f64 })
}

/// Whether a stamp read from disk can be kept: the file was not modified within RACY_MS of now.
pub fn settled(mtime_ms: f64, now: f64) -> bool {
    now - mtime_ms >= RACY_MS
}

fn wall_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}

type Kept = (String, Arc<dyn Any + Send + Sync>);

/// Parsed files, each read and parsed again only when its stamp changed. One parse per file: what is
/// kept is shared (an Arc), so no caller can change what a later caller gets.
pub struct FileCache {
    entries: Mutex<HashMap<PathBuf, Kept>>,
    /// How often each file's bytes were read from disk.
    reads: Mutex<HashMap<PathBuf, u64>>,
    now: Box<dyn Fn() -> f64 + Send + Sync>,
}

impl Default for FileCache {
    fn default() -> Self { Self::with_clock(wall_ms) }
}

impl FileCache {
    pub fn new() -> Self { Self::default() }

    /// With the clock the racy window is measured on (milliseconds since the epoch).
    pub fn with_clock(now: impl Fn() -> f64 + Send + Sync + 'static) -> Self {
        Self { entries: Mutex::default(), reads: Mutex::default(), now: Box::new(now) }
    }

    /// `parse` of the file's text. A file that cannot be read is the error `fs::read` gives.
    pub fn read<T: Send + Sync + 'static>(&self, file: &Path, parse: impl FnOnce(&str) -> T) -> io::Result<Arc<T>> {
        self.get(file, file_stamp(file), parse)
    }

    /// As [`read`](Self::read), with a missing file giving `missing()`, without the cost of a failed
    /// read (user.md is read four times a second through the snapshot).
    pub fn read_or<T: Send + Sync + 'static>(&self, file: &Path, parse: impl FnOnce(&str) -> T, missing: impl FnOnce() -> T) -> io::Result<Arc<T>> {
        let Some(stamp) = file_stamp(file) else {
            self.forget(file);
            return Ok(Arc::new(missing()));
        };
        self.get(file, Some(stamp), parse)
    }

    fn get<T: Send + Sync + 'static>(&self, file: &Path, stamp: Option<Stamp>, parse: impl FnOnce(&str) -> T) -> io::Result<Arc<T>> {
        if let Some(stamp) = &stamp {
            let entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((kept, value)) = entries.get(file) {
                if kept == &stamp.stamp {
                    // The same file asked for as another type is parsed again, never mistaken.
                    if let Ok(value) = value.clone().downcast::<T>() { return Ok(value) }
                }
            }
        }
        self.forget(file);
        *self.reads.lock().unwrap_or_else(|e| e.into_inner()).entry(file.to_path_buf()).or_default() += 1;
        // As fs.readFileSync(file, 'utf8'): bytes that are not UTF-8 become U+FFFD.
        let bytes = std::fs::read(file)?;
        let value = Arc::new(parse(&String::from_utf8_lossy(&bytes)));
        if let Some(stamp) = stamp.filter(|s| settled(s.mtime_ms, (self.now)())) {
            self.entries.lock().unwrap_or_else(|e| e.into_inner()).insert(file.to_path_buf(), (stamp.stamp, value.clone()));
        }
        Ok(value)
    }

    /// Drops what is kept for a file: for a writer that writes it in place.
    pub fn forget(&self, file: &Path) {
        self.entries.lock().unwrap_or_else(|e| e.into_inner()).remove(file);
    }

    /// How many times the file's bytes were read from disk through this cache.
    pub fn reads(&self, file: &Path) -> u64 {
        self.reads.lock().unwrap_or_else(|e| e.into_inner()).get(file).copied().unwrap_or(0)
    }
}

/// The process's cache, for soul.md, memory.md, user.md and the notes and decisions: their stores are
/// made anew for each prompt, so what is kept between prompts is kept here, by path.
pub fn shared() -> &'static FileCache {
    static SHARED: OnceLock<FileCache> = OnceLock::new();
    SHARED.get_or_init(FileCache::new)
}

#[cfg(test)]
#[path = "file_cache_tests.rs"]
mod tests;
