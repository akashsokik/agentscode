use super::*;

#[test]
fn counts_and_citations_match_typescript() {
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/ref-mentions/oracle.json");
    let g: Value = serde_json::from_str(&std::fs::read_to_string(file).expect("tests/refMentionsGolden.test.ts writes it")).unwrap();
    let dir = tempfile::tempdir().unwrap();
    for (name, body) in g["inputs"]["transcripts"].as_object().unwrap() {
        std::fs::write(dir.path().join(name), body.as_str().unwrap()).unwrap();
    }
    let messages = g["inputs"]["messages"].as_array().unwrap().clone();
    let channels = g["inputs"]["posts"].as_array().unwrap();
    let posts: Vec<(String, Option<String>, &[Value])> = channels.iter().map(|c| (c["id"].as_str().unwrap().to_owned(), c["name"].as_str().map(String::from), c["posts"].as_array().unwrap().as_slice())).collect();
    let agent_names = g["inputs"]["agents"].as_array().unwrap().iter().map(|a| (a["id"].as_str().unwrap().to_owned(), a["name"].as_str().unwrap().to_owned())).collect();
    let src = Sources { messages: &messages, posts, agent_names, transcripts: dir.path() };
    assert_eq!(Value::Object(counts(&src)), g["counts"]);
    for (id, want) in g["citations"].as_object().unwrap() {
        let (rows, count) = citations(&src, id, 50);
        assert_eq!(json!({ "citations": rows, "count": count }), *want, "{id}");
    }
    let (rows, count) = citations(&src, "ACH-D1", 2);
    assert_eq!(json!({ "citations": rows, "count": count }), g["limited"]);
}

#[test]
fn ids_are_found_where_typescript_finds_them() {
    assert_eq!(find_ref_ids("ACH-D1, xACH-D2 ACH-D3x ACH-D4-y ACH-D5. ACH-D6.md `ACH-D7` http://a/ACH-D8 ABCDEFG-D9 ACH-D0 ACH-N12"), ["ACH-D1", "ACH-D5", "ACH-N12"]);
    assert_eq!(find_ref_ids("😀 ACH-D1 ```\nACH-D2\n``` ACH-D3"), ["ACH-D1", "ACH-D3"]);
}
