//! server/storageAppProtection.ts in Rust (ACH-385): which cleanup candidates hold the running
//! PodCode app or its build. The running build's folder, the checkout hosting it, the project whose
//! node_modules hold it and a recorded or release-layout source are protected whole. When the build's
//! source is unknown, a workspace that holds (or may hold: an incomplete scan) a packaged .app is.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const RUNNING: &str = "The running PodCode app and its build folder are protected.";
const UNKNOWN: &str = "The running build location is unknown and this workspace contains or may contain a packaged app.";

/// Directories containApp never enters: an Electron itself ships a .app under node_modules on macOS.
const DEPENDENCY_DIRS: [&str; 4] = ["node_modules", ".pnpm-store", "bower_components", ".venv"];

fn enclosing_checkout(dir: &Path, boundary: Option<&Path>) -> Option<PathBuf> {
    let mut current = dir.to_path_buf();
    loop {
        if current.join(".git").exists() {
            return Some(current);
        }
        if boundary.is_some_and(|b| b == current) {
            return None;
        }
        match current.parent() {
            Some(parent) if parent != current => current = parent.to_path_buf(),
            _ => return None,
        }
    }
}

/// A restart build can be a source export without a .git marker: `<root>/release/<folder>`.
fn build_root(folder: &Path) -> Option<PathBuf> {
    let release = folder.parent()?;
    (release.file_name()? == "release").then(|| release.parent().map(Path::to_path_buf)).flatten()
}

fn physical_path(file: &Path) -> Option<PathBuf> {
    std::fs::canonicalize(file).ok()
}

/// The folder holding the first node_modules on the path, if any (ACH-71).
fn dependency_owner(file: &Path) -> Option<PathBuf> {
    let text = file.to_string_lossy();
    let at = text.find("/node_modules/")?;
    (at > 0).then(|| PathBuf::from(&text[..at]))
}

/// `^(.+?\.app)/Contents/` case-insensitively: the outer bundle of a (possibly nested) Helper.app.
fn outer_bundle(executable: &Path) -> Option<PathBuf> {
    let text = executable.to_string_lossy();
    let lower = text.to_ascii_lowercase();
    let mut from = 0;
    while let Some(i) = lower[from..].find(".app/contents/") {
        let end = from + i + 4;
        if end > 4 {
            return Some(PathBuf::from(&text[..end]));
        }
        from = end;
    }
    None
}

fn contains_app(dir: &Path) -> std::io::Result<bool> {
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name == ".git" || DEPENDENCY_DIRS.contains(&name.as_ref()) {
            continue;
        }
        if name.to_ascii_lowercase().ends_with(".app") || contains_app(&entry.path())? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn overlaps(a: &Path, b: &Path) -> bool {
    let (a, b) = (a.to_string_lossy(), b.to_string_lossy());
    let under = |x: &str, y: &str| x.starts_with(&format!("{y}/"));
    a == b || under(&a, &b) || under(&b, &a)
}

/// The macOS restart script records local build provenance on the installed copy only.
#[cfg(target_os = "macos")]
fn recorded_source(bundle: &Path) -> Option<PathBuf> {
    use std::process::{Command, Stdio};
    let mut child = Command::new("/usr/bin/xattr").args(["-p", "com.podcode.build-root"]).arg(bundle).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) => return None,
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(std::time::Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                return None;
            }
        }
    }
    let mut out = String::new();
    std::io::Read::read_to_string(&mut child.stdout.take()?, &mut out).ok()?;
    let recorded = out.strip_suffix('\n').unwrap_or(&out);
    let recorded = Path::new(recorded);
    (recorded.is_absolute() && std::fs::metadata(recorded).is_ok_and(|m| m.is_dir())).then(|| std::fs::canonicalize(recorded).ok()).flatten()
}

#[cfg(not(target_os = "macos"))]
fn recorded_source(_bundle: &Path) -> Option<PathBuf> {
    None
}

/// One pass's protection: the running app resolved once, each checkout scanned at most once.
pub struct Protection {
    folder: Option<PathBuf>,
    hosting_root: Option<PathBuf>,
    source: Option<PathBuf>,
    project: Option<PathBuf>,
    packaged: Mutex<HashMap<PathBuf, bool>>,
}

impl Protection {
    /// storageAppProtection(desktopExecutable): `desktop_executable` is the desktop app's runtime when
    /// there is one; without it, this process's own executable stands for the running app.
    pub fn new(desktop_executable: Option<&Path>) -> Protection {
        let given = desktop_executable.map(Path::to_path_buf).or_else(|| std::env::current_exe().ok());
        let executable = given.as_deref().and_then(physical_path);
        let bundle = executable.as_deref().and_then(outer_bundle);
        let folder = match &bundle {
            Some(bundle) => bundle.parent().map(Path::to_path_buf),
            None => desktop_executable.and(executable.as_deref()).and_then(Path::parent).map(Path::to_path_buf),
        };
        let hosting_root = folder.as_deref().and_then(|f| enclosing_checkout(f, None));
        let project = executable.as_deref().and_then(dependency_owner);
        let mut source = folder.as_deref().and_then(build_root);
        if let Some(bundle) = &bundle {
            if cfg!(target_os = "macos") {
                if let Some(recorded) = recorded_source(bundle) {
                    source = Some(recorded);
                }
            }
        }
        Protection { folder, hosting_root, source, project, packaged: Mutex::new(HashMap::new()) }
    }

    /// Why this candidate (under the agent root `root`) must stay, if it must.
    pub fn check(&self, candidate: &Path, root: &Path) -> Option<&'static str> {
        let near = |p: &Option<PathBuf>| p.as_deref().is_some_and(|p| overlaps(p, candidate));
        if near(&self.folder) || near(&self.hosting_root) || near(&self.source) || near(&self.project) {
            return Some(RUNNING);
        }
        if self.source.is_some() {
            return None;
        }
        let checkout = enclosing_checkout(candidate, Some(root)).unwrap_or_else(|| root.to_path_buf());
        let mut packaged = self.packaged.lock().unwrap();
        // An incomplete scan cannot rule out a packaged app.
        let holds = *packaged.entry(checkout.clone()).or_insert_with(|| contains_app(&checkout).unwrap_or(true));
        holds.then_some(UNKNOWN)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Unix only (ACH-601): a development Electron laid out as macOS's Electron.app.
    #[cfg(unix)]
    #[test]
    fn development_electron_protects_only_its_project() {
        let tmp = tempfile::tempdir().unwrap();
        let workspace = std::fs::canonicalize(tmp.path()).unwrap();
        let project = workspace.join("podcode-src");
        let deps = project.join("node_modules");
        let built = project.join("out");
        let other = workspace.join("other-app/node_modules");
        let helper = deps.join("electron/dist/Electron.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper");
        for dir in [helper.parent().unwrap(), &built, &other] {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::fs::write(project.join("package.json"), "{}").unwrap();
        std::fs::write(&helper, "fixture").unwrap();
        let protect = Protection::new(Some(&helper));
        for inside in [&project, &built, &deps, &workspace] {
            assert!(protect.check(inside, &workspace).unwrap().contains("running PodCode app"));
        }
        assert_eq!(protect.check(&other, &workspace), None);
    }

    #[test]
    fn the_outer_bundle_of_a_nested_helper() {
        assert_eq!(outer_bundle(Path::new("/A/PodCode.app/Contents/Frameworks/PodCode Helper.app/Contents/MacOS/PodCode Helper")), Some(PathBuf::from("/A/PodCode.app")));
        assert_eq!(outer_bundle(Path::new("/A/X.APP/Contents/MacOS/x")), Some(PathBuf::from("/A/X.APP")));
        assert_eq!(outer_bundle(Path::new("/usr/bin/node")), None);
        assert_eq!(outer_bundle(Path::new("/.app/Contents/x")), Some(PathBuf::from("/.app")), "as the regex: the slash is the one character .+? needs");
    }

    #[test]
    fn dependency_owner_and_release_layout() {
        assert_eq!(dependency_owner(Path::new("/p/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron")), Some(PathBuf::from("/p")));
        assert_eq!(dependency_owner(Path::new("/usr/bin/node")), None);
        assert_eq!(build_root(Path::new("/src/release/mac-arm64")), Some(PathBuf::from("/src")));
        assert_eq!(build_root(Path::new("/src/dist/mac")), None);
        assert!(overlaps(Path::new("/a/b"), Path::new("/a")) && overlaps(Path::new("/a"), Path::new("/a/b")) && !overlaps(Path::new("/a/bc"), Path::new("/a/b")));
    }
    /// Replays testdata/storage_protection/cases.json (ACH-385 M1): storageAppProtection's answers for each
    /// runtime and candidate over a dev checkout with a .git and source exports without one. Electron's
    /// runtime protects the whole checkout either way; the core's own binary does only with the .git,
    /// and without a restart build to find leaves C/node_modules a candidate (null), as Ivy's probe.
    #[cfg(unix)]
    #[test]
    fn replays_typescripts_app_protection() {
        let cases: serde_json::Value = serde_json::from_str(include_str!("../../testdata/storage_protection/cases.json")).expect("storage_protection/cases.json");
        let text = |v: &serde_json::Value| v.as_str().unwrap_or_default().to_string();
        let mut answered = 0;
        for scenario in cases["scenarios"].as_array().unwrap() {
            let scratch = tempfile::tempdir().unwrap();
            let base = scratch.path().canonicalize().unwrap();
            let at = |rel: &str| if rel.is_empty() { base.clone() } else { base.join(rel) };
            for entry in scenario["layout"].as_array().unwrap() {
                if let Some(dir) = entry["dir"].as_str() {
                    std::fs::create_dir_all(at(dir)).unwrap();
                }
                if let Some(file) = entry["file"].as_str() {
                    std::fs::create_dir_all(at(file).parent().unwrap()).unwrap();
                    std::fs::write(at(file), "payload").unwrap();
                }
                if let Some(link) = entry["link"].as_str() {
                    std::fs::create_dir_all(at(link).parent().unwrap()).unwrap();
                    std::os::unix::fs::symlink(text(&entry["to"]), at(link)).unwrap();
                }
            }
            for (name, runtime) in cases["runtimes"].as_object().unwrap() {
                let protection = Protection::new(Some(&at(runtime.as_str().unwrap())));
                let expected = scenario["answers"][name].as_array().unwrap();
                for (pair, want) in cases["candidates"].as_array().unwrap().iter().zip(expected) {
                    let (candidate, root) = (text(&pair[0]), text(&pair[1]));
                    let got = protection.check(&at(&candidate), &at(&root));
                    assert_eq!(got, want.as_str(), "{}: runtime {name}, candidate {candidate:?}", text(&scenario["name"]));
                    answered += 1;
                }
            }
        }
        assert_eq!(answered, 216);
    }
}
