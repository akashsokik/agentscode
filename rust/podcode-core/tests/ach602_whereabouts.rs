//! ACH-602: where an agent works, on Windows paths. The recorded TypeScript answers are POSIX
//! (turns/b_tests.rs, tests/r14_ui_parity.rs); these are the same calls under Windows' rules.
#![cfg(windows)]
use podcode_core::turns::whereabouts::{command_paths, locate, tool_paths, Place};
use serde_json::json;

#[test]
fn a_command_names_windows_folders() {
    assert_eq!(command_paths(r"cd C:\w\proj && npm test", r"C:\home", None), vec![r"C:\w\proj"]);
    assert_eq!(command_paths("cd sub && ls", r"C:\w\proj", None), vec![r"C:\w\proj\sub"]);
    assert_eq!(command_paths(r"git -C ..\other status", r"C:\w\proj", None), vec![r"C:\w\other"]);
    assert_eq!(command_paths("cd ~/code && ls", r"C:\home", Some(r"C:\Users\me")), vec![r"C:\Users\me\code"]);
    assert_eq!(command_paths("cd /w/proj", r"D:\x", None), vec![r"D:\w\proj"], "rooted without a drive: the folder's drive");
}

#[test]
fn a_tool_call_names_windows_paths_and_finds_its_place() {
    let read = json!({ "file_path": r"src\a.ts" });
    assert_eq!(tool_paths("Read", read.as_object().unwrap(), r"C:\w\proj", None), vec![r"C:\w\proj\src\a.ts"]);
    let place = |root: &str, id: &str| Place { root: root.into(), project_id: id.into(), branch: None, agent_id: None };
    let places = [place(r"C:\w\proj", "p"), place(r"C:\w\proj\worktrees\a1", "p-a1"), place(r"C:\w\proj-other", "o")];
    let at = |target: &str| locate(target, &places).map(|p| p.project_id.clone());
    assert_eq!(at(r"C:\w\proj\src\a.ts"), Some("p".into()));
    assert_eq!(at(r"c:\W\PROJ\src\a.ts"), Some("p".into()), "names compare ignoring case");
    assert_eq!(at("C:/w/proj/worktrees/a1/x"), Some("p-a1".into()), "the deepest place, either separator");
    assert_eq!(at(r"C:\w\proj-other\x"), Some("o".into()), "a sibling with the same prefix is its own");
    assert_eq!(at(r"D:\w\proj\src\a.ts"), None, "another drive");
}
