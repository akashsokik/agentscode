use super::digest::{array, is_correction, text};
use super::homes::AgentHomes;
use super::*;
use serde_json::json;
use std::{
    collections::{HashMap, HashSet},
    io::Write,
};
pub fn hash(text: &str) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(text.as_bytes()))[..16].into()
}
pub fn new_dream_id(runtime: &dyn Runtime, now: i64) -> String {
    format!(
        "{}-{}",
        iso(now).replace(['-', ':'], ""),
        runtime.uuid().chars().take(4).collect::<String>()
    )
}
pub fn read_jsonl(path: &Path) -> Vec<Value> {
    read(path)
        .lines()
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect()
}
pub fn append(path: &Path, value: &Value) -> Result<()> {
    let mut f = fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open(path)?;
    f.write_all(format!("{}\n", serde_json::to_string(value)?).as_bytes())?;
    Ok(())
}
pub fn read_records(homes: &AgentHomes, agent: &Agent) -> Result<Vec<Value>> {
    let mut out = indexmap::IndexMap::new();
    for r in read_jsonl(&homes.path(&agent.id)?.join("dreams.jsonl")) {
        out.insert(text(&r, "id").to_owned(), r);
    }
    let mut records = out.into_values().collect::<Vec<_>>();
    records.sort_by_key(|r| r["at"].as_i64().unwrap_or(0));
    Ok(records)
}
pub fn read_reverts(homes: &AgentHomes, agent: &Agent) -> Result<Vec<Value>> {
    Ok(read_jsonl(
        &homes.path(&agent.id)?.join("dream-reverts.jsonl"),
    ))
}
pub fn save_record(homes: &AgentHomes, agent: &Agent, record: &Value) -> Result<()> {
    append(&homes.path(&agent.id)?.join("dreams.jsonl"), record)
}
pub fn public_record(mut record: Value) -> Value {
    if let Some(o) = record.as_object_mut() {
        o.shift_remove("memoryHash");
    }
    record
}
pub fn changed_memory(record: &Value) -> bool {
    record["status"] == "applied"
        && record["undoneAt"].as_i64().unwrap_or(0) == 0
        && array(&record["ops"])
            .iter()
            .any(|o| o["result"] == "applied")
}
pub fn changed_profile(record: &Value) -> bool {
    array(&record["profile"])
        .iter()
        .any(|o| o["result"] == "applied" || o["result"] == "proposed")
}
pub fn write_proposal(homes: &AgentHomes, agent: &Agent, p: &Value, soul_hash: &str) -> Result<()> {
    let home = homes.path(&agent.id)?;
    fs::write(
        home.join("soul.proposed.md"),
        format!("{}\n", text(p, "text")),
    )?;
    json_file(
        &home.join("soul.proposed.json"),
        &json!({"why":p["why"],"at":p["at"],"dreamId":p["dreamId"],"evidence":p["evidence"],"soulHash":soul_hash}),
        false,
        false,
    )
}
pub fn pending_proposal(homes: &AgentHomes, agent: &Agent) -> Result<Option<Value>> {
    let home = homes.path(&agent.id)?;
    let Ok(bytes) = fs::read_to_string(home.join("soul.proposed.md")) else {
        return Ok(None);
    };
    let Ok(meta) = serde_json::from_str::<Value>(&read(&home.join("soul.proposed.json"))) else {
        return Ok(None);
    };
    let mut p = json!({"text":trim(&bytes),"why":string(&meta["why"]),"at":meta["at"].as_i64().unwrap_or(0)});
    for key in ["dreamId", "evidence"] {
        if let Some(v) = meta.get(key).filter(|v| !v.is_null()) {
            p[key] = v.clone();
        }
    }
    let raw = homes.soul_file(agent)?;
    p["current"] = trim(&raw).into();
    p["stale"] =
        json!(!text(&meta, "soulHash").is_empty() && text(&meta, "soulHash") != hash(&raw));
    Ok(Some(p))
}
pub fn clear_proposal(homes: &AgentHomes, agent: &Agent) -> Result<()> {
    let home = homes.path(&agent.id)?;
    remove(&home.join("soul.proposed.md"))?;
    remove(&home.join("soul.proposed.json"))
}
pub fn render_dream(r: &Value) -> String {
    let date = iso(r["at"].as_i64().unwrap_or(0));
    let when = format!("{} UTC", date[..16].replace('T', " "));
    let mut lines = vec![format!(
        "## {when} ({}): {}",
        text(r, "reason"),
        text(r, "status")
    )];
    if !text(r, "error").is_empty() {
        lines.push(text(r, "error").into());
    }
    if !text(r, "diary").is_empty() {
        lines.extend([String::new(), text(r, "diary").into()]);
    }
    fn reason(o: &Value) -> String {
        if text(o, "reason").is_empty() {
            String::new()
        } else {
            format!(" ({})", text(o, "reason"))
        }
    }
    fn evidence(o: &Value) -> String {
        let ids = array(&o["evidence"]).iter().map(string).collect::<Vec<_>>();
        if ids.is_empty() {
            String::new()
        } else {
            format!(" [{}]", ids.join(", "))
        }
    }
    if !array(&r["ops"]).is_empty() {
        lines.push(String::new());
        for o in array(&r["ops"]) {
            let ids = array(&o["ids"]).iter().map(string).collect::<Vec<_>>();
            lines.push(format!(
                "- {} {}{}{}{}{}",
                text(o, "result"),
                text(o, "op"),
                if ids.is_empty() {
                    String::new()
                } else {
                    format!(" {}", ids.join(", "))
                },
                if text(o, "text").is_empty() {
                    String::new()
                } else {
                    format!(": {}", text(o, "text"))
                },
                reason(o),
                evidence(o)
            ));
        }
    }
    if !array(&r["profile"]).is_empty() {
        lines.extend([String::new(), "About the user:".into()]);
        for o in array(&r["profile"]) {
            lines.push(format!(
                "- {}: {}{}{}",
                text(o, "result"),
                text(o, "text"),
                reason(o),
                evidence(o)
            ));
        }
    }
    if r["soul"].is_object() {
        lines.extend([
            String::new(),
            format!(
                "Soul: {} ({})",
                text(&r["soul"], "status"),
                text(&r["soul"], "why")
            ),
        ]);
    }
    let m = &r["metrics"];
    let cost = m["costUsd"]
        .as_f64()
        .filter(|n| *n != 0.0)
        .map(|n| format!(", ${n:.4}"))
        .unwrap_or_default();
    lines.extend([
        String::new(),
        format!(
            "{} turns, {} failed, {} corrections ({} repeated), {} digest items{cost}.",
            m["turns"],
            m["failedTurns"],
            m["corrections"],
            m["repeatCorrections"],
            m["digestItems"]
        ),
    ]);
    format!("{}\n\n", lines.join("\n"))
}
pub fn dream_line(r: &Value) -> String {
    if r["status"] == "failed" {
        return format!(
            "Dreamed: failed ({})",
            r["error"].as_str().unwrap_or("unknown error")
        );
    }
    let learned = array(&r["profile"])
        .iter()
        .filter(|o| o["result"] == "applied")
        .count();
    let proposed = array(&r["profile"])
        .iter()
        .filter(|o| o["result"] == "proposed")
        .count();
    let mut about = String::new();
    if learned > 0 {
        about.push_str(&format!(
            ", learned {learned} {} about you",
            if learned == 1 { "thing" } else { "things" }
        ));
    }
    if proposed > 0 {
        about.push_str(&format!(", {proposed} about you to review in About you"));
    }
    if r["status"] == "rolled-back" {
        return format!(
            "Dreamed: changes rolled back ({}){about}",
            r["error"]
                .as_str()
                .unwrap_or("Rolled back.")
                .strip_prefix("Rolled back: ")
                .unwrap_or(r["error"].as_str().unwrap_or("Rolled back."))
                .trim_end_matches('.')
        );
    }
    let count = |kinds: &[&str]| {
        array(&r["ops"])
            .iter()
            .filter(|o| o["result"] == "applied" && kinds.contains(&text(o, "op")))
            .count()
    };
    let changes = [
        ("+", count(&["add"])),
        ("-", count(&["remove"])),
        ("~", count(&["update", "merge"])),
    ]
    .into_iter()
    .filter(|(_, n)| *n > 0)
    .map(|(sign, n)| format!("{sign}{n}"))
    .collect::<Vec<_>>()
    .join(" ");
    format!(
        "Dreamed: {}{about}{}",
        if changes.is_empty() {
            "no changes"
        } else {
            &changes
        },
        if r["soul"]["status"] == "pending" {
            ", soul change proposed"
        } else {
            ""
        }
    )
}
pub fn session_counts(entries: &[Value]) -> Vec<Value> {
    let mut out: Vec<Value> = vec![];
    let mut last = 0;
    let mut replied = false;
    for e in entries {
        let ts = e["ts"].as_i64().unwrap_or(0);
        if out.is_empty() || e["sessionStart"].as_bool() == Some(true) || ts - last > 3_600_000 {
            out.push(json!({"start":ts,"end":ts,"corrections":0,"failed":0,"turns":0}));
            replied = false;
        }
        last = ts;
        let s = out.last_mut().unwrap();
        s["end"] = json!(ts);
        let kind = text(e, "kind");
        if kind == "turn" {
            if s["turns"] == 0 {
                s["start"] = json!(ts);
            }
            s["turns"] = json!(s["turns"].as_u64().unwrap() + 1);
        }
        if kind == "error" || (kind == "system" && trim(text(e, "text")) == "Stopped.") {
            s["failed"] = json!(s["failed"].as_u64().unwrap() + 1);
        }
        if kind == "agent" || kind == "done" {
            replied = true;
        }
        if kind == "user" && !trim(text(e, "text")).is_empty() {
            if replied && is_correction(text(e, "text")) {
                s["corrections"] = json!(s["corrections"].as_u64().unwrap() + 1);
            }
            replied = false;
        }
    }
    out.into_iter()
        .filter(|s| s["turns"].as_u64().unwrap() > 0)
        .map(|mut s| {
            s.as_object_mut().unwrap().shift_remove("turns");
            s
        })
        .collect()
}
pub fn stats(records: &[Value], reverts: &[Value], sessions: &[Value]) -> Value {
    let mut ordered = records.iter().collect::<Vec<_>>();
    ordered.sort_by_key(|r| r["at"].as_i64().unwrap_or(0));
    let mut written = HashMap::new();
    let mut rejected = json!({});
    let mut applied = 0;
    let mut refused = 0;
    let mut rolled = 0;
    let mut rollbacks = 0;
    for r in &ordered {
        let rollback = r["status"] == "rolled-back";
        if rollback {
            rollbacks += 1;
        }
        for o in array(&r["ops"]) {
            if o["result"] == "rejected" {
                refused += 1;
                let reason = o["reason"].as_str().unwrap_or("unknown");
                rejected[reason] = json!(rejected[reason].as_u64().unwrap_or(0) + 1);
            }
            if o["result"] == "applied" {
                if rollback {
                    rolled += 1;
                } else {
                    applied += 1;
                }
                if r["status"] == "applied" && !text(o, "entryId").is_empty() {
                    written.insert(
                        format!("{}:{}", text(r, "id"), text(o, "entryId")),
                        r["at"].as_i64().unwrap_or(0),
                    );
                }
            }
        }
    }
    let mut reverted = HashSet::new();
    for r in reverts {
        let key = format!("{}:{}", text(r, "dreamId"), text(r, "entryId"));
        if written
            .get(&key)
            .is_some_and(|at| r["at"].as_i64().unwrap_or(0) - *at <= 7 * 86_400_000)
        {
            reverted.insert(key);
        }
    }
    let accepted = ordered
        .iter()
        .filter(|r| r["soul"]["status"] == "accepted")
        .count();
    let rejected_souls = ordered
        .iter()
        .filter(|r| r["soul"]["status"] == "rejected")
        .count();
    let sum = |key: &str| {
        ordered
            .iter()
            .map(|r| r["metrics"][key].as_f64().unwrap_or(0.0))
            .sum::<f64>()
    };
    let corrections = sum("corrections");
    let repeats = sum("repeatCorrections");
    let ratio = |a: f64, b: f64| if b > 0.0 { number(a / b) } else { Value::Null };
    let mut sessions = sessions.to_vec();
    sessions.sort_by_key(|s| s["end"].as_i64().unwrap_or(0));
    let recent = &sessions[sessions.len().saturating_sub(30)..];
    json!({"dreams":ordered.len(),"opsApplied":applied,"opsRejected":refused,"opsRolledBack":rolled,"rejectedByReason":rejected,"rollbacks":rollbacks,"dreamEntries":written.len(),"dreamEntriesReverted":reverted.len(),"revertRate":ratio(reverted.len() as f64,written.len() as f64),"soulAccepted":accepted,"soulRejected":rejected_souls,"soulAcceptanceRate":ratio(accepted as f64,(accepted+rejected_souls) as f64),"corrections":number(corrections),"repeatCorrections":number(repeats),"repeatCorrectionRate":ratio(repeats,corrections),"correctionsPerSession":recent.iter().map(|s|s["corrections"].clone()).collect::<Vec<_>>(),"failedPerSession":recent.iter().map(|s|s["failed"].clone()).collect::<Vec<_>>(),"sessions":sessions.len(),"avgCorrectionsPerSession":ratio(sessions.iter().map(|s|s["corrections"].as_f64().unwrap_or(0.0)).sum(),sessions.len() as f64),"avgFailedPerSession":ratio(sessions.iter().map(|s|s["failed"].as_f64().unwrap_or(0.0)).sum(),sessions.len() as f64),"memoryChars":ordered.iter().filter_map(|r|r["metrics"]["memoryChars"].as_i64()).collect::<Vec<_>>(),"costUsd":number(sum("costUsd")),"tokens":number(sum("tokens")),"durationMs":number(sum("durationMs"))})
}
