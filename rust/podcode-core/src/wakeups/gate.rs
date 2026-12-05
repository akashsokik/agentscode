//! What holds a turn PodCode would start on its own (ACH-273): the SuperAgent watcher's limits and the
//! manager's check before a claim prompt or a wake-up, ported from server/wakeGate.ts. Pure: the counts
//! that cost a read are closures, asked for only when a check gets that far, in TypeScript's order.
//! Local time comes in as minutes of the day (the caller converts its clock: quiet hours read the
//! contract clock in TypeScript, `clock()`).

use super::in_quiet_hours;
use serde_json::Value;

/// The settings the gate reads (shared/types.ts Settings).
#[derive(Debug, Clone, PartialEq)]
pub struct GateSettings {
    pub paused: bool,
    pub wake: bool,
    pub quiet_from: String,
    pub quiet_to: String,
    /// NaN when missing: `NaN > 0` is false in JavaScript too, so a missing cap is no cap.
    pub max_wakes_per_hour: f64,
    pub daily_budget_usd: f64,
}

impl GateSettings {
    /// From state.json's settings, read as JavaScript reads them (truthiness, `String(x ?? '')`).
    pub fn from_json(settings: &Value) -> Self {
        let truthy = |key: &str| match settings.get(key) {
            None | Some(Value::Null) => false,
            Some(Value::Bool(b)) => *b,
            Some(Value::Number(n)) => n.as_f64().is_some_and(|v| v != 0.0 && !v.is_nan()),
            Some(Value::String(s)) => !s.is_empty(),
            Some(_) => true,
        };
        let text = |key: &str| match settings.get(key) {
            None | Some(Value::Null) => String::new(),
            Some(Value::String(s)) => s.clone(),
            Some(other) => other.to_string(),
        };
        let number = |key: &str| settings.get(key).and_then(Value::as_f64).unwrap_or(f64::NAN);
        GateSettings {
            paused: truthy("superPaused"),
            wake: truthy("superWake"),
            quiet_from: text("superQuietFrom"),
            quiet_to: text("superQuietTo"),
            max_wakes_per_hour: number("superMaxWakesPerHour"),
            daily_budget_usd: number("superDailyBudgetUsd"),
        }
    }
}

/// The wake-up limits alone: the switch, quiet hours and the hourly budget (0: no cap, ACH-153, ALL-D19).
pub fn wake_held(s: &GateSettings, minute_of_day: u32, wakes_last_hour: impl FnOnce() -> f64) -> Option<&'static str> {
    if !s.wake {
        return Some("wake-ups are off");
    }
    if in_quiet_hours(&s.quiet_from, &s.quiet_to, minute_of_day) {
        return Some("quiet hours");
    }
    if s.max_wakes_per_hour > 0.0 && wakes_last_hour() >= s.max_wakes_per_hour {
        return Some("the hourly wake budget is used");
    }
    None
}

/// The daily dollar budget (0: none).
pub fn daily_held(s: &GateSettings, spent_today: impl FnOnce() -> f64) -> Option<&'static str> {
    (s.daily_budget_usd > 0.0 && spent_today() >= s.daily_budget_usd).then_some("the daily budget is used")
}

/// The watcher's held(): the pause first (ALL-D9), then the wake-up limits, then the daily budget.
pub fn watcher_held(s: &GateSettings, minute_of_day: u32, wakes_last_hour: impl FnOnce() -> f64, spent_today: impl FnOnce() -> f64) -> Option<&'static str> {
    if s.paused {
        return Some("you paused it");
    }
    wake_held(s, minute_of_day, wakes_last_hour).or_else(|| daily_held(s, spent_today))
}

/// The watcher's blocked(): why an update cannot go now.
pub fn update_blocked(has_super: bool, s: &GateSettings, minute_of_day: u32, wakes_last_hour: impl FnOnce() -> f64, spent_today: impl FnOnce() -> f64, idle: impl FnOnce() -> bool) -> Option<&'static str> {
    if !has_super {
        return Some("there is no SuperAgent");
    }
    if let Some(held) = watcher_held(s, minute_of_day, wakes_last_hour, spent_today) {
        return Some(held);
    }
    (!idle()).then_some("the SuperAgent is busy")
}

/// An agent as the manager's turn check sees it.
#[derive(Debug, Clone, PartialEq)]
pub struct TurnFacts {
    pub stopped_by_user: bool,
    pub status: String,
    pub on_paired_mail: bool,
}

/// The manager's podcodeTurnHeld: why PodCode would not start a turn of its own for this agent now. A
/// turn for the user's own work skips the pause, quiet hours and the daily budget (ALL-D2).
/// `something_queued`: a runner busy, prompts queued, or mail that may still start a turn.
/// `daily_budget_used`: the watcher's dailyHeld.
pub fn podcode_held(agent: &TurnFacts, something_queued: impl FnOnce() -> bool, user_work: bool, s: &GateSettings, minute_of_day: u32, daily_budget_used: impl FnOnce() -> bool) -> Option<&'static str> {
    if agent.stopped_by_user {
        return Some("stopped by the user");
    }
    if agent.status != "done" && agent.status != "idle" {
        return Some("not idle after a normal turn");
    }
    if something_queued() {
        return Some("something is queued");
    }
    if agent.on_paired_mail {
        return Some("on paired-machine mail");
    }
    if user_work {
        return None;
    }
    if s.paused {
        return Some("paused");
    }
    if in_quiet_hours(&s.quiet_from, &s.quiet_to, minute_of_day) {
        return Some("quiet hours");
    }
    daily_budget_used().then_some("the daily budget is used")
}
