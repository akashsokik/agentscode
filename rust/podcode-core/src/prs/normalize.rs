//! Pure PR mapping from shared/prs.ts (ACH-303). Inputs outside the supported gh shape decline
//! instead of guessing: the route family can give the original request back to TypeScript.

use serde_json::{json, Map, Value};
use std::collections::HashSet;

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn number(value: &Value) -> Value {
    if value.is_number() {
        value.clone()
    } else {
        json!(0)
    }
}

fn items(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or(&[])
}

fn optional(out: &mut Value, key: &str, value: &str) {
    if !value.is_empty() {
        out[key] = json!(value);
    }
}

pub(super) fn check(raw: &Value) -> Option<Value> {
    let object = raw.as_object()?;
    let name = [text(&raw["name"]), text(&raw["context"]), "check"]
        .into_iter()
        .find(|s| !s.is_empty())?;
    let state = if raw["__typename"] == "StatusContext"
        || (object.contains_key("state") && !object.contains_key("conclusion"))
    {
        match text(&raw["state"]).to_uppercase().as_str() {
            "SUCCESS" => "success",
            "FAILURE" | "ERROR" => "failure",
            _ => "pending",
        }
    } else if text(&raw["status"]).to_uppercase() != "COMPLETED" {
        "pending"
    } else {
        match text(&raw["conclusion"]).to_uppercase().as_str() {
            "SUCCESS" => "success",
            "SKIPPED" => "skipped",
            "NEUTRAL" => "neutral",
            "FAILURE" | "TIMED_OUT" | "CANCELLED" | "ACTION_REQUIRED" | "STARTUP_FAILURE"
            | "STALE" => "failure",
            _ => "pending",
        }
    };
    let mut out = json!({"name": name, "state": state});
    let url = if text(&raw["detailsUrl"]).is_empty() {
        text(&raw["targetUrl"])
    } else {
        text(&raw["detailsUrl"])
    };
    optional(&mut out, "url", url);
    optional(&mut out, "workflow", text(&raw["workflowName"]));
    Some(out)
}

pub(super) fn reviews(raw: &[Value]) -> Option<Vec<Value>> {
    // preserve_order keeps each author's first position when their latest verdict replaces it.
    let mut by_author = Map::new();
    for review in raw {
        review.as_object()?;
        let author = match text(&review["author"]["login"]) {
            "" => "someone",
            name => name,
        };
        let state = match text(&review["state"]).to_uppercase().as_str() {
            "APPROVED" => "approved",
            "CHANGES_REQUESTED" => "changes_requested",
            "DISMISSED" => "dismissed",
            "PENDING" => "pending",
            _ => "commented",
        };
        if state == "commented"
            && by_author
                .get(author)
                .is_some_and(|previous: &Value| previous["state"] != "commented")
        {
            continue;
        }
        let mut out = json!({"author": author, "state": state});
        optional(&mut out, "at", text(&review["submittedAt"]));
        by_author.insert(author.to_string(), out);
    }
    Some(by_author.into_values().collect())
}

/// First known issue key in branch, title, then body; ASCII boundaries and zero stripping match TS.
pub(super) fn issue_key(texts: &[&str], codes: &HashSet<String>) -> Option<String> {
    for text in texts {
        let bytes = text.as_bytes();
        for start in 0..bytes.len() {
            if !bytes[start].is_ascii_uppercase()
                || (start > 0 && bytes[start - 1].is_ascii_alphanumeric())
            {
                continue;
            }
            let mut end = start + 1;
            while end < bytes.len()
                && (bytes[end].is_ascii_uppercase() || bytes[end].is_ascii_digit())
            {
                end += 1;
            }
            if !(2..=6).contains(&(end - start)) || bytes.get(end) != Some(&b'-') {
                continue;
            }
            let digits = end + 1;
            let mut finish = digits;
            while bytes.get(finish).is_some_and(u8::is_ascii_digit) {
                finish += 1;
            }
            if !(1..=6).contains(&(finish - digits))
                || bytes.get(finish).is_some_and(u8::is_ascii_alphanumeric)
            {
                continue;
            }
            let code = &text[start..end];
            let n = text[digits..finish].parse::<u32>().ok()?;
            if n != 0 && codes.contains(code) {
                return Some(format!("{code}-{n}"));
            }
        }
    }
    None
}

pub(super) fn agent_for_branch(agents: &[Value], branch: &str) -> Option<String> {
    if let Some(agent) = agents.iter().find(|a| a["worktree"]["branch"] == branch) {
        return agent["id"].as_str().map(str::to_string);
    }
    let (prefix, rest) = branch.split_once('/')?;
    if !prefix.eq_ignore_ascii_case("agent") && !prefix.eq_ignore_ascii_case("agents") {
        return None;
    }
    let name = rest.split('/').next()?.to_lowercase();
    if name.is_empty() {
        return None;
    }
    agents
        .iter()
        .find(|a| text(&a["name"]).to_lowercase() == name)?
        .get("id")?
        .as_str()
        .map(str::to_string)
}

pub(super) fn pr(
    raw: &Value,
    repo: &str,
    codes: &HashSet<String>,
    agents: &[Value],
) -> Option<Value> {
    raw.as_object()?;
    // gh emits integer PR numbers. Unusual/coerced values remain TypeScript's responsibility.
    let n = raw["number"]
        .as_u64()
        .filter(|n| *n <= 9_007_199_254_740_991)?;
    let state = match text(&raw["state"]).to_uppercase().as_str() {
        "MERGED" => "merged",
        "CLOSED" => "closed",
        _ if truthy(&raw["isDraft"]) => "draft",
        _ => "open",
    };
    let checks = items(&raw["statusCheckRollup"])
        .iter()
        .map(check)
        .collect::<Option<Vec<_>>>()?;
    let count = |state: &str| checks.iter().filter(|c| c["state"] == state).count();
    let summary = json!({"total": checks.len(), "passed": count("success"), "failed": count("failure"), "pending": count("pending")});
    let branch = text(&raw["headRefName"]);
    let login = text(&raw["author"]["login"]);
    let author = login.strip_prefix("app/").unwrap_or(login);
    let decision = match text(&raw["reviewDecision"]).to_uppercase().as_str() {
        "APPROVED" => json!("approved"),
        "CHANGES_REQUESTED" => json!("changes_requested"),
        "REVIEW_REQUIRED" => json!("review_required"),
        _ => Value::Null,
    };
    let mut out = json!({
        "id": format!("{repo}#{n}"), "repo": repo, "number": n, "title": text(&raw["title"]), "url": text(&raw["url"]), "state": state,
        "author": if author.is_empty() { "unknown" } else { author },
        "authorIsBot": truthy(&raw["author"]["is_bot"]) || login.starts_with("app/") || login.ends_with("[bot]") || login.starts_with("dependabot")
    });
    if !branch.is_empty() {
        if let Some(agent) = agent_for_branch(agents, branch) {
            optional(&mut out, "agentId", &agent);
        }
    }
    out["branch"] = json!(branch);
    out["updatedAt"] = json!(text(&raw["updatedAt"]));
    optional(&mut out, "mergedAt", text(&raw["mergedAt"]));
    if state == "merged" {
        optional(&mut out, "mergeCommit", text(&raw["mergeCommit"]["oid"]));
    }
    out["body"] = json!(text(&raw["body"]));
    out["checks"] = json!(checks);
    out["checksSummary"] = summary;
    out["reviews"] = json!(reviews(items(&raw["reviews"]))?);
    out["reviewDecision"] = decision;
    if let Some(key) = issue_key(&[branch, text(&raw["title"]), text(&raw["body"])], codes) {
        optional(&mut out, "issueKey", &key);
    }
    out["projects"] = json!([]);
    Some(out)
}

pub(super) fn detail(raw: &Value, repo: &str, n: u64, fetched_at: u64) -> Option<Value> {
    if raw.is_null() {
        return None;
    }
    let mut files = Vec::new();
    for file in items(&raw["files"]) {
        if file.is_null() {
            return None;
        }
        if !text(&file["path"]).is_empty() {
            files.push(json!({"path": text(&file["path"]), "additions": number(&file["additions"]), "deletions": number(&file["deletions"])}));
        }
    }
    let mut commits = Vec::new();
    for commit in items(&raw["commits"]) {
        if commit.is_null() {
            return None;
        }
        if text(&commit["oid"]).is_empty() {
            continue;
        }
        let author = items(&commit["authors"]).first().unwrap_or(&Value::Null);
        let name = [text(&author["login"]), text(&author["name"]), "unknown"]
            .into_iter()
            .find(|s| !s.is_empty())?;
        let date = if text(&commit["committedDate"]).is_empty() {
            text(&commit["authoredDate"])
        } else {
            text(&commit["committedDate"])
        };
        commits.push(json!({"oid": text(&commit["oid"]), "headline": text(&commit["messageHeadline"]), "author": name, "at": date}));
    }
    let files_total = if raw["changedFiles"]
        .as_f64()
        .is_some_and(|n| n > files.len() as f64)
    {
        raw["changedFiles"].clone()
    } else {
        json!(files.len())
    };
    let commits_total = commits.len();
    files.truncate(300);
    if commits.len() > 250 {
        commits.drain(..commits.len() - 250);
    }
    Some(json!({
        "id": format!("{repo}#{n}"), "createdAt": text(&raw["createdAt"]), "baseRef": text(&raw["baseRefName"]),
        "additions": number(&raw["additions"]), "deletions": number(&raw["deletions"]),
        "files": files, "filesTotal": files_total, "commits": commits, "commitsTotal": commits_total, "fetchedAt": fetched_at
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worktree_and_agent_branch_spellings() {
        let agents = [
            json!({"id":"a1","name":"Fen","worktree":{"branch":"feat/ACH-25-x"}}),
            json!({"id":"a2","name":"Ada","worktree":null}),
        ];
        for (branch, id) in [
            ("feat/ACH-25-x", Some("a1")),
            ("agent/ada/fix-it", Some("a2")),
            ("agents/Ada", Some("a2")),
            ("feat/other", None),
        ] {
            assert_eq!(agent_for_branch(&agents, branch).as_deref(), id);
        }
    }

    #[test]
    fn matches_typescript_normalization_corpus() {
        // Expected values are generated by shared/prs.ts, not by the Rust implementation.
        let corpus: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/prs-normalization.json"))
                .unwrap();
        let codes = items(&corpus["codes"])
            .iter()
            .map(|v| text(v).to_string())
            .collect();
        for case in items(&corpus["checks"]) {
            assert_eq!(check(&case["raw"]).unwrap(), case["expected"]);
        }
        for case in items(&corpus["reviews"]) {
            assert_eq!(
                json!(reviews(items(&case["raw"])).unwrap()),
                case["expected"]
            );
        }
        for case in items(&corpus["prs"]) {
            assert_eq!(
                pr(&case["raw"], "owner/repo", &codes, items(&corpus["agents"])).unwrap(),
                case["expected"]
            );
        }
        for case in items(&corpus["details"]) {
            assert_eq!(
                detail(&case["raw"], "owner/repo", 57, 123456).unwrap(),
                case["expected"]
            );
        }
        for case in items(&corpus["keys"]) {
            let texts: Vec<_> = items(&case["texts"]).iter().map(text).collect();
            assert_eq!(json!(issue_key(&texts, &codes)), case["expected"]);
        }
    }

    #[test]
    fn declines_shapes_that_need_typescript_coercion_or_errors() {
        let codes = HashSet::new();
        assert!(pr(&json!({"number": "57"}), "o/r", &codes, &[]).is_none());
        assert!(pr(
            &json!({"number": 57, "statusCheckRollup": [null]}),
            "o/r",
            &codes,
            &[]
        )
        .is_none());
        assert!(detail(&Value::Null, "o/r", 57, 0).is_none());
    }

    #[test]
    fn detail_keeps_first_300_files_and_last_250_commits_with_full_totals() {
        let files: Vec<_> = (0..305)
            .map(|n| json!({"path": format!("file-{n}")}))
            .collect();
        let commits: Vec<_> = (0..255)
            .map(|n| json!({"oid": format!("commit-{n}")}))
            .collect();
        let out = detail(&json!({"files": files, "commits": commits}), "o/r", 1, 0).unwrap();
        assert_eq!(out["files"].as_array().unwrap().len(), 300);
        assert_eq!(out["files"][299]["path"], "file-299");
        assert_eq!(out["filesTotal"], 305);
        assert_eq!(out["commits"].as_array().unwrap().len(), 250);
        assert_eq!(out["commits"][0]["oid"], "commit-5");
        assert_eq!(out["commits"][249]["oid"], "commit-254");
        assert_eq!(out["commitsTotal"], 255);
    }
}
