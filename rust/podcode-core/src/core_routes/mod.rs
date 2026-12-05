//! ACH-275 / R11f. Pure core-facing modules; deliberately not registered with the live front door.
//! File ownership and side effects belong to the Store/manager host (ACH-270/271/276).
pub mod boot;
pub mod events;
pub mod models;
pub mod routes;
pub mod settings;
pub mod skills;
pub mod snapshot;

/// Generated from the TypeScript OpenUI library, checked by oracle.mjs --check.
pub const OPENUI_GUIDE: &str = include_str!("../../testdata/core_routes/openui-guide.txt");
#[cfg(test)]
mod tests;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApiError {
    pub status: u16,
    pub error: String,
}
impl ApiError {
    pub fn bad_request(message: &str) -> Self {
        Self {
            status: 400,
            error: message.into(),
        }
    }
}

/// ECMAScript String.trim whitespace, including BOM but excluding Unicode's NEXT LINE.
pub(crate) fn js_trim(value: &str) -> &str {
    value.trim_matches(|c| matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'))
}
