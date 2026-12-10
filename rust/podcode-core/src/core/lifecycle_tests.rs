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

#[test]
fn folders_resolve_as_path_resolve_does() {
    let home = Path::new("/Users/me");
    assert_eq!(normalize_dir("  ~  ", home), PathBuf::from("/Users/me"));
    assert_eq!(normalize_dir("~/a/./b/../c/", home), PathBuf::from("/Users/me/a/c"));
    assert_eq!(normalize_dir("/a/../../b", home), PathBuf::from("/b"));
    assert_eq!(normalize_dir("~other/x", home), std::env::current_dir().unwrap().join("~other/x"));
}
