//! Recent work summaries. The owner runs filesystem/Git work on its blocking executor.
use super::archive::Git;
use super::*;
use serde_json::json;
use std::{
    collections::{HashMap, HashSet},
    io::Read,
    sync::{Arc, Mutex},
};
pub const PRODUCED_MAX: usize = 10;
pub const PRODUCED_TTL_MS: i64 = 60_000;
fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or("")
}
fn hash(s: &str) -> bool {
    s.len() == 40
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
#[derive(Clone)]
struct Place {
    folder: PathBuf,
    own: bool,
    base: Option<String>,
    base_commit: Option<String>,
}
fn place(agent: &Value, home: Option<&Path>) -> Option<Place> {
    if agent["worktree"].is_object() {
        let w = &agent["worktree"];
        return Some(Place {
            folder: PathBuf::from(text(w, "path")),
            own: true,
            base: w["base"].as_str().map(str::to_owned),
            base_commit: w["baseCommit"]
                .as_str()
                .filter(|s| hash(s))
                .map(str::to_owned),
        });
    }
    let folder = agent["workingIn"]["root"]
        .as_str()
        .filter(|s| !s.is_empty())?;
    let folder = PathBuf::from(folder);
    let real = fs::canonicalize(&folder).unwrap_or(folder.clone());
    let own = home.is_some_and(|h| real.starts_with(fs::canonicalize(h).unwrap_or(h.into())));
    Some(Place {
        folder,
        own,
        base: None,
        base_commit: None,
    })
}
fn run(git: &dyn Git, args: &[&str], folder: &Path) -> Result<String> {
    git.run(
        &args.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
        folder,
    )
}
fn branch_ref(git: &dyn Git, folder: &Path, name: &str) -> Option<String> {
    if name.is_empty() || name.starts_with('-') {
        return None;
    }
    [
        format!("refs/heads/{name}"),
        format!("refs/remotes/origin/{name}"),
    ]
    .into_iter()
    .find(|r| run(git, &["rev-parse", "--verify", "--quiet", r], folder).is_ok())
}
fn base(git: &dyn Git, p: &Place) -> Option<String> {
    if let Some(name) = p.base.as_deref().filter(|s| !s.is_empty()) {
        return branch_ref(git, &p.folder, name).or(p.base_commit.clone());
    }
    let remote = run(
        git,
        &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
        &p.folder,
    )
    .unwrap_or_default();
    let name = trim(&remote)
        .strip_prefix("origin/")
        .unwrap_or(trim(&remote));
    for name in if name.is_empty() {
        vec!["main", "master"]
    } else {
        vec![name]
    } {
        if let Some(r) = branch_ref(git, &p.folder, name) {
            return Some(r);
        }
    }
    None
}
pub fn untracked_lines(folder: &Path, files: &[String]) -> u64 {
    let Ok(root) = fs::canonicalize(folder) else {
        return 0;
    };
    let mut remaining = 16 * 1024 * 1024;
    let mut total = 0;
    let mut buffer = [0u8; 64 * 1024];
    for file in files.iter().take(200) {
        let full = folder.join(file);
        let attempt = (|| -> io::Result<u64> {
            let parent = fs::canonicalize(full.parent().unwrap_or(folder))?;
            if !parent.starts_with(&root) {
                return Ok(0);
            }
            let entry = fs::symlink_metadata(&full)?;
            if entry.file_type().is_symlink() {
                return Ok(1);
            }
            if !entry.is_file() || entry.len() == 0 || entry.len() > remaining.min(1024 * 1024) {
                return Ok(0);
            }
            let mut options = fs::OpenOptions::new();
            options.read(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                options.custom_flags(0x00200000);
            }
            let mut handle = options.open(&full)?;
            let stat = handle.metadata()?;
            if !stat.is_file() || stat.len() > remaining.min(1024 * 1024) {
                return Ok(0);
            }
            let mut offset = 0;
            let mut lines = 0;
            let mut last = 0;
            while offset < stat.len() {
                let limit = if offset < 8192 {
                    8192 - offset
                } else {
                    buffer.len() as u64
                };
                let n = handle.read(&mut buffer[..limit.min(stat.len() - offset) as usize])?;
                if n == 0 {
                    break;
                }
                remaining -= n as u64;
                let bytes = &buffer[..n];
                if offset < 8192 && bytes.contains(&0) {
                    break;
                }
                lines += bytes.iter().filter(|b| **b == b'\n').count() as u64;
                last = bytes[n - 1];
                offset += n as u64;
            }
            Ok(if offset > 0 && offset == stat.len() {
                lines + u64::from(last != b'\n')
            } else {
                0
            })
        })();
        total += attempt.unwrap_or(0);
    }
    total
}
fn uncommitted(git: &dyn Git, folder: &Path) -> Value {
    let Ok(status) = run(
        git,
        &["status", "--porcelain", "-z", "--untracked-files=all"],
        folder,
    ) else {
        return Value::Null;
    };
    let mut paths = HashSet::new();
    let mut untracked = vec![];
    let records = status.split('\0').collect::<Vec<_>>();
    let mut i = 0;
    while i < records.len() {
        let record = records[i];
        i += 1;
        if record.len() < 4 || !record.is_char_boundary(3) {
            continue;
        }
        let code = &record[..2];
        let file = &record[3..];
        if code.contains(['R', 'C']) {
            i += 1;
        }
        if code == "??" {
            let path = folder.join(file.trim_end_matches('/'));
            let dependency = path
                .file_name()
                .is_some_and(|s| s == "node_modules" || s == ".venv")
                && fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_symlink());
            if dependency {
                continue;
            }
            untracked.push(file.into());
        }
        paths.insert(file);
    }
    let mut added = 0u64;
    let mut removed = 0u64;
    if let Ok(numstat) = run(
        git,
        &[
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--numstat",
            "HEAD",
        ],
        folder,
    ) {
        for line in numstat.lines() {
            let mut cols = line.split('\t');
            added += cols.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
            removed += cols.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
        }
    }
    added += untracked_lines(folder, &untracked);
    json!({"files":paths.len(),"added":added,"removed":removed})
}
fn commits(git: &dyn Git, folder: &Path, base: &str) -> Vec<Value> {
    let Ok(log) = run(
        git,
        &[
            "log",
            "--format=%H%x1f%s%x1f%ct",
            "-n",
            "10",
            &format!("{base}..HEAD"),
            "--",
        ],
        folder,
    ) else {
        return vec![];
    };
    log.lines()
        .filter_map(|line| {
            let mut p = line.split('\u{1f}');
            let h = p.next()?;
            if !hash(h) {
                return None;
            }
            let subject = p.next().unwrap_or("");
            let at = p
                .next()
                .and_then(|s| s.parse::<f64>().ok())
                .map(|s| number(s * 1000.0));
            Some(json!({"hash":h,"subject":subject,"at":at}))
        })
        .collect()
}
fn git_part(git: &dyn Git, p: &Place) -> Value {
    if !p.folder.exists() {
        return json!({"where":null,"commits":[],"uncommitted":null});
    }
    let head = run(git, &["rev-parse", "--abbrev-ref", "HEAD"], &p.folder);
    let Ok(head) = head else {
        return json!({"where":{"folder":p.folder,"branch":null,"own":p.own},"commits":[],"uncommitted":null});
    };
    let branch = trim(&head);
    let branch = (!branch.is_empty() && branch != "HEAD").then_some(branch);
    let commits = if p.own && branch.is_some() {
        base(git, p)
            .map(|b| commits(git, &p.folder, &b))
            .unwrap_or_default()
    } else {
        vec![]
    };
    json!({"where":{"folder":p.folder,"branch":branch,"own":p.own},"commits":commits,"uncommitted":uncommitted(git,&p.folder)})
}
type Slot = Arc<Mutex<Option<(String, i64, Value)>>>;

#[derive(Default)]
pub struct ProducedCache {
    entries: Mutex<HashMap<String, Slot>>,
}
impl ProducedCache {
    pub fn invalidate(&self, id: &str) {
        self.entries.lock().unwrap().remove(id);
    }
    fn get(
        &self,
        id: &str,
        key: String,
        now: i64,
        fresh: bool,
        read: impl FnOnce() -> Value,
    ) -> Value {
        // Never hold the map lock across Git. A turn can detach its slot immediately,
        // and a slow read can only populate the old slot after invalidation.
        let slot = self.entries.lock().unwrap().entry(id.into()).or_default().clone();
        let mut entry = slot.lock().unwrap();
        if let Some((old, at, value)) = entry.as_ref() {
            if old == &key && !fresh && now - *at < PRODUCED_TTL_MS {
                return value.clone();
            }
        }
        let mut value = read();
        value["at"] = json!(now);
        *entry = Some((key, now, value.clone()));
        value
    }
}

#[test]
fn invalidating_during_a_git_read_detaches_only_the_old_result() {
    let cache = ProducedCache::default();
    cache.get("b", "key".into(), 1, false, || json!({}));
    let old = cache.get("a", "key".into(), 1, false, || {
        cache.invalidate("a");
        cache.get("a", "key".into(), 2, false, || json!({"branch":"new"}));
        json!({"branch":"old"})
    });
    assert_eq!(old["branch"], "old");
    assert_eq!(cache.get("a", "key".into(), 3, false, || unreachable!())["branch"], "new");
    assert_eq!(cache.get("b", "key".into(), 3, false, || unreachable!())["at"], 1);
}
pub struct Input<'a> {
    pub agent: &'a Value,
    pub home: Option<&'a Path>,
    pub messages: &'a [Value],
    pub walkthroughs: &'a [Value],
    pub git: &'a dyn Git,
    pub now: i64,
    pub cache: Option<&'a ProducedCache>,
    pub fresh: bool,
}
pub fn agent_produced(input: &Input<'_>) -> Value {
    let mut issues = HashMap::new();
    for m in input.messages {
        if let (Some(id), Some(key)) = (m["id"].as_str(), m["delegation"]["issue"]["key"].as_str())
        {
            if !key.is_empty() {
                issues.insert(id, key);
            }
        }
    }
    let mut reports = input
        .messages
        .iter()
        .filter(|m| m["fromAgentId"] == input.agent["id"] && m["report"].is_object())
        .collect::<Vec<_>>();
    reports.sort_by_key(|m| std::cmp::Reverse(m["ts"].as_i64().unwrap_or(0)));
    let reports=reports.into_iter().take(10).map(|m|{let mut v=json!({"messageId":m["id"],"conversationId":m["conversationId"],"toAgentId":m["toAgentId"],"toName":m["toName"],"outcome":m["report"]["outcome"],"summary":slice(text(&m["report"],"summary"),300),"at":m["ts"]});if let Some(key)=m["replyTo"].as_str().and_then(|id|issues.get(id)){v["issueKey"]=json!(key);}v}).collect::<Vec<_>>();
    let mut walks = input.walkthroughs.iter().collect::<Vec<_>>();
    walks.sort_by_key(|w| std::cmp::Reverse(w["createdAt"].as_i64().unwrap_or(0)));
    let walks = walks
        .into_iter()
        .take(10)
        .map(|w| {
            let mut v = json!({"id":w["id"],"title":w["title"],"createdAt":w["createdAt"]});
            for key in ["branch", "commit"] {
                if w[key].as_str().is_some_and(|s| !s.is_empty()) {
                    v[key] = w[key].clone();
                }
            }
            v
        })
        .collect::<Vec<_>>();
    let part = match place(input.agent, input.home) {
        None => json!({"where":null,"commits":[],"uncommitted":null}),
        Some(p) => match input.cache {
            None => git_part(input.git, &p),
            Some(cache) => cache.get(
                text(input.agent, "id"),
                format!(
                    "{}\0{}\0{}",
                    p.folder.display(),
                    p.own,
                    p.base.as_deref().unwrap_or("")
                ),
                input.now,
                input.fresh,
                || git_part(input.git, &p),
            ),
        },
    };
    let mut result = json!({"at":input.now});
    for (k, v) in part.as_object().unwrap() {
        result[k] = v.clone();
    }
    result["walkthroughs"] = json!(walks);
    result["reports"] = json!(reports);
    result
}
