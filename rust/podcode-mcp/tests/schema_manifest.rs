use serde_json::Value;

#[test]
fn generated_manifest_has_all_registry_tools_and_schema_contracts() {
    let manifest: Value = serde_json::from_str(include_str!("../tools.json")).unwrap();
    let tools = manifest["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 71, "TS tool union is currently 71");
    let names = tools
        .iter()
        .map(|v| v["name"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(
        names.iter().collect::<std::collections::HashSet<_>>().len(),
        names.len()
    );
    for tool in tools {
        assert!(
            tool["inputSchema"]["type"] == "object",
            "{} schema root",
            tool["name"]
        );
        assert!(
            tool["description"].is_string(),
            "{} description",
            tool["name"]
        );
        assert!(
            tool["execution"]["taskSupport"] == "forbidden",
            "{} execution metadata",
            tool["name"]
        );
    }
    for tool in tools {
        let variants = &tool["variants"];
        assert!(
            variants["ordinary"].is_boolean()
                && variants["eyes"].is_boolean()
                && variants["executive"].is_boolean()
                && variants["executiveEyes"].is_boolean()
        );
    }
    let ordinary = tools
        .iter()
        .filter(|t| t["variants"]["ordinary"] == true)
        .count();
    let eyes = tools
        .iter()
        .filter(|t| t["variants"]["eyes"] == true)
        .count();
    let executive = tools
        .iter()
        .filter(|t| t["variants"]["executive"] == true)
        .count();
    assert_eq!((ordinary, eyes, executive), (44, 52, 67));
    let browser_click = tools.iter().find(|t| t["name"] == "browser_click").unwrap();
    assert_eq!(browser_click["variants"]["ordinary"], true);
    assert_eq!(browser_click["variants"]["executive"], false);
    assert_eq!(browser_click["variants"]["executiveEyes"], false);
    let issues = tools.iter().find(|t| t["name"] == "list_issues").unwrap();
    assert_eq!(
        issues["inputSchema"]["$schema"],
        "http://json-schema.org/draft-07/schema#"
    );
    assert_eq!(issues["annotations"]["readOnlyHint"], true);
    assert_eq!(
        issues["inputSchema"]["properties"]["status"]["items"]["enum"]
            .as_array()
            .unwrap()
            .len(),
        10
    );
}
