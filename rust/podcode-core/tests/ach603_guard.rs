//! ACH-603: Windows opens `memory.md` for `memory.md.`, `memory.md ` and `memory.md::$DATA`. The write
//! guard matched the name as written, so a reserved file that did not exist yet could be created
//! through one of those spellings (Node's guard had the same gap). Real folders, Windows only.
#![cfg(windows)]
use podcode_core::turns::claude_policy::own_file_problem;
use serde_json::json;

const SPELLINGS: [&str; 6] = [".", " ", "...", ". .", "::$DATA", ":other"];

/// `<data>/agents/a1` with soul.md, `<data>/user.md`, `<data>/git-hooks`, and a workspace.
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

#[test]
fn a_reserved_file_that_does_not_exist_yet_is_refused_under_every_spelling() {
    let (_root, _data, home, work) = layout();
    for name in ["memory.md", "memory.md.tmp", "history", "MEMORY.MD"] {
        for tail in SPELLINGS {
            let file = format!(r"{home}\{name}{tail}");
            let said = write(&home, &work, &file).unwrap_or_else(|| panic!("{file:?} was let through"));
            assert!(said.contains("your PodCode home"), "{file:?}: {said}");
        }
    }
    assert!(write(&home, &home, "memory.md.").is_some(), "relative to the home");
    assert!(write(&home, &work, &format!("{}/memory.md::$DATA", home.replace('\\', "/"))).is_some(), "forward slashes");
}

#[test]
fn a_reserved_file_that_exists_is_refused_under_every_spelling() {
    let (_root, _data, home, work) = layout();
    for tail in SPELLINGS {
        let file = format!(r"{home}\soul.md{tail}");
        assert!(write(&home, &work, &file).is_some(), "{file:?} was let through");
    }
}

#[test]
fn the_profile_and_the_push_check_are_refused_under_every_spelling() {
    let (_root, data, home, work) = layout();
    for name in ["user.md", "user.proposals.json", "user.md.tmp"] {
        for tail in SPELLINGS {
            let file = format!(r"{data}\{name}{tail}");
            let said = write(&home, &work, &file).unwrap_or_else(|| panic!("{file:?} was let through"));
            assert!(said.contains("user profile"), "{file:?}: {said}");
        }
    }
    for tail in SPELLINGS {
        let file = format!(r"{data}\git-hooks\pre-push{tail}");
        assert!(write(&home, &work, &file).is_some_and(|said| said.contains("push check")), "{file:?}");
    }
    // The folder's own name spelled that way, with a new file under it.
    assert!(write(&home, &work, &format!(r"{data}\git-hooks.\new-hook")).is_some(), "git-hooks. is git-hooks");
}

#[test]
fn other_names_are_still_the_agents_to_write() {
    let (_root, data, home, work) = layout();
    assert_eq!(write(&home, &work, &format!(r"{home}\notes.md.")), None, "an unreserved file, whatever its spelling");
    assert_eq!(write(&home, &work, &format!(r"{work}\memory.md.")), None, "that name in the workspace");
    assert_eq!(write(&home, &work, &format!(r"{data}\other.md::$DATA")), None);
}
