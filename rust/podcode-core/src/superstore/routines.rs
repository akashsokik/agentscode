//! Routines, the asks to the user, the decision log and the counters (server/superAgent.ts): what
//! the SuperAgent schedules, asks and did, and what its tick reads (ACH-273 takes the tick itself).
//! Local days and routine slots are in the zone of the `now` given: chrono's Local in the app, as
//! `new Date()` reads the machine's zone; a named zone in the tests, so no process-wide TZ is needed.

use super::issues_model::{collapse_space, truthy};
use super::js::{self, js_num, num, set, string};
use super::persist::{quiet_minutes, Stored};
use super::{StoreError, SuperStore};
use chrono::{DateTime, Datelike, NaiveDate, Offset, TimeZone};
use serde_json::{Map, Value};

pub const MAX_ROUTINES: usize = 30;
/// Open asks at once: past this it must wait for answers.
pub const MAX_OPEN_ASKS: usize = 5;

fn is_open(ask: &Value) -> bool {
    ask.get("answeredAt").is_none()
}

/// `${getFullYear()}-${getMonth() + 1}-${getDate()}`: the local day, unpadded.
pub fn local_day<Tz: TimeZone>(now: &DateTime<Tz>) -> String {
    format!("{}-{}-{}", now.year(), now.month(), now.day())
}

/// `new Date(y, m, d, h, min).getTime()`: a local wall time as an instant. In a gap (clocks going
/// forward) it is read with the offset from before the change, as JavaScript does; twice over
/// (clocks going back), the earlier.
fn local_instant<Tz: TimeZone>(zone: &Tz, day: NaiveDate, h: u32, min: u32) -> Option<f64> {
    let naive = day.and_hms_opt(0, 0, 0)? + chrono::Duration::minutes(i64::from(h) * 60 + i64::from(min));
    match zone.from_local_datetime(&naive) {
        chrono::LocalResult::Single(t) => Some(t.timestamp_millis() as f64),
        chrono::LocalResult::Ambiguous(a, b) => Some(a.timestamp_millis().min(b.timestamp_millis()) as f64),
        chrono::LocalResult::None => {
            let before = zone.offset_from_utc_datetime(&(naive - chrono::Duration::days(1)));
            Some((naive - chrono::Duration::seconds(i64::from(before.fix().local_minus_utc()))).and_utc().timestamp_millis() as f64)
        }
    }
}

/// When a routine is due at `now`, or None: daily once its time has passed today and it has not run
/// since; every N hours once N hours have passed since it last ran (or was made).
pub fn routine_due<Tz: TimeZone>(routine: &Value, now: &DateTime<Tz>) -> Option<f64> {
    if !routine.get("enabled").and_then(Value::as_bool).unwrap_or(false) || truthy(routine.get("proposed")) {
        return None;
    }
    let last = routine.get("lastRunAt").filter(|v| !v.is_null()).or_else(|| routine.get("createdAt")).map(|v| js::to_number(Some(v))).unwrap_or(f64::NAN);
    let schedule = routine.get("schedule")?;
    let now_ms = now.timestamp_millis() as f64;
    if string(schedule.get("kind")) == Some("every") {
        let at = last + js::to_number(schedule.get("hours")) * 3_600_000.0;
        return (now_ms >= at).then_some(at);
    }
    let minutes = string(schedule.get("at")).and_then(quiet_minutes)?;
    let slot = local_instant(&now.timezone(), now.date_naive(), minutes / 60, minutes % 60)?;
    (now_ms >= slot && last < slot).then_some(slot)
}

/// A routine's name or instruction: one line, not empty, at most `max` characters.
fn routine_text(raw: Option<&Value>, max: usize, empty: &str) -> Result<String, StoreError> {
    let Some(text) = raw.and_then(Value::as_str) else { return Err(StoreError::new(400, empty)) };
    let text = js::trim(&collapse_space(text)).to_string();
    if text.is_empty() {
        return Err(StoreError::new(400, empty));
    }
    if js::length(&text) > max {
        return Err(StoreError::new(400, format!("Keep it under {max} characters.")));
    }
    Ok(text)
}

/// A schedule as the app or the SuperAgent sent it: daily at "HH:MM", or every 1 to 168 hours.
fn routine_schedule(raw: Option<&Value>) -> Result<Value, StoreError> {
    let s = raw.and_then(Value::as_object);
    let kind = s.and_then(|s| string(s.get("kind")));
    if kind == Some("daily") {
        if let Some(at) = s.and_then(|s| string(s.get("at"))).filter(|at| quiet_minutes(at).is_some()) {
            return Ok(serde_json::json!({ "kind": "daily", "at": js::trim(at) }));
        }
    }
    if kind == Some("every") {
        if let Some(hours) = s.and_then(|s| num(s.get("hours"))).filter(|h| h.fract() == 0.0 && (1.0..=168.0).contains(h)) {
            return Ok(serde_json::json!({ "kind": "every", "hours": js_num(hours) }));
        }
    }
    Err(StoreError::new(400, "A schedule is daily at a time like 09:00, or every 1 to 168 hours."))
}

fn name_key(routine: &Value) -> String {
    routine.get("name").map(js::js_string).unwrap_or_default().to_lowercase()
}

fn find<'a>(list: &'a [Value], id: &str) -> Option<&'a Value> {
    list.iter().find(|v| string(v.get("id")) == Some(id))
}

impl SuperStore {
    fn put_stored(&self, inner: &mut super::Inner, stored: Stored) -> Result<(), StoreError> {
        self.write(inner, &stored)
    }

    /// The user's routine is on at once; one the SuperAgent proposes waits, off, until confirmed.
    pub fn add_routine(&self, input: &Map<String, Value>, by_user: bool, now: f64) -> Result<Value, StoreError> {
        let mut inner = self.lock();
        let mut stored = self.read(&mut inner)?;
        if stored.routines.len() >= MAX_ROUTINES {
            return Err(StoreError::new(409, format!("{MAX_ROUTINES} routines exist already. Remove one first.")));
        }
        let name = routine_text(input.get("name"), 80, "Give the routine a name.")?;
        if stored.routines.iter().any(|r| name_key(r) == name.to_lowercase()) {
            return Err(StoreError::new(409, "A routine with that name exists already."));
        }
        let why = input.get("why").and_then(Value::as_str).filter(|w| !js::trim(w).is_empty()).map(|w| super::issues_model::slice_units(js::trim(&collapse_space(w)), 500).to_string());
        let id: String = self.env.uuid().chars().take(8).collect();
        let instruction = routine_text(input.get("instruction"), 1000, "Say what the SuperAgent should do.")?;
        let schedule = routine_schedule(input.get("schedule"))?;
        let mut r = Map::new();
        set(&mut r, "id", Value::from(id));
        set(&mut r, "name", Value::from(name));
        // An absent project is undefined in TypeScript, which JSON leaves out.
        if let Some(p) = input.get("projectId") {
            set(&mut r, "projectId", p.clone());
        }
        set(&mut r, "instruction", Value::from(instruction));
        set(&mut r, "schedule", schedule);
        set(&mut r, "enabled", Value::Bool(by_user));
        if !by_user {
            set(&mut r, "proposed", Value::Bool(true));
        }
        if let Some(w) = why {
            set(&mut r, "why", Value::from(w));
        }
        set(&mut r, "by", Value::from(if by_user { "user" } else { "super" }));
        set(&mut r, "createdAt", js_num(now));
        let routine = Value::Object(r);
        stored.routines.push(routine.clone());
        self.put_stored(&mut inner, stored)?;
        Ok(routine)
    }

    /// Changes a routine (the user); `confirm` turns a proposal into a routine that runs.
    pub fn update_routine(&self, id: &str, patch: &Map<String, Value>) -> Result<Value, StoreError> {
        let mut inner = self.lock();
        let mut stored = self.read(&mut inner)?;
        let Some(old) = find(&stored.routines, id).cloned() else { return Err(StoreError::new(404, "No routine with that id.")) };
        let mut next = old.as_object().cloned().unwrap_or_default();
        if patch.contains_key("name") {
            let name = routine_text(patch.get("name"), 80, "Give the routine a name.")?;
            set(&mut next, "name", Value::from(name.clone()));
            if stored.routines.iter().any(|r| string(r.get("id")) != Some(id) && name_key(r) == name.to_lowercase()) {
                return Err(StoreError::new(409, "A routine with that name exists already."));
            }
        }
        if patch.contains_key("instruction") {
            set(&mut next, "instruction", Value::from(routine_text(patch.get("instruction"), 1000, "Say what the SuperAgent should do.")?));
        }
        if let Some(p) = patch.get("projectId") {
            set(&mut next, "projectId", p.clone());
        }
        if patch.contains_key("schedule") {
            set(&mut next, "schedule", routine_schedule(patch.get("schedule"))?);
        }
        if patch.get("confirm") == Some(&Value::Bool(true)) {
            js::remove(&mut next, "proposed");
            set(&mut next, "enabled", Value::Bool(true));
        }
        if let Some(enabled) = patch.get("enabled") {
            let Some(on) = enabled.as_bool() else { return Err(StoreError::new(400, "A routine is on or off: true or false.")) };
            if on && truthy(next.get("proposed")) {
                return Err(StoreError::new(409, "Confirm the proposed routine first."));
            }
            set(&mut next, "enabled", Value::Bool(on));
        }
        let next = Value::Object(next);
        stored.routines = stored.routines.iter().map(|r| if string(r.get("id")) == Some(id) { next.clone() } else { r.clone() }).collect();
        self.put_stored(&mut inner, stored)?;
        Ok(next)
    }

    pub fn remove_routine(&self, id: &str) -> Result<Value, StoreError> {
        let mut inner = self.lock();
        let mut stored = self.read(&mut inner)?;
        let Some(routine) = find(&stored.routines, id).cloned() else { return Err(StoreError::new(404, "No routine with that id.")) };
        stored.routines.retain(|r| string(r.get("id")) != Some(id));
        self.put_stored(&mut inner, stored)?;
        Ok(routine)
    }

    /// The routines due now, each marked as run, so it is news once per slot: (routine, dueAt).
    pub fn take_due_routines<Tz: TimeZone>(&self, now: &DateTime<Tz>) -> Result<Vec<(Value, f64)>, StoreError> {
        let mut inner = self.lock();
        let mut stored = self.read(&mut inner)?;
        let due: Vec<(Value, f64)> = stored.routines.iter().filter_map(|r| routine_due(r, now).map(|at| (r.clone(), at))).collect();
        if !due.is_empty() {
            let ran: Vec<Option<&str>> = due.iter().map(|(r, _)| string(r.get("id"))).collect();
            let at = js_num(now.timestamp_millis() as f64);
            stored.routines = stored
                .routines
                .iter()
                .map(|r| {
                    if ran.contains(&string(r.get("id"))) {
                        let mut m = r.as_object().cloned().unwrap_or_default();
                        set(&mut m, "lastRunAt", at.clone());
                        Value::Object(m)
                    } else {
                        r.clone()
                    }
                })
                .collect();
            self.put_stored(&mut inner, stored)?;
        }
        Ok(due)
    }

    /// An approval used by a step: never again.
    pub fn consume_ask(&self, id: &str, by: &str, now: f64) -> Result<(), StoreError> {
        let mut inner = self.lock();
        let mut stored = self.read(&mut inner)?;
        stored.asks = stored
            .asks
            .iter()
            .map(|a| {
                if string(a.get("id")) == Some(id) {
                    let mut m = a.as_object().cloned().unwrap_or_default();
                    set(&mut m, "consumedAt", js_num(now));
                    set(&mut m, "consumedBy", Value::from(by));
                    Value::Object(m)
                } else {
                    a.clone()
                }
            })
            .collect();
        self.put_stored(&mut inner, stored)
    }

    pub fn open_asks(&self) -> Result<Vec<Value>, StoreError> {
        Ok(self.stored()?.asks.into_iter().filter(is_open).collect())
    }

    /// A question to the user, with its options, and what it is for.
    pub fn ask(&self, input: &Map<String, Value>, now: f64) -> Result<Value, StoreError> {
        let mut inner = self.lock();
        let mut stored = self.read(&mut inner)?;
        let open: Vec<&Value> = stored.asks.iter().filter(|a| is_open(a)).collect();
        if open.len() >= MAX_OPEN_ASKS {
            return Err(StoreError::new(409, format!("{MAX_OPEN_ASKS} questions already wait for the user. Wait for answers before asking more.")));
        }
        let question = js::trim(string(input.get("question")).unwrap_or("")).to_string();
        if open.iter().any(|a| string(a.get("question")) == Some(question.as_str())) {
            return Err(StoreError::new(409, "That question is already waiting for the user."));
        }
        let mut options: Vec<String> = Vec::new();
        for o in input.get("options").and_then(Value::as_array).into_iter().flatten() {
            let o = js::trim(o.as_str().unwrap_or("")).to_string();
            if !o.is_empty() && !options.contains(&o) {
                options.push(o);
            }
        }
        let mut a = Map::new();
        set(&mut a, "id", Value::from(self.env.uuid().chars().take(8).collect::<String>()));
        set(&mut a, "question", Value::from(question));
        if let Some(d) = input.get("detail").and_then(Value::as_str).map(js::trim).filter(|d| !d.is_empty()) {
            set(&mut a, "detail", Value::from(d));
        }
        set(&mut a, "options", serde_json::json!(options));
        set(&mut a, "createdAt", js_num(now));
        if let Some(f) = input.get("forAction").filter(|f| truthy(Some(f))) {
            let mut f = f.as_object().cloned().unwrap_or_default();
            let target = js::trim(string(f.get("target")).unwrap_or("")).to_string();
            set(&mut f, "target", Value::from(target));
            set(&mut a, "forAction", Value::Object(f));
        }
        for k in ["lookOk", "stoppedAgent"] {
            if let Some(v) = input.get(k).filter(|v| truthy(Some(v))) {
                set(&mut a, k, v.clone());
            }
        }
        let ask = Value::Object(a);
        stored.asks.insert(0, ask.clone());
        self.put_stored(&mut inner, stored)?;
        Ok(ask)
    }

    /// Open questions asked before `before` are put aside (dismissed, marked expired).
    pub fn expire_asks(&self, before: f64, now: f64) -> Result<Vec<Value>, StoreError> {
        let mut inner = self.lock();
        let mut stored = self.read(&mut inner)?;
        let old: Vec<Value> = stored.asks.iter().filter(|a| is_open(a) && js::to_number(a.get("createdAt")) < before).cloned().collect();
        if old.is_empty() {
            return Ok(old);
        }
        let ids: Vec<Option<Value>> = old.iter().map(|a| a.get("id").cloned()).collect();
        stored.asks = stored
            .asks
            .iter()
            .map(|a| {
                if ids.contains(&a.get("id").cloned()) {
                    let mut m = a.as_object().cloned().unwrap_or_default();
                    set(&mut m, "dismissed", Value::Bool(true));
                    set(&mut m, "expired", Value::Bool(true));
                    set(&mut m, "answeredAt", js_num(now));
                    Value::Object(m)
                } else {
                    a.clone()
                }
            })
            .collect();
        self.put_stored(&mut inner, stored)?;
        Ok(old)
    }

    /// The user answered (a click or their own words), or put it aside (None).
    pub fn answer(&self, ask_id: &str, answer: Option<&str>, now: f64) -> Result<Value, StoreError> {
        let mut inner = self.lock();
        let mut stored = self.read(&mut inner)?;
        let Some(ask) = find(&stored.asks, ask_id).cloned() else { return Err(StoreError::new(404, "That question is gone.")) };
        if !is_open(&ask) {
            return Err(StoreError::new(409, "That question was already answered."));
        }
        let mut done = ask.as_object().cloned().unwrap_or_default();
        match answer {
            None => set(&mut done, "dismissed", Value::Bool(true)),
            Some(text) => set(&mut done, "answer", Value::from(text)),
        }
        set(&mut done, "answeredAt", js_num(now));
        let done = Value::Object(done);
        stored.asks = stored.asks.iter().map(|a| if string(a.get("id")) == Some(ask_id) { done.clone() } else { a.clone() }).collect();
        self.put_stored(&mut inner, stored)?;
        Ok(done)
    }

    /// One thing the SuperAgent did, first in the decision log: `{ id, at, ...action }`.
    pub fn record(&self, action: &Map<String, Value>, now: f64) -> Result<Value, StoreError> {
        let mut inner = self.lock();
        let mut stored = self.read(&mut inner)?;
        let mut entry = Map::new();
        set(&mut entry, "id", Value::from(self.env.uuid().chars().take(8).collect::<String>()));
        set(&mut entry, "at", js_num(now));
        for (k, v) in js::ordered(action) {
            set(&mut entry, k, v.clone());
        }
        let entry = Value::Object(entry);
        stored.log.insert(0, entry.clone());
        self.put_stored(&mut inner, stored)?;
        Ok(entry)
    }

    pub fn action(&self, id: &str) -> Result<Value, StoreError> {
        find(&self.stored()?.log, id).cloned().ok_or_else(|| StoreError::new(404, "That decision is gone from the log."))
    }

    /// A log entry changed in place: only its summary and restart slot.
    pub fn update_action(&self, id: &str, patch: &Map<String, Value>) -> Result<Value, StoreError> {
        self.change_action(id, |m| {
            for (k, v) in js::ordered(patch) {
                set(m, k, v.clone());
            }
        })
    }

    pub fn mark_undone(&self, id: &str, now: f64) -> Result<Value, StoreError> {
        self.change_action(id, |m| set(m, "undoneAt", js_num(now)))
    }

    fn change_action(&self, id: &str, change: impl FnOnce(&mut Map<String, Value>)) -> Result<Value, StoreError> {
        let mut inner = self.lock();
        let mut stored = self.read(&mut inner)?;
        let Some(action) = find(&stored.log, id).cloned() else { return Err(StoreError::new(404, "That decision is gone from the log.")) };
        let mut next = action.as_object().cloned().unwrap_or_default();
        change(&mut next);
        let next = Value::Object(next);
        stored.log = stored.log.iter().map(|a| if string(a.get("id")) == Some(id) { next.clone() } else { a.clone() }).collect();
        self.put_stored(&mut inner, stored)?;
        Ok(next)
    }

    /// Agents it created on its own since `since`.
    pub fn created_since(&self, since: f64) -> Result<usize, StoreError> {
        Ok(self.stored()?.log.iter().filter(|a| string(a.get("tool")) == Some("create_agent") && js::to_number(a.get("at")) >= since && !truthy(a.get("forUser"))).count())
    }

    pub fn wakes_since(&self, since: f64) -> Result<usize, StoreError> {
        Ok(self.stored()?.wakes.iter().filter(|t| js::to_number(Some(t)) >= since).count())
    }

    /// True once per local day: the first call that day takes the morning brief.
    pub fn take_brief<Tz: TimeZone>(&self, now: &DateTime<Tz>) -> Result<bool, StoreError> {
        let mut inner = self.lock();
        let mut stored = self.read(&mut inner)?;
        let day = local_day(now);
        if stored.brief_day.as_deref() == Some(day.as_str()) {
            return Ok(false);
        }
        stored.brief_day = Some(day);
        self.put_stored(&mut inner, stored)?;
        Ok(true)
    }

    /// What its own turns spent today (local day); a new day starts at zero.
    pub fn spent_today<Tz: TimeZone>(&self, now: &DateTime<Tz>) -> Result<f64, StoreError> {
        let spend = self.stored()?.auto_spend;
        let day = local_day(now);
        Ok(match spend {
            Some(s) if string(s.get("day")) == Some(day.as_str()) => js::to_number(s.get("usd")),
            _ => 0.0,
        })
    }

    /// A turn it started on its own cost this much: it counts toward today's budget.
    pub fn add_autonomous_cost<Tz: TimeZone>(&self, usd: f64, now: &DateTime<Tz>) -> Result<(), StoreError> {
        if usd.is_nan() || usd <= 0.0 {
            return Ok(());
        }
        let mut inner = self.lock();
        let mut stored = self.read(&mut inner)?;
        let day = local_day(now);
        let today = match &stored.auto_spend {
            Some(s) if string(s.get("day")) == Some(day.as_str()) => js::to_number(s.get("usd")),
            _ => 0.0,
        };
        stored.auto_spend = Some(serde_json::json!({ "day": day, "usd": js_num(today + usd) }));
        self.put_stored(&mut inner, stored)
    }

    pub fn note_wake(&self, now: f64) -> Result<(), StoreError> {
        let mut inner = self.lock();
        let mut stored = self.read(&mut inner)?;
        stored.wakes.push(js_num(now));
        self.put_stored(&mut inner, stored)
    }
}
