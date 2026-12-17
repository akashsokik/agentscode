use super::words::same_fact;
use super::{
    homes::{check_entry, nonempty, parse_entries, render_entry, Change, Entry},
    *,
};
use serde_json::json;
use std::sync::{Arc, Mutex};
pub const PROFILE_LIMIT: usize = 6000;
pub const PROPOSALS_MAX: usize = 20;
const REJECTED_MAX: usize = 200;
pub fn render_profile(entries: &[Entry]) -> String {
    let mut s="# About the user\n\nPodCode keeps this file and gives it to every agent. Agents add what they learn about you; edit or delete entries in the app (About you, in the sidebar). A hand edit here must keep each entry under its \"## <id> (<time>)\" heading: lines outside an entry are dropped on the next write.\n".to_owned();
    for e in entries {
        render_entry(&mut s, e, true);
    }
    s
}
pub fn parse_profile(text: &str) -> Vec<Entry> {
    parse_entries(text, true)
}
pub fn cap_profile(entries: &[Entry]) -> (Vec<Entry>, usize) {
    let mut kept = entries.len();
    while kept > 0 && len(&render_profile(&entries[..kept])) > PROFILE_LIMIT {
        kept -= 1;
    }
    (entries[..kept].to_vec(), entries.len() - kept)
}
#[derive(Default, Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Meta {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dream_id: Option<String>,
}
#[derive(Default, Clone, Debug, Serialize, Deserialize)]
pub struct Proposals {
    pub pending: Vec<Value>,
    pub rejected: Vec<Value>,
}
pub struct ProfileStore {
    pub dir: PathBuf,
    pub runtime: Arc<dyn Runtime>,
    // Concurrent dreams and decisions share the same proposals file. Serialize its
    // read/check/write so a second scan cannot duplicate or revive a proposal.
    proposal_writes: Mutex<()>,
}
impl ProfileStore {
    pub fn new(dir: PathBuf, runtime: Arc<dyn Runtime>) -> Self {
        Self {
            dir,
            runtime,
            proposal_writes: Mutex::new(()),
        }
    }
    /// user.md's entries, parsed again only when the file changed (ACH-570).
    pub fn entries(&self) -> Vec<Entry> {
        crate::file_cache::shared().read_or(&self.dir.join("user.md"), parse_profile, Vec::new).map(|entries| entries.as_ref().clone()).unwrap_or_default()
    }
    pub fn view(&self) -> Value {
        self.view_with_entries(&self.entries())
    }
    /// Build the event from the exact entries read for a prompt or snapshot.
    pub fn view_with_entries(&self, entries: &[Entry]) -> Value {
        json!({"entries":entries,"proposals":self.proposals(),"file":self.dir.join("user.md")})
    }
    pub fn add(&self, text: &Value, why: &Value, meta: Meta) -> Result<Change> {
        let (text, why) = check_entry(text, why)?;
        let mut entries = self.entries();
        if let Some(entry) = entries.iter().find(|e| e.text == text) {
            return Ok(Change {
                entry: entry.clone(),
                added: false,
                entries,
            });
        }
        let mut entry = Entry::new(
            fresh(self.runtime.as_ref(), entries.iter().map(|e| e.id.clone())),
            text,
            why,
            self.runtime.now(),
            meta.dream_id.as_deref(),
        );
        entry.agent_id = meta.agent_id.filter(|s| !s.is_empty());
        entry.from = meta.from.and_then(|s| nonempty(flat(&s)));
        entries.push(entry.clone());
        self.write(&entries, Some("The user profile is full"))?;
        Ok(Change {
            entry,
            added: true,
            entries,
        })
    }
    pub fn learn(&self, text: &Value, why: &Value, meta: Meta) -> Result<Change> {
        let _guard = self.proposal_writes.lock().unwrap();
        let (t, _) = check_entry(text, why)?;
        let entries = self.entries();
        if let Some(e) = entries.iter().find(|e| e.text == t) {
            return Ok(Change {
                entry: e.clone(),
                added: false,
                entries,
            });
        }
        if let Some(p) = self.proposal_problem(&t) {
            if p == "the profile already says it" || p == "the user rejected it before" {
                return Err(Error::new(409, format!("Not saved: {p}.")));
            }
        }
        let result = self.add(text, why, meta)?;
        let mut stored = self.stored();
        let before = stored.pending.len();
        stored.pending.retain(|p| !matches_text(p, &t));
        if before != stored.pending.len() {
            self.save(&stored)?;
        }
        Ok(result)
    }
    pub fn update(&self, id: &str, text: &Value, why: Option<&Value>) -> Result<Change> {
        let mut entries = self.entries();
        let i = entries
            .iter()
            .position(|e| e.id == id)
            .ok_or_else(|| Error::new(404, "That profile entry is gone."))?;
        let (t, w) = check_entry(text, why.unwrap_or(&serde_json::to_value(&entries[i].why)?))?;
        if entries.iter().any(|e| e.id != id && e.text == t) {
            return Err(Error::new(409, "Another profile entry already says that."));
        }
        entries[i].text = t;
        entries[i].why = nonempty(w);
        let entry = entries[i].clone();
        self.write(&entries, Some("That would make the user profile too long"))?;
        Ok(Change {
            entry,
            added: false,
            entries,
        })
    }
    pub fn forget(&self, id: &str) -> Result<Change> {
        let mut entries = self.entries();
        let i = entries
            .iter()
            .position(|e| e.id == trim(id))
            .ok_or_else(|| Error::new(404, "No profile entry with that id."))?;
        let entry = entries.remove(i);
        self.write(&entries, None)?;
        Ok(Change {
            entry,
            added: false,
            entries,
        })
    }
    pub fn stored(&self) -> Proposals {
        let raw: Value = serde_json::from_str(&read(&self.dir.join("user.proposals.json")))
            .unwrap_or(Value::Null);
        Proposals {
            pending: raw["pending"].as_array().cloned().unwrap_or_default(),
            rejected: raw["rejected"].as_array().cloned().unwrap_or_default(),
        }
    }
    pub fn proposals(&self) -> Vec<Value> {
        self.stored().pending
    }
    pub fn rejected(&self) -> Vec<String> {
        self.stored()
            .rejected
            .iter()
            .map(|r| r["text"].as_str().unwrap_or("").to_owned())
            .collect()
    }
    fn save(&self, stored: &Proposals) -> Result<()> {
        json_file(
            &self.dir.join("user.proposals.json"),
            &serde_json::to_value(stored)?,
            false,
            true,
        )
    }
    pub fn proposal_problem(&self, text: &str) -> Option<String> {
        let stored = self.stored();
        if self
            .entries()
            .iter()
            .any(|e| e.text == text || same_fact(&e.text, text))
        {
            return Some("the profile already says it".into());
        }
        if stored.pending.iter().any(|p| matches_text(p, text)) {
            return Some("already waiting for approval".into());
        }
        if stored.rejected.iter().any(|p| matches_text(p, text)) {
            return Some("the user rejected it before".into());
        }
        if stored.pending.len() >= PROPOSALS_MAX {
            return Some("20 proposals are already waiting".into());
        }
        None
    }
    pub fn propose(&self, draft: &Value) -> Result<Value> {
        let _guard = self.proposal_writes.lock().unwrap();
        let (text, why) = check_entry(&draft["text"], &draft["why"])?;
        if let Some(p) = self.proposal_problem(&text) {
            return Err(Error::new(409, format!("Not proposed: {p}.")));
        }
        let mut stored = self.stored();
        let id = fresh(
            self.runtime.as_ref(),
            stored
                .pending
                .iter()
                .map(|p| p["id"].as_str().unwrap_or("").to_owned()),
        );
        let mut p = json!({"id":id,"kind":draft["kind"],"text":text});
        if !why.is_empty() {
            p["why"] = why.into();
        }
        p["at"] = json!(self.runtime.now().div_euclid(1000) * 1000);
        for key in ["agentId", "from", "dreamId"] {
            let s = if key == "from" {
                flat(&string(&draft[key]))
            } else {
                draft[key].as_str().unwrap_or("").into()
            };
            if !s.is_empty() {
                p[key] = s.into();
            }
        }
        if draft["sources"].as_array().is_some_and(|a| !a.is_empty()) {
            p["sources"] = draft["sources"].clone();
        }
        stored.pending.push(p.clone());
        self.save(&stored)?;
        Ok(p)
    }
    pub fn decide(&self, id: &str, accept: bool) -> Result<Value> {
        let _guard = self.proposal_writes.lock().unwrap();
        let mut stored = self.stored();
        let proposal = stored
            .pending
            .iter()
            .find(|p| p["id"] == id)
            .cloned()
            .ok_or_else(|| Error::new(404, "That proposal is gone."))?;
        let mut result = json!({"proposal":proposal});
        if accept {
            let meta = serde_json::from_value(proposal.clone())?;
            result["entry"] =
                serde_json::to_value(self.add(&proposal["text"], &proposal["why"], meta)?.entry)?;
        } else {
            stored
                .rejected
                .push(json!({"text":proposal["text"],"at":self.runtime.now()}));
            if stored.rejected.len() > REJECTED_MAX {
                stored
                    .rejected
                    .drain(..stored.rejected.len() - REJECTED_MAX);
            }
        }
        stored.pending.retain(|p| p["id"] != id);
        self.save(&stored)?;
        Ok(result)
    }
    pub fn drop_from_dream(&self, id: &str) -> Result<usize> {
        let _guard = self.proposal_writes.lock().unwrap();
        let mut stored = self.stored();
        let before = stored.pending.len();
        stored.pending.retain(|p| p["dreamId"] != id);
        let gone = before - stored.pending.len();
        if gone > 0 {
            self.save(&stored)?;
        }
        Ok(gone)
    }
    fn write(&self, entries: &[Entry], over: Option<&str>) -> Result<()> {
        let text = render_profile(entries);
        if let Some(over) = over {
            if len(&text) > PROFILE_LIMIT && len(&text) > len(&render_profile(&self.entries())) {
                return Err(Error::new(400,format!("{over} (about 6000 characters). Delete or shorten entries in About you, in the sidebar, then try again.")));
            }
        }
        atomic(&self.dir.join("user.md"), text)
    }
}
fn matches_text(v: &Value, text: &str) -> bool {
    v["text"]
        .as_str()
        .is_some_and(|s| s == text || same_fact(s, text))
}
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentMemory {
    pub agent_id: String,
    pub agent_name: String,
    pub entries: Vec<Entry>,
}
pub fn find_promotions(memories: &[AgentMemory], profile: &ProfileStore) -> Vec<Value> {
    let mut used = std::collections::HashSet::<(String, String)>::new();
    let mut drafts = vec![];
    for (i, mine) in memories.iter().enumerate() {
        for entry in &mine.entries {
            if used.contains(&(mine.agent_id.clone(), entry.id.clone())) {
                continue;
            }
            let mut group = vec![(mine, entry)];
            for other in &memories[i + 1..] {
                if other.agent_id == mine.agent_id {
                    continue;
                }
                if let Some(e) = other.entries.iter().find(|e| {
                    !used.contains(&(other.agent_id.clone(), e.id.clone()))
                        && same_fact(&entry.text, &e.text)
                }) {
                    group.push((other, e));
                }
            }
            if group.len() < 2 {
                continue;
            }
            let text = &group
                .iter()
                .min_by_key(|(_, e)| len(&e.text))
                .unwrap()
                .1
                .text;
            if profile.proposal_problem(text).is_some() {
                continue;
            }
            for (owner, e) in &group {
                used.insert((owner.agent_id.clone(), e.id.clone()));
            }
            let names = group
                .iter()
                .map(|(m, _)| m.agent_name.as_str())
                .collect::<Vec<_>>();
            drafts.push(json!({"kind":"promotion","text":text,"why":format!("{} and {} each remembered this.",names[..names.len()-1].join(", "),names[names.len()-1]),"from":names.join(", "),"sources":group.iter().map(|(o,e)|json!({"agentId":o.agent_id,"agentName":o.agent_name,"entryId":e.id,"text":e.text})).collect::<Vec<_>>()}));
        }
    }
    drafts
}
