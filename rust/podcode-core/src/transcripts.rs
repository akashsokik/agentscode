//! Transcript reads (ACH-263, R4 in docs/rust-migration/PLAN.md): what `Store.readEntries` does in
//! server/store.ts, read from the same `transcripts/<agentId>.jsonl` files, giving the same bytes,
//! without the memory peak. A cold read of a 65 MB transcript raised the TypeScript server's RSS by
//! 188 MB (PLAN section 3.1, #1), because every line became a JS object kept only until the next one.
//!
//! Both writers use one compact JSON line per entry (store.ts:221).
//! A transcript is an upsert log. A later line with the same `id` is shallow-merged into the earlier
//! entry, in the earlier one's place (store.ts:53-62, `{...had, ...entry}`). Reads mirror the
//! incremental tail cache (ACH-231, store.ts:246-278), not the full read:
//! - the newest `RECENT_ENTRIES` ids by first appearance are kept merged; a later line for an id that
//!   fell out of them is ignored, as is a line that does not parse (a torn line after a crash);
//! - an unterminated last line counts for a read if it parses, and stays pending;
//! - the cache starts over when the file is replaced (inode), cut (shorter), or rewritten (the byte
//!   before the offset differs).
//!
//! Byte parity without emulating JavaScript: each top-level value is kept as the raw JSON text TS
//! wrote (serde_json `RawValue`), so numbers, escapes and lone surrogates (PLAN 4.5 rule 4, P4) pass
//! through untouched. Only top-level keys are merged, as the spread does, in first-seen order
//! (IndexMap insert keeps an existing key's place). The answer is then exactly what TS's
//! `res.json(entries)` sends.
//!
//! Memory: a cold read is two streaming passes over a reused 1 MB buffer. The first only scans each
//! line (transcripts_scan.rs: it checks the line is JSON as JSON.parse would, and finds its `id`,
//! without allocating) and keeps a 16-byte hash per distinct id. The second fully parses only the
//! lines of the newest ids. A line that is discarded (a torn line, or a later line for
//! an id no longer kept) allocates nothing (tests: `discarded_lines_allocate_nothing`).

use indexmap::IndexMap;
use serde::Deserialize;
use serde_json::value::RawValue;
use std::borrow::Cow;
use std::collections::hash_map::RandomState;
use std::collections::{HashSet, VecDeque};
use std::fs::{File, Metadata};
use std::hash::{BuildHasher, BuildHasherDefault, Hasher};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::Path;

/// Entries kept parsed per transcript, as store.ts RECENT_ENTRIES: what the entries route returns.
pub const RECENT_ENTRIES: usize = 500;

/// How much of a transcript one read takes at a time (store.ts reads 4 MB; a smaller buffer keeps
/// the peak lower and costs nothing measurable).
const CHUNK: usize = 1 << 20;

/// An id as a 128-bit hash of its raw JSON text (`"abc"`, `5`, or the absent marker), so ids compare
/// as JavaScript Map keys do (a string and a number differ) and the set of every id seen costs 16
/// bytes per id and no allocation per line.
type IdKey = u128;

/// The raw text standing for a missing `id` (JS: `undefined`, one Map key for all of them).
const NO_ID: &[u8] = b"undefined";

/// A top-level key as written. Borrowed from the line unless it needed unescaping.
#[derive(Deserialize, PartialEq, Eq, Hash)]
struct Key<'a>(#[serde(borrow)] Cow<'a, str>);


/// An entry as kept: its id's raw text and its top-level fields, each value as written.
struct Entry {
    id: Box<[u8]>,
    fields: IndexMap<Box<str>, Box<RawValue>>,
}

impl Entry {
    /// `{...had, ...line}`: new keys go last, existing keys keep their place and take the new value.
    fn merge(&mut self, line: IndexMap<Key<'_>, &RawValue>) {
        for (key, value) in line {
            self.fields.insert(key.0.into_owned().into_boxed_str(), value.to_owned());
        }
    }

    fn write(&self, out: &mut Vec<u8>, overlay: Option<&IndexMap<Key<'_>, &RawValue>>) {
        out.push(b'{');
        let mut first = true;
        let mut field = |out: &mut Vec<u8>, key: &str, value: &RawValue| {
            if !first {
                out.push(b',');
            }
            first = false;
            // serde_json escapes a string as JSON.stringify does (", \, control characters; nothing else).
            serde_json::to_writer(&mut *out, key).expect("writing to a Vec cannot fail");
            out.push(b':');
            out.extend_from_slice(value.get().as_bytes());
        };
        for (key, value) in &self.fields {
            let value = overlay.and_then(|o| o.get(&Key(Cow::Borrowed(&**key)))).copied().unwrap_or(&**value);
            field(out, key, value);
        }
        if let Some(overlay) = overlay {
            for (key, value) in overlay {
                if !self.fields.contains_key(&*key.0) {
                    field(out, &key.0, value);
                }
            }
        }
        out.push(b'}');
    }
}

/// Writes a line's fields as a new entry would be (the pending last line, for an id not kept yet).
fn write_fields(out: &mut Vec<u8>, line: &IndexMap<Key<'_>, &RawValue>) {
    out.push(b'{');
    for (i, (key, value)) in line.iter().enumerate() {
        if i > 0 {
            out.push(b',');
        }
        serde_json::to_writer(&mut *out, &*key.0).expect("writing to a Vec cannot fail");
        out.push(b':');
        out.extend_from_slice(value.get().as_bytes());
    }
    out.push(b'}');
}

/// The u128 ids are already hashes: the set uses them as they are.
#[derive(Default)]
struct PassThrough(u64);

impl Hasher for PassThrough {
    fn finish(&self) -> u64 {
        self.0
    }
    fn write(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.0 = self.0.rotate_left(8) ^ u64::from(b);
        }
    }
    fn write_u128(&mut self, n: u128) {
        self.0 = (n as u64) ^ ((n >> 64) as u64);
    }
}

type IdSet = HashSet<IdKey, BuildHasherDefault<PassThrough>>;

/// What identifies the file on disk, to notice it was replaced (store.ts compares `stat.ino`).
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
struct Ident {
    dev: u64,
    ino: u64,
}

#[cfg(unix)]
fn ident(_file: &File, meta: &Metadata) -> Ident {
    use std::os::unix::fs::MetadataExt;
    Ident { dev: meta.dev(), ino: meta.ino() }
}

/// Windows (ACH-602): the volume's serial number and the file's index on it, from
/// GetFileInformationByHandle, which is what Node's `stat.ino` is there. A file renamed over this
/// one has another index, so it is read from its start. Its creation time would not do: NTFS gives a
/// file made under a name just deleted the old file's (tunneling). When the call fails nothing
/// identifies the file, and a replaced one is still noticed when it is shorter or its byte before
/// the offset differs.
#[cfg(windows)]
fn ident(file: &File, _meta: &Metadata) -> Ident {
    use std::os::windows::io::AsRawHandle;
    #[repr(C)]
    #[derive(Default)]
    struct FileTime {
        low: u32,
        high: u32,
    }
    /// BY_HANDLE_FILE_INFORMATION.
    #[repr(C)]
    #[derive(Default)]
    struct Info {
        attributes: u32,
        creation: FileTime,
        access: FileTime,
        write: FileTime,
        volume_serial: u32,
        size_high: u32,
        size_low: u32,
        links: u32,
        index_high: u32,
        index_low: u32,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandle(handle: *mut std::ffi::c_void, info: *mut Info) -> i32;
    }
    let mut info = Info::default();
    // SAFETY: the handle is this open file's, and `info` is a BY_HANDLE_FILE_INFORMATION the call fills.
    let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle().cast(), &mut info) } != 0;
    if !ok {
        return Ident::default();
    }
    Ident { dev: u64::from(info.volume_serial), ino: (u64::from(info.index_high) << 32) | u64::from(info.index_low) }
}

#[cfg(not(any(unix, windows)))]
fn ident(_file: &File, _meta: &Metadata) -> Ident {
    Ident::default()
}

/// The byte at `at`, or None when it cannot be read.
fn byte_at(file: &mut File, at: u64) -> Option<u8> {
    let mut one = [0u8; 1];
    file.seek(SeekFrom::Start(at)).ok()?;
    match file.read(&mut one) {
        Ok(1) => Some(one[0]),
        _ => None,
    }
}

/// One transcript as read so far (store.ts `TranscriptCache`).
pub struct Transcript {
    ident: Ident,
    /// How far the file was read.
    offset: u64,
    /// The byte just before `offset`, to notice a file rewritten in place.
    last_byte: Option<u8>,
    /// An unterminated last line, waiting for the rest.
    partial: Vec<u8>,
    /// Every id met.
    seen: IdSet,
    /// Size of this caller's window (the entries route, engine handoff or memory summary).
    limit: usize,
    /// The newest ids by first appearance, merged.
    recent: IndexMap<IdKey, Entry, BuildHasherDefault<PassThrough>>,
    hasher: RandomState,
    /// Bytes per read; small in tests, so lines span reads (store.ts `transcriptChunk`).
    chunk: usize,
}

impl Default for Transcript {
    fn default() -> Self {
        Self::new()
    }
}

impl Transcript {
    pub fn new() -> Self {
        Transcript {
            limit: RECENT_ENTRIES,
            ident: Ident::default(),
            offset: 0,
            last_byte: None,
            partial: Vec::new(),
            seen: IdSet::default(),
            recent: IndexMap::default(),
            hasher: RandomState::new(),
            chunk: CHUNK,
        }
    }

    /// One-shot Store.readEntries for callers that need a different window from the UI.
    /// Resolve updates by first appearance before limiting, even for the larger dream window.
    pub fn read_recent(path: &Path, limit: usize) -> Vec<serde_json::Value> {
        let mut transcript = Transcript { limit, ..Self::new() };
        if !matches!(transcript.sync(path), Ok(true)) { return Vec::new(); }
        let mut bytes = Vec::new();
        transcript.write_entries(None, &mut bytes);
        serde_json::from_slice(&bytes).unwrap_or_default()
    }

    /// The same cache reading `chunk` bytes at a time (tests).
    #[cfg(test)]
    pub fn with_chunk(chunk: usize) -> Self {
        Transcript { chunk, ..Transcript::new() }
    }

    /// Starts over, as a new cache would, keeping the read size.
    fn reset(&mut self) {
        let chunk = self.chunk;
        *self = Transcript { chunk, limit: self.limit, ..Transcript::new() };
    }

    fn key(&self, raw_id: &[u8]) -> IdKey {
        let mut a = self.hasher.build_hasher();
        a.write(raw_id);
        let mut b = self.hasher.build_hasher();
        b.write_u8(0xA5);
        b.write(raw_id);
        (u128::from(a.finish()) << 64) | u128::from(b.finish())
    }

    /// A line's id, or None when the line does not parse (it is then skipped, as JSON.parse's throw
    /// is). Allocates nothing, whatever the line holds (scan.rs).
    fn id_of(line: &[u8]) -> Option<&[u8]> {
        scan::object_id(line).ok().map(|id| id.unwrap_or(NO_ID))
    }

    /// Reads whatever was appended since the last read, or the whole file when it is new to the
    /// cache or was replaced, cut or rewritten. Ok(false): there is no transcript file.
    pub fn sync(&mut self, path: &Path) -> io::Result<bool> {
        let mut file = match File::open(path) {
            Ok(file) => file,
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                self.reset();
                return Ok(false);
            }
            Err(err) => return Err(err),
        };
        let meta = file.metadata()?;
        let size = meta.len();
        let id = ident(&file, &meta);
        if self.offset > 0 && (id != self.ident || size < self.offset || byte_at(&mut file, self.offset - 1) != self.last_byte) {
            self.reset();
        }
        self.ident = id;
        if size == self.offset {
            return Ok(true);
        }
        if self.offset == 0 && self.seen.is_empty() {
            self.cold(&mut file, size)?;
        } else {
            self.warm(&mut file, size)?;
        }
        Ok(true)
    }

    /// Calls `each(line_start, line)` for every complete line in `[from, to)`, through one reused
    /// buffer; returns the unterminated tail after the last newline.
    fn lines(file: &mut File, chunk: usize, from: u64, to: u64, carry: Vec<u8>, mut each: impl FnMut(u64, &[u8])) -> io::Result<Vec<u8>> {
        file.seek(SeekFrom::Start(from))?;
        let mut buf = vec![0u8; chunk.min((to - from) as usize).max(1)];
        // A line split across reads: its start, kept in `carry` (rarely more than one line long).
        let mut carry = carry;
        let mut carry_start = from - carry.len() as u64;
        let mut at = from;
        while at < to {
            let want = buf.len().min((to - at) as usize);
            let got = file.read(&mut buf[..want])?;
            if got == 0 {
                break;
            }
            let chunk = &buf[..got];
            let mut start = 0;
            for newline in memchr_iter(chunk) {
                let line_start = at + start as u64;
                if carry.is_empty() {
                    each(line_start, &chunk[start..newline]);
                } else {
                    carry.extend_from_slice(&chunk[start..newline]);
                    each(carry_start, &carry);
                    carry.clear();
                }
                start = newline + 1;
            }
            if start < got {
                if carry.is_empty() {
                    carry_start = at + start as u64;
                }
                carry.extend_from_slice(&chunk[start..]);
            }
            at += got as u64;
        }
        Ok(carry)
    }

    /// The first read of a file: ids only over the whole file, then full parses of the newest ids'
    /// lines only. Ends exactly where a single pass from the start would (`warm` from offset 0).
    fn cold(&mut self, file: &mut File, size: u64) -> io::Result<()> {
        // Pass 1: which ids are the newest ids by first appearance, and where each starts.
        let mut window: VecDeque<(IdKey, u64)> = VecDeque::with_capacity(self.limit + 1);
        let mut seen = std::mem::take(&mut self.seen);
        let tail = Self::lines(file, self.chunk, 0, size, Vec::new(), |start, line| {
            if line.is_empty() {
                return;
            }
            let Some(id) = Self::id_of(line) else { return };
            let key = self.key(id);
            if seen.insert(key) {
                window.push_back((key, start));
                if window.len() > self.limit {
                    window.pop_front();
                }
            }
        })?;
        self.seen = seen;
        // Pass 2: from the oldest kept id's first line, the kept ids' lines, merged in file order.
        if let Some(&(_, first)) = window.front() {
            let kept: IdSet = window.iter().map(|&(key, _)| key).collect();
            let end = size - tail.len() as u64;
            let mut recent = std::mem::take(&mut self.recent);
            Self::lines(file, self.chunk, first, end, Vec::new(), |_, line| {
                if line.is_empty() {
                    return;
                }
                let Some(id) = Self::id_of(line) else { return };
                let key = self.key(id);
                if !kept.contains(&key) {
                    return;
                }
                let Ok(fields) = serde_json::from_slice::<IndexMap<Key<'_>, &RawValue>>(line) else { return };
                recent.entry(key).or_insert_with(|| Entry { id: id.into(), fields: IndexMap::new() }).merge(fields);
            })?;
            self.recent = recent;
        }
        self.finish(file, size, tail);
        Ok(())
    }

    /// What was appended since the last read, line by line, as store.ts upsertRecent.
    fn warm(&mut self, file: &mut File, size: u64) -> io::Result<()> {
        let carry = std::mem::take(&mut self.partial);
        let mut recent = std::mem::take(&mut self.recent);
        let mut seen = std::mem::take(&mut self.seen);
        let tail = Self::lines(file, self.chunk, self.offset, size, carry, |_, line| {
            if line.is_empty() {
                return;
            }
            let Some(id) = Self::id_of(line) else { return };
            let key = self.key(id);
            if let Some(entry) = recent.get_mut(&key) {
                if let Ok(fields) = serde_json::from_slice(line) {
                    entry.merge(fields);
                }
                return;
            }
            // An id that fell out of the newest: its later lines are ignored, as store.ts does.
            if seen.contains(&key) {
                return;
            }
            let Ok(fields) = serde_json::from_slice(line) else { return };
            seen.insert(key);
            let mut entry = Entry { id: id.into(), fields: IndexMap::new() };
            entry.merge(fields);
            recent.insert(key, entry);
            if recent.len() > self.limit {
                recent.shift_remove_index(0);
            }
        })?;
        self.recent = recent;
        self.seen = seen;
        self.finish(file, size, tail);
        Ok(())
    }

    fn finish(&mut self, file: &mut File, size: u64, tail: Vec<u8>) {
        self.offset = size;
        self.last_byte = if size > 0 { byte_at(file, size - 1) } else { None };
        self.partial = tail;
    }

    /// The entries the route answers with (store.ts readEntries, limit RECENT_ENTRIES), as the JSON
    /// array `res.json` sends. With `from` (ACH-238): the entry with that id and every one after it,
    /// as `{"entries":[...],"complete":true}`; when it is not among them, all of them with
    /// `"complete":false`.
    pub fn write_entries(&self, from: Option<&str>, out: &mut Vec<u8>) {
        // The pending last line counts for this read if it parses (store.ts readEntries).
        let pending = if self.partial.is_empty() {
            None
        } else {
            serde_json::from_slice::<IndexMap<Key<'_>, &RawValue>>(&self.partial).ok().map(|fields| {
                let id: &[u8] = Self::id_of(&self.partial).unwrap_or(NO_ID);
                (self.key(id), id, fields)
            })
        };
        let pending = pending.as_ref();
        // Where the pending line goes: merged into a kept entry; nowhere (an id already dropped); or
        // at the end as a new entry, the oldest then falling out when the cache is full.
        let merges_into = pending.filter(|(key, _, _)| self.recent.contains_key(key)).map(|(key, _, _)| *key);
        let appended = pending.filter(|(key, _, _)| !self.recent.contains_key(key) && !self.seen.contains(key));
        let skip = usize::from(appended.is_some() && self.recent.len() + 1 > self.limit);

        let ids: Vec<&[u8]> = self.recent.values().skip(skip).map(|e| &*e.id).chain(appended.map(|(_, id, _)| *id)).collect();
        let start = from.map(|from| {
            let wanted = serde_json::to_vec(from).expect("a string always serialises");
            ids.iter().position(|id| *id == wanted.as_slice())
        });
        let first = match start {
            Some(Some(at)) => at,
            _ => 0,
        };
        if from.is_some() {
            out.extend_from_slice(b"{\"entries\":");
        }
        out.push(b'[');
        let mut index = 0;
        let mut wrote = false;
        let mut sep = |out: &mut Vec<u8>| {
            if wrote {
                out.push(b',');
            }
            wrote = true;
        };
        for (key, entry) in self.recent.iter().skip(skip) {
            if index >= first {
                sep(out);
                let overlay = if merges_into == Some(*key) { pending.map(|(_, _, fields)| fields) } else { None };
                entry.write(out, overlay);
            }
            index += 1;
        }
        if let Some((_, _, fields)) = appended {
            if index >= first {
                sep(out);
                write_fields(out, fields);
            }
        }
        out.push(b']');
        if from.is_some() {
            out.extend_from_slice(if matches!(start, Some(Some(_))) { b",\"complete\":true}" } else { b",\"complete\":false}" });
        }
    }
}

/// Positions of every newline in `bytes`.
fn memchr_iter(bytes: &[u8]) -> impl Iterator<Item = usize> + '_ {
    bytes.iter().enumerate().filter(|(_, &b)| b == b'\n').map(|(i, _)| i)
}

#[path = "transcripts_scan.rs"]
mod scan;

#[cfg(test)]
#[path = "transcripts_tests.rs"]
mod tests;
