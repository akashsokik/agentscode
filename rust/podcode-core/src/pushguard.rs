//! The force-push guard (ALL-D9) in Rust (ACH-268, R9; server/pushGuard.ts): the hooks folder, the `git`
//! shim agents run, the shell startup files that keep it first on PATH, and the one-time force-push
//! tokens. With rust.json's "process" family on Rust, podcode-core owns `<data dir>/git-hooks/` and the
//! tokens; TypeScript only points agents at the folder (pushGuardEnv).
//!
//! The authoritative templates live in pushguard/* with values as @@NAMES@@ (ACH-513). A frozen
//! reference records the TS baseline's template hashes and installed bytes/modes; verification
//! needs neither Node nor the retired server. The merge-lock hook's text is built into this
//! binary, but it is written only where TypeScript would write it: when TypeScript has the script
//! (a packaged app may not), which it says when it describes the guard.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

pub const MARK: &str = "# PodCode push guard (ALL-D9)";
const HOOKS: &str = include_str!("pushguard/hooks.txt");
const PROXY: &str = include_str!("pushguard/proxy.sh");
const PRE_PUSH: &str = include_str!("pushguard/pre-push.sh");
const SHIM: &str = include_str!("pushguard/git.sh");
const ENV_SH: &str = include_str!("pushguard/env.sh");
const ZSH_FILE: &str = include_str!("pushguard/zsh.sh");
const MERGE_LOCK: &str = include_str!("../../../scripts/hooks/podcode-merge-lock");
const ZSH_FILES: [&str; 4] = [".zshenv", ".zprofile", ".zshrc", ".zlogin"];

/// POSIX cksum (server/cksum.ts): "<crc> <length>", as `cksum < file` prints it.
pub fn cksum(bytes: &[u8]) -> String {
    fn step(crc: u32, byte: u8) -> u32 {
        let mut c = crc ^ ((byte as u32) << 24);
        for _ in 0..8 {
            c = if c & 0x8000_0000 != 0 { (c << 1) ^ 0x04c1_1db7 } else { c << 1 };
        }
        c
    }
    let mut crc = bytes.iter().fold(0u32, |crc, &b| step(crc, b));
    let mut n = bytes.len();
    while n > 0 {
        crc = step(crc, (n % 256) as u8);
        n /= 256;
    }
    format!("{} {}", !crc, bytes.len())
}

/// dash starts in about half the time of macOS's sh, and the shim runs on every git call.
fn shim_shell() -> &'static str {
    if Path::new("/bin/dash").exists() {
        "/bin/dash"
    } else {
        "/bin/sh"
    }
}

fn pre_push(url: &str) -> String {
    PRE_PUSH.replace("@@URL@@", url)
}

fn shim(real_git: &str, dir: &str, url: &str, pre_push_sum: &str) -> String {
    SHIM.replace("@@SHELL@@", shim_shell()).replace("@@REAL_GIT@@", real_git).replace("@@DIR@@", dir).replace("@@URL@@", url).replace("@@SUM@@", pre_push_sum)
}

/// Whether a file is one a push guard wrote (its first lines carry the mark).
fn is_guard_file(file: &Path) -> bool {
    use std::io::Read;
    let Ok(mut f) = std::fs::File::open(file) else { return false };
    let mut head = [0u8; 200];
    let n = f.read(&mut head).unwrap_or(0);
    String::from_utf8_lossy(&head[..n]).contains(MARK)
}

#[cfg(unix)]
fn executable_file(file: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(file).map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0).unwrap_or(false)
}

#[cfg(not(unix))]
fn executable_file(file: &Path) -> bool {
    file.is_file()
}

/// The first git on PATH that is not a push guard's own shim (this one's or another PodCode's).
pub fn find_real_git(dir: &Path, path_var: Option<&std::ffi::OsStr>) -> String {
    let own = dir.join("bin");
    let own = own.canonicalize().unwrap_or(own);
    for entry in path_var.map(std::env::split_paths).into_iter().flatten() {
        if entry.as_os_str().is_empty() || entry.canonicalize().unwrap_or_else(|_| entry.clone()) == own {
            continue;
        }
        let candidate = entry.join("git");
        if executable_file(&candidate) && !is_guard_file(&candidate) {
            return candidate.to_string_lossy().into_owned();
        }
    }
    "/usr/bin/git".into()
}

/// Writes one file when it is not what it should be; true when its content or mode changed. An unchanged
/// file costs a stat and, only when its size matches, a read (pushGuard.ts put).
fn put(file: &Path, body: &str, mode: u32) -> std::io::Result<bool> {
    let stat = std::fs::metadata(file).ok();
    let current = match &stat {
        Some(s) if s.is_file() && s.len() == body.len() as u64 => std::fs::read_to_string(file).ok(),
        _ => None,
    };
    let content_changed = current.as_deref() != Some(body);
    if content_changed {
        std::fs::write(file, body)?;
    }
    #[cfg(unix)]
    let mode_changed = {
        use std::os::unix::fs::PermissionsExt;
        let changed = stat.as_ref().map(|s| s.permissions().mode() & 0o777 != mode).unwrap_or(true);
        if changed {
            std::fs::set_permissions(file, std::fs::Permissions::from_mode(mode))?;
        }
        changed
    };
    #[cfg(not(unix))]
    let mode_changed = {
        let _ = mode;
        false
    };
    Ok(content_changed || (stat.is_some() && mode_changed))
}

/// Where the guard lives, where its pre-push asks about a token, and the git the shim runs.
#[derive(Clone, Debug)]
pub struct Guard {
    pub dir: PathBuf,
    pub url: String,
    pub real_git: String,
    /// Whether bin/podcode-merge-lock is written: TypeScript has scripts/hooks/podcode-merge-lock.
    pub merge_lock: bool,
}

impl Guard {
    /// Writes every file that is not what it should be; the ones changed, as pushGuard.ts names them.
    pub fn write_all(&self) -> std::io::Result<Vec<String>> {
        let dir = &self.dir;
        let dir_text = dir.to_string_lossy();
        let bin = dir.join("bin");
        let zdot = dir.join("zsh");
        std::fs::create_dir_all(&bin)?;
        std::fs::create_dir_all(&zdot)?;
        let (bin_text, zdot_text) = (bin.to_string_lossy(), zdot.to_string_lossy());
        let mut changed = Vec::new();
        let pre_push = pre_push(&self.url);
        for name in HOOKS.lines().filter(|l| !l.is_empty()) {
            let body = if name == "pre-push" { pre_push.as_str() } else { PROXY };
            if put(&dir.join(name), body, 0o755)? {
                changed.push(name.to_string());
            }
        }
        if put(&bin.join("git"), &shim(&self.real_git, &dir_text, &self.url, &cksum(pre_push.as_bytes())), 0o755)? {
            changed.push("bin/git".into());
        }
        if put(&dir.join("env.sh"), &ENV_SH.replace("@@BIN@@", &bin_text), 0o644)? {
            changed.push("env.sh".into());
        }
        if self.merge_lock && put(&bin.join("podcode-merge-lock"), MERGE_LOCK, 0o755)? {
            changed.push("bin/podcode-merge-lock".into());
        }
        for name in ZSH_FILES {
            let body = ZSH_FILE.replace("@@NAME@@", name).replace("@@ZDOT@@", &zdot_text).replace("@@BIN@@", &bin_text);
            if put(&zdot.join(name), &body, 0o644)? {
                changed.push(format!("zsh/{name}"));
            }
        }
        Ok(changed)
    }

    /// Writes the guard at start: tokens are never files (an old build's `overrides/` goes), then every file.
    pub fn install(&self) -> std::io::Result<()> {
        let _ = std::fs::remove_dir_all(self.dir.join("overrides"));
        self.write_all().map(|_| ())
    }

    /// Puts back whatever was changed since it was written; the files it put back (the check route's
    /// answer). Err: a file could not be checked or written, never reported as "nothing changed".
    pub fn ensure(&self) -> std::io::Result<Vec<String>> {
        match self.write_all() {
            Ok(changed) => {
                if !changed.is_empty() {
                    eprintln!("[push-guard] put back files that were changed: {}", changed.join(", "));
                }
                Ok(changed)
            }
            Err(err) => {
                eprintln!("[push-guard] could not check its files: {err}");
                Err(err)
            }
        }
    }
}

/// pushGuard.ts pushGuardEnv: the environment an agent's engine runs with, so git in its shells is
/// the guard's (ACH-346 builds each turn spec's `env` with it). `env` is the core's own; without a
/// guard folder it is as given. The user's own BASH_ENV and ZDOTDIR are kept to run first, unless
/// they are already a guard's (another PodCode's agent shell), as TypeScript keeps them.
pub fn guard_env(env: &[(String, String)], dir: Option<&Path>) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = env.to_vec();
    let Some(dir) = dir else { return out };
    let get = |key: &str| env.iter().find(|(k, _)| k == key).map(|(_, v)| v.clone());
    let bin = dir.join("bin");
    let zdot = dir.join("zsh");
    let env_sh = dir.join("env.sh");
    let delimiter = if cfg!(windows) { ';' } else { ':' };
    let bin_s = bin.to_string_lossy().into_owned();
    let rest: Vec<String> = get("PATH").unwrap_or_default().split(delimiter).filter(|p| !p.is_empty() && *p != bin_s).map(str::to_string).collect();
    let path = std::iter::once(bin_s.clone()).chain(rest).collect::<Vec<_>>().join(&delimiter.to_string());
    let env_sh_s = env_sh.to_string_lossy().into_owned();
    let zdot_s = zdot.to_string_lossy().into_owned();
    let user_bash = get("BASH_ENV").filter(|b| !b.is_empty() && *b != env_sh_s && !is_guard_file(Path::new(b))).or_else(|| get("PODCODE_USER_BASH_ENV"));
    let user_zdot = get("ZDOTDIR").filter(|z| !z.is_empty() && *z != zdot_s && !is_guard_file(&Path::new(z).join(".zshenv"))).or_else(|| get("PODCODE_USER_ZDOTDIR"));
    let mut set = |key: &str, value: Option<String>| {
        let at = out.iter().position(|(k, _)| k == key);
        match (at, value) {
            (Some(i), Some(v)) => out[i].1 = v,
            (None, Some(v)) => out.push((key.to_string(), v)),
            (Some(i), None) => { out.remove(i); }
            (None, None) => {}
        }
    };
    set("PATH", Some(path));
    set("BASH_ENV", Some(env_sh_s));
    set("ZDOTDIR", Some(zdot_s));
    set("PODCODE_MERGE_HOOK", Some(bin.join("podcode-merge-lock").to_string_lossy().into_owned()));
    set("PODCODE_USER_BASH_ENV", user_bash.filter(|v| !v.is_empty()));
    set("PODCODE_USER_ZDOTDIR", user_zdot.filter(|v| !v.is_empty()));
    out
}

/// A remote URL fit to show: any user name, password or token in it removed.
pub fn safe_remote(url: &str) -> String {
    // ^([a-z][a-z0-9+.-]*://)[^/@]*@ (case-insensitive)
    if let Some(scheme_end) = url.find("://") {
        let scheme = &url[..scheme_end];
        let scheme_ok = scheme.chars().next().is_some_and(|c| c.is_ascii_alphabetic()) && scheme.chars().all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c));
        let rest = &url[scheme_end + 3..];
        if scheme_ok {
            if let Some(at) = rest.find('@') {
                if !rest[..at].contains('/') {
                    return format!("{}://{}", scheme, &rest[at + 1..]);
                }
            }
        }
    }
    url.to_string()
}

/// A remote as git may write it: no trailing slash or .git.
fn same_remote(url: &str) -> String {
    let trimmed = url.trim().trim_end_matches('/');
    trimmed.strip_suffix(".git").unwrap_or(trimmed).to_string()
}

/// Six hours of wall-clock time, as TypeScript's Date.now() counts it: a monotonic clock stops while
/// the Mac sleeps, so a token approved before a night's sleep would still redeem.
const OVERRIDE_TTL_MS: u64 = 6 * 60 * 60 * 1000;

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

struct Override {
    branch: String,
    remotes: Vec<String>,
    at: u64,
}

/// The process's one set of approved force-pushes (ACH-429): the process family redeems from it (the
/// pre-push's question), and the core's take_action force_push issues into it, in the same process.
pub fn shared() -> std::sync::Arc<Overrides> {
    static SHARED: std::sync::LazyLock<std::sync::Arc<Overrides>> = std::sync::LazyLock::new(Default::default);
    SHARED.clone()
}

/// [`shared`], as a family's field.
pub struct SharedOverrides(std::sync::Arc<Overrides>);
impl Default for SharedOverrides {
    fn default() -> Self {
        SharedOverrides(shared())
    }
}
impl std::ops::Deref for SharedOverrides {
    type Target = Overrides;
    fn deref(&self) -> &Overrides {
        &self.0
    }
}

/// Force-pushes the user approved and not yet made, by token. Memory only: a file could be written by anyone.
#[derive(Default)]
pub struct Overrides {
    tokens: Mutex<HashMap<String, Override>>,
}

impl Overrides {
    /// One push the user approved (take_action force_push): a token for one branch (never main) on the
    /// project's remotes, used once within six hours.
    pub fn issue(&self, branch: &str, remotes: &[String]) -> Result<String, String> {
        let branch = branch.strip_prefix("refs/heads/").unwrap_or(branch);
        if branch.is_empty() || branch.starts_with("refs/") {
            return Err("A force-push token is for one branch.".into());
        }
        if branch == "main" || branch == "master" {
            return Err(format!("{branch} is never force-pushed."));
        }
        let mut bytes = [0u8; 12];
        getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
        let token: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        self.tokens.lock().unwrap().insert(token.clone(), Override { branch: branch.to_string(), remotes: remotes.iter().map(|r| same_remote(r)).collect(), at: now_ms() });
        Ok(token)
    }

    /// The pre-push asking whether a token is good for this push: every ref it would overwrite is the
    /// approved branch, never a tag, on one of its remotes. Yes uses the token up; a no leaves it.
    pub fn redeem(&self, token: Option<&str>, refs: &str, remote: Option<&str>) -> Result<(), String> {
        let Some(token) = token.filter(|t| t.len() == 24 && t.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))) else {
            return Err("not a token PodCode issued".into());
        };
        let mut tokens = self.tokens.lock().unwrap();
        let Some(entry) = tokens.get(token) else { return Err("not a token PodCode issued, or used already".into()) };
        if now_ms().saturating_sub(entry.at) > OVERRIDE_TTL_MS {
            tokens.remove(token);
            return Err("the approval is over six hours old".into());
        }
        let named: Vec<&str> = refs.split_whitespace().map(|r| r.split('(').next().unwrap_or(r)).collect();
        if named.iter().any(|r| r.starts_with("refs/tags/")) {
            return Err("tags are never force-pushed; the token is still good for its branch".into());
        }
        let wanted = format!("refs/heads/{}", entry.branch);
        if named.is_empty() || !named.iter().all(|r| *r == wanted) {
            return Err(format!("the token is for {} only; it is still good for that push", entry.branch));
        }
        if !remote.is_some_and(|r| entry.remotes.contains(&same_remote(r))) {
            let shown: Vec<String> = entry.remotes.iter().map(|r| safe_remote(r)).collect();
            return Err(format!("the token is for {} on {} only; it is still good for that push", entry.branch, shown.join(", ")));
        }
        tokens.remove(token);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    fn reference() -> serde_json::Value {
        serde_json::from_str(include_str!("pushguard/reference.json")).unwrap()
    }

    fn assert_digest(expected: &serde_json::Value, bytes: &[u8], name: &str) {
        assert_eq!(bytes.len() as u64, expected["bytes"].as_u64().unwrap(), "{name}: byte length");
        assert_eq!(format!("{:x}", Sha256::digest(bytes)), expected["sha256"].as_str().unwrap(), "{name}: exact bytes");
    }

    #[test]
    fn templates_match_the_frozen_reference_without_node() {
        let reference = reference();
        let templates = reference["templates"].as_object().unwrap();
        assert_eq!(templates.len(), 6);
        for (name, text) in [("hooks.txt", HOOKS), ("proxy.sh", PROXY), ("pre-push.sh", PRE_PUSH),
            ("git.sh", SHIM), ("env.sh", ENV_SH), ("zsh.sh", ZSH_FILE)] {
            assert!(!text.contains('\r'), "{name}: embedded shell files keep LF (ACH-N251)");
            assert_digest(&templates[name], text.as_bytes(), name);
        }
    }

    #[test]
    fn cksum_matches_posix_cksum() {
        // The vectors tests/cksum.test.ts pins, from /usr/bin/cksum.
        assert_eq!(cksum(b""), "4294967295 0");
        assert_eq!(cksum(b"a"), "1220704766 1");
        assert_eq!(cksum(b"abc"), "1219131554 3");
        assert_eq!(cksum(b"123456789"), "930766865 9");
        let binary: Vec<u8> = (0..70_000u32).map(|i| ((i * 7 + 3) % 256) as u8).collect();
        assert_eq!(cksum(&binary).split(' ').nth(1), Some("70000"));
        // ACH-527: preserve the exact additional POSIX vectors from tests/cksum.test.ts.
        assert_eq!(
            cksum(
                "PodCode push guard: a line of the pre-push hook.\n"
                    .repeat(160)
                    .as_bytes()
            ),
            "1885696400 7840"
        );
        assert_eq!(
            cksum(
                "pr\u{e9}-push \u{2014} \u{1f512} hook\n"
                    .repeat(300)
                    .as_bytes()
            ),
            "1686840354 7200"
        );
        let binary: Vec<u8> = (0..70_000u32).map(|i| ((i * 31 + 7) & 255) as u8).collect();
        assert_eq!(cksum(&binary), "927589609 70000");
    }

    #[cfg(unix)]
    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("podcode-pushguard-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[cfg(unix)]
    #[test]
    fn files_are_written_once_and_put_back_when_changed() {
        let dir = temp("put");
        let guard = Guard { dir: dir.clone(), url: "http://127.0.0.1:4320".into(), real_git: "/usr/bin/git".into(), merge_lock: true };
        std::fs::create_dir_all(dir.join("overrides")).unwrap();
        guard.install().unwrap();
        assert!(!dir.join("overrides").exists(), "tokens are never files");
        assert_eq!(guard.ensure().unwrap(), Vec::<String>::new(), "nothing changed");
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let ctime = |path: &Path| {
            let meta = std::fs::metadata(path).unwrap();
            (meta.ctime(), meta.ctime_nsec())
        };
        let before: Vec<_> = [dir.clone(), dir.join("bin"), dir.join("zsh")].iter()
            .flat_map(|d| std::fs::read_dir(d).unwrap())
            .map(|e| e.unwrap().path()).filter(|p| p.is_file())
            .map(|p| (ctime(&p), p)).collect();
        assert!(before.len() >= 8);
        for _ in 0..3 {
            assert!(guard.ensure().unwrap().is_empty());
        }
        for (stamp, path) in before {
            assert_eq!(ctime(&path), stamp, "unexpected write or chmod on {}", path.display());
        }
        let hook = dir.join("pre-push");
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(guard.ensure().unwrap(), ["pre-push"]);
        assert_eq!(std::fs::metadata(&hook).unwrap().mode() & 0o777, 0o755);
        let env = dir.join("env.sh");
        let good = std::fs::read(&env).unwrap();
        for bad in [vec![b'x'; good.len()], b"short".to_vec()] {
            std::fs::write(&env, bad).unwrap();
            assert_eq!(guard.ensure().unwrap(), ["env.sh"]);
            assert_eq!(std::fs::read(&env).unwrap(), good);
        }
        assert!(guard.ensure().unwrap().is_empty());
        // A changed pre-push, a chmod on the shim, and a deleted startup file are put back, and named.
        std::fs::write(dir.join("pre-push"), "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(dir.join("bin/git"), std::fs::Permissions::from_mode(0o644)).unwrap();
        std::fs::remove_file(dir.join("zsh/.zshrc")).unwrap();
        assert_eq!(guard.ensure().unwrap(), vec!["pre-push".to_string(), "bin/git".into(), "zsh/.zshrc".into()], "each named, as pushGuard.ts names them");
        assert!(dir.join("zsh/.zshrc").exists());
        assert_eq!(std::fs::metadata(dir.join("bin/git")).unwrap().permissions().mode() & 0o777, 0o755);
        let shim = std::fs::read_to_string(dir.join("bin/git")).unwrap();
        assert!(shim.starts_with(&format!("#!{}\n{MARK}: the git agents run.\nreal='/usr/bin/git'\n", shim_shell())));
        assert!(shim.contains(&cksum(std::fs::read(dir.join("pre-push")).unwrap().as_slice())), "the shim knows the pre-push's sum");
        assert!(!shim.contains("@@"), "every value filled in");
        assert_eq!(std::fs::read_to_string(dir.join("bin/podcode-merge-lock")).unwrap(), MERGE_LOCK);
        let _ = std::fs::remove_dir_all(dir);

        // Where TypeScript has no merge-lock script (a packaged app), none is written here either.
        let dir = temp("no-merge-lock");
        let guard = Guard { dir: dir.clone(), url: "http://127.0.0.1:4320".into(), real_git: "/usr/bin/git".into(), merge_lock: false };
        guard.install().unwrap();
        assert!(dir.join("bin/git").exists() && !dir.join("bin/podcode-merge-lock").exists());
        assert_eq!(guard.ensure().unwrap(), Vec::<String>::new());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn the_real_git_is_the_first_on_path_that_is_not_a_shim() {
        let dir = temp("real-git");
        let (own, other, real) = (dir.join("guard"), dir.join("other-podcode"), dir.join("real"));
        for d in [&own.join("bin"), &other, &real] {
            std::fs::create_dir_all(d).unwrap();
        }
        use std::os::unix::fs::PermissionsExt;
        let make = |p: &Path, body: &str| {
            std::fs::write(p, body).unwrap();
            std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        make(&own.join("bin/git"), &format!("#!/bin/sh\n{MARK}: the git agents run.\n"));
        make(&other.join("git"), &format!("#!/bin/sh\n{MARK}: the git agents run.\n"));
        make(&real.join("git"), "#!/bin/sh\nexec /usr/bin/git \"$@\"\n");
        let path = std::env::join_paths([own.join("bin"), other.clone(), real.clone()]).unwrap();
        assert_eq!(find_real_git(&own, Some(&path)), real.join("git").to_string_lossy());
        assert_eq!(find_real_git(&own, None), "/usr/bin/git");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_token_is_for_one_branch_on_its_remotes_and_is_used_once() {
        let overrides = Overrides::default();
        assert_eq!(overrides.issue("main", &[]), Err("main is never force-pushed.".into()));
        assert_eq!(overrides.issue("refs/tags/v1", &[]), Err("A force-push token is for one branch.".into()));
        let remotes = vec!["https://user:secret@example.com/acme/app.git/".to_string()];
        let token = overrides.issue("refs/heads/feature", &remotes).unwrap();
        assert_eq!(token.len(), 24);
        let remote = Some("https://user:secret@example.com/acme/app");
        assert_eq!(overrides.redeem(Some("nope"), "refs/heads/feature(overwrite)", remote), Err("not a token PodCode issued".into()));
        assert_eq!(overrides.redeem(Some(&"a".repeat(24)), "refs/heads/feature(overwrite)", remote), Err("not a token PodCode issued, or used already".into()));
        assert_eq!(overrides.redeem(Some(&token), "refs/tags/v1(delete)", remote), Err("tags are never force-pushed; the token is still good for its branch".into()));
        assert_eq!(overrides.redeem(Some(&token), " refs/heads/main(overwrite)", remote), Err("the token is for feature only; it is still good for that push".into()));
        assert_eq!(overrides.redeem(Some(&token), "refs/heads/feature(overwrite)", Some("https://elsewhere.example/x")), Err("the token is for feature on https://example.com/acme/app only; it is still good for that push".into()));
        assert_eq!(overrides.redeem(Some(&token), " refs/heads/feature(overwrite) refs/heads/feature(delete)", remote), Ok(()));
        assert_eq!(overrides.redeem(Some(&token), "refs/heads/feature(overwrite)", remote), Err("not a token PodCode issued, or used already".into()), "used once");

        // Six hours of wall-clock time after the approval, it is refused and gone.
        let old = overrides.issue("feature", &remotes).unwrap();
        overrides.tokens.lock().unwrap().get_mut(&old).unwrap().at -= OVERRIDE_TTL_MS + 1;
        assert_eq!(overrides.redeem(Some(&old), "refs/heads/feature(overwrite)", remote), Err("the approval is over six hours old".into()));
        assert_eq!(overrides.redeem(Some(&old), "refs/heads/feature(overwrite)", remote), Err("not a token PodCode issued, or used already".into()));
    }

    /// Every file under a folder: its path, bytes and mode.
    #[cfg(unix)]
    fn tree(root: &Path) -> Vec<(String, Vec<u8>, u32)> {
        use std::os::unix::fs::PermissionsExt;
        let mut out = Vec::new();
        let mut stack = vec![root.to_path_buf()];
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(&dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    stack.push(path);
                } else {
                    let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
                    out.push((path.strip_prefix(root).unwrap().to_string_lossy().into_owned(), std::fs::read(&path).unwrap(), mode));
                }
            }
        }
        out.sort();
        out
    }

    /// The frozen TS installation, with only its folder and shim interpreter normalized (ACH-513).
    #[cfg(unix)]
    #[test]
    fn installed_files_match_the_frozen_reference_byte_for_byte() {
        let reference = reference();
        let root = temp("golden");
        let dir = root.join("git-hooks");
        Guard { dir: dir.clone(), url: reference["url"].as_str().unwrap().into(),
            real_git: reference["realGit"].as_str().unwrap().into(), merge_lock: true }.install().unwrap();
        let actual = tree(&dir);
        let expected = reference["files"].as_array().unwrap();
        assert_eq!(actual.iter().map(|f| f.0.as_str()).collect::<Vec<_>>(),
            expected.iter().map(|f| f["path"].as_str().unwrap()).collect::<Vec<_>>(), "the same installed paths");
        for ((name, bytes, mode), expected) in actual.iter().zip(expected) {
            let mut text = String::from_utf8(bytes.clone()).unwrap().replace(dir.to_str().unwrap(), "@@DIR@@");
            if name == "bin/git" {
                let (interpreter, body) = text.split_once('\n').unwrap();
                assert!(matches!(interpreter, "#!/bin/sh" | "#!/bin/dash"), "only the supported shim shells are normalized");
                text = format!("#!@@SHELL@@\n{body}");
            }
            assert_digest(expected, text.as_bytes(), name);
            assert_eq!(*mode as u64, expected["mode"].as_u64().unwrap(), "{name}'s mode");
        }
        assert_eq!(actual.len(), 30, "23 hooks, the shim, env.sh, the merge lock and 4 zsh files");
        let _ = std::fs::remove_dir_all(root);
    }

    /// Execute only the installed hooks against a stand-in git; never push or contact a backend.
    #[cfg(unix)]
    #[test]
    fn installed_guard_allows_forward_updates_and_refuses_destructive_or_bypassed_pushes() {
        use std::io::Write;
        use std::process::{Command, Stdio};
        let root = temp("semantics");
        let dir = root.join("git-hooks");
        let bin = root.join("standin");
        std::fs::create_dir_all(&bin).unwrap();
        put(&bin.join("git"), "#!/bin/sh\ncase \"$1\" in\nconfig) exit 1;;\nrev-parse) printf '%s\\n' \"$GUARD_TEST_REPO\";;\ncat-file) exit 0;;\nmerge-base) [ \"$GUARD_TEST_FORWARD\" = yes ];;\n*) exit 1;;\nesac\n", 0o755).unwrap();
        Guard { dir: dir.clone(), url: "http://127.0.0.1:1".into(), real_git: "/bin/false".into(), merge_lock: false }.install().unwrap();
        let path = std::env::join_paths([bin, PathBuf::from("/usr/bin"), PathBuf::from("/bin")]).unwrap();
        let zero = "0".repeat(40);
        let local = "1".repeat(40);
        let remote = "2".repeat(40);
        for (name, local, remote, forward, allowed) in [
            ("new branch", local.as_str(), zero.as_str(), false, true),
            ("fast forward", local.as_str(), remote.as_str(), true, true),
            ("overwrite", local.as_str(), remote.as_str(), false, false),
            ("delete", zero.as_str(), remote.as_str(), true, false),
        ] {
            let mut child = Command::new("/bin/sh").arg(dir.join("pre-push")).args(["origin", "https://example.invalid/repo"])
                .env_clear().env("PATH", &path).env("HOME", &root).env("GUARD_TEST_REPO", root.join("repo"))
                .env("GUARD_TEST_FORWARD", if forward { "yes" } else { "no" }).env("PODCODE_PUSH_OVERRIDE", "")
                .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
            writeln!(child.stdin.take().unwrap(), "refs/heads/feature {local} refs/heads/feature {remote}").unwrap();
            let output = child.wait_with_output().unwrap();
            assert_eq!(output.status.success(), allowed, "{name}: {}", String::from_utf8_lossy(&output.stderr));
            if !allowed { assert!(String::from_utf8_lossy(&output.stderr).contains("PodCode refused this push")); }
        }
        for flag in ["--no-verify", "--no-v", "--mir"] {
            let output = Command::new("/bin/sh").arg(dir.join("bin/git")).args(["push", flag])
                .env_clear().env("PATH", &path).env("HOME", &root).output().unwrap();
            assert!(!output.status.success(), "{flag}");
            assert!(String::from_utf8_lossy(&output.stderr).contains("PodCode refused this git command"), "{flag}");
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn remotes_shown_without_credentials() {
        assert_eq!(safe_remote("https://user:tok@github.com/a/b.git"), "https://github.com/a/b.git");
        assert_eq!(safe_remote("git@github.com:a/b.git"), "git@github.com:a/b.git");
        assert_eq!(safe_remote("ssh://git@host/a/b"), "ssh://host/a/b");
        assert_eq!(safe_remote("https://host/a@b"), "https://host/a@b");
    }
}
