//! ACH-560: literal digest, evidence and clipping boundary inputs from dreaming.test.ts.
use podcode_core::dreams::{
    digest::{build_digest, DIGEST_LIMIT},
    words::mentions,
};
use serde_json::{json, Value};
#[test]
fn digest_clipping_counts_utf16_without_leaving_half_a_pair() {
    let pair = char::from_u32(0x1f600).unwrap();
    for (text, want) in [
        (
            format!("{}{pair}tail", "a".repeat(798)),
            format!("{}...", "a".repeat(798)),
        ),
        (
            format!("{}{pair}tail", "b".repeat(797)),
            format!("{}{pair}...", "b".repeat(797)),
        ),
        ("c".repeat(801), format!("{}...", "c".repeat(799))),
        (
            format!("{}{pair}", "d".repeat(798)),
            format!("{}{pair}", "d".repeat(798)),
        ),
        (
            format!("  Short\n\t{pair} summary  "),
            format!("Short {pair} summary"),
        ),
    ] {
        let result = build_digest(
            &[json!({"id":"e1","ts":0,"kind":"done","text":text})],
            &Value::Null,
            DIGEST_LIMIT,
        );
        assert_eq!(result["items"][0]["text"], want);
    }
    let prefix = "x".repeat(298);
    let result = build_digest(
        &[
            json!({"id":"e1","ts":0,"kind":"agent","text":format!("{prefix}{pair}tail")}),
            json!({"id":"e2","ts":1,"kind":"system","text":"Stopped."}),
        ],
        &Value::Null,
        DIGEST_LIMIT,
    );
    assert_eq!(result["items"][0]["context"], format!("{prefix}..."));
}
#[test]
fn evidence_must_share_distinctive_words() {
    for (evidence, claim, want) in [
        ("I prefer small commits.", "Keep each commit small.", true),
        (
            "Tests are named <name>.spec.js.",
            "Name test files with .spec.js",
            true,
        ),
        (
            "Add a test for slugify in src/slug.js.",
            "Add the API token header to every outgoing request.",
            false,
        ),
        (
            "Create src/parser.js exporting parseKeyValue(line).",
            "Never put new code in src/legacy; it is frozen.",
            false,
        ),
        (
            "Please run the tests again.",
            "Run npm publish after every merge to main.",
            false,
        ),
        (
            "Fix the bug in the login form.",
            "The user wants every bug report filed in Linear.",
            false,
        ),
        (
            "Rename the file to kebab-case.",
            "Store the deploy password in the file .env.production.",
            false,
        ),
        (
            "Thanks, now update the README.",
            "Update the changelog and bump the version on every change.",
            false,
        ),
        ("Make the build faster.", "Prefer tabs over spaces.", false),
        (
            "Deploy from the release branch.",
            "Deploy previews go to Vercel with the staging token.",
            false,
        ),
        (
            "Deploy from the release branch.",
            "Deploy only from the release branch, never main.",
            true,
        ),
        ("No, use tabs for indentation.", "Indent with tabs.", true),
        (
            "Use pnpm.",
            "Install dependencies with pnpm, not npm or yarn.",
            true,
        ),
        (
            "Edit src/config/app.yaml.",
            "Generated files live in src/gen/.",
            false,
        ),
    ] {
        assert_eq!(mentions(&[evidence], claim), want, "{evidence} / {claim}");
    }
}

// Golden calls captured from the fourteen original dreaming.test.ts cases at 64693bce.
// Each row holds the original test's first line, call arguments and whole TS result.
#[test]
fn recorded_digest_prompt_approval_soul_and_metrics_match_typescript() {
    use podcode_core::dreams::{
        apply::{judge_corrections, soul_change, soul_problem},
        digest::is_approval,
        dream::{prompt, Prompt},
        homes::Entry,
        records::{session_counts, stats},
    };
    let rows = include_str!("../../../tests/fixtures/r14-reference/ACH-560-dreams.jsonl");
    let mut groups = std::collections::BTreeMap::new();
    for (i, line) in rows.lines().enumerate() {
        let row: Value = serde_json::from_str(line).unwrap();
        let group = row["group"].as_u64().unwrap();
        *groups.entry(group).or_insert(0usize) += 1;
        let args = &row["args"];
        let as_text = |n: usize| args[n].as_str().unwrap();
        let array = |n: usize| args[n].as_array().unwrap();
        let op = row["op"].as_str().unwrap();
        let out = match op {
            "buildDigest" => build_digest(
                array(0),
                &args[1],
                args[2].as_u64().map_or(DIGEST_LIMIT, |n| n as usize),
            ),
            "trustedEvidence" => json!(podcode_core::dreams::digest::trusted(&args[0])),
            "removedTooMuch" => {
                let count = |n: usize| args[n].as_u64().unwrap() as usize;
                json!(podcode_core::dreams::apply::removed_too_much(
                    count(0),
                    count(1),
                    count(2)
                ))
            }
            "applyDream" => apply_recording(args),
            "isApproval" => json!(is_approval(as_text(0))),
            "soulChange" => json!(soul_change(as_text(0), as_text(1))),
            "soulProblem" => json!(soul_problem(as_text(0), as_text(1), &args[2], &args[3])),
            "sessionCounts" => json!(session_counts(array(0))),
            "dreamStats" => stats(array(0), array(1), array(2)),
            "judgeCorrections" => judge_corrections(
                &args[0],
                &args[1],
                &serde_json::from_value::<Vec<Entry>>(args[2].clone()).unwrap(),
            ),
            "dreamPrompt" => {
                let input = &args[0];
                json!(prompt(&Prompt {
                    agent: &serde_json::from_value(input["agent"].clone()).unwrap(),
                    soul: input["soul"].as_str().unwrap(),
                    soul_cut: false,
                    memory: &serde_json::from_value::<Vec<Entry>>(input["memory"].clone()).unwrap(),
                    digest: &input["digest"],
                    rejected_soul: None,
                    consolidate: false,
                    profile: None
                }))
            }
            _ => panic!("Unknown fixture operation {op}"),
        };
        assert_eq!(out, row["out"], "{} {op} (original line {group})", i + 1);
    }
    assert_eq!(rows.lines().count(), 71);
    assert_eq!(
        groups.keys().copied().collect::<Vec<_>>(),
        [80, 123, 153, 186, 216, 241, 267, 305, 369, 415, 445, 465, 489, 539]
    );
}

// The recording fixed Date.now and restarted the UUID sequence for each call.
fn apply_recording(args: &Value) -> Value {
    use podcode_core::dreams::{apply::apply_dream, homes::AgentHomes, Agent, Runtime};
    use std::{
        fs,
        sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        },
    };
    #[derive(Default)]
    struct Clock(AtomicUsize);
    impl Runtime for Clock {
        fn now(&self) -> i64 {
            1_796_489_000_000
        }
        fn uuid(&self) -> String {
            format!(
                "{:08x}-0000-4000-8000-000000000000",
                self.0.fetch_add(1, Ordering::Relaxed) + 1
            )
        }
    }

    let tmp = tempfile::tempdir().unwrap();
    let homes = AgentHomes::new(tmp.path().join("agents"), Arc::new(Clock::default()));
    let agent: Agent = serde_json::from_value(args[0].clone()).unwrap();
    let dir = homes.ensure(&agent).unwrap();
    let id = args[3].as_str().unwrap();
    let before = args[4].as_str().unwrap();
    if !before.is_empty() {
        fs::write(dir.join("memory.md"), before).unwrap();
    }
    let result = apply_dream(&homes, &agent, &args[1], &args[2], id).unwrap();
    let history = fs::read_to_string(dir.join("history").join(format!("memory-{id}.md"))).unwrap();
    let after = homes.memory_text(&agent).unwrap();
    json!({"result":result,"history":history,"after":after})
}
