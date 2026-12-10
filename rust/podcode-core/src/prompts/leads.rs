//! The leads line and the SuperAgent's autonomy text in an agent's instructions (ACH-416): ported
//! from shared/roles.ts (agentLeadsText, superLeadsText) and shared/autonomy.ts
//! (autonomyInstructions, cleanAutonomy). They fill PromptContext.leads and .autonomy.
//! testdata/leads/oracle.mjs records TypeScript's answers; leads_tests.rs replays them.

/// One project's lead, as an agent's leads line names it.
pub struct OtherLead<'a> {
    pub project: &'a str,
    pub lead: &'a str,
}

/// One led project, as the SuperAgent's leads line names it.
pub struct Led<'a> {
    pub project: &'a str,
    pub lead: &'a str,
    pub stopped: bool,
}

/// `namesList`: a, b and c.
fn names_list(names: &[&str]) -> String {
    match names {
        [] => String::new(),
        [one] => (*one).to_string(),
        [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
    }
}

/// agentLeadsText: the projects the agent leads, and who leads its others; '' when neither.
pub fn agent_leads_text(leading: &[&str], others: &[OtherLead]) -> String {
    let mut lines = Vec::new();
    if !leading.is_empty() {
        lines.push(format!("The user picked you as the lead of {} (ALL-D18). Split the work there into claimable issues with create_issues (needs for what waits on what); idle teammates claim them. Their claims, progress, submits, failures, results and batch_finished come to you as issue updates at your next turn. Send the SuperAgent a rollup with send_message when a batch is over or work is blocked. You do not merge: the SuperAgent merges after a reviewer's pass.", names_list(leading)));
    }
    for o in others {
        lines.push(format!("{lead} leads {project} (the user's pick, ALL-D18): it hears your claims, progress and results there. Bring blockers on that work to {lead} with send_message; choices beyond your task still go to the SuperAgent.", lead = o.lead, project = o.project));
    }
    lines.join("\n")
}

/// superLeadsText: who leads which project, and where the SuperAgent stands in; '' when none does.
pub fn super_leads_text(led: &[Led]) -> String {
    if led.is_empty() { return String::new(); }
    let mut lines = vec!["Project leads, picked by the user (ALL-D18); you never pick or change one:".to_string()];
    lines.extend(led.iter().map(|l| format!("- {}: {}{}", l.project, l.lead, if l.stopped { " (stopped: you stand in until the user restarts it)" } else { "" })));
    lines.push("A lead splits its project's work into issues and hears its workers' claims, progress, results and batch_finished; it sends you a rollup. You stand in as lead for every other project and for issues in no project: their updates come to you. Merging after a review passes, and watching for stalls, stay yours in every project.".into());
    lines.join("\n")
}

/// The ask-first switches, in ASK_FIRST_KEYS' order: deleteData, outsideAccounts, removeUserAgents, forcePush.
pub const ASK_FIRST_KEYS: [&str; 4] = ["deleteData", "outsideAccounts", "removeUserAgents", "forcePush"];
const ASK_FIRST_TEXT: [&str; 4] = [
    "deleting files or data (unmerged branches, folders with uncommitted work, an agent's files, a backup)",
    "changing outside accounts (Railway, Vercel, GitHub settings, anything with billing or other people)",
    "removing agents the user made",
    "force-pushing one feature branch, once (never main, the default branch or a tag)",
];
/// FULL_ACTIONS' labels, lower-cased where autonomyInstructions lists them.
const FULL_ACTIONS: [&str; 8] = [
    "Merge approved branches into main",
    "Rebuild and restart PodCode",
    "Push main (fast-forward only)",
    "Tag and publish a release",
    "Deploy",
    "Clean up merged branches and worktrees",
    "Add a project you named",
    "Start large or costly work (within your budget)",
];

/// cleanAutonomy: the level (unknown is full) and the four switches (missing or not a boolean is ask).
pub fn clean_autonomy(settings: &serde_json::Map<String, serde_json::Value>) -> (String, [bool; 4]) {
    let level = settings.get("superAutonomy").and_then(serde_json::Value::as_str).filter(|l| ["ask", "standard", "full"].contains(l)).unwrap_or("full").to_string();
    let given = settings.get("superAskFirst").and_then(serde_json::Value::as_object);
    let ask = ASK_FIRST_KEYS.map(|k| given.and_then(|g| g.get(k)).and_then(serde_json::Value::as_bool).unwrap_or(true));
    (level, ask)
}

/// autonomyInstructions: what the SuperAgent does on its own at this level and what it asks first.
pub fn autonomy_instructions(level: &str, ask_first: [bool; 4], paused: bool) -> String {
    let asks: Vec<&str> = ASK_FIRST_TEXT.iter().zip(ask_first).filter(|(_, on)| *on).map(|(t, _)| *t).collect();
    let acts: Vec<String> = match level {
        "full" => FULL_ACTIONS.iter().map(|a| a.to_lowercase()).collect(),
        "standard" => vec!["merge approved branches into local main".into(), "rebuild and restart PodCode".into(), "clean up merged branches".into()],
        _ => Vec::new(),
    };
    let name = match level { "full" => "Full", "standard" => "Standard", _ => "Ask" };
    let lines = [
        format!("Autonomy (Settings, SuperAgent): {name}. It says which steps you take on your own and which you ask about first."),
        if paused { "The user PAUSED you: start nothing on your own (no take_action, no new agents, no handing out issues) until they resume. Their own messages and the work they asked for still go.".into() } else { String::new() },
        if !acts.is_empty() { format!("Do these yourself, without ask_user, through take_action (it hands the step to an agent, checks the rules and logs it in Decisions with how to undo it): {}.", acts.join("; ")) } else { "At this level every merge, restart, push, release, deploy, cleanup, new project and costly work is ask-first: ask with ask_user and for_action {kind, target, task}, then do it with take_action and the answered question id.".into() },
        if level != "full" && !acts.is_empty() { "Anything else of that kind (push, release, deploy, new projects, costly work) is ask-first at this level: ask with ask_user and for_action {kind, target, task}, then use take_action with the answered question id.".into() } else { String::new() },
        if !asks.is_empty() { format!("Always ask first, before: {}. Use ask_user with for_action {{kind, target, task}}; PodCode adds Yes and No and shows the task; the user's Yes is good for that one step and task text, once, within a day; then take_action with approved_ask_id and the same task.", asks.join("; ")) } else { String::new() },
        "At every level, never: rewrite or force-push main, the default branch or a tag. Every agent's git runs PodCode's push check, which refuses a push that overwrites or deletes what the remote has; the one exception is a force_push the user approved, for one named feature branch of one project, once (take_action gives the agent a one-time token). Tasks you send that ask for it are refused early too. Before cleanup or deletion, make a backup (a backup/… ref that holds the commit, or a copy in a backups folder) and name it; take_action checks it. A merge names its project, branch and the exact commit a reviewer the user made passed, in answer to a review request for that branch and commit; take_action checks the branch is still at that commit. Never restart an agent the user stopped without their yes (ask_user with stopped_agent); stay within the daily budget, which counts the work you start on your own. Push fast-forward only.".into(),
        "Log nothing yourself: take_action records each step in Decisions, with why and how to undo it, and the user can undo it or pause you there.".into(),
    ];
    lines.into_iter().filter(|l| !l.is_empty()).collect::<Vec<_>>().join("\n")
}

#[cfg(test)]
#[path = "leads_tests.rs"]
mod tests;
