//! ACH-540: original projectRefs.test.ts inputs/assertions at d4296028, now on Rust.
//! These are literal expectations, not output regenerated from the implementation.
use podcode_core::refs::prompt::{index, ref_index, INDEX_LIMIT};
use podcode_core::refs::writer::{derive_code, render_ref, DecisionInput, NoteInput, RefsWriter};
use podcode_core::refs::{parse_lossy, Entry, Reader};
use serde_json::json;
use std::{collections::HashSet, fs, path::Path};

fn decision(title: &str) -> DecisionInput {
    DecisionInput {
        title: Some(json!(title)),
        decision: Some(json!(format!("{title}, in full."))),
        why: Some(json!("The user said so.")),
        decided_by: Some(json!("You")),
        added_by: "Cy".into(),
        ..Default::default()
    }
}
fn note(title: &str) -> NoteInput {
    NoteInput {
        title: Some(json!(title)),
        body: Some(json!(format!("{title}, in full."))),
        author: Some(json!("Cy")),
        added_by: "Cy".into(),
        ..Default::default()
    }
}
fn get(root: &Path, id: &str) -> Entry {
    Reader::load(root, &[]).unwrap().get(id).unwrap().clone()
}
fn ids(entries: &[Entry]) -> Vec<&str> {
    entries.iter().map(|e| e.id.as_str()).collect()
}

#[tokio::test]
async fn ids_increase_per_project_and_kind_without_reuse() {
    let dir = tempfile::tempdir().unwrap();
    let refs = RefsWriter::new(dir.path());
    for (code, title, want) in [("ACM", "One", "ACM-D1"), ("ACM", "Two", "ACM-D2")] {
        assert_eq!(
            refs.add_decision(code, &decision(title)).await.unwrap().id,
            want
        );
    }
    assert_eq!(
        refs.add_note("ACM", &note("First note")).await.unwrap().id,
        "ACM-N1"
    );
    assert_eq!(
        refs.add_decision("BKE", &decision("Other project"))
            .await
            .unwrap()
            .id,
        "BKE-D1"
    );
    assert_eq!(
        refs.add_decision("ALL", &decision("Everywhere"))
            .await
            .unwrap()
            .id,
        "ALL-D1"
    );
    let file = dir.path().join("ACM/decisions.md");
    let text = fs::read_to_string(&file).unwrap();
    fs::write(&file, text.split("## ACM-D2").next().unwrap()).unwrap();
    assert_eq!(ids(&refs.files().entries("ACM", 'D')), ["ACM-D1"]);
    assert_eq!(
        refs.add_decision("ACM", &decision("Three"))
            .await
            .unwrap()
            .id,
        "ACM-D3"
    );
    fs::remove_file(dir.path().join("ACM/.ids.json")).unwrap();
    let mut text = fs::read_to_string(&file).unwrap();
    text.push_str("\n## ACM-D9\n- decided by: You\n");
    fs::write(&file, text).unwrap();
    assert_eq!(
        refs.add_decision("ACM", &decision("Four"))
            .await
            .unwrap()
            .id,
        "ACM-D10"
    );
    assert_eq!(get(dir.path(), "acm-d10").title, "Four");
}

#[tokio::test]
async fn concurrent_adds_from_two_store_handles_keep_consecutive_ids() {
    let dir = tempfile::tempdir().unwrap();
    let a = RefsWriter::new(dir.path());
    let b = RefsWriter::new(dir.path());
    // The TS Promise callbacks do synchronous writes on one event loop. Match that schedule:
    // join_all polls these futures on one thread; each add writes synchronously after its lock.
    let entries = futures_util::future::join_all((0..40).map(|i| {
        let writer = if i % 2 == 1 { &a } else { &b };
        async move {
            writer
                .add_decision("ACM", &decision(&format!("Decision {i}")))
                .await
                .unwrap()
        }
    }))
    .await;
    assert_eq!(
        entries.iter().map(|e| &e.id).collect::<HashSet<_>>().len(),
        40
    );
    let mut nums: Vec<u32> = entries
        .iter()
        .map(|e| e.id.strip_prefix("ACM-D").unwrap().parse().unwrap())
        .collect();
    nums.sort();
    assert_eq!(nums, (1..=40).collect::<Vec<_>>());
    assert_eq!(a.files().entries("ACM", 'D').len(), 40);
}

#[tokio::test]
async fn replacing_decisions_preserves_other_bytes_and_refused_ids() {
    let dir = tempfile::tempdir().unwrap();
    let refs = RefsWriter::new(dir.path());
    refs.add_decision("ACM", &decision("Release 0.2.4"))
        .await
        .unwrap();
    refs.add_decision("ACM", &decision("Keep shadows off"))
        .await
        .unwrap();
    let file = dir.path().join("ACM/decisions.md");
    let before = fs::read_to_string(&file).unwrap();
    let next = refs
        .add_decision(
            "ACM",
            &DecisionInput {
                replaces: Some(json!("acm-d1")),
                ..decision("0.2.5 is a tag only")
            },
        )
        .await
        .unwrap();
    assert_eq!(next.id, "ACM-D3");
    assert_eq!(next.status, "active");
    let old = get(dir.path(), "ACM-D1");
    assert_eq!(old.status, "replaced by ACM-D3");
    assert_eq!(old.replaced_by.as_deref(), Some("ACM-D3"));
    assert!(fs::read_to_string(&file)
        .unwrap()
        .replacen("- status: replaced by ACM-D3", "- status: active", 1)
        .starts_with(&before));
    assert_eq!(
        refs.add_decision(
            "ACM",
            &DecisionInput {
                replaces: Some(json!("ACM-D1")),
                ..decision("Again")
            }
        )
        .await
        .unwrap_err()
        .status,
        409
    );
    refs.add_note("ACM", &note("A note")).await.unwrap();
    for (id, status) in [("ACM-N1", 400), ("BKE-D1", 400), ("ACM-D99", 404)] {
        assert_eq!(
            refs.add_decision(
                "ACM",
                &DecisionInput {
                    replaces: Some(json!(id)),
                    ..decision("X")
                }
            )
            .await
            .unwrap_err()
            .status,
            status
        );
    }
    assert_eq!(
        refs.add_decision("ACM", &decision("Next"))
            .await
            .unwrap()
            .id,
        "ACM-D4"
    );
    let text = fs::read_to_string(&file).unwrap();
    let re = regex::Regex::new(r"(## ACM-D2 [^\n]*\n(?:- [^\n]*\n)*?)- status: active\n").unwrap();
    fs::write(&file, re.replace(&text, "${1}").as_bytes()).unwrap();
    refs.add_decision(
        "ACM",
        &DecisionInput {
            replaces: Some(json!("ACM-D2")),
            ..decision("Shadows, again")
        },
    )
    .await
    .unwrap();
    assert_eq!(get(dir.path(), "ACM-D2").status, "replaced by ACM-D5");
}

#[tokio::test]
async fn hand_edited_files_parse_and_keep_writer_recovery() {
    let text = [
        "# Decisions (ACM)",
        "Some notes the user wrote at the top.",
        "",
        "## ACM-D1   Transcript is one conversation  ",
        "",
        "- Decided By:  You",
        "- date: 2026-11-09",
        "- why: Cards broke the flow.",
        "- status: active",
        "- links: web/Transcript.tsx,  #agents-comms-features",
        "",
        "No bordered cards.",
        "- status: this line is body, not a field",
        "\\## escaped heading in the body",
        "",
        "## ACM-D2",
        "- decided by: missing title, skipped",
        "## not an id at all",
        "skipped text",
        "## BKE-D3  Wrong project, skipped",
        "## ACM-N4  Wrong kind, skipped",
        "## ACM-D1  Duplicate id, skipped",
        "## ACM-D0  Zero, skipped",
        "## ACM-D5  No fields at all",
        "Just a body.",
        "## ACM-D6  Replaced by hand",
        "- status: Replaced by acm-d5",
        "### a subheading stays in the body? no: it is not a block heading",
        "# A new top-level heading ends the block",
        "stray text",
    ]
    .join("\n");
    let entries = parse_lossy(&text, "ACM", 'D');
    assert_eq!(ids(&entries), ["ACM-D1", "ACM-D5", "ACM-D6"]);
    let first = &entries[0];
    let bare = &entries[1];
    let replaced = &entries[2];
    assert_eq!(first.title, "Transcript is one conversation");
    assert_eq!(first.by, "You");
    assert_eq!(first.why, "Cards broke the flow.");
    assert_eq!(
        first.links,
        ["web/Transcript.tsx", "#agents-comms-features"]
    );
    assert_eq!(first.body,"No bordered cards.\n- status: this line is body, not a field\n## escaped heading in the body");
    assert_eq!(bare.status, "active");
    assert_eq!(bare.body, "Just a body.");
    assert_eq!(replaced.replaced_by.as_deref(), Some("ACM-D5"));
    assert!(replaced.body.starts_with("### a subheading"));
    assert!(parse_lossy("\0\u{1}## ACM-D\n##\n#", "ACM", 'D').is_empty());
    assert_eq!(
        parse_lossy(
            "## ACM-N1  Windows\r\n- author: Ada\r\n\r\nBody\r\n",
            "ACM",
            'N'
        )[0]
        .body,
        "Body"
    );
    let entry = Entry {
        id: "ACM-N2".into(),
        code: "ACM".into(),
        kind: 'N',
        num: 2,
        title: "Round trip".into(),
        by: "Cy".into(),
        date: "2026-11-10".into(),
        why: "".into(),
        status: "".into(),
        replaced_by: None,
        added_by: None,
        links: vec!["a".into(), "b".into()],
        body: "# looks like a heading\n\\ starts with a backslash\nplain".into(),
    };
    assert_eq!(
        serde_json::to_value(parse_lossy(&render_ref(&entry), "ACM", 'N')).unwrap(),
        json!([entry])
    );
    let dir = tempfile::tempdir().unwrap();
    let refs = RefsWriter::new(dir.path());
    fs::create_dir_all(dir.path().join("ACM")).unwrap();
    fs::write(dir.path().join("ACM/decisions.md"), text).unwrap();
    assert_eq!(
        Reader::load(dir.path(), &[])
            .unwrap()
            .tool_search("cards", None)
            .unwrap()["results"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        refs.add_decision("ACM", &decision("After the mess"))
            .await
            .unwrap()
            .id,
        "ACM-D7"
    );
}

#[tokio::test]
async fn adds_validate_caps_and_secrets_without_spending_ids() {
    let dir = tempfile::tempdir().unwrap();
    let refs = RefsWriter::new(dir.path());
    for input in [decision(""), decision(&"x".repeat(121))] {
        assert_eq!(
            refs.add_decision("ACM", &input).await.unwrap_err().status,
            400
        );
    }
    for input in [
        NoteInput {
            body: Some(json!("x".repeat(4001))),
            ..note("Big")
        },
        NoteInput {
            links: Some(json!((0..11).map(|i| format!("l{i}")).collect::<Vec<_>>())),
            ..note("Links")
        },
        NoteInput {
            body: Some(json!("Use sk-ant-abcdefghijklmnopqrstuvwxyz012345")),
            ..note("Key")
        },
    ] {
        assert_eq!(refs.add_note("ACM", &input).await.unwrap_err().status, 400);
    }
    assert_eq!(
        refs.add_note("../x", &note("Escape"))
            .await
            .unwrap_err()
            .status,
        400
    );
    assert_eq!(
        refs.add_note(
            "ACM",
            &NoteInput {
                date: Some(json!("yesterday")),
                ..note("Date")
            }
        )
        .await
        .unwrap_err()
        .status,
        400
    );
    assert_eq!(
        refs.add_note("ACM", &note("Fine")).await.unwrap().id,
        "ACM-N1"
    );
}

#[tokio::test]
async fn index_orders_active_notes_replaced_and_keeps_omission_count() {
    let dir = tempfile::tempdir().unwrap();
    let refs = RefsWriter::new(dir.path());
    refs.add_decision("ACM", &decision("Old")).await.unwrap();
    refs.add_note("ACM", &note("A note")).await.unwrap();
    refs.add_decision(
        "ACM",
        &DecisionInput {
            replaces: Some(json!("ACM-D1")),
            ..decision("New")
        },
    )
    .await
    .unwrap();
    refs.add_decision("ACM", &decision("Another"))
        .await
        .unwrap();
    assert_eq!(
        index(refs.files(), "ACM"),
        [
            "- ACM-D3 Another (active; decided by You, added by Cy)",
            "- ACM-D2 New (active; decided by You, added by Cy)",
            "- ACM-N1 A note (note; added by Cy)",
            "- ACM-D1 Old (replaced by ACM-D2; decided by You, added by Cy)"
        ]
        .join("\n")
    );
    assert_eq!(index(refs.files(), "BKE"), "");
    let many: Vec<_> = (1..=200)
        .map(|n| Entry {
            id: format!("ACM-D{n}"),
            code: "ACM".into(),
            kind: 'D',
            num: n,
            title: format!("A fairly long decision title number {n} that takes room"),
            by: "You".into(),
            date: "2026-11-10".into(),
            why: "".into(),
            status: "active".into(),
            replaced_by: None,
            added_by: None,
            links: vec![],
            body: "".into(),
        })
        .collect();
    let text = ref_index(&many, INDEX_LIMIT);
    assert!(text.encode_utf16().count() <= INDEX_LIMIT);
    assert!(text.starts_with("- ACM-D200 "));
    let re = regex::Regex::new(r"\((\d+) more left out; find them with ref_search\)$").unwrap();
    let capture = re.captures(&text).unwrap();
    assert_eq!(
        capture[1].parse::<usize>().unwrap(),
        200 - (text.lines().count() - 1)
    );
}

#[tokio::test]
async fn seed_is_idempotent_even_after_its_record_is_lost() {
    let dir = tempfile::tempdir().unwrap();
    let refs = RefsWriter::new(dir.path());
    let mut seed = json!({"entries":[
        {"key":"d1","project":"ACM","type":"decision","title":"Release 0.2.4 tag","decision":"Tag pushed, never published.","decided_by":"You","date":"2026-11-09"},
        {"key":"d2","project":"ACM","type":"decision","title":"0.2.5 is a tag only","decision":"No published release for now.","decided_by":"You","date":"2026-11-10","replaces":"d1"},
        {"key":"n1","project":"ACM","type":"note","title":"Notarize hangs","body":"notarytool submit --wait has no timeout.","author":"Fen","date":"2026-11-10"},
        {"key":"a1","project":"ALL","type":"decision","title":"Cost caps","decision":"Only stop work the SuperAgent starts.","decided_by":"You","date":"2026-11-09"},
        {"key":"bad","project":"../nope","type":"note","title":"Bad project"},
        {"key":"constructor","project":"ALL","type":"note","title":"A key named like a prototype property","body":"Still seeded.","author":"Cy","date":"2026-11-10"}
    ]});
    let file = dir.path().join("seed.json");
    fs::write(&file, seed.to_string()).unwrap();
    let (added, skipped) = refs.seed().await;
    assert_eq!(
        ids(&added),
        ["ACM-D1", "ACM-D2", "ACM-N1", "ALL-D1", "ALL-N1"]
    );
    assert_eq!(skipped, ["bad"]);
    let old = get(dir.path(), "ACM-D1");
    assert_eq!(old.status, "replaced by ACM-D2");
    assert_eq!(old.date, "2026-11-09");
    let n = get(dir.path(), "ACM-N1");
    assert_eq!(n.by, "Fen");
    assert_eq!(n.added_by.as_deref(), Some("seed file"));
    assert!(index(refs.files(), "ACM")
        .contains("- ACM-D2 0.2.5 is a tag only (active; decided by You, added by seed file)"));
    assert!(refs.seed().await.0.is_empty());
    fs::remove_file(dir.path().join(".seeded.json")).unwrap();
    assert!(refs.seed().await.0.is_empty());
    assert_eq!(refs.files().entries("ACM", 'D').len(), 2);
    assert_eq!(refs.files().entries("ACM", 'N').len(), 1);
    seed["entries"].as_array_mut().unwrap().push(json!({"key":"d3","project":"ACM","type":"decision","title":"No shadows","decision":"No shadows anywhere.","decided_by":"You","date":"2026-11-09"}));
    fs::write(&file, seed.to_string()).unwrap();
    assert_eq!(ids(&refs.seed().await.0), ["ACM-D3"]);
    assert!(refs.seed().await.0.is_empty());
}

#[tokio::test]
async fn project_codes_respect_preferences_uniqueness_and_recorded_paths() {
    let dir = tempfile::tempdir().unwrap();
    let refs = RefsWriter::new(dir.path());
    assert_eq!(
        derive_code("backend", "/w/backend", &HashSet::new(), Some(refs.files())).unwrap(),
        "BAC"
    );
    assert_eq!(
        derive_code(
            "test-rig",
            "/w/test-rig",
            &HashSet::new(),
            Some(refs.files())
        )
        .unwrap(),
        "TRI"
    );
    fs::write(dir.path().join("codes.json"),json!({"acme-web":"ACM","Backend":"bke","test-rig":"RIG","docs-site":"DOC","bad":"../x","constructor":7}).to_string()).unwrap();
    assert_eq!(
        derive_code(
            "constructor",
            "/w/constructor",
            &HashSet::new(),
            Some(refs.files())
        )
        .unwrap(),
        "CON"
    );
    assert_eq!(
        derive_code("bad", "/w/bad", &HashSet::new(), Some(refs.files())).unwrap(),
        "BAD"
    );
    let mut taken = HashSet::new();
    for (name, path, want) in [
        ("acme-web", "/w/acme-web", "ACM"),
        ("Rig", "/x/test-rig", "RIG"),
        ("backend", "/w/backend", "BKE"),
        ("docs-site", "/w/docs-site", "DOC"),
        ("My Web App", "/w/My Web App", "MWA"),
        ("allegro", "/w/allegro", "ALE"),
        ("All Lovely Lists", "/w/All Lovely Lists", "ALO"),
        ("mwa", "/w/mwa2", "MWA2"),
        ("123", "/w/123", "PRJ"),
    ] {
        let code = derive_code(name, path, &taken, Some(refs.files())).unwrap();
        taken.insert(code.clone());
        assert_eq!(code, want);
    }
    let valid = regex::Regex::new(r"^[A-Z][A-Z0-9]{1,5}$").unwrap();
    for code in &taken {
        assert!(valid.is_match(code));
    }
    refs.record_project("WEB", "web", "/w/web").await.unwrap();
    assert_ne!(
        derive_code("web", "/elsewhere/web", &HashSet::new(), Some(refs.files())).unwrap(),
        "WEB"
    );
    assert_eq!(
        derive_code("renamed", "/w/web", &HashSet::new(), Some(refs.files())).unwrap(),
        "WEB"
    );
}
