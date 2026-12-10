//! Read-only allocated-byte scan (ACH-305, ACH-D205/206). Mirrors server/storage.ts: resolve the
//! configured root once, never follow a child symlink, stream directory entries, and retain inode
//! identities only for directories and multiply-linked files. The scan writes nothing; the cleanup
//! (cleanup.rs, ACH-385) is separate.
#[path = "storage/cache.rs"]
pub mod cache;
// ACH-385: storage cleanup under core=rust (storageCleanup.ts, storageAppProtection.ts). By path,
// as cache: examples/storage_scan.rs includes this file from elsewhere.
#[path = "storage/cleanup.rs"]
pub mod cleanup;
#[path = "storage/protection.rs"]
pub mod protection;

use serde::{Deserialize, Serialize};
#[cfg(unix)]
use std::collections::{HashMap, HashSet};
#[cfg(unix)]
use std::fs;
use std::path::PathBuf;
#[cfg(unix)]
use std::path::{Component, Path};
#[cfg(unix)]
use std::time::{SystemTime, UNIX_EPOCH};

// Keep the source DTOs identical on every platform; non-Unix scans decline before reading them.
#[cfg_attr(not(unix), allow(dead_code))]
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Source {
    pub data_dir: PathBuf,
    pub worktrees_root: PathBuf,
    pub agents: Vec<Agent>,
}

#[cfg_attr(not(unix), allow(dead_code))]
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Agent {
    pub id: String,
    pub name: String,
    pub color: String,
    /// TS supplies the stable localeCompare order; Rust need not approximate the host's ICU rules.
    pub name_order: usize,
    pub worktree: Option<Worktree>,
}
#[cfg_attr(not(unix), allow(dead_code))]
#[derive(Clone, Deserialize)]
pub struct Worktree {
    pub path: PathBuf,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct AgentBytes {
    pub id: String,
    pub name: String,
    pub color: String,
    pub home: u64,
    pub workspace: u64,
    pub worktrees: u64,
    pub total: u64,
    #[serde(skip)]
    order: usize,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub started_at: String,
    pub measured_at: String,
    pub status: &'static str,
    pub errors: u64,
    pub total: u64,
    pub agents: Vec<AgentBytes>,
    pub shared: indexmap::IndexMap<&'static str, u64>,
}
#[cfg(unix)]
const CATEGORIES: [&str; 10] = [
    "transcripts",
    "channels",
    "attachments",
    "archive",
    "projects",
    "state",
    "backups",
    "other",
    "unassignedAgents",
    "unassignedWorktrees",
];
#[cfg(unix)]
const MAX_SAFE: u64 = 9_007_199_254_740_991;

#[cfg(unix)]
fn absolute(path: &Path) -> Option<PathBuf> {
    let path = if path.is_absolute() {
        path.to_owned()
    } else {
        std::env::current_dir().ok()?.join(path)
    };
    let mut result = PathBuf::new();
    for part in path.components() {
        match part {
            Component::ParentDir => {
                result.pop();
            }
            Component::CurDir => {}
            _ => result.push(part.as_os_str()),
        }
    }
    Some(result)
}

/// Node's toISOString is UTC with millisecond precision. No locale or timezone-dependent output.
#[cfg(unix)]
fn iso_now() -> Option<String> {
    let elapsed = SystemTime::now().duration_since(UNIX_EPOCH).ok()?;
    let seconds: libc::time_t = elapsed.as_secs().try_into().ok()?;
    let mut tm = std::mem::MaybeUninit::<libc::tm>::uninit();
    // SAFETY: both pointers are valid, gmtime_r initializes tm on success, with no shared state.
    if unsafe { libc::gmtime_r(&seconds, tm.as_mut_ptr()) }.is_null() {
        return None;
    }
    let tm = unsafe { tm.assume_init() };
    Some(format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        tm.tm_year + 1900,
        tm.tm_mon + 1,
        tm.tm_mday,
        tm.tm_hour,
        tm.tm_min,
        tm.tm_sec,
        elapsed.subsec_millis()
    ))
}

/// Windows std metadata cannot prove Node's allocated blocks/inode identity; keep TS as owner.
#[cfg(not(unix))]
pub fn scan(_source: Source) -> Option<Snapshot> {
    None
}

#[cfg(unix)]
pub fn scan(source: Source) -> Option<Snapshot> {
    use std::os::unix::fs::MetadataExt;
    let started_at = iso_now()?;
    let configured = absolute(&source.data_dir)?;
    let data = fs::canonicalize(&configured).unwrap_or(configured.clone());
    let rooted = |entry: &Path| -> Option<PathBuf> {
        let p = absolute(entry)?;
        Some(match p.strip_prefix(&configured) {
            Ok(rel) => data.join(rel),
            Err(_) => p,
        })
    };
    let worktrees = rooted(&source.worktrees_root)?;
    let homes: HashMap<_, _> = source
        .agents
        .iter()
        .enumerate()
        .map(|(i, a)| (a.id.clone(), i))
        .collect();
    let mut agents: Vec<_> = source
        .agents
        .iter()
        .map(|a| AgentBytes {
            id: a.id.clone(),
            name: a.name.clone(),
            color: a.color.clone(),
            order: a.name_order,
            home: 0,
            workspace: 0,
            worktrees: 0,
            total: 0,
        })
        .collect();
    let mut owned = Vec::new();
    for a in &source.agents {
        if let Some(tree) = &a.worktree {
            let root = rooted(&tree.path)?;
            if root.starts_with(&worktrees)
                || root.starts_with(data.join("agents").join(&a.id).join("workspace"))
            {
                owned.push((root, *homes.get(&a.id)?));
            }
        }
    }
    owned.sort_by_key(|(p, _)| std::cmp::Reverse(p.as_os_str().len()));
    let mut shared = [0u64; 10];
    // The bucket is attached to the path. For hardlinks the lexically first path wins, independent
    // of the filesystem's directory-entry order (JS compares UTF-16 code units).
    let bucket = |file: &Path| -> Option<(Option<usize>, usize)> {
        if let Some((_, agent)) = owned.iter().find(|(root, _)| file.starts_with(root)) {
            return Some((Some(*agent), 2));
        }
        if file.starts_with(&worktrees) {
            return Some((None, 9));
        }
        let rel = file.strip_prefix(&data).ok();
        let parts: Vec<_> = rel
            .into_iter()
            .flat_map(|p| p.components())
            .take(3)
            .map(|p| p.as_os_str().to_str())
            .collect();
        if parts.iter().any(Option::is_none) {
            return None;
        }
        let at = |i| parts.get(i).copied().flatten().unwrap_or("");
        if at(0) == "agents" && parts.len() > 1 {
            return Some(match homes.get(at(1)) {
                Some(i) => (Some(*i), usize::from(at(2) == "workspace")),
                None => (None, 8),
            });
        }
        let group = match at(0) {
            "transcripts" => 0,
            "channels" => 1,
            "attachments" | "channel-attachments" => 2,
            "archive" => 3,
            "projects" => 4,
            "state.json" => 5,
            "backups" => 6,
            _ => 7,
        };
        Some((None, group))
    };
    let mut errors = 0;
    let mut root_failed = false;
    let mut record_error = |p: &Path, error: Option<&std::io::Error>| {
        if p == worktrees
            && p != data
            && error.is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound)
        {
            return;
        }
        errors += 1;
        if p == data {
            root_failed = true;
        }
    };
    let mut roots = vec![data.clone()];
    if !worktrees.starts_with(&data) {
        roots.push(worktrees.clone());
    }
    let mut dirs = Vec::new();
    let mut seen_dirs = HashSet::new();
    let mut links: HashMap<(u64, u64), (PathBuf, u64)> = HashMap::new();
    let mut total = 0u64;
    let mut assign = |file: &Path, bytes: u64, remove: bool| -> Option<()> {
        let (agent, category) = bucket(file)?;
        let n = match agent {
            Some(i) => match category {
                0 => &mut agents[i].home,
                1 => &mut agents[i].workspace,
                _ => &mut agents[i].worktrees,
            },
            None => &mut shared[category],
        };
        if remove {
            *n = n.checked_sub(bytes)?;
            total = total.checked_sub(bytes)?;
        } else {
            *n = n.checked_add(bytes)?;
            total = total.checked_add(bytes)?;
            if total > MAX_SAFE {
                return None;
            }
        }
        Some(())
    };
    let mut measure = |file: PathBuf,
                       dirs: &mut Vec<PathBuf>,
                       record_error: &mut dyn FnMut(&Path, Option<&std::io::Error>)|
     -> Option<()> {
        // Node's readdir decodes filenames as UTF-8. Decline invalid UTF-8 rather than scan a
        // different path or silently lose a file it would report as an error.
        file.to_str()?;
        let stat = match fs::symlink_metadata(&file) {
            Ok(s) => s,
            Err(e) => {
                record_error(&file, Some(&e));
                return Some(());
            }
        };
        if stat.is_symlink() {
            if roots.contains(&file) {
                record_error(&file, None);
            }
            return Some(());
        }
        let bytes = stat.blocks().checked_mul(512)?;
        if stat.is_dir() {
            if !seen_dirs.insert((stat.dev(), stat.ino())) {
                return Some(());
            }
            dirs.push(file.clone());
        } else if stat.nlink() > 1 {
            let key = (stat.dev(), stat.ino());
            if let Some((previous, size)) = links.get_mut(&key) {
                if file
                    .to_str()?
                    .encode_utf16()
                    .cmp(previous.to_str()?.encode_utf16())
                    .is_lt()
                {
                    assign(previous, *size, true)?;
                    assign(&file, *size, false)?;
                    *previous = file;
                }
                return Some(());
            }
            links.insert(key, (file.clone(), bytes));
        }
        assign(&file, bytes, false)
    };
    for root in &roots {
        measure(root.clone(), &mut dirs, &mut record_error)?;
    }
    while let Some(folder) = dirs.pop() {
        match fs::read_dir(&folder) {
            Ok(entries) => {
                for entry in entries {
                    match entry {
                        Ok(e) => measure(e.path(), &mut dirs, &mut record_error)?,
                        Err(e) => {
                            record_error(&folder, Some(&e));
                            break;
                        }
                    }
                }
            }
            Err(e) => record_error(&folder, Some(&e)),
        }
    }
    for a in &mut agents {
        a.total = a.home + a.workspace + a.worktrees;
    }
    agents.sort_by(|a, b| b.total.cmp(&a.total).then(a.order.cmp(&b.order)));
    Some(Snapshot {
        started_at,
        measured_at: iso_now()?,
        status: if root_failed {
            "error"
        } else if errors > 0 {
            "partial"
        } else {
            "complete"
        },
        errors,
        total,
        agents,
        shared: CATEGORIES.into_iter().zip(shared).collect(),
    })
}

#[cfg(all(test, unix))]
#[path = "storage_tests.rs"]
mod tests;
