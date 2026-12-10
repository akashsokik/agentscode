//! The skills a message invokes with /name (shared/composer.ts skillNamesInText and
//! injectSkillPrompt, manager.ts withSkills) and the IDE's own commands (shared/commands.ts).
use crate::core_routes::skills::{command_body, Command};
use crate::js::{is_space, trim};

fn name_start(c: char) -> bool { c.is_ascii_alphanumeric() }
fn name_char(c: char) -> bool { c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-') }

/// Skill names invoked in `text` as `/name`, at the start or after whitespace, followed by
/// whitespace or the end, in order, once each (skillNamesInText).
pub fn skill_names_in_text(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut names: Vec<String> = Vec::new();
    for i in 0..chars.len() {
        if chars[i] != '/' || (i > 0 && !is_space(chars[i - 1])) {
            continue;
        }
        if !chars.get(i + 1).is_some_and(|&c| name_start(c)) {
            continue;
        }
        let end = (i + 1..chars.len()).find(|&j| !name_char(chars[j])).unwrap_or(chars.len());
        if end < chars.len() && !is_space(chars[end]) {
            continue;
        }
        let name: String = chars[i + 1..end].iter().collect();
        if !names.contains(&name) {
            names.push(name);
        }
    }
    names
}

/// The prompt with each invoked skill's instructions in front of it (injectSkillPrompt).
pub fn inject_skill_prompt(text: &str, skills: &[(String, String)]) -> String {
    let blocks: Vec<String> = skills
        .iter()
        .filter(|(_, body)| !trim(body).is_empty())
        .map(|(name, body)| format!("## /{name}\n\n{}", trim(body)))
        .collect();
    if blocks.is_empty() {
        return text.to_owned();
    }
    ["The user invoked skill(s) with /name. Follow every instruction in each skill body.", "", &blocks.join("\n\n"), "", "---", "", text].join("\n")
}

/// "/name args" as (name, args); plain text and paths such as "/Users/me/app" are None (parseCommand).
pub fn parse_command(text: &str) -> Option<(String, String)> {
    let t = trim(text);
    let rest = t.strip_prefix('/')?;
    let end = rest.find(|c: char| !name_char(c)).unwrap_or(rest.len());
    if end == 0 {
        return None;
    }
    let after = &rest[end..];
    if !after.is_empty() && !after.starts_with(is_space) {
        return None;
    }
    Some((rest[..end].to_owned(), trim(after).to_owned()))
}

/// Commands the IDE runs itself because they change state it tracks (isIdeCommand).
pub fn is_ide_command(text: &str) -> bool {
    parse_command(text).is_some_and(|(name, _)| ["new", "clear", "reset"].contains(&name.to_ascii_lowercase().as_str()))
}

/// withSkills: for an engine that does not run skills itself (all but Claude Code), a message
/// naming one with /name carries its instructions. `catalog` is commandsFor(engine, the agent's
/// workspace, home); None when the workspace cannot be found, which leaves the text as it is.
pub fn with_skills(engine: &str, text: &str, catalog: &dyn Fn() -> Option<Vec<Command>>) -> String {
    if engine == "claude" || !text.contains('/') {
        return text.to_owned();
    }
    let names = skill_names_in_text(text);
    if names.is_empty() {
        return text.to_owned();
    }
    let Some(catalog) = catalog() else { return text.to_owned() };
    let skills: Vec<(String, String)> = names
        .into_iter()
        .filter_map(|name| catalog.iter().find(|c| c.name == name).map(|skill| (name, command_body(skill))))
        .collect();
    inject_skill_prompt(text, &skills)
}
