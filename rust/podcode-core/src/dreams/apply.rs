use super::*;
use super::{
    digest::{array, matches, text, trusted},
    homes::{looks_secret, render_memory, AgentHomes, Entry, MEMORY_LIMIT, SOUL_LIMIT},
    profile::{Meta, ProfileStore},
    words::mentions,
};
use serde_json::json;
use std::collections::HashSet;
pub const MAX_OPS: usize = 8;
pub const MAX_PROFILE_OPS: usize = 3;
pub fn parse_reply(reply: &str) -> Result<Value> {
    let (start, end) = match (reply.find('{'), reply.rfind('}')) {
        (Some(s), Some(e)) if e > s => (s, e),
        _ => return Err(Error::new(500, "The dream did not reply with JSON.")),
    };
    let raw: Value = serde_json::from_str(&reply[start..=end])
        .map_err(|_| Error::new(500, "The dream replied with JSON that does not parse."))?;
    let bad = |path: &str| {
        Error::new(
            500,
            format!("The dream's JSON has the wrong shape: {path}."),
        )
    };
    if !raw.is_object() {
        return Err(bad("root"));
    }
    let mut out = json!({});
    for key in ["memory", "user"] {
        let list = raw.get(key).cloned().unwrap_or(json!([]));
        let list = list.as_array().ok_or_else(|| bad(key))?;
        for (i, v) in list.iter().enumerate() {
            let path = format!("{key}.{i}");
            if !v.is_object() {
                return Err(bad(&path));
            }
            if key == "memory" && !v["op"].is_string() {
                return Err(bad(&format!("{path}.op")));
            }
            for field in if key == "memory" {
                vec!["id", "text", "why"]
            } else {
                vec!["text", "why"]
            } {
                if v.get(field).is_some_and(|s| !s.is_string()) {
                    return Err(bad(&format!("{path}.{field}")));
                }
            }
            for field in if key == "memory" {
                vec!["ids", "evidence"]
            } else {
                vec!["evidence"]
            } {
                if let Some(a) = v.get(field) {
                    let a = a
                        .as_array()
                        .ok_or_else(|| bad(&format!("{path}.{field}")))?;
                    for (j, s) in a.iter().enumerate() {
                        if !s.is_string() {
                            return Err(bad(&format!("{path}.{field}.{j}")));
                        }
                    }
                }
            }
        }
        out[key] = json!(list);
    }
    if let Some(soul) = raw.get("soul") {
        if !soul.is_null() {
            if !soul.is_object() {
                return Err(bad("soul"));
            }
            if !soul["proposal"].is_string() {
                return Err(bad("soul.proposal"));
            }
            if soul.get("why").is_some_and(|v| !v.is_string()) {
                return Err(bad("soul.why"));
            }
            if let Some(e) = soul.get("evidence") {
                let a = e.as_array().ok_or_else(|| bad("soul.evidence"))?;
                for (i, v) in a.iter().enumerate() {
                    if !v.is_string() {
                        return Err(bad(&format!("soul.evidence.{i}")));
                    }
                }
            }
            let mut s = json!({"proposal":soul["proposal"]});
            for key in ["why", "evidence"] {
                if let Some(v) = soul.get(key) {
                    s[key] = v.clone();
                }
            }
            out["soul"] = s;
        } else {
            out["soul"] = Value::Null;
        }
    }
    let diary = raw.get("diary").cloned().unwrap_or(json!(""));
    if !diary.is_string() {
        return Err(bad("diary"));
    }
    out["diary"] = diary;
    let corrections = raw.get("corrections").cloned().unwrap_or(json!([]));
    let corrections = corrections.as_array().ok_or_else(|| bad("corrections"))?;
    let mut cs = vec![];
    for (i, c) in corrections.iter().enumerate() {
        let path = format!("corrections.{i}");
        if !c.is_object() {
            return Err(bad(&path));
        }
        if !c["digestId"].is_string() {
            return Err(bad(&format!("{path}.digestId")));
        }
        if c.get("matchesMemoryId")
            .is_some_and(|v| !v.is_null() && !v.is_string())
        {
            return Err(bad(&format!("{path}.matchesMemoryId")));
        }
        let mut v = json!({"digestId":c["digestId"]});
        if let Some(m) = c.get("matchesMemoryId") {
            v["matchesMemoryId"] = m.clone();
        }
        cs.push(v);
    }
    out["corrections"] = json!(cs);
    Ok(out)
}
fn soul_lines<'a>(a: &'a str, b: &'a str) -> (Vec<&'a str>, Vec<&'a str>, usize) {
    let a = a
        .split('\n')
        .map(trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>();
    let b = b
        .split('\n')
        .map(trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>();
    let mut dp = vec![0; b.len() + 1];
    for x in a.iter().rev() {
        let mut diag = 0;
        for j in (0..b.len()).rev() {
            let old = dp[j];
            dp[j] = if x == &b[j] {
                diag + 1
            } else {
                dp[j].max(dp[j + 1])
            };
            diag = old;
        }
    }
    let kept = dp[0];
    (a, b, kept)
}
pub fn soul_change(a: &str, b: &str) -> f64 {
    let (a, b, kept) = soul_lines(a, b);
    (a.len() - kept).max(b.len() - kept) as f64 / a.len().max(b.len()).max(10) as f64
}
pub fn removed_too_much(before: usize, lost: usize, merges: usize) -> bool {
    lost.saturating_sub(merges) > (before / 4).max(1)
}
fn evidence<'a>(raw: &Value, digest: &'a Value) -> Vec<&'a Value> {
    array(raw)
        .iter()
        .filter_map(|id| array(&digest["items"]).iter().find(|i| i["id"] == *id))
        .collect()
}
pub fn soul_problem(current: &str, proposal: &str, ev: &Value, digest: &Value) -> Option<String> {
    let t = trim(proposal);
    let problem = if t.is_empty() {
        Some("empty proposal".into())
    } else if len(trim(current)) > SOUL_LIMIT {
        Some(
            "soul.md is over 8000 characters, so a dream sees only part of it; change it by hand"
                .into(),
        )
    } else if t == trim(current) {
        Some("same as the current soul.md".into())
    } else if len(t) > SOUL_LIMIT {
        Some("over 8000 characters".into())
    } else if looks_secret(t) {
        Some("looks like it holds a secret".into())
    } else {
        None
    };
    if problem.is_some() {
        return problem;
    }
    let trusted = evidence(ev, digest)
        .into_iter()
        .filter(|i| trusted(i))
        .collect::<Vec<_>>();
    if trusted.is_empty() {
        return Some("no evidence from the user or a confirmed result".into());
    }
    if soul_change(current, t) > 0.3 {
        return Some("changes more than 30% of soul.md".into());
    }
    let (a, b, kept) = soul_lines(current, t);
    if !a.is_empty() && (a.len() - kept) * 2 > a.len() {
        return Some(
            if a.len() == 1 || kept == 0 {
                "replaces all of soul.md"
            } else {
                "replaces most of soul.md"
            }
            .into(),
        );
    }
    let changed = b
        .iter()
        .filter(|l| !a.contains(l))
        .chain(a.iter().filter(|l| !b.contains(l)))
        .copied()
        .collect::<Vec<_>>()
        .join("\n");
    if !mentions(
        &trusted.iter().map(|i| text(i, "text")).collect::<Vec<_>>(),
        &changed,
    ) {
        return Some("cited evidence does not mention the change".into());
    }
    None
}
#[derive(Debug, Clone, Serialize)]
pub struct Applied {
    pub ops: Vec<Value>,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rollback: Option<String>,
    pub consolidate: bool,
    pub before: Vec<Entry>,
    pub after: Vec<Entry>,
}
pub fn write_history(homes: &AgentHomes, agent: &Agent, name: &str, content: &str) -> Result<()> {
    let dir = homes.path(&agent.id)?.join("history");
    fs::create_dir_all(&dir)?;
    fs::write(child(&dir, name)?, content)?;
    Ok(())
}
pub fn apply_dream(
    homes: &AgentHomes,
    agent: &Agent,
    reply: &Value,
    digest: &Value,
    dream_id: &str,
) -> Result<Applied> {
    let backup = homes.memory_text(agent)?;
    write_history(homes, agent, &format!("memory-{dream_id}.md"), &backup)?;
    let before = homes.memory(agent)?;
    let mut ops = vec![];
    let mut merges = 0;
    for (index, raw) in array(&reply["memory"]).iter().enumerate() {
        let kind = text(raw, "op");
        let known = ["add", "update", "merge", "remove"].contains(&kind);
        let mut ids = array(&raw["ids"])
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect::<Vec<_>>();
        if !text(raw, "id").is_empty() {
            ids.push(text(raw, "id").into());
        }
        let mut seen = HashSet::new();
        ids.retain(|id| seen.insert(id.clone()));
        let ev = raw.get("evidence").cloned().unwrap_or(json!([]));
        let mut op = json!({"op":if known{kind}else{"add"},"ids":ids});
        if !text(raw, "text").is_empty() {
            op["text"] = raw["text"].clone();
        }
        op["why"] = raw.get("why").cloned().unwrap_or(json!(""));
        op["evidence"] = ev.clone();
        op["result"] = json!("rejected");
        let outcome = (|| -> std::result::Result<(), String> {
            if index >= 8 {
                return Err("over the limit of 8 ops".into());
            }
            if !known {
                return Err("unknown op".into());
            }
            if array(&ev).is_empty() {
                return Err("no evidence".into());
            }
            let items = evidence(&ev, digest);
            if items.is_empty() {
                return Err("unknown evidence".into());
            }
            let trusted = items.into_iter().filter(|i| trusted(i)).collect::<Vec<_>>();
            if trusted.is_empty() {
                return Err("evidence is not from the user or a confirmed result".into());
            }
            let current = homes.memory(agent).map_err(|e| format!("failed: {e}"))?;
            if ids.iter().any(|id| !current.iter().any(|e| &e.id == id)) {
                return Err("unknown memory id".into());
            }
            if (kind == "update" || kind == "remove") && ids.len() != 1 {
                return Err(format!("{kind} needs one memory id"));
            }
            if kind == "merge" && ids.len() < 2 {
                return Err("merge needs two or more memory ids".into());
            }
            if kind != "remove" && trim(text(raw, "text")).is_empty() {
                return Err("missing text".into());
            }
            if kind != "remove" && matches("OPEN_QUESTION", text(raw, "text")) {
                return Err("an open question, not a fact".into());
            }
            let claim = if kind == "remove" {
                &current.iter().find(|e| e.id == ids[0]).unwrap().text
            } else {
                text(raw, "text")
            };
            if !mentions(
                &trusted.iter().map(|i| text(i, "text")).collect::<Vec<_>>(),
                claim,
            ) {
                return Err("cited evidence does not mention it".into());
            }
            let result = match kind {
                "add" => homes.remember(agent, &raw["text"], &raw["why"], Some(dream_id)),
                "update" => homes.update(
                    agent,
                    &ids[0],
                    &raw["text"],
                    Some(&op["why"]),
                    Some(dream_id),
                ),
                "remove" => homes.forget(agent, &ids[0]),
                _ => homes.merge(agent, &ids, &raw["text"], &raw["why"], Some(dream_id)),
            }
            .map_err(|e| {
                if e.status < 500 {
                    e.message
                } else {
                    format!("failed: {e}")
                }
            })?;
            if kind == "add" && !result.added {
                return Err("duplicate".into());
            }
            if kind != "remove" {
                op["entryId"] = result.entry.id.into();
            }
            if kind == "merge" {
                merges += 1;
            }
            op["result"] = json!("applied");
            Ok(())
        })();
        if let Err(reason) = outcome {
            op["reason"] = reason.into();
        }
        ops.push(op);
    }
    let after = homes.memory(agent)?;
    let changed = ops.iter().any(|o| o["result"] == "applied");
    let lost = before
        .iter()
        .filter(|b| !after.iter().any(|a| a.id == b.id))
        .count();
    let size = |v: &[Entry]| len(&render_memory(&agent.name, v));
    let grew = size(&after) > MEMORY_LIMIT && size(&after) >= size(&before);
    let rollback = if !changed {
        None
    } else if removed_too_much(before.len(), lost, merges) {
        Some("removed more than 25% of memory".into())
    } else if grew {
        Some("memory is over its limit".into())
    } else {
        None
    };
    let after = if rollback.is_some() {
        homes.restore_memory(agent, &backup)?;
        homes.memory(agent)?
    } else {
        after
    };
    Ok(Applied {
        ops,
        status: if rollback.is_some() {
            "rolled-back"
        } else if changed {
            "applied"
        } else {
            "nothing"
        }
        .into(),
        rollback,
        consolidate: size(&after) > MEMORY_LIMIT,
        before,
        after,
    })
}
pub fn apply_profile(
    profile: &ProfileStore,
    agent: &Agent,
    reply: &Value,
    digest: &Value,
    dream_id: &str,
) -> Vec<Value> {
    array(&reply["user"]).iter().enumerate().map(|(index, raw)| {
        let ev = raw.get("evidence").cloned().unwrap_or(json!([]));
        let mut op = json!({"text":raw.get("text").cloned().unwrap_or(json!("")),"why":raw.get("why").cloned().unwrap_or(json!("")),"evidence":ev,"result":"rejected"});
        let result = (|| -> std::result::Result<(), String> {
            if index >= 3 { return Err("over the limit of 3".into()); }
            if array(&ev).is_empty() { return Err("no evidence".into()); }
            let items = evidence(&ev, digest);
            if items.is_empty() { return Err("unknown evidence".into()); }
            let trusted = items.into_iter().filter(|i| trusted(i)).collect::<Vec<_>>();
            if trusted.is_empty() { return Err("evidence is not from the user or a confirmed result".into()); }
            let t = text(raw, "text");
            if trim(t).is_empty() { return Err("missing text".into()); }
            if matches("OPEN_QUESTION", t) { return Err("an open question, not a fact".into()); }
            if !mentions(&trusted.iter().map(|i|text(i,"text")).collect::<Vec<_>>(), t) {
                return Err("cited evidence does not mention it".into());
            }
            let convert = |e: Error| if e.status < 500 {
                e.message.strip_prefix("Not proposed: ").or_else(|| e.message.strip_prefix("Not saved: ")).unwrap_or(&e.message).trim_end_matches('.').into()
            } else { format!("failed: {e}") };
            if trusted.iter().all(|i| i["source"] == "user" && (i["kind"] == "correction" || i["kind"] == "preference")) {
                let result = profile.learn(&raw["text"], &raw["why"], Meta { agent_id:Some(agent.id.clone()), from:Some(agent.name.clone()), dream_id:Some(dream_id.into()) }).map_err(convert)?;
                if !result.added { return Err("the profile already says it".into()); }
                op["entryId"] = result.entry.id.into();
                op["result"] = json!("applied");
            } else {
                let p = profile.propose(&json!({"kind":"dream","text":raw["text"],"why":raw.get("why").cloned().unwrap_or(json!("")),"agentId":agent.id,"from":agent.name,"dreamId":dream_id})).map_err(convert)?;
                op["proposalId"] = p["id"].clone();
                op["result"] = json!("proposed");
            }
            Ok(())
        })();
        if let Err(e) = result { op["reason"] = e.into(); }
        op
    }).collect()
}

pub fn judge_corrections(reply: &Value, digest: &Value, memory: &[Entry]) -> Value {
    let mut seen = HashSet::new();
    let mut corrections = 0;
    let mut repeats = 0;
    for c in array(&reply["corrections"]) {
        let Some(item) = array(&digest["items"])
            .iter()
            .find(|i| i["id"] == c["digestId"])
        else {
            continue;
        };
        if item["source"] != "user" || !seen.insert(text(item, "id")) {
            continue;
        }
        let repeat = memory.iter().any(|e| {
            c["matchesMemoryId"] == e.id && e.created_at < item["ts"].as_i64().unwrap_or(0)
        });
        if repeat {
            repeats += 1;
        }
        if repeat || item["kind"] == "correction" {
            corrections += 1;
        }
    }
    json!({"corrections":corrections,"repeats":repeats})
}
