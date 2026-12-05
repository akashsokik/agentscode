//! AgentManager.updateSettings: validate everything before changing state; preserve unknown stored
//! fields while ignoring unknown patch fields. The host commits/saves, broadcasts, then schedules
//! the SuperAgent mailbox drain on its next turn, in that order.
use super::{js_trim, ApiError};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

const ASK_FIRST: [&str; 4] = [
    "deleteData",
    "outsideAccounts",
    "removeUserAgents",
    "forcePush",
];
const ORDER: [&str; 15] = [
    "messageLimit",
    "awareness",
    "shareActivity",
    "autoTeamContext",
    "browserEval",
    "superWake",
    "superNotify",
    "superMaxWakesPerHour",
    "superDailyBudgetUsd",
    "superMaxCreatesPerDay",
    "superQuietFrom",
    "superQuietTo",
    "superAutonomy",
    "superAskFirst",
    "superPaused",
];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsChange {
    pub settings: Value,
    pub event: Value,
    pub save: bool,
    pub drain_super: Option<String>,
}
fn whole(value: &Value, max: f64) -> bool {
    value
        .as_f64()
        .is_some_and(|n| n.is_finite() && n >= 0.0 && n <= max && n.fract() == 0.0)
}
fn quiet(value: &Value) -> bool {
    let Some(s) = value.as_str() else {
        return false;
    };
    let Some((h, m)) = js_trim(s).split_once(':') else {
        return false;
    };
    (1..=2).contains(&h.len())
        && m.len() == 2
        && h.bytes().all(|b| b.is_ascii_digit())
        && m.bytes().all(|b| b.is_ascii_digit())
        && h.parse::<u8>().is_ok_and(|n| n < 24)
        && m.parse::<u8>().is_ok_and(|n| n < 60)
}
pub fn update(
    current: &Value,
    input: &Value,
    super_id: Option<String>,
) -> Result<SettingsChange, ApiError> {
    let bad = ApiError::bad_request;
    if input
        .get("awareness")
        .is_some_and(|v| !matches!(v.as_str(), Some("off" | "project" | "all")))
    {
        return Err(bad(
            "Choose \"Own project, this machine\", \"Same project\" or \"All projects\".",
        ));
    }
    for key in ["shareActivity", "autoTeamContext", "browserEval"] {
        if input.get(key).is_some_and(|v| !v.is_boolean()) {
            return Err(bad("Toggles must be true or false."));
        }
    }
    if input
        .get("messageLimit")
        .is_some_and(|v| !whole(v, 9_007_199_254_740_991.0))
    {
        return Err(bad(
            "The message budget must be a whole number of zero or more.",
        ));
    }
    for key in ["superWake", "superNotify"] {
        if input.get(key).is_some_and(|v| !v.is_boolean()) {
            return Err(bad("Toggles must be true or false."));
        }
    }
    if input
        .get("superMaxCreatesPerDay")
        .is_some_and(|v| !whole(v, 200.0))
    {
        return Err(bad("Agents a day must be a whole number from 0 to 200."));
    }
    if input.get("superDailyBudgetUsd").is_some_and(|v| {
        !v.as_f64()
            .is_some_and(|n| n.is_finite() && (0.0..=1000.0).contains(&n))
    }) {
        return Err(bad("The daily budget is dollars from 0 (no cap) to 1000."));
    }
    if input
        .get("superMaxWakesPerHour")
        .is_some_and(|v| !whole(v, 60.0))
    {
        return Err(bad("Wake-ups an hour must be a whole number from 0 to 60."));
    }
    for key in ["superQuietFrom", "superQuietTo"] {
        if input.get(key).is_some_and(|v| !quiet(v)) {
            return Err(bad("Quiet hours are times like 22:00."));
        }
    }
    if input
        .get("superAutonomy")
        .is_some_and(|v| !matches!(v.as_str(), Some("ask" | "standard" | "full")))
    {
        return Err(bad("Autonomy is ask, standard or full."));
    }
    if input.get("superPaused").is_some_and(|v| !v.is_boolean()) {
        return Err(bad("Toggles must be true or false."));
    }
    if let Some(given) = input.get("superAskFirst") {
        // TS's Object.entries accepts an empty array as an empty patch.
        if !given.as_object().is_some_and(|m| {
            m.iter()
                .all(|(k, v)| ASK_FIRST.contains(&k.as_str()) && v.is_boolean())
        }) && !given.as_array().is_some_and(Vec::is_empty)
        {
            return Err(bad("Ask-first switches are deleteData, outsideAccounts, removeUserAgents and forcePush, each true or false."));
        }
    }
    let mut settings = current.as_object().cloned().unwrap_or_default();
    for key in ORDER {
        let Some(value) = input.get(key) else {
            continue;
        };
        let value = match key {
            "superQuietFrom" | "superQuietTo" => {
                Value::String(js_trim(value.as_str().unwrap()).into())
            }
            "superAskFirst" => {
                let mut flags = settings
                    .get(key)
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_else(Map::new);
                if let Some(given) = value.as_object() {
                    flags.extend(given.clone());
                }
                Value::Object(flags)
            }
            _ => value.clone(),
        };
        settings.insert(key.into(), value);
    }
    let settings = Value::Object(settings);
    Ok(SettingsChange {
        event: json!({"type":"settings", "settings":settings}),
        settings,
        save: true,
        drain_super: super_id.filter(|s| !s.is_empty()),
    })
}
