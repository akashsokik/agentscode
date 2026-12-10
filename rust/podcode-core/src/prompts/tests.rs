//! The port against what TypeScript prepares (fixtures/prompt-prep/oracle.json, written by
//! tests/promptPrepOracle.test.ts).
use super::mentions::*;
use super::send::{clip, prepare_send, RawSend, SendInputs};
use super::skills::{inject_skill_prompt, is_ide_command, parse_command, skill_names_in_text};
use crate::core_routes::skills::discover;
use crate::dreams::attachments::Attachments;
use crate::dreams::Runtime;
use serde_json::{json, Value};
use std::{fs, path::Path, sync::Arc};

fn oracle() -> Value {
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/prompt-prep/oracle.json");
    serde_json::from_str(&fs::read_to_string(file).expect("the prompt-prep golden (tests/promptPrepOracle.test.ts writes it)")).unwrap()
}

fn agents(v: &Value) -> Vec<MentionAgent> { v.as_array().unwrap().iter().map(MentionAgent::from_record).collect() }
fn projects(v: &Value) -> Vec<MentionProject> { v.as_array().unwrap().iter().map(MentionProject::from_record).collect() }
fn issues(v: &Value) -> Vec<MentionIssue> { v.as_array().unwrap().iter().map(MentionIssue::from_record).collect() }
fn json_list<T>(items: &[T], f: impl Fn(&T) -> Value) -> Value { Value::Array(items.iter().map(f).collect()) }

#[test]
fn mentions_and_helpers_match_typescript() {
    let golden = oracle();
    let pure = &golden["pure"];
    let (agents, projects, issues) = (agents(&pure["agents"]), projects(&pure["projects"]), issues(&pure["issues"]));
    let members = vec!["ada".to_owned(), "web-agent".to_owned(), "mach_1a2b3c4d--ada".to_owned()];
    for case in pure["mentions"].as_array().unwrap() {
        let text = case["text"].as_str().unwrap();
        let channel = case["channel"] == true;
        let what = format!("{text:?} hints {} channel {channel}", case["hints"]);
        let parsed = parse_hints(&case["hints"]);
        assert_eq!(json_list(&parsed, MentionHint::to_json), case["parsed"], "parsed: {what}");
        let hints = align_hints(text, &parsed);
        assert_eq!(json_list(&hints, MentionHint::to_json), case["aligned"], "aligned: {what}");
        let refs = find_mentions(text, FindOptions { agents: &agents, projects: &projects, channel, hints: &hints });
        assert_eq!(json_list(&refs, MentionRef::to_json), case["refs"], "refs: {what}");
        let context = mention_context(&refs, ContextLookup { agents: &agents, projects: &projects, issues: &issues, role_name: Some(role_name), channel }, text);
        assert_eq!(context, case["context"].as_str().unwrap(), "context: {what}");
        let recipients = channel_recipients(text, &members, FindOptions { agents: &agents, projects: &projects, channel: false, hints: &hints });
        assert_eq!(json!(recipients), case["recipients"], "recipients: {what}");
    }
    for case in pure["joins"].as_array().unwrap() {
        assert_eq!(json!(join_path(case["base"].as_str().unwrap(), case["rel"].as_str().unwrap())), case["out"], "{case}");
    }
    for case in pure["skills"].as_array().unwrap() {
        assert_eq!(json!(skill_names_in_text(case["text"].as_str().unwrap())), case["names"], "{case}");
    }
    for case in pure["injects"].as_array().unwrap() {
        let skills: Vec<(String, String)> = case["skills"].as_array().unwrap().iter().map(|s| (s["name"].as_str().unwrap().into(), s["body"].as_str().unwrap().into())).collect();
        assert_eq!(inject_skill_prompt(case["text"].as_str().unwrap(), &skills), case["out"].as_str().unwrap());
    }
    for case in pure["commands"].as_array().unwrap() {
        let text = case["text"].as_str().unwrap();
        assert_eq!(parse_command(text).map(|(name, args)| json!({ "name": name, "args": args })).unwrap_or(Value::Null), case["parsed"], "{text:?}");
        assert_eq!(is_ide_command(text), case["ide"] == true, "{text:?}");
    }
    for case in pure["clips"].as_array().unwrap() {
        assert_eq!(clip(case["text"].as_str().unwrap(), 280), case["out"].as_str().unwrap());
    }
}

struct Fixed;
impl Runtime for Fixed {
    fn now(&self) -> i64 { 0 }
    fn uuid(&self) -> String { "00000000-0000-4000-8000-000000000000".into() }
}

fn base64(text: &str) -> Vec<u8> {
    let value = |c: u8| match c {
        b'A'..=b'Z' => c - b'A',
        b'a'..=b'z' => c - b'a' + 26,
        b'0'..=b'9' => c - b'0' + 52,
        b'+' => 62,
        _ => 63,
    };
    let digits: Vec<u8> = text.bytes().filter(|c| *c != b'=').map(value).collect();
    let mut out = Vec::new();
    for chunk in digits.chunks(4) {
        let n = chunk.iter().enumerate().fold(0u32, |n, (i, d)| n | (u32::from(*d) << (18 - 6 * i)));
        out.extend(n.to_be_bytes()[1..chunk.len()].iter());
    }
    out
}

#[test]
fn sends_are_prepared_as_typescript_prepares_them() {
    let golden = oracle();
    let sends = &golden["sends"];
    let dir = tempfile::tempdir().unwrap();
    let attachments = Attachments { root: dir.path().join("attachments"), runtime: Arc::new(Fixed) };
    for (agent, images) in sends["images"].as_object().unwrap() {
        let folder = attachments.root.join(agent);
        fs::create_dir_all(&folder).unwrap();
        for image in images.as_array().unwrap() {
            fs::write(folder.join(image["id"].as_str().unwrap()), base64(image["base64"].as_str().unwrap())).unwrap();
        }
    }
    for (name, files) in sends["skillDirs"].as_object().unwrap() {
        for (rel, body) in files.as_object().unwrap() {
            let file = dir.path().join("ws").join(name).join(rel);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, body.as_str().unwrap()).unwrap();
        }
    }
    let home = dir.path().join("home");
    fs::create_dir_all(&home).unwrap();
    let lookup = &sends["lookup"];
    let (agents, projects, issues) = (agents(&lookup["agents"]), projects(&lookup["projects"]), issues(&lookup["issues"]));
    let (paired_agents, paired_projects) = (self::agents(&sends["paired"]["agents"]), self::projects(&sends["paired"]["projects"]));
    for (i, case) in sends["cases"].as_array().unwrap().iter().enumerate() {
        let agent = case["agent"].as_str().unwrap();
        let engine = sends["engines"][agent].as_str().unwrap();
        let workspace = sends["workspaces"].get(agent).and_then(Value::as_str).map(|name| dir.path().join("ws").join(name));
        let home = &home;
        let catalog = move || workspace.as_ref().map(|cwd| discover(engine, cwd, home));
        let catalog = &catalog;
        let inputs = SendInputs { agent_id: agent, engine, agents: &agents, projects: &projects, issues: &issues, paired: Some((&paired_agents, &paired_projects)), attachments: &attachments, skills: catalog };
        let raw = RawSend { text: Some(case["text"].clone()), images: Some(case["images"].clone()), hints: Some(case["hints"].clone()), origin: case["origin"].as_str().unwrap().into() };
        let got = match prepare_send(&inputs, &raw) {
            Err(e) => json!({ "error": { "status": e.status, "message": e.message } }),
            Ok(p) => {
                let files: Vec<Value> = p.images.iter().map(|r| json!({ "path": r.path.strip_prefix(&attachments.root).unwrap().to_string_lossy().replace('\\', "/"), "mediaType": r.attachment.media_type })).collect();
                let images = if p.images.is_empty() { Value::Null } else { json!(p.images.iter().map(|r| &r.attachment).collect::<Vec<_>>()) };
                let mentions = if p.mentions.is_empty() { Value::Null } else { Value::Array(p.mentions_json()) };
                json!({ "ok": { "prompt": p.prompt, "task": p.task, "files": files, "text": p.text, "images": images, "mentions": mentions } })
            }
        };
        assert_eq!(got, case["result"], "case {i}: {}", case["text"]);
    }
}
