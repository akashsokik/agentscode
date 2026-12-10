//! R11-7d (ACH-411): what the SuperAgent may do, and what its hand-offs ask for. Ports of
//! shared/autonomy.ts actionVerdict (take_action's verdict at each Autonomy level and ask-first
//! switch) and shared/gitGuard.ts forbiddenGit and gatedVerbs (the early warning against rewriting
//! shared history, and the gated steps a hand-off mentions, for Decisions). Pure; held to the
//! TypeScript by tests/fixtures/super/gate-golden.json (tests/coreSuperGateGolden.test.ts).
//!
//! The patterns are TypeScript's, in fancy-regex for its lookaheads. Where JavaScript's `\w` is
//! ASCII, the class is spelled out; `\b` and `\s` read the same on the ASCII text hand-offs carry.

use fancy_regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

/// The things take_action does (shared/autonomy.ts ACTION_KINDS).
pub const ACTION_KINDS: [&str; 13] = ["merge", "restart", "push", "release", "deploy", "cleanup", "project", "costly", "delete_data", "outside_account", "remove_user_agent", "force_push", "rewrite_history"];
/// Standard is ALL-D1 as written: merge locally after review, rebuild and restart, delete merged branches.
const STANDARD_ACTS: [&str; 3] = ["merge", "restart", "cleanup"];

/// What still needs the user's yes even on Full (shared/autonomy.ts AskFirst).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AskFirst {
    pub delete_data: bool,
    pub outside_accounts: bool,
    pub remove_user_agents: bool,
    pub force_push: bool,
}

impl AskFirst {
    /// From settings.superAskFirst, each switch read as JavaScript's truthiness.
    pub fn from_json(value: Option<&Value>) -> AskFirst {
        let on = |key: &str| value.and_then(|v| v.get(key)).is_some_and(|v| match v {
            Value::Bool(b) => *b,
            Value::Null => false,
            Value::Number(n) => n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
            Value::String(s) => !s.is_empty(),
            _ => true,
        });
        AskFirst { delete_data: on("deleteData"), outside_accounts: on("outsideAccounts"), remove_user_agents: on("removeUserAgents"), force_push: on("forcePush") }
    }

    fn switch_for(&self, kind: &str) -> Option<bool> {
        match kind {
            "delete_data" => Some(self.delete_data),
            "outside_account" => Some(self.outside_accounts),
            "remove_user_agent" => Some(self.remove_user_agents),
            "force_push" => Some(self.force_push),
            _ => None,
        }
    }
}

/// shared/autonomy.ts actionVerdict: "act" (no asking), "ask" (only with the user's yes to an ask_user
/// question), or "never" (rewriting shared history, at every level). Ask-first kinds follow their
/// switch at every level; Ask asks for everything else too.
pub fn action_verdict(kind: &str, level: &str, ask_first: &AskFirst) -> &'static str {
    if kind == "rewrite_history" {
        return "never";
    }
    if let Some(switch) = ask_first.switch_for(kind) {
        return if switch || level == "ask" { "ask" } else { "act" };
    }
    match level {
        "full" => "act",
        "standard" if STANDARD_ACTS.contains(&kind) => "act",
        _ => "ask",
    }
}

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a gate pattern")
}

/// The text as a shell would see it: continuations joined, quotes and escapes dropped.
fn normalise(text: &str) -> String {
    static CONTINUATION: LazyLock<Regex> = LazyLock::new(|| regex(r"\\\r?\n"));
    static QUOTES: LazyLock<Regex> = LazyLock::new(|| regex(r#"["'`\\]"#));
    static BLANKS: LazyLock<Regex> = LazyLock::new(|| regex(r"[ \t]+"));
    let text = CONTINUATION.replace_all(text, " ");
    let text = QUOTES.replace_all(&text, "");
    BLANKS.replace_all(&text, " ").into_owned()
}

/// Sentences and clauses that forbid something ("do not force-push") left out: those whose negation
/// comes before the action. A negation that forbids nothing ("never mind") is not one.
fn without_negations(text: &str) -> String {
    static NEGATION: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)\b(do not|don'?t|dont|never|must not|mustn'?t|no need to|avoid|should not|shouldn'?t)\b(?!\s+(mind|nothing|anything)\b)"));
    static ACTION: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)\b(force|push|overwrite|rewrite|reset|rebase|delete|filter-branch|filter-repo)"));
    static SPLIT: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)[.!?](?=\s|$)|:(?=\s)|[;\n]|\s+(?=but\b)"));
    let first = |re: &Regex, part: &str| re.find(part).ok().flatten().map(|m| m.start());
    let mut parts = Vec::new();
    let mut from = 0;
    for m in SPLIT.find_iter(text).flatten() {
        parts.push(&text[from..m.start()]);
        from = m.end();
    }
    parts.push(&text[from..]);
    parts
        .into_iter()
        .filter(|part| !matches!((first(&NEGATION, part), first(&ACTION, part)), (Some(n), Some(a)) if n < a))
        .collect::<Vec<_>>()
        .join("\n")
}

/// shared/gitGuard.ts forbiddenGit: why this text asks for a shared-history rewrite, or None.
pub fn forbidden_git(text: &str) -> Option<&'static str> {
    static RULES: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
        [
            (r"(?i)\bgit\b[^\n;|&]*\bpush\b[^\n;|&]*(\s-[a-zA-Z]*f[a-zA-Z]*\b|\s--force(-with-lease|-if-includes)?\b|\s\+[A-Za-z0-9_./-]+|\s--mirror\b|\s--prune\b)", "a force-push"),
            (r"(?i)\bgit\b[^\n;|&]*\bpush\b[^\n;|&]*(\s--delete\b|\s-d\b|\s:[A-Za-z0-9_./-]+|\s:refs/)", "deleting a pushed branch or tag"),
            (r"(?i)\bgit\b[^\n;|&]*\b(filter-branch|filter-repo)\b", "rewriting history (filter-branch / filter-repo)"),
            (r"(?i)\bforce[- ]?push(ing|ed)?\b", "a force-push"),
            (r"(?i)\bforce\b[^.\n]{0,40}\b(push|main|master|origin|tag)\b", "a force-push"),
            (r"(?i)\boverwrite\b[^.\n]{0,40}\b(origin/|remote|main\b|master\b|tag)", "overwriting pushed history"),
            (r"(?i)\breset\s+--hard\b[^\n]*\bpush\b[^\n;|&]*\b(main|master)\b", "a hard reset of main that is then pushed"),
            (r"(?i)\brebase\b[^\n;|&]*\b(origin/)?(main|master)\b[\s\S]*\bpush\b[^\n;|&]*\b(main|master)\b", "rebasing and pushing main"),
            (r"(?i)refs/heads/(main|master)\b[^\n]*\b(force|PATCH)\b|\b(force|PATCH)\b[^\n]*refs/heads/(main|master)\b", "moving main through the API"),
        ]
        .into_iter()
        .map(|(p, why)| (regex(p), why))
        .collect()
    });
    let asked = without_negations(&normalise(text));
    RULES.iter().find(|(re, _)| re.is_match(&asked).unwrap_or(false)).map(|(_, why)| *why)
}

/// shared/gitGuard.ts gatedVerbs: the gated steps a free-form task mentions, for Decisions.
pub fn gated_verbs(text: &str) -> Vec<&'static str> {
    static GATED: LazyLock<Vec<(&'static str, Regex)>> = LazyLock::new(|| {
        [
            ("merge", r"(?i)\bgit\s+merge\b|\bmerge\b[^.\n]*\binto\s+(local\s+)?main\b"),
            ("push", r"(?i)\bgit\s+push\b|\bpush\b[^.\n]*\b(main|origin)\b"),
            ("delete", r"(?i)\bbranch\s+-D\b|\bworktree\s+remove\b|\brm\s+-[a-zA-Z]*r[a-zA-Z]*f?\b|\bdelete\b[^.\n]*\b(branch|worktree|folder|project|data)\b"),
            ("release", r"(?i)\bgit\s+tag\b|\bgh\s+release\b|\brelease\s+v?\d"),
            ("deploy", r"(?i)\bdeploy\b"),
        ]
        .into_iter()
        .map(|(verb, p)| (verb, regex(p)))
        .collect()
    });
    GATED.iter().filter(|(_, re)| re.is_match(text).unwrap_or(false)).map(|(verb, _)| *verb).collect()
}

#[cfg(test)]
#[path = "super_gate_tests.rs"]
mod tests;
