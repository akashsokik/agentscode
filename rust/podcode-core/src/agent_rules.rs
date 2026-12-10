//! What a new or changed agent must be (ACH-345): pure ports of shared/avatar.ts (the looks),
//! shared/agentProjects.ts normalizeProjectIds, shared/engines.ts engineProblem and serviceTiers,
//! shared/roles.ts ROLES, and manager.ts validEffort. tests/agentRulesGolden.test.ts records what
//! TypeScript gives; `agent_rules_tests.rs` replays it.
use serde_json::{json, Value};

pub const AVATAR_SHAPES: [&str; 13] = ["disc", "pentagon", "pick", "tile", "dome", "bean", "arch", "almond", "slice", "bucket", "kite", "cloud", "block"];
pub const AVATAR_COLORS: [&str; 18] = ["teal", "orange", "indigo", "violet", "rose", "amber", "green", "sky", "coral", "slate", "olive", "plum", "red", "yellow", "mint", "cyan", "magenta", "pink"];
pub const AVATAR_EYES: [&str; 3] = ["round", "tall", "wide"];

/// The shapes lookFromId draws from: all but the Cloud and the SuperAgent's Block.
fn agent_shapes() -> impl Iterator<Item = &'static str> { AVATAR_SHAPES.into_iter().filter(|s| *s != "cloud" && *s != "block") }
/// The shapes a new agent can get: all but the Block.
fn choosable_shapes() -> impl Iterator<Item = &'static str> { AVATAR_SHAPES.into_iter().filter(|s| *s != "block") }

fn head(shape: &str) -> &'static str {
    match shape {
        "disc" => "round",
        "bean" => "wide",
        "block" | "bucket" => "square",
        "arch" => "tall",
        "almond" => "capsule",
        "dome" => "dome",
        "pick" => "antenna",
        "cloud" => "ears",
        "tile" => "visor",
        "kite" => "horned",
        "pentagon" => "peak",
        "slice" => "lean",
        _ => "",
    }
}

fn legacy_shape(name: &str) -> Option<&'static str> {
    Some(match name {
        "circle" => "disc",
        "squircle" => "tile",
        "triangle" => "dome",
        "pebble" => "bean",
        "capsule" => "arch",
        "pentagon" => "pentagon",
        "blob" => "cloud",
        "diamond" => "almond",
        _ => return None,
    })
}

/// An agent's look: shape, colour and eyes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Look {
    pub shape: &'static str,
    pub color: &'static str,
    pub eyes: &'static str,
}

impl Look {
    pub fn to_json(self) -> Value { json!({ "shape": self.shape, "color": self.color, "eyes": self.eyes }) }
}

/// shared/avatar.ts AVATAR_FILL: each colour's fill.
pub fn avatar_fill(color: &str) -> &'static str {
    match color {
        "teal" => "#02b5a2",
        "orange" => "#ff852f",
        "indigo" => "#686efe",
        "violet" => "#a163ff",
        "rose" => "#ff398f",
        "amber" => "#f6b001",
        "green" => "#02bb5c",
        "sky" => "#0ba0ff",
        "coral" => "#ff5d43",
        "slate" => "#7c85a5",
        "olive" => "#a4b703",
        "plum" => "#db2bcd",
        "red" => "#df045a",
        "yellow" => "#fed806",
        "mint" => "#0bef90",
        "cyan" => "#07dddf",
        "magenta" => "#c18dfe",
        "pink" => "#ffa0da",
        _ => "",
    }
}

pub const SUPER_LOOK: Look = Look { shape: "block", color: "violet", eyes: "round" };

/// FNV-1a over the id's UTF-16 units.
fn hash(text: &str) -> u32 {
    let mut h: u32 = 0x811c9dc5;
    for unit in text.encode_utf16() {
        h ^= u32::from(unit);
        h = h.wrapping_mul(0x01000193);
    }
    h
}

/// lookFromId: the look an agent has until one is chosen.
pub fn look_from_id(id: &str) -> Look {
    let h = hash(id) as usize;
    let shapes: Vec<_> = agent_shapes().collect();
    let colors = &AVATAR_COLORS[..12];
    Look {
        shape: shapes[h % shapes.len()],
        color: colors[(h / shapes.len()) % colors.len()],
        eyes: AVATAR_EYES[(h / (shapes.len() * colors.len())) % AVATAR_EYES.len()],
    }
}

fn known<const N: usize>(list: &[&'static str; N], value: Option<&Value>) -> Option<&'static str> {
    let v = value?.as_str()?;
    list.iter().copied().find(|x| *x == v)
}

/// cleanLook: the three known fields, an old shape name moved to its new one, or None.
pub fn clean_look(value: Option<&Value>) -> Option<Look> {
    let v = value.filter(|v| v.is_object())?;
    let shape = match v.get("shape").and_then(Value::as_str) {
        Some(s) if !AVATAR_SHAPES.contains(&s) => legacy_shape(s),
        _ => known(&AVATAR_SHAPES, v.get("shape")),
    }?;
    Some(Look { shape, color: known(&AVATAR_COLORS, v.get("color"))?, eyes: known(&AVATAR_EYES, v.get("eyes"))? })
}

/// isSuperPair: the SuperAgent's Block in any colour, or its head (the Square) in its violet.
pub fn is_super_pair(shape: &str, color: &str) -> bool {
    shape == SUPER_LOOK.shape || (head(shape) == head(SUPER_LOOK.shape) && color == SUPER_LOOK.color)
}

/// agentLook: an agent's look as drawn.
pub fn agent_look(agent: &Value) -> Look {
    if agent.get("role").and_then(Value::as_str) == Some("super") {
        return SUPER_LOOK;
    }
    let look = clean_look(agent.get("avatar")).unwrap_or_else(|| look_from_id(agent.get("id").and_then(Value::as_str).unwrap_or_default()));
    if !is_super_pair(look.shape, look.color) {
        return look;
    }
    Look { shape: if look.shape == SUPER_LOOK.shape { "bucket" } else { look.shape }, color: if look.color == SUPER_LOOK.color { "indigo" } else { look.color }, eyes: look.eyes }
}

/// freshLook: a look for a new agent, avoiding a head and colour already taken while one is free.
/// `random` returns [0, 1), as Math.random.
pub fn fresh_look(taken: &[Look], random: &mut dyn FnMut() -> f64) -> Look {
    let key = |shape: &str, color: &str| format!("{}:{color}", head(shape));
    let used: Vec<String> = taken.iter().chain(std::iter::once(&SUPER_LOOK)).map(|l| key(l.shape, l.color)).collect();
    let mut free: Vec<Look> = Vec::new();
    for shape in choosable_shapes() {
        for color in AVATAR_COLORS {
            if !used.contains(&key(shape, color)) && !is_super_pair(shape, color) {
                free.push(Look { shape, color, eyes: "round" });
            }
        }
    }
    let mut pick = |len: usize| ((random() * len as f64).floor() as usize).min(len - 1);
    let uses_color = |c: &str| taken.iter().filter(|l| l.color == c).count();
    let uses_shape = |s: &str| taken.iter().filter(|l| l.shape == s).count();
    let least = |list: Vec<Look>, by_color: bool| {
        let count = |l: &Look| if by_color { uses_color(l.color) } else { uses_shape(l.shape) };
        let min = list.iter().map(count).min().unwrap_or(0);
        list.into_iter().filter(|l| count(l) == min).collect::<Vec<_>>()
    };
    let pool = if free.is_empty() { vec![] } else { least(least(free, true), false) };
    let mut base = if pool.is_empty() {
        let shapes: Vec<_> = choosable_shapes().collect();
        let shape = shapes[pick(shapes.len())];
        Look { shape, color: AVATAR_COLORS[pick(AVATAR_COLORS.len())], eyes: "round" }
    } else {
        pool[pick(pool.len())]
    };
    if is_super_pair(base.shape, base.color) {
        base.color = AVATAR_COLORS.iter().copied().find(|c| *c != SUPER_LOOK.color).unwrap_or("teal");
    }
    Look { eyes: AVATAR_EYES[pick(AVATAR_EYES.len())], ..base }
}

/// isLook: an object whose shape, colour and eyes are all this set's (other fields may be there).
pub fn is_look(value: &Value) -> bool {
    value.is_object()
        && known(&AVATAR_SHAPES, value.get("shape")).is_some()
        && known(&AVATAR_COLORS, value.get("color")).is_some()
        && known(&AVATAR_EYES, value.get("eyes")).is_some()
}

fn id_of(agent: &Value) -> String { agent.get("id").and_then(Value::as_str).unwrap_or_default().to_owned() }

/// migrateLooks: each agent whose stored look reads differently once cleaned (a shape name from the
/// first set), with that look under the new name, colour and eyes kept, in the agents' order. An
/// agent with no `avatar` field, or one that does not clean, is left alone (ACH-380).
pub fn migrate_looks(agents: &[&Value]) -> Vec<(String, Look)> {
    agents
        .iter()
        .filter_map(|agent| {
            let avatar = agent.get("avatar")?;
            if is_look(avatar) {
                return None;
            }
            Some((id_of(agent), clean_look(Some(avatar))?))
        })
        .collect()
}

/// assignLooks: a free look, once, for each agent made before avatars (no look that cleans; the
/// SuperAgent aside), each counted as taken for the next. The looks agents have count as taken.
/// `random` returns [0, 1), as Math.random (ACH-380).
pub fn assign_looks(agents: &[&Value], random: &mut dyn FnMut() -> f64) -> Vec<(String, Look)> {
    let is_super = |agent: &Value| agent.get("role").and_then(Value::as_str) == Some("super");
    let mut taken: Vec<Look> = agents.iter().filter(|a| !is_super(a)).filter_map(|a| clean_look(a.get("avatar"))).collect();
    let mut out = Vec::new();
    for agent in agents {
        if is_super(agent) || clean_look(agent.get("avatar")).is_some() {
            continue;
        }
        let look = fresh_look(&taken, random);
        taken.push(look);
        out.push((id_of(agent), look));
    }
    out
}

/// normalizeProjectIds: Some(None) for all projects, Some(Some(ids)) for a list (no blanks, no
/// repeats), None when it names nothing.
pub fn normalize_project_ids(raw: Option<&Value>, legacy: Option<&Value>) -> Option<Option<Vec<String>>> {
    let value = if raw.is_none() { legacy } else { raw };
    match value {
        Some(Value::Null) => Some(None),
        Some(Value::String(s)) => (!s.is_empty()).then(|| Some(vec![s.clone()])),
        Some(Value::Array(items)) => {
            let mut ids: Vec<String> = Vec::new();
            for item in items {
                if let Some(s) = item.as_str().filter(|s| !s.is_empty()) {
                    if !ids.iter().any(|i| i == s) {
                        ids.push(s.into());
                    }
                }
            }
            (!ids.is_empty()).then_some(Some(ids))
        }
        _ => None,
    }
}

pub const ORCACODE_MIN_VERSION: &str = "0.10.0";
pub const ANTIGRAVITY_MIN_VERSION: &str = "1.5.21";
pub const ORCACODE_NO_ADD_DIR: &str = "This OrcaCode cannot work in more than one project: its file tools only reach the folder it runs in. Give the agent one project, or once an OrcaCode with --add-dir is out, run `orcacode update` and restart PodCode.";

pub fn engine_label(engine: &str) -> &'static str {
    match engine {
        "claude" => "Claude Code",
        "codex" => "Codex",
        "orcacode" => "OrcaCode",
        "antigravity" => "Antigravity",
        _ => "",
    }
}

/// versionBelow: dotted `a` older than `b`; an unreadable version is not older.
pub fn version_below(a: &str, b: &str) -> bool {
    let parse = |v: &str| -> Option<[u64; 3]> {
        let mut parts = v.splitn(3, '.');
        let mut out = [0; 3];
        for slot in &mut out {
            let part = parts.next()?;
            let digits: String = part.chars().take_while(char::is_ascii_digit).collect();
            if digits.is_empty() {
                return None;
            }
            *slot = digits.parse().ok()?;
        }
        Some(out)
    };
    // /^(\d+)\.(\d+)\.(\d+)/: the first two parts are only digits.
    let strict = |v: &str| v.split('.').take(2).all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()));
    match (strict(a).then(|| parse(a)).flatten(), strict(b).then(|| parse(b)).flatten()) {
        (Some(x), Some(y)) => x < y,
        _ => false,
    }
}

/// engineProblem: why a new agent cannot use this engine, or None.
pub fn engine_problem(engine: &str, info: Option<&Value>, beyond_one_folder: bool) -> Option<String> {
    let info = info.filter(|i| i.get("available") == Some(&Value::Bool(true)));
    let Some(info) = info else { return Some(format!("{} is not installed on this machine.", engine_label(engine))) };
    let version = info.get("version").and_then(Value::as_str).filter(|v| !v.is_empty());
    if engine == "antigravity" {
        return version.filter(|v| version_below(v, ANTIGRAVITY_MIN_VERSION)).map(|v| format!("Antigravity {ANTIGRAVITY_MIN_VERSION} or newer is needed (found {v}). Run `agy update`, then restart PodCode."));
    }
    if engine != "orcacode" {
        return None;
    }
    if let Some(v) = version.filter(|v| version_below(v, ORCACODE_MIN_VERSION)) {
        return Some(format!("OrcaCode {ORCACODE_MIN_VERSION} or newer is needed (found {v}). Run `orcacode update`, then restart PodCode."));
    }
    if beyond_one_folder && info.get("addDir") != Some(&Value::Bool(true)) {
        return Some(ORCACODE_NO_ADD_DIR.into());
    }
    None
}

/// serviceTiers: the tiers the agent's model offers beyond Standard (currentModel).
pub fn service_tiers(model: &str, catalog: &Value) -> Vec<Value> {
    let listed = catalog.get("models").and_then(Value::as_array).cloned().unwrap_or_default();
    let default = catalog.get("defaultLabel");
    let current = if model.is_empty() {
        listed.iter().find(|m| default.is_some() && (m.get("label") == default || m.get("value") == default))
    } else {
        listed.iter().find(|m| m.get("value").and_then(Value::as_str) == Some(model))
    };
    current.and_then(|m| m.get("serviceTiers")).and_then(Value::as_array).cloned().unwrap_or_default()
}

/// validEffort: a lower-case word of 2 to 12 letters, or ''.
pub fn valid_effort(value: Option<&Value>) -> Result<String, String> {
    let effort = crate::js::trim(&match value {
        None | Some(Value::Null) => String::new(),
        Some(v) => crate::js::js_string(v),
    })
    .to_lowercase();
    // /^[a-z]{2,12}$/ when not empty.
    if !effort.is_empty() && (!(2..=12).contains(&effort.len()) || !effort.bytes().all(|b| b.is_ascii_lowercase())) {
        return Err("Unknown effort level.".into());
    }
    Ok(effort)
}

/// A role a user may pick (shared/roles.ts ROLES), or the SuperAgent's.
pub struct RolePreset {
    pub id: &'static str,
    pub name: &'static str,
    pub instructions: &'static str,
    pub autonomy: &'static str,
}

pub const ROLES: [RolePreset; 7] = [
    RolePreset { id: "dev", name: "Developer", instructions: "You implement features and fix bugs end to end, and run the relevant checks before reporting back.", autonomy: "edits" },
    RolePreset { id: "lead", name: "Lead", instructions: "You coordinate the team: clarify outcomes, split work into scoped tasks with acceptance criteria, delegate implementation and validation to teammates, track blockers and report progress with evidence. Do not change implementation code unless explicitly asked.", autonomy: "ask" },
    RolePreset { id: "reviewer", name: "Reviewer", instructions: "You review recent changes for bugs, risky patterns and missing tests, and report findings ranked by severity with file references.", autonomy: "ask" },
    RolePreset { id: "tester", name: "Tester", instructions: "You write and run tests, validate features against acceptance criteria, and report passed, failed or blocked with the commands you ran and their results. Distinguish verified behavior from untested assumptions.", autonomy: "edits" },
    RolePreset { id: "planner", name: "Planner", instructions: "You study the codebase and write clear, step-by-step implementation plans before any code changes.", autonomy: "readonly" },
    RolePreset { id: "scout", name: "Scout", instructions: "You research the codebase and answer questions with file references. Do not modify files unless asked.", autonomy: "ask" },
    RolePreset { id: "custom", name: "Custom", instructions: "", autonomy: "edits" },
];

/// rolePreset: the role's preset; an unknown role reads as Custom.
pub fn role_preset(role: &str) -> &'static RolePreset { ROLES.iter().find(|r| r.id == role).unwrap_or(&ROLES[ROLES.len() - 1]) }

/// shared/roles.ts SUPER_PRESET's instructions: the SuperAgent's soul.md when it is set up
/// (createSuper). Its role is never picked from ROLES.
pub const SUPER_INSTRUCTIONS: &str = "You run the whole team for the user across every project and session: you monitor it while idle agents claim ready issues themselves, keep the overview, staff work from the team you have, decide next actions by the user's preferences, act on your own on everything the Autonomy setting allows, decide the rest yourself and say what you chose in one line; ask the user only about ask-first steps and the final OK on a look demo. You never edit code or files yourself; agents do the work.";

pub const AUTONOMIES: [&str; 4] = ["readonly", "ask", "edits", "full"];
pub const ENGINES: [&str; 4] = ["claude", "codex", "orcacode", "antigravity"];
/// The longest model id, and the most projects one agent may have.
pub const MODEL_MAX: usize = 200;
pub const MAX_AGENT_PROJECTS: usize = 12;
pub const SOUL_LIMIT: usize = 8000;

#[cfg(test)]
#[path = "agent_rules_tests.rs"]
mod tests;
