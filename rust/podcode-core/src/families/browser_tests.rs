use serde_json::Value;

/// The tabs a paired machine sees, as TypeScript's remoteBrowserTabs filters them
/// (fixtures/browser/tabs.json, written by tests/remoteBrowserTabsGolden.test.ts).
#[test]
fn tabs_are_filtered_as_typescript_filters_them() {
    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/browser/tabs.json");
    let g: Value = serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap();
    assert_eq!(podcode_core::core_routes::routes::remote_browser_tabs(&g["tabs"], &g["agents"]), g["visible"]);
}
