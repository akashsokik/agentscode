//! One model pass. R10 supplies the model implementation; this module never launches a provider.
use super::*;
use super::{
    apply::*,
    digest::{array, build_digest, render_item, text, trusted, DIGEST_LIMIT},
    homes::{AgentHomes, Entry, SOUL_LIMIT},
    profile::ProfileStore,
    records::*,
};
use serde_json::json;
use std::{future::Future, pin::Pin, time::Duration};
pub const DREAM_TIMEOUT_MS: u64 = 300_000;
pub struct ModelRequest<'a> {
    pub agent: &'a Agent,
    pub prompt: String,
    pub cwd: PathBuf,
}
#[derive(Clone, Debug)]
pub struct ModelResult {
    pub text: String,
    pub tokens: Option<u64>,
    pub cost_usd: Option<f64>,
}
/// Adapter contract: use this agent's engine/account, cancel the child on future drop, and never
/// fall back to another provider. Tests inject a fake; R10's claude-worker implements production.
pub trait Model: Send + Sync {
    fn run<'a>(
        &'a self,
        request: ModelRequest<'a>,
    ) -> Pin<Box<dyn Future<Output = Result<ModelResult>> + Send + 'a>>;
}
pub struct Prompt<'a> {
    pub agent: &'a Agent,
    pub soul: &'a str,
    pub soul_cut: bool,
    pub memory: &'a [Entry],
    pub digest: &'a Value,
    pub rejected_soul: Option<&'a Value>,
    pub consolidate: bool,
    pub profile: Option<&'a [Entry]>,
}
pub fn prompt(p: &Prompt<'_>) -> String {
    let mut s = include_str!("prompt-rules.txt")
        .trim_end_matches('\n')
        .replace("__AGENT__", &p.agent.name);
    if p.soul_cut {
        s.push_str("\n- soul.md is longer than the 8000 characters shown here, so do not propose a soul change: soul is null.");
    }
    if p.consolidate {
        s.push_str("\n- Memory is over its limit (about 8000 characters). Merge and remove entries before adding any; an update or merge that makes memory shorter is allowed.");
    }
    if let Some(r) = p.rejected_soul {
        s.push_str(&format!("\n- The user rejected this soul.md proposal last time ({}). Do not propose it again:\n<rejected>{}</rejected>",text(r,"reason"),text(r,"text")));
    }
    s.push_str(&format!(
        "\n\nsoul.md:\n<soul>{}</soul>\n\nmemory.md, oldest first:\n",
        if p.soul.is_empty() { "(empty)" } else { p.soul }
    ));
    if p.memory.is_empty() {
        s.push_str("(empty)");
    } else {
        s.push_str(
            &p.memory
                .iter()
                .map(|m| {
                    format!(
                        "- [{}] (saved {}{}) {}{}",
                        m.id,
                        if m.created_at != 0 {
                            super::digest::stamp(m.created_at)
                        } else {
                            "at an unknown time".into()
                        },
                        if m.dream_id.is_some() {
                            " by a dream"
                        } else {
                            ""
                        },
                        m.text,
                        m.why
                            .as_ref()
                            .map(|w| format!(" (why: {w})"))
                            .unwrap_or_default()
                    )
                })
                .collect::<Vec<_>>()
                .join("\n"),
        );
    }
    if let Some(profile) = p.profile {
        s.push_str("\n\nuser.md, shared by every agent:\n");
        s.push_str(&if profile.is_empty() {
            "(empty)".into()
        } else {
            profile
                .iter()
                .map(|e| format!("- {}", e.text))
                .collect::<Vec<_>>()
                .join("\n")
        });
    }
    s.push_str("\n\nDigest of the session:\n");
    s.push_str(
        &array(&p.digest["items"])
            .iter()
            .map(render_item)
            .collect::<Vec<_>>()
            .join("\n"),
    );
    s.push_str("\n\nReply with exactly this shape:\n{\"memory\":[{\"op\":\"add|update|merge|remove\",\"ids\":[\"<memory id>\"],\"text\":\"<the entry>\",\"why\":\"<why it matters>\",\"evidence\":[\"d1\"]}],\"user\":[{\"text\":\"<a fact about the user>\",\"why\":\"<why it matters>\",\"evidence\":[\"d1\"]}],\"soul\":null,\"diary\":\"<3 to 6 short lines on the session>\",\"corrections\":[{\"digestId\":\"d1\",\"matchesMemoryId\":null}]}\nFor soul, use {\"proposal\":\"<the whole new soul.md>\",\"why\":\"...\",\"evidence\":[\"d1\"]} or null.");
    s
}
#[derive(Debug)]
pub struct Outcome {
    pub record: Value,
    pub digest: Value,
    pub applied: Option<Applied>,
    pub proposal: Option<Value>,
    pub memory_hash: String,
}
pub struct Options<'a> {
    pub homes: &'a AgentHomes,
    pub agent: &'a Agent,
    pub entries: &'a [Value],
    pub model: &'a dyn Model,
    pub reason: &'a str,
    pub state: &'a Value,
    pub still_there: &'a (dyn Fn() -> bool + Sync),
    pub profile: Option<&'a ProfileStore>,
    pub timeout: Duration,
}
pub async fn dream(o: &Options<'_>) -> Result<Option<Outcome>> {
    let started = o.homes.runtime.now();
    let id = new_dream_id(o.homes.runtime.as_ref(), started);
    let mut cursor = json!({});
    if let Some(v) = o.state.get("lastEntryId") {
        cursor["entryId"] = v.clone();
    }
    if let Some(v) = o.state.get("lastDreamAt") {
        cursor["after"] = v.clone();
    }
    let digest = build_digest(o.entries, &cursor, DIGEST_LIMIT);
    let soul_raw = o.homes.soul_file(o.agent)?;
    let soul = slice(trim(&soul_raw), SOUL_LIMIT);
    let memory = o.homes.memory(o.agent)?;
    let base = |status: &str| json!({"id":id,"agentId":o.agent.id,"at":started,"reason":o.reason,"status":status,"ops":[],"diary":"","metrics":{"digestItems":array(&digest["items"]).len(),"corrections":0,"repeatCorrections":0,"failedTurns":digest["failedTurns"],"turns":digest["turns"],"durationMs":o.homes.runtime.now()-started}});
    if !array(&digest["items"]).iter().any(trusted) {
        let mut record = base("nothing");
        record["diary"] = json!(if array(&digest["items"]).is_empty() {
            "Nothing in this session to learn from."
        } else {
            "Nothing the user said or approved in this session, so nothing to learn from."
        });
        let memory = o.homes.memory_text(o.agent)?;
        record["metrics"]["memoryChars"] = json!(len(&memory));
        return Ok(Some(Outcome {
            record,
            digest,
            applied: None,
            proposal: None,
            memory_hash: hash(&memory),
        }));
    }
    let profile = o.profile.map(ProfileStore::entries);
    let prompt = prompt(&Prompt {
        agent: o.agent,
        soul: &soul,
        soul_cut: len(trim(&soul_raw)) > SOUL_LIMIT,
        memory: &memory,
        digest: &digest,
        rejected_soul: o.state.get("rejectedSoul"),
        consolidate: o.state["consolidate"].as_bool() == Some(true),
        profile: profile.as_deref(),
    });
    let response = tokio::time::timeout(
        o.timeout,
        o.model.run(ModelRequest {
            agent: o.agent,
            prompt,
            cwd: o.homes.path(&o.agent.id)?,
        }),
    )
    .await
    .map_err(|_| Error::new(500, "The dream took too long and was stopped."))
    .and_then(|r| r)
    .and_then(|r| parse_reply(&r.text).map(|reply| (r, reply)));
    let (result, reply) = match response {
        Ok(r) => r,
        Err(e) => {
            let mut record = base("failed");
            record["error"] = clip(&e.message, 300, "...").into();
            return Ok(Some(Outcome {
                record,
                digest,
                applied: None,
                proposal: None,
                memory_hash: hash(&o.homes.memory_text(o.agent)?),
            }));
        }
    };
    if !(o.still_there)() {
        return Ok(None);
    }
    // No await below: a single owner serializes all memory/profile mutations with this section.
    let applied = apply_dream(o.homes, o.agent, &reply, &digest, &id)?;
    let profile_ops = o
        .profile
        .map(|p| apply_profile(p, o.agent, &reply, &digest, &id))
        .unwrap_or_default();
    let judged = judge_corrections(&reply, &digest, &memory);
    let mut soul_result = None;
    let mut proposal = None;
    if reply["soul"].is_object() {
        let r = &reply["soul"];
        let ev = r.get("evidence").cloned().unwrap_or(json!([]));
        let problem = if pending_proposal(o.homes, o.agent)?.is_some() {
            Some("another soul proposal is still waiting for you".into())
        } else {
            soul_problem(&soul_raw, text(r, "proposal"), &ev, &digest)
        };
        if let Some(problem) = problem {
            soul_result = Some(json!({"status":"invalid","why":problem}));
        } else {
            let p = json!({"text":trim(text(r,"proposal")),"why":r.get("why").cloned().unwrap_or(json!("")),"at":o.homes.runtime.now(),"dreamId":id,"evidence":ev,"current":trim(&soul_raw),"stale":false});
            write_proposal(o.homes, o.agent, &p, &hash(&soul_raw))?;
            soul_result = Some(json!({"status":"pending","why":p["why"]}));
            proposal = Some(p);
        }
    }
    let memory_text = o.homes.memory_text(o.agent)?;
    let learned = profile_ops.iter().any(|o| o["result"] != "rejected");
    let status = if applied.status == "rolled-back" {
        "rolled-back"
    } else if applied.status == "applied" || proposal.is_some() || learned {
        "applied"
    } else {
        "nothing"
    };
    let mut record = base(status);
    record["metrics"]["corrections"] = judged["corrections"].clone();
    record["metrics"]["repeatCorrections"] = judged["repeats"].clone();
    if let Some(tokens) = result.tokens {
        record["metrics"]["tokens"] = json!(tokens);
    }
    if let Some(cost) = result.cost_usd {
        record["metrics"]["costUsd"] = json!(cost);
    }
    record["metrics"]["memoryChars"] = json!(len(&memory_text));
    record["ops"] = json!(applied.ops);
    record["diary"] = text(&reply, "diary")
        .split('\n')
        .map(trim)
        .filter(|l| !l.is_empty())
        .take(6)
        .collect::<Vec<_>>()
        .join("\n")
        .into();
    if let Some(reason) = &applied.rollback {
        record["error"] = format!("Rolled back: {reason}.").into();
    }
    if let Some(soul) = soul_result {
        record["soul"] = soul;
    }
    if !profile_ops.is_empty() {
        record["profile"] = json!(profile_ops);
    }
    Ok(Some(Outcome {
        record,
        digest,
        applied: Some(applied),
        proposal,
        memory_hash: hash(&memory_text),
    }))
}
