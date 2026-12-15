//! ACH-203/204: engine_usage uses the footer's tracker and the paired machines' readers.
//! Listing teammates and handing off work only consult cached readings.
use super::{comms::CommsHooks, usage_tracker::UsageTracker};
use crate::state::{
    js,
    mailbox::{shares_project, MailError},
    store::Store,
};
use futures_util::future::join_all;
use podcode_core::agent_rules::engine_label;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

const ENGINES: [&str; 4] = ["claude", "codex", "orcacode", "antigravity"];

fn limit_name(minutes: i64, model: Option<&str>) -> String {
    let name = match minutes {
        300 => "5-hour limit".into(),
        1440 => "Daily limit".into(),
        10080 => "Weekly limit".into(),
        43200 => "Monthly limit".into(),
        m if m % 60 == 0 => format!("{}h limit", m / 60),
        m => format!("{m}m limit"),
    };
    match model.filter(|m| !m.is_empty()) {
        Some(m) => format!("{m} {}", name.to_ascii_lowercase()),
        None => name,
    }
}

fn summary(
    engine: &str,
    reading: Option<&Value>,
    now: i64,
    has_reader: bool,
    machine: Option<(&str, &str)>,
) -> Value {
    let iso = |ms: Option<i64>| ms.map(|ms| js::iso_time(ms as f64));
    let mut result = json!({"engine": engine, "machine": machine.map(|(_, name)|name), "state":"unread",
        "windows":[], "worstPercent":null, "atLimit":false, "resetsAt":null,
        "updatedAt":iso(reading.and_then(|r| r["updatedAt"].as_i64()))});
    if let Some((id, _)) = machine {
        result["machineId"] = json!(id);
    }
    if !has_reader {
        result["state"] = json!("no-reader");
        result["error"] = json!("No usage reader for this engine.");
        return result;
    }
    let Some(reading) = reading else {
        return result;
    };
    if js::truthy(reading.get("unavailable")) {
        result["state"] = json!("signed-out");
        result["error"] = json!(reading["error"]
            .as_str()
            .unwrap_or("Signed out, or no subscription usage on this account."));
        return result;
    }
    let mut windows = Vec::new();
    let mut worst: Option<f64> = None;
    // A full window with no known reset takes precedence over every dated reset.
    let mut full: Option<Option<i64>> = None;
    for w in reading["windows"].as_array().into_iter().flatten() {
        let (Some(percent), Some(minutes)) = (w["usedPercent"].as_f64(), w["minutes"].as_i64())
        else {
            continue;
        };
        let reset = w["resetsAt"].as_i64();
        let model = w["model"].as_str().filter(|m| !m.is_empty());
        let mut view = json!({"limit":limit_name(minutes,model),"minutes":minutes,"usedPercent":w["usedPercent"],"resetsAt":iso(reset)});
        if let Some(m) = model {
            view["model"] = json!(m);
        }
        if reset.is_some_and(|at| at <= now) {
            view["resetPassed"] = json!(true);
        } else {
            worst = Some(worst.map_or(percent, |old| old.max(percent)));
            if percent >= 100.0
                && full.is_none_or(|old| old.is_some() && (reset.is_none() || reset > old))
            {
                full = Some(reset);
            }
        }
        windows.push(view);
    }
    let error = reading["error"].as_str().filter(|s| !s.is_empty());
    result["state"] = json!(if windows.is_empty() && error.is_some() {
        "error"
    } else {
        "ok"
    });
    if let Some(error) = error {
        result["error"] = json!(error);
    }
    result["windows"] = Value::Array(windows);
    result["worstPercent"] = json!(worst);
    result["atLimit"] = json!(full.is_some());
    result["resetsAt"] = json!(iso(full.flatten()));
    result
}

const REREAD_MS: i64 = 15 * 60_000;
const PAIRED_FRESH_MS: i64 = 5 * 60_000;

#[derive(Default)]
struct Refresh {
    local: HashMap<String, i64>,
    paired: Option<i64>,
    refreshing_peers: bool,
    asked: HashMap<(String, String), i64>,
}

type PairedCache = HashMap<(String, String), (String, Value)>;

#[derive(Clone)]
pub struct Board {
    tracker: Arc<UsageTracker>,
    paired: Arc<Mutex<PairedCache>>,
    refresh: Arc<Mutex<Refresh>>,
}
impl Board {
    pub fn new(tracker: Arc<UsageTracker>) -> Self {
        Self {
            tracker,
            paired: Default::default(),
            refresh: Default::default(),
        }
    }

    /// A local turn can hit a limit between provider reads (manager.ts onTurnEnd).
    pub fn note_antigravity_text(&self, text: &str, now: i64) {
        if let Some(limit) = crate::usage::parse_antigravity_quota_text(text, now) {
            self.tracker.note_limit("antigravity", limit, now);
        }
    }

    pub async fn read(
        &self,
        hooks: &dyn CommsHooks,
        engines: &Value,
        filter: Option<&Value>,
    ) -> Result<Value, MailError> {
        if filter.is_some_and(|v| !v.as_str().is_some_and(|s| ENGINES.contains(&s))) {
            return Err(MailError {
                status: 400,
                message: format!("engine must be one of {}.", ENGINES.join(", ")),
            });
        }
        let wanted = |e: &str| filter.is_none_or(|v| v == e);
        let local = ENGINES
            .into_iter()
            .filter(|e| wanted(e) && js::truthy(engines[*e].get("available")));
        let mut rows = join_all(local.map(|e| async move {
            let has = self.tracker.has(e, engines);
            let reading = if has {
                Some(self.tracker.usage(e, false).await)
            } else {
                None
            };
            summary(e, reading.as_ref(), self.tracker.now(), has, None)
        }))
        .await;
        rows.extend(self.read_paired(hooks, filter).await);
        Ok(json!({"engines":rows}))
    }

    async fn read_paired(&self, hooks: &dyn CommsHooks, filter: Option<&Value>) -> Vec<Value> {
        let wanted = |e: &str| filter.is_none_or(|v| v == e);
        let machines = hooks.usage_machines();
        let mut reads = Vec::new();
        for machine in &machines {
            let (Some(id), Some(name)) = (machine["id"].as_str(), machine["name"].as_str()) else {
                continue;
            };
            for engine in machine["engines"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .filter(|e| wanted(e))
            {
                reads.push(async move {
                    self.refresh
                        .lock()
                        .unwrap()
                        .asked
                        .insert((id.into(), engine.into()), self.tracker.now());
                    let reading = hooks.read_usage(id, engine).await;
                    let mut row = summary(
                        engine,
                        reading.as_ref().ok(),
                        self.tracker.now(),
                        !matches!(&reading,Err(e) if e.status == 404),
                        Some((id, name)),
                    );
                    match reading {
                        Ok(data) => {
                            self.paired
                                .lock()
                                .unwrap()
                                .insert((id.into(), engine.into()), (name.into(), data));
                        }
                        Err(e) if e.status != 404 => {
                            row["state"] = json!("unreachable");
                            row["error"] = json!(if e.message.is_empty() {
                                format!("{name} did not answer.")
                            } else {
                                e.message
                            });
                        }
                        _ => {}
                    }
                    row
                });
            }
        }
        join_all(reads).await
    }

    fn cached(&self, engines: &Value, engine: &str, machine: Option<&str>) -> Value {
        let now = self.tracker.now();
        if let Some(id) = machine {
            let cache = self.paired.lock().unwrap();
            let reading = cache.get(&(id.into(), engine.into()));
            return summary(
                engine,
                reading.map(|(_, data)| data),
                now,
                true,
                reading.map(|(name, _)| (id, name.as_str())),
            );
        }
        summary(
            engine,
            self.tracker.cached(engine).as_ref(),
            now,
            self.tracker.has(engine, engines),
            None,
        )
    }

    /// Claim prompts use the same cached limit as handoff warnings. Unknown usage has room.
    pub fn at_limit(&self, engines: &Value, engine: &str, machine: Option<&str>) -> bool {
        self.cached(engines, engine, machine)["atLimit"] == true
    }

    // Claim passes never await a reader in the turn loop. Reserve a stale local reading once
    // per engine. UsageTracker coalesces overlapping probes, including explicit footer reads.
    pub fn reserve_reread(&self, engines: &Value, engine: &str) -> bool {
        if !self.at_limit(engines, engine, None) {
            return false;
        }
        let now = self.tracker.now();
        if self
            .tracker
            .cached(engine)
            .and_then(|v| v["updatedAt"].as_i64())
            .is_some_and(|at| now - at <= REREAD_MS)
        {
            return false;
        }
        let mut refresh = self.refresh.lock().unwrap();
        if refresh
            .local
            .get(engine)
            .is_some_and(|at| now - at < REREAD_MS)
        {
            return false;
        }
        refresh.local.insert(engine.into(), now);
        true
    }

    pub async fn limit_lifted(&self, engine: &str) -> bool {
        let reading = self.tracker.usage(engine, false).await;
        summary(engine, Some(&reading), self.tracker.now(), true, None)["atLimit"] != true
    }

    /// A claim pass checks only paired agents. Do not probe a local engine to populate the
    /// paired cache. An unreachable peer or a missing reader counts as an attempt too.
    pub async fn refresh_peers(&self, hooks: &dyn CommsHooks) {
        let agents = hooks.pairing().await.agents;
        let now = self.tracker.now();
        {
            let mut refresh = self.refresh.lock().unwrap();
            if refresh.refreshing_peers || refresh.paired.is_some_and(|at| now - at < 60_000) {
                return;
            }
            let stale = agents.iter().any(|agent| {
                let machine = agent["id"]
                    .as_str()
                    .and_then(podcode_core::remote_view::split_remote_id)
                    .map(|(id, _)| id)
                    .or_else(|| agent["machine"]["id"].as_str().map(str::to_owned));
                let (Some(machine), Some(engine)) = (machine, agent["engine"].as_str()) else {
                    return false;
                };
                refresh
                    .asked
                    .get(&(machine, engine.into()))
                    .is_none_or(|at| now - at > PAIRED_FRESH_MS)
            });
            if !stale {
                return;
            }
            refresh.paired = Some(now);
            refresh.refreshing_peers = true;
        }
        self.read_paired(hooks, None).await;
        self.refresh.lock().unwrap().refreshing_peers = false;
    }

    pub fn field(&self, engines: &Value, engine: &str, machine: Option<&str>) -> Value {
        let row = self.cached(engines, engine, machine);
        if row["state"] != "ok" {
            return json!({"state":row["state"]});
        }
        let Some(percent) = row["worstPercent"].as_f64() else {
            return json!({"state":"unread"});
        };
        let mut field = json!({"percent":(percent + 0.5).floor() as i64,"atLimit":row["atLimit"]});
        if row["resetsAt"].is_string() {
            field["resetsAt"] = row["resetsAt"].clone();
        }
        field
    }

    pub fn note(
        &self,
        engines: &Value,
        store: &Store,
        to: &Value,
        from: &str,
        machine: Option<&str>,
    ) -> Option<String> {
        let engine = to["engine"].as_str()?;
        let row = self.cached(
            engines,
            engine,
            machine.or_else(|| to["machine"]["id"].as_str()),
        );
        if row["atLimit"] != true {
            return None;
        }
        let limit = row["windows"]
            .as_array()?
            .iter()
            .find(|w| {
                w["usedPercent"].as_f64().is_some_and(|p| p >= 100.0)
                    && w["resetPassed"] != true
                    && w["resetsAt"] == row["resetsAt"]
            })
            .and_then(|w| w["limit"].as_str())
            .unwrap_or("usage limit");
        let until = row["resetsAt"].as_str().map_or_else(
            || "with no reset time given".to_string(),
            |s| format!("until it resets at {s}"),
        );
        let on = row["machine"]
            .as_str()
            .map_or_else(String::new, |s| format!(" on {s}"));
        let mut candidates: Vec<_> = store
            .agents()
            .filter(|a| {
                a["id"] != to["id"]
                    && a["id"] != from
                    && a["role"] != "super"
                    && a["role"] == to["role"]
                    && (machine.is_some() || shares_project(a, to))
                    && !js::truthy(a.get("stoppedByUser"))
                    && self.cached(
                        engines,
                        a["engine"].as_str().unwrap_or_default(),
                        a["machine"]["id"].as_str(),
                    )["atLimit"]
                        != true
            })
            .collect();
        candidates.sort_by_key(|a| a["status"] == "working");
        let room = candidates
            .iter()
            .take(3)
            .map(|a| {
                format!(
                    "{} ({})",
                    a["name"].as_str().unwrap_or_default(),
                    engine_label(a["engine"].as_str().unwrap_or_default())
                )
            })
            .collect::<Vec<_>>();
        let choices = if room.is_empty() {
            "No teammate is on an engine with room now.".to_owned()
        } else {
            format!("On an engine with room: {}.", room.join(", "))
        };
        Some(format!(
            "{}'s engine, {}{on}, is at its {limit} {until}: the work waits until then. {choices}",
            to["name"].as_str()?,
            engine_label(engine)
        ))
    }
}

#[cfg(test)]
#[path = "engine_usage_tests.rs"]
mod tests;
