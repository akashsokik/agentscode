//! Short-lived append handles for a single peer writer. No buffered data.
//! A rename, external edit or permission change invalidates the saved identity.
use crate::state::store::{open_transcript, transcript_line};
use indexmap::IndexMap;
use serde_json::Value;
use std::{
    fs,
    io::{self, Write},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

#[derive(PartialEq, Eq)]
struct Identity {
    device: u64,
    inode: u64,
    changed: (i64, i64),
    size: u64,
    mode: u32,
    uid: u32,
    gid: u32,
}

impl Identity {
    fn regular(m: fs::Metadata) -> Option<Self> {
        m.is_file().then(|| Self {
            device: m.dev(),
            inode: m.ino(),
            changed: (m.ctime(), m.ctime_nsec()),
            size: m.size(),
            mode: m.mode(),
            uid: m.uid(),
            gid: m.gid(),
        })
    }
}

pub(super) struct Files {
    handles: IndexMap<PathBuf, (fs::File, Identity)>,
    limit: usize,
}

impl Files {
    pub(super) fn new() -> Self {
        // SAFETY: this POSIX query takes only a constant and returns -1 if unknown.
        let max = unsafe { libc::sysconf(libc::_SC_OPEN_MAX) };
        let limit = (max.max(0) as usize / 8 / super::LANES).min(160);
        Self {
            handles: IndexMap::new(),
            limit,
        }
    }
    pub(super) fn is_empty(&self) -> bool {
        self.handles.is_empty()
    }
    pub(super) fn clear(&mut self) {
        self.handles.clear();
    }

    pub(super) fn append(&mut self, dir: &Path, entry: &Value) -> io::Result<()> {
        let (path, line) = transcript_line(dir, entry)?;
        let cached = self.handles.swap_remove(&path).and_then(|(file, old)| {
            let current = Identity::regular(fs::symlink_metadata(&path).ok()?)?;
            (current == old).then_some(file)
        });
        let mut file = match cached {
            Some(file) => file,
            None => {
                if self.limit > 0 && self.handles.len() >= self.limit {
                    self.handles.swap_remove_index(0);
                }
                match open_transcript(&path) {
                    Err(e) if e.raw_os_error() == Some(libc::EMFILE) => {
                        self.clear();
                        open_transcript(&path)?
                    }
                    other => other?,
                }
            }
        };
        file.write_all(line.as_bytes())?;
        if self.limit > 0 {
            if let Some(identity) = file.metadata().ok().and_then(Identity::regular) {
                self.handles.insert(path, (file, identity));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn follows_rotation_and_never_writes_to_a_replaced_path() {
        let home = tempfile::tempdir().unwrap();
        let mut files = Files::new();
        files.limit = 2;
        let root = home.path();
        let path = root.join("transcripts/a.jsonl");
        let old = root.join("old");
        let entry = json!({"agentId":"a","kind":"peer"});
        files.append(root, &entry).unwrap();
        fs::rename(&path, &old).unwrap();
        fs::write(&path, "replacement\n").unwrap();
        files.append(root, &entry).unwrap();
        assert_eq!(fs::read_to_string(&old).unwrap().lines().count(), 1);
        assert_eq!(fs::read_to_string(&path).unwrap().lines().count(), 2);
        fs::rename(&path, root.join("second")).unwrap();
        fs::create_dir(&path).unwrap();
        assert!(files.append(root, &entry).is_err());
        assert!(files.is_empty());
    }

    #[test]
    fn handles_stay_bounded_and_reject_invalid_ids() {
        let home = tempfile::tempdir().unwrap();
        let mut files = Files::new();
        files.limit = 2;
        for id in ["a", "b", "c", "a", "b", "c"] {
            files.append(home.path(), &json!({"agentId":id})).unwrap();
            assert!(files.handles.len() <= 2);
        }
        assert!(files
            .append(home.path(), &json!({"agentId":"../a"}))
            .is_err());
        files.clear();
        assert!(files.is_empty());
        for id in ["a", "b", "c"] {
            let path = home.path().join(format!("transcripts/{id}.jsonl"));
            assert_eq!(fs::read_to_string(path).unwrap().lines().count(), 2);
        }
    }
}
