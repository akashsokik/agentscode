//! R11b (ACH-271): the SuperAgent's store in Rust, a port of server/superAgent.ts SuperStore: the
//! issues and their keys, claims, reviews and batches, routines, the asks to the user, the decision
//! log (super.json's `log`), and the wake, brief and spend counters. super.json and issues.json are
//! written byte for byte as TypeScript writes them (persist.rs), so either side can own the files.
//!
//! Built library-first behind core=ts: nothing routes here until R11 turns the core over (ACH-276).
//! Each operation is one read, check and write inside the store's lock, never a read then a write
//! across a call (PLAN.md R11b). Errors carry TypeScript's HttpError status and words.
//!
//! Proof: testdata/superstore/oracle.mjs runs TypeScript's own SuperStore on each case and records
//! what it answered and every file it left; tests.rs replays them all here and compares bytes.

mod issues;
mod issues_model;
pub mod js;
mod persist;
mod routines;

use persist::Stored;
use serde_json::{Map, Value};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};

pub use issues::{built_by, current_sent_back, Actor, BatchItem, ClaimCheck, NewIssue, Patch, Who, CLAIM_LEASE_MS, MAX_OPEN_ISSUES};
pub use issues_model::Issue;
pub use routines::{local_day, routine_due, MAX_OPEN_ASKS, MAX_ROUTINES};

/// Read-only issue list. The store lock is released before callers inspect the snapshot,
/// so they can safely make another store call while iterating over this version.
#[derive(Default)]
pub struct IssueSnapshot(Arc<Stored>);

impl std::ops::Deref for IssueSnapshot {
    type Target = [Issue];

    fn deref(&self) -> &[Issue] {
        &self.0.issues
    }
}

/// A project's issue-key code (ACH, OBX): what the SuperStore needs of the Store (ACH-270).
pub trait ProjectCodes: Send + Sync {
    /// The project's code, or None for an unknown project or one with no code.
    fn code_for(&self, project_id: &str) -> Option<String>;
}

impl<F: Fn(&str) -> Option<String> + Send + Sync> ProjectCodes for F {
    fn code_for(&self, project_id: &str) -> Option<String> {
        self(project_id)
    }
}

/// The clock and the ids the store reads: the real ones, or a test's.
pub trait Env: Send + Sync {
    /// `Date.now()`.
    fn now_ms(&self) -> f64;
    /// `randomUUID()`.
    fn uuid(&self) -> String;
}

/// The system clock and random version-4 UUIDs.
pub struct SystemEnv;

impl Env for SystemEnv {
    fn now_ms(&self) -> f64 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
    }
    fn uuid(&self) -> String {
        let mut b = [0u8; 16];
        let _ = getrandom::fill(&mut b);
        b[6] = (b[6] & 0x0f) | 0x40;
        b[8] = (b[8] & 0x3f) | 0x80;
        let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
        format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
    }
}

/// An HttpError as TypeScript throws it: the status the route answers and its words.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreError {
    pub status: u16,
    pub message: String,
}

impl StoreError {
    pub fn new(status: u16, message: impl Into<String>) -> Self {
        StoreError { status, message: message.into() }
    }
    fn io(err: std::io::Error) -> Self {
        StoreError::new(500, err.to_string())
    }
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} ({})", self.message, self.status)
    }
}

impl std::error::Error for StoreError {}

pub(crate) struct Inner {
    /// What the two files hold, under both files' stamps.
    cache: Option<(String, Arc<Stored>)>,
    /// Set by a read that migrated or reconciled issues: the read writes the result back.
    pending_write: bool,
}

/// The SuperAgent's store over super.json and issues.json in one data dir.
pub struct SuperStore {
    main_file: PathBuf,
    issues_file: PathBuf,
    codes: Arc<dyn ProjectCodes>,
    env: Arc<dyn Env>,
    inner: Mutex<Inner>,
}

impl SuperStore {
    pub fn new(data_dir: impl Into<PathBuf>, codes: Arc<dyn ProjectCodes>, env: Arc<dyn Env>) -> Self {
        let dir = data_dir.into();
        SuperStore { main_file: dir.join("super.json"), issues_file: dir.join("issues.json"), codes, env, inner: Mutex::new(Inner { cache: None, pending_write: false }) }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn stored(&self) -> Result<Arc<Stored>, StoreError> {
        let mut inner = self.lock();
        self.read(&mut inner)
    }

    /// The SuperAgent's view: its asks, its decision log, the issues and the routines.
    pub fn view(&self, agent_id: Option<&str>) -> Result<Value, StoreError> {
        let s = Arc::unwrap_or_clone(self.stored()?);
        let mut out = Map::new();
        js::set(&mut out, "agentId", agent_id.map_or(Value::Null, Value::from));
        js::set(&mut out, "asks", Value::Array(s.asks));
        js::set(&mut out, "log", Value::Array(s.log));
        js::set(&mut out, "issues", Value::Array(s.issues.into_iter().map(Value::Object).collect()));
        js::set(&mut out, "routines", Value::Array(s.routines));
        Ok(Value::Object(out))
    }

    pub fn routines(&self) -> Result<Vec<Value>, StoreError> {
        Ok(self.stored()?.routines.clone())
    }

    pub fn issue_snapshot(&self) -> Result<IssueSnapshot, StoreError> {
        self.stored().map(IssueSnapshot)
    }

    pub fn issues(&self) -> Result<Vec<Issue>, StoreError> {
        Ok(self.stored()?.issues.clone())
    }

    pub fn issue(&self, id: &str) -> Result<Issue, StoreError> {
        self.stored()?.issues.iter().find(|g| js::string(g.get("id")) == Some(id)).cloned().ok_or_else(|| StoreError::new(404, "No issue with that id."))
    }

    /// An issue by its id or its key (ACH-25, any case; ACH-025 is ACH-25).
    pub fn issue_by_ref(&self, reference: &str) -> Result<Issue, StoreError> {
        find_issue(&self.stored()?.issues, reference).cloned()
    }
}

/// An issue by its id or its key in `issues` (superAgent.ts findIssue).
fn find_issue<'a>(issues: &'a [Issue], reference: &str) -> Result<&'a Issue, StoreError> {
    let raw = js::trim(reference);
    if let Some(found) = issues.iter().find(|g| js::string(g.get("id")) == Some(raw)) {
        return Ok(found);
    }
    // /^([A-Za-z][A-Za-z0-9]{1,5})-(\d{1,6})$/, the code made upper case and the number read as one.
    let key = raw.split_once('-').and_then(|(code, digits)| {
        let mut chars = code.chars();
        let code_ok = chars.next().is_some_and(|c| c.is_ascii_alphabetic()) && (2..=6).contains(&code.len()) && chars.all(|c| c.is_ascii_alphanumeric());
        let digits_ok = (1..=6).contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit());
        (code_ok && digits_ok).then(|| format!("{}-{}", code.to_ascii_uppercase(), digits.parse::<u32>().unwrap_or(0)))
    });
    key.and_then(|key| issues.iter().find(|g| js::string(g.get("key")) == Some(key.as_str()))).ok_or_else(|| StoreError::new(404, format!("No issue {raw}. Give its id or key (list_issues).")))
}

#[cfg(test)]
mod tests;
