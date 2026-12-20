//! ACH-602: the write guard on the platform's own paths. On Windows it compared `C:\...` paths under
//! POSIX rules, found nothing inside an agent's home, and let every protected write through. These
//! run on every platform with real folders, so on Windows they are Windows paths.
use podcode_core::turns::claude_policy::own_file_problem;
use serde_json::json;

/// `<data>/agents/<id>`, as PodCode lays an agent's home out, and a workspace beside the data folder.
fn layout() -> (tempfile::TempDir, String, String, String) {
    let root = tempfile::tempdir().unwrap();
    let data = root.path().canonicalize().unwrap().join("data");
    let home = data.join("agents").join("a1");
    let work = root.path().canonicalize().unwrap().join("work");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&work).unwrap();
    std::fs::create_dir_all(data.join("git-hooks")).unwrap();
    std::fs::write(home.join("soul.md"), "soul").unwrap();
    std::fs::write(data.join("user.md"), "user").unwrap();
    let text = |p: &std::path::Path| engine_host::nodepath::real(&p.to_string_lossy());
    (root, text(&data), text(&home), text(&work))
}

fn write(home: &str, cwd: &str, file: &str) -> Option<String> {
    own_file_problem(Some(home), cwd, "Write", &json!({ "file_path": file, "content": "x" }))
}

fn join(dir: &str, name: &str) -> String {
    std::path::Path::new(dir).join(name).to_string_lossy().into_owned()
}

#[test]
fn a_write_to_the_agents_own_reserved_files_is_refused() {
    let (_root, _data, home, work) = layout();
    for name in ["soul.md", "SOUL.MD", "memory.md", "memory.md.tmp", "history"] {
        let said = write(&home, &work, &join(&home, name)).unwrap_or_else(|| panic!("{name} was let through"));
        assert!(said.contains("your PodCode home"), "{name}: {said}");
    }
    // By a relative spelling from inside the home, and through `..` from the workspace.
    assert!(write(&home, &home, "soul.md").is_some(), "relative to the home");
    let around = join(&join(&join(&work, ".."), "data"), "agents");
    assert!(write(&home, &work, &join(&join(&around, "a1"), "soul.md")).is_some(), "through ..");
}

#[test]
fn a_write_to_the_shared_profile_or_the_push_check_is_refused() {
    let (_root, data, home, work) = layout();
    for name in ["user.md", "user.md.tmp", "user.proposals.json", "USER.MD"] {
        let said = write(&home, &work, &join(&data, name)).unwrap_or_else(|| panic!("{name} was let through"));
        assert!(said.contains("user profile"), "{name}: {said}");
    }
    let said = write(&home, &work, &join(&join(&data, "git-hooks"), "pre-push")).expect("the push check");
    assert!(said.contains("push check"), "{said}");
}

#[test]
fn other_files_are_the_agents_to_write() {
    let (_root, data, home, work) = layout();
    assert_eq!(write(&home, &work, &join(&work, "notes.md")), None, "the workspace");
    assert_eq!(write(&home, &work, "src/soul.md"), None, "a file of that name elsewhere");
    assert_eq!(write(&home, &work, &join(&home, "notes.md")), None, "an unreserved file in the home");
    assert_eq!(write(&home, &work, &join(&data, "other.md")), None, "another file in the data folder");
    assert_eq!(own_file_problem(Some(&home), &work, "Read", &json!({ "file_path": join(&home, "soul.md") })), None, "reading is not writing");
}

/// The same checks on Windows spellings that only Windows has: either separator, and any case.
#[cfg(windows)]
#[test]
fn windows_spellings_of_a_protected_file_are_refused_too() {
    let (_root, data, home, work) = layout();
    let soul = join(&home, "soul.md");
    assert!(write(&home, &work, &soul.replace('\\', "/")).is_some(), "forward slashes");
    assert!(write(&home, &work, &soul.to_uppercase()).is_some(), "upper case");
    assert!(write(&home, &work, &soul.to_lowercase()).is_some(), "lower case");
    assert!(write(&home, &work, &format!(r"\\?\{soul}")).is_some(), "the verbatim prefix");
    assert!(write(&home, &work, &join(&data, "user.md").to_lowercase()).is_some(), "the profile, lower case");
}
