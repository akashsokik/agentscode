//! Replays testdata/instructions/cases.json: runner.ts's sections and instructions over fixed inputs,
//! the memory and profile caps, and the seen-sections step as TypeScript's own AgentManager took it
//! (preparePrompt and instructions, with .prompt.json before and after). Byte for byte.

use super::*;
use serde_json::json;

fn cases() -> Value {
    serde_json::from_str(include_str!("../../testdata/instructions/cases.json")).expect("instructions/cases.json")
}

fn entries(value: &Value) -> Vec<Entry> {
    serde_json::from_value(value.clone()).unwrap_or_default()
}

fn projects(value: &Value) -> Vec<ProjectRef> {
    value.as_array().map(|a| a.iter().map(project).collect()).unwrap_or_default()
}

fn project(value: &Value) -> ProjectRef {
    ProjectRef { name: value["name"].as_str().unwrap().into(), path: value["path"].as_str().unwrap().into() }
}

fn agent(value: &Value) -> AgentView {
    AgentView {
        name: value["name"].as_str().unwrap().into(),
        role: value["role"].as_str().unwrap().into(),
        instructions: value["instructions"].as_str().unwrap_or_default().into(),
        home: value["home"].as_str().unwrap().into(),
        project_ids: value["projectIds"].as_array().map(|ids| ids.iter().map(|i| i.as_str().unwrap_or_default().to_string()).collect()),
        worktree: value["worktree"].as_object().map(|w| Worktree {
            cwd: w["cwd"].as_str().unwrap().into(),
            branch: w["branch"].as_str().unwrap().into(),
            base: w["base"].as_str().unwrap().into(),
        }),
    }
}

/// A PromptContext as TypeScript's: every field optional, absent ones empty.
fn context(value: &Value) -> PromptContext {
    let text = |k: &str| value[k].as_str().unwrap_or_default().to_string();
    let count = |k: &str| value[k].as_u64().unwrap_or(0) as usize;
    PromptContext {
        projects: projects(&value["projects"]),
        also_projects: projects(&value["alsoProjects"]),
        read_only_others: value["readOnlyOthers"].as_bool().unwrap_or(false),
        memory: entries(&value["memory"]),
        memory_omitted: count("memoryOmitted"),
        profile: entries(&value["profile"]),
        profile_omitted: count("profileOmitted"),
        refs: text("refs"),
        autonomy: text("autonomy"),
        leads: text("leads"),
    }
}

fn sections_json(sections: &[String; 7]) -> Value {
    Value::Object(CONTEXT_SECTIONS.iter().zip(sections).map(|(n, s)| ((*n).to_string(), json!(s))).collect())
}

#[test]
fn the_sections_and_guidance_are_typescripts() {
    let cases = cases();
    assert_eq!(json!(CONTEXT_SECTIONS), cases["sections"]);
    assert_eq!(json!(REFS_GUIDANCE), cases["refsGuidance"]);
}

#[test]
fn instructions_replay_typescripts() {
    for case in cases()["pure"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let (agent, context) = (agent(&case["agent"]), context(&case["context"]));
        let project = case["project"].as_object().map(|_| project(&case["project"]));
        assert_eq!(sections_json(&context_sections(&agent, project.as_ref(), &context)), case["sections"], "{name}: contextSections");
        assert_eq!(json!(agent_context(&agent, project.as_ref(), &context)), case["agentContext"], "{name}: agentContext");
        assert_eq!(json!(system_instructions(&agent, project.as_ref(), &context)), case["systemInstructions"], "{name}: systemInstructions");
    }
}

#[test]
fn memory_and_profile_sections_replay_typescripts() {
    for case in cases()["memorySections"].as_array().unwrap() {
        let (list, omitted) = (entries(&case["entries"]), case["omitted"].as_u64().unwrap() as usize);
        assert_eq!(json!(memory_section(&list, omitted)), case["memory"], "{case}");
        assert_eq!(json!(profile_section(&list, omitted)), case["profile"], "{case}");
    }
}

#[test]
fn refreshed_and_full_context_replay_typescripts() {
    let cases = cases();
    for case in cases["refreshed"].as_array().unwrap() {
        let changed: Vec<(&str, &str)> = case["changed"].as_object().unwrap().iter().map(|(k, v)| (k.as_str(), v.as_str().unwrap())).collect();
        assert_eq!(json!(refreshed_context(&changed, "Go on.")), case["text"], "{}", case["changed"]);
    }
    assert_eq!(json!(full_context(cases["full"]["block"].as_str().unwrap(), "Hello.")), cases["full"]["text"]);
}

#[test]
fn the_caps_are_typescripts() {
    let cases = cases();
    let caps = &cases["caps"];
    let all = entries(&caps["entries"]);
    let (kept, omitted) = capped_memory(caps["name"].as_str().unwrap(), &all);
    assert_eq!((serde_json::to_value(&kept).unwrap(), json!(omitted)), (caps["memory"]["entries"].clone(), caps["memory"]["omitted"].clone()));
    let (kept, omitted) = capped_profile(&all);
    assert_eq!((serde_json::to_value(&kept).unwrap(), json!(omitted)), (caps["profile"]["entries"].clone(), caps["profile"]["omitted"].clone()));
}

#[test]
fn the_seen_step_replays_typescripts_agent_manager() {
    for step in cases()["steps"].as_array().unwrap() {
        let name = step["name"].as_str().unwrap();
        let (agent, context, project) = (agent(&step["agent"]), context(&step["context"]), project(&step["project"]));
        let seen = step["seenBefore"].as_object().unwrap();
        let (prompt, wrote) = match step["call"].as_str().unwrap() {
            "instructions" => {
                let (prompt, keys) = new_session(&agent, Some(&project), &context);
                (prompt, Some(keys))
            }
            _ => prepare_sections(&agent, Some(&project), &context, seen, step["text"].as_str().unwrap()),
        };
        assert_eq!(json!(prompt), step["prompt"], "{name}: the prompt");
        let after = wrote.map(Value::Object).unwrap_or_else(|| Value::Object(seen.clone()));
        assert_eq!(after, step["seenAfter"], "{name}: .prompt.json after");
    }
}

#[test]
fn every_role_has_its_instructions() {
    for role in ["dev", "lead", "reviewer", "tester", "planner", "scout", "custom", "super"] {
        assert!(role_instructions(role).starts_with("Your team role is "), "{role}");
    }
    assert_eq!(role_instructions("no-such-role"), role_instructions("*"));
    assert!(comms_instructions().starts_with("PodCode gives you ") && !comms_instructions().ends_with('\n'));
    assert_eq!(no_project_folder("/h/a1///"), "/h/a1/workspace");
}
