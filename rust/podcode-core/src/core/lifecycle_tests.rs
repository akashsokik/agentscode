use super::*;
use podcode_core::refs::writer::RefFiles;
use std::fs;

/// deriveCode against what TypeScript gives (fixtures/core-lifecycle/derive-code.json, written by
/// tests/deriveCodeGolden.test.ts).
#[test]
fn derive_code_matches_typescript() {
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/core-lifecycle/derive-code.json");
    let cases: Value = serde_json::from_str(&fs::read_to_string(file).unwrap()).unwrap();
    for case in cases.as_array().unwrap() {
        let dir = tempfile::tempdir().unwrap();
        for (rel, body) in case["files"].as_object().unwrap() {
            let full = dir.path().join(rel);
            fs::create_dir_all(full.parent().unwrap()).unwrap();
            fs::write(full, body.as_str().unwrap()).unwrap();
        }
        let taken: HashSet<String> = case["taken"].as_array().unwrap().iter().map(|c| c.as_str().unwrap().into()).collect();
        let files = RefFiles::new(dir.path());
        let got = derive_code(case["name"].as_str().unwrap(), case["path"].as_str().unwrap(), &taken, Some(&files)).unwrap_or_else(|e| format!("error: {e}"));
        assert_eq!(got, case["code"].as_str().unwrap(), "{case}");
    }
}

/// What Node's path.resolve gives for a `/`-rooted path: itself, or on Windows the same folders on the
/// current drive (path.win32.resolve('/Users/me') is `D:\Users\me` when the current folder is on D:).
fn resolved(posix: &str) -> PathBuf {
    if cfg!(windows) {
        let mut out: PathBuf = std::env::current_dir().unwrap().components().take_while(|c| matches!(c, std::path::Component::Prefix(_))).collect();
        out.push(std::path::Component::RootDir.as_os_str());
        out.extend(posix.split('/').filter(|part| !part.is_empty()));
        out
    } else {
        PathBuf::from(posix)
    }
}

#[test]
fn folders_resolve_as_path_resolve_does() {
    let home = Path::new("/Users/me");
    assert_eq!(normalize_dir("  ~  ", home), resolved("/Users/me"));
    assert_eq!(normalize_dir("~/a/./b/../c/", home), resolved("/Users/me/a/c"));
    assert_eq!(normalize_dir("/a/../../b", home), resolved("/b"));
    assert_eq!(normalize_dir("~other/x", home), std::env::current_dir().unwrap().join("~other/x"));
}

/// assignProjectCodes at boot (ACH-380): a valid code is kept by the first project that has it; ALL,
/// an invalid code, a second use of a taken one and none at all are derived anew, never colliding.
#[test]
fn boot_gives_each_project_a_code_of_its_own_and_keeps_a_valid_one() {
    let dir = tempfile::tempdir().unwrap();
    let project = |id: &str, name: &str, code: Option<&str>| {
        let mut p = json!({ "id": id, "name": name, "path": format!("/nowhere/{name}"), "createdAt": 1 });
        if let Some(code) = code { p["code"] = json!(code); }
        p
    };
    let state = json!({ "agents": [], "projects": [
        project("p1", "web", Some("WEB")), project("p2", "web two", Some("WEB")), project("p3", "all", Some("ALL")),
        project("p4", "bad", Some("not a code")), project("p5", "api", None),
    ] });
    fs::write(dir.path().join("state.json"), state.to_string()).unwrap();
    let mut store = crate::state::store::Store::open(dir.path()).unwrap();
    assert!(assign_project_codes(&mut store, &RefFiles::new(dir.path().join("projects"))));
    let codes: Vec<String> = store.projects().map(|p| p["code"].as_str().unwrap().to_owned()).collect();
    assert_eq!(codes[0], "WEB", "the first holder keeps it");
    assert!(codes.iter().all(|c| podcode_core::refs::is_code(c) && c != "ALL"), "{codes:?}");
    assert_eq!(codes.iter().collect::<HashSet<_>>().len(), codes.len(), "each its own: {codes:?}");
    assert!(!assign_project_codes(&mut store, &RefFiles::new(dir.path().join("projects"))), "a second pass changes nothing");
}
