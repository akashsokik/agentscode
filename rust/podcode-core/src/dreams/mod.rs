//! R11e file and dream services (ACH-274). Library only: R11 supplies the host and registers it.
pub mod apply;
pub mod archive;
pub mod attachments;
pub mod digest;
pub mod dream;
pub mod dreamer;
pub mod homes;
pub mod produced;
pub mod profile;
pub mod records;
mod secrets;
pub mod walkthroughs;
pub mod words;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fmt, fs, io,
    path::{Path, PathBuf},
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Error {
    pub status: u16,
    pub message: String,
}
impl Error {
    pub fn new(status: u16, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }
}
impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for Error {}
impl From<io::Error> for Error {
    fn from(e: io::Error) -> Self {
        Self::new(500, e.to_string())
    }
}
impl From<serde_json::Error> for Error {
    fn from(e: serde_json::Error) -> Self {
        Self::new(500, e.to_string())
    }
}
pub type Result<T> = std::result::Result<T, Error>;

/// Host-owned time and UUIDs keep every write reproducible without changing global clocks.
pub trait Runtime: Send + Sync {
    fn now(&self) -> i64;
    fn uuid(&self) -> String;
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Agent {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub instructions: String,
}

pub(crate) fn len(s: &str) -> usize {
    s.encode_utf16().count()
}
pub(crate) fn js_space(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}
pub(crate) fn js_pattern(pattern: &str) -> String {
    pattern.replace(r"\w", "[A-Za-z0-9_]").replace(r"\d", "[0-9]")
        .replace(r"\b", r"(?-u:\b)")
        .replace(r"\s", r"[\t\n\x0B\x0C\r \u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]")
}
pub(crate) fn trim(s: &str) -> &str {
    s.trim_matches(js_space)
}
pub(crate) fn flat(s: &str) -> String {
    s.split(js_space)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}
pub(crate) fn string(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Array(a) => a.iter().map(string).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
        _ => v.to_string(),
    }
}
pub(crate) fn slice(s: &str, count: usize) -> String {
    String::from_utf16_lossy(&s.encode_utf16().take(count).collect::<Vec<_>>())
}
pub fn clip(s: &str, max: usize, suffix: &str) -> String {
    let s = flat(s);
    if len(&s) <= max {
        return s;
    }
    let mut n = 0;
    let cut = s
        .char_indices()
        .find_map(|(i, c)| {
            n += c.len_utf16();
            (n > max.saturating_sub(1)).then_some(i)
        })
        .unwrap_or(s.len());
    format!("{}{suffix}", &s[..cut])
}
/// JSON.stringify writes integral JS numbers without a decimal point, including -0.
pub(crate) fn number(n: f64) -> Value {
    if n.is_finite() && n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0 {
        Value::from(n as i64)
    } else {
        serde_json::Number::from_f64(n)
            .map(Value::Number)
            .unwrap_or(Value::Null)
    }
}
pub(crate) fn iso(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .expect("timestamp in supported range")
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}
pub(crate) fn date(s: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(s)
        .map(|d| d.timestamp_millis())
        .or_else(|_| {
            chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d")
                .map(|d| d.and_hms_opt(0, 0, 0).unwrap().and_utc().timestamp_millis())
        })
        .unwrap_or(0)
}
pub(crate) fn read(path: &Path) -> String {
    fs::read(path)
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .unwrap_or_default()
}
pub(crate) fn atomic(path: &Path, bytes: impl AsRef<[u8]>) -> Result<()> {
    if let Some(p) = path.parent() {
        fs::create_dir_all(p)?;
    }
    let mut tmp = path.as_os_str().to_os_string();
    tmp.push(".tmp");
    fs::write(&tmp, bytes)?;
    fs::rename(tmp, path)?;
    // The app's own write shows at once, even within the same mtime tick (ACH-570).
    crate::file_cache::shared().forget(path);
    Ok(())
}
pub(crate) fn remove(path: &Path) -> Result<()> {
    crate::file_cache::shared().forget(path);
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}
pub(crate) fn json_file(path: &Path, value: &Value, pretty: bool, atom: bool) -> Result<()> {
    let mut bytes = if pretty {
        serde_json::to_vec_pretty(value)?
    } else {
        serde_json::to_vec(value)?
    };
    bytes.push(b'\n');
    if atom {
        atomic(path, bytes)
    } else {
        fs::write(path, bytes)?;
        Ok(())
    }
}
pub(crate) fn child(root: &Path, id: &str) -> Result<PathBuf> {
    if id.is_empty() || matches!(id, "." | "..") || id.contains(['/', '\\', '\0']) {
        return Err(Error::new(
            400,
            format!("Not an agent id: {}.", serde_json::to_string(id)?),
        ));
    }
    Ok(root.join(id))
}
pub(crate) fn fresh(runtime: &dyn Runtime, taken: impl Iterator<Item = String>) -> String {
    let taken: std::collections::HashSet<_> = taken.collect();
    loop {
        let id = runtime.uuid().chars().take(8).collect::<String>();
        if !taken.contains(&id) {
            return id;
        }
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod services_tests;

#[cfg(test)]
mod lifecycle_tests;
