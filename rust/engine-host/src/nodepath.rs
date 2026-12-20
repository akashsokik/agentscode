//! Node's `path`, for the strings the TypeScript server handled with it (ACH-602). TypeScript used
//! the platform's own flavour (`path.resolve`, `path.relative`, ...), so on Windows a path has a
//! drive or a UNC share, both separators count, and comparisons ignore case. The first Rust port
//! kept POSIX rules everywhere, and on Windows the write guard compared nothing and let every write
//! through. Both flavours are here whatever the platform, so each is tested everywhere; the
//! functions at the top level are the platform's own.
//!
//! Every function takes and gives strings, as Node does. `cwd` and `from` are absolute paths.

#[cfg(not(windows))]
pub use posix::{basename, dirname, is_absolute, join, relative, resolve, SEP};
#[cfg(windows)]
pub use win32::{basename, dirname, is_absolute, join, relative, resolve, SEP};

/// `fs.realpathSync.native`'s spelling of what `std::fs::canonicalize` gave: on Windows without the
/// `\\?\` prefix (`\\?\C:\x` is `C:\x`, `\\?\UNC\server\share\x` is `\\server\share\x`); elsewhere as it is.
pub fn real(canonical: &str) -> String {
    if cfg!(windows) { win32::without_verbatim(canonical) } else { canonical.to_string() }
}

/// The file a name opens (ACH-603). Windows drops trailing dots and spaces from a name and reads
/// `name:stream` as a stream of `name` (`name::$DATA` is its contents), so `memory.md.`, `memory.md `
/// and `memory.md::$DATA` all open `memory.md`. Elsewhere a name is the file it names.
pub fn opened_name(name: &str) -> String {
    if cfg!(windows) { win32::opened_name(name) } else { name.to_string() }
}

/// `file` is `dir` or under it (claude.ts `inside`): `path.relative(dir, file)` is empty, or neither
/// starts with `..` nor is absolute (another drive). As TypeScript has it, a child named `..x` is not.
pub fn inside(dir: &str, file: &str) -> bool {
    let rel = relative(dir, file);
    rel.is_empty() || (!rel.starts_with("..") && !is_absolute(&rel))
}

/// `path.posix`.
pub mod posix {
    pub const SEP: char = '/';

    pub fn is_absolute(p: &str) -> bool { p.starts_with('/') }

    fn normalize_abs(p: &str) -> String {
        let mut parts: Vec<&str> = Vec::new();
        for part in p.split('/') {
            match part {
                "" | "." => {}
                ".." => { parts.pop(); }
                other => parts.push(other),
            }
        }
        format!("/{}", parts.join("/"))
    }

    /// `path.resolve(cwd, p)`: `p` when absolute, else `cwd` joined with it; `.` and `..` folded, no
    /// trailing slash.
    pub fn resolve(cwd: &str, p: &str) -> String {
        if p.starts_with('/') {
            normalize_abs(p)
        } else if p.is_empty() {
            normalize_abs(cwd)
        } else {
            normalize_abs(&format!("{cwd}/{p}"))
        }
    }

    /// `path.dirname` of an absolute path.
    pub fn dirname(p: &str) -> String {
        let trimmed = p.trim_end_matches('/');
        match trimmed.rfind('/') {
            None => if p.starts_with('/') { "/".into() } else { ".".into() },
            Some(0) => "/".into(),
            Some(i) => trimmed[..i].to_string(),
        }
    }

    /// `path.basename`.
    pub fn basename(p: &str) -> String { p.trim_end_matches('/').rsplit('/').next().unwrap_or("").to_string() }

    /// `path.join(a, b)` with `a` absolute; the result normalised.
    pub fn join(a: &str, b: &str) -> String { resolve("/", &format!("{a}/{b}")) }

    /// `path.relative(from, to)` for absolute paths.
    pub fn relative(from: &str, to: &str) -> String {
        let (from, to) = (resolve("/", from), resolve("/", to));
        if from == to {
            return String::new();
        }
        let f: Vec<&str> = from.split('/').filter(|s| !s.is_empty()).collect();
        let t: Vec<&str> = to.split('/').filter(|s| !s.is_empty()).collect();
        let common = f.iter().zip(&t).take_while(|(a, b)| a == b).count();
        let mut parts: Vec<&str> = vec![".."; f.len() - common];
        parts.extend(&t[common..]);
        parts.join("/")
    }
}

/// `path.win32`.
pub mod win32 {
    pub const SEP: char = '\\';

    fn is_sep(c: char) -> bool { c == '/' || c == '\\' }

    /// A path's device (`C:`, `\\server\share`, or none), whether it is rooted, and the rest.
    fn split_root(p: &str) -> (String, bool, &str) {
        let chars: Vec<char> = p.chars().collect();
        let at = |i: usize| chars.get(i).copied();
        let offset = |n: usize| p.char_indices().nth(n).map(|(i, _)| i).unwrap_or(p.len());
        if at(0).is_some_and(is_sep) {
            if at(1).is_some_and(is_sep) {
                // \\server\share\rest: the device is the share, and it is rooted.
                let mut i = 2;
                while at(i).is_some_and(|c| !is_sep(c)) { i += 1; }
                let server: String = chars[2.min(chars.len())..i].iter().collect();
                if !server.is_empty() && i < chars.len() {
                    let mut j = i;
                    while at(j).is_some_and(is_sep) { j += 1; }
                    let mut k = j;
                    while at(k).is_some_and(|c| !is_sep(c)) { k += 1; }
                    if k > j {
                        let share: String = chars[j..k].iter().collect();
                        return (format!("\\\\{server}\\{share}"), true, &p[offset(k)..]);
                    }
                }
            }
            return (String::new(), true, p);
        }
        if at(0).is_some_and(|c| c.is_ascii_alphabetic()) && at(1) == Some(':') {
            let rooted = at(2).is_some_and(is_sep);
            return (chars[..2].iter().collect(), rooted, &p[2..]);
        }
        (String::new(), false, p)
    }

    /// The tail's parts with `.` and `..` folded; `..` stays only in a path that is not rooted.
    fn fold(tail: &str, rooted: bool) -> Vec<&str> {
        let mut parts: Vec<&str> = Vec::new();
        for part in tail.split(is_sep) {
            match part {
                "" | "." => {}
                ".." if parts.last().is_some_and(|p| *p != "..") => { parts.pop(); }
                ".." if rooted => {}
                other => parts.push(other),
            }
        }
        parts
    }

    pub fn is_absolute(p: &str) -> bool { split_root(p).1 }

    /// `path.win32.resolve(cwd, p)`. A rooted `p` with no drive takes `cwd`'s; a drive of its own
    /// that is not `cwd`'s starts at that drive's root.
    pub fn resolve(cwd: &str, p: &str) -> String {
        let (mut device, mut tail, mut absolute) = (String::new(), String::new(), false);
        for path in [p, cwd] {
            if path.is_empty() {
                continue;
            }
            let (d, rooted, rest) = split_root(path);
            if !d.is_empty() && !device.is_empty() && !d.eq_ignore_ascii_case(&device) {
                continue;
            }
            if device.is_empty() && !d.is_empty() {
                device = d;
            }
            if absolute {
                if !device.is_empty() { break; }
            } else {
                tail = format!("{rest}\\{tail}");
                absolute = rooted;
                if rooted && !device.is_empty() { break; }
            }
        }
        // Node falls back to the process's folder; `cwd` is absolute here, so only a drive's root is left.
        let parts = fold(&tail, true);
        format!("{device}\\{}", parts.join("\\"))
    }

    /// `path.win32.dirname`: the text before the last name, as it was written.
    pub fn dirname(p: &str) -> String {
        let (_, rooted, tail) = split_root(p);
        let lead = if rooted { tail.chars().next().filter(|c| is_sep(*c)).map_or(0, char::len_utf8) } else { 0 };
        let root_len = p.len() - tail.len() + lead;
        let body = tail[lead..].trim_end_matches(is_sep);
        match body.rfind(is_sep) {
            None if root_len == 0 => ".".into(),
            None => p[..root_len].to_string(),
            Some(i) => {
                let dir = body[..i].trim_end_matches(is_sep);
                if dir.is_empty() { p[..root_len].to_string() } else { p[..root_len + dir.len()].to_string() }
            }
        }
    }

    /// `path.win32.basename`.
    pub fn basename(p: &str) -> String {
        let (_, _, tail) = split_root(p);
        tail.trim_end_matches(is_sep).rsplit(is_sep).next().unwrap_or("").to_string()
    }

    /// `path.win32.join(a, b)` with `a` absolute; the result normalised.
    pub fn join(a: &str, b: &str) -> String {
        let (device, _, tail) = split_root(a);
        let joined = format!("{tail}\\{b}");
        format!("{device}\\{}", fold(&joined, true).join("\\"))
    }

    /// `path.win32.relative(from, to)` for absolute paths: names compare ignoring case, the drive or
    /// the share's server counting as the first name. With nothing in common (another drive) there is
    /// no relative form, and `to` comes back whole.
    pub fn relative(from: &str, to: &str) -> String {
        let (from, to) = (resolve("\\", from), resolve("\\", to));
        if from.to_lowercase() == to.to_lowercase() {
            return String::new();
        }
        let names = |p: &'_ str| -> Vec<String> { p.split('\\').filter(|s| !s.is_empty()).map(str::to_string).collect() };
        let (f, t) = (names(&from), names(&to));
        let common = f.iter().zip(&t).take_while(|(a, b)| a.to_lowercase() == b.to_lowercase()).count();
        if common == 0 {
            return to;
        }
        let mut parts: Vec<&str> = vec![".."; f.len() - common];
        parts.extend(t[common..].iter().map(String::as_str));
        parts.join("\\")
    }

    /// The name Windows opens for `name` (one path segment): without a `:stream` suffix, then without
    /// trailing dots and spaces. `.` and `..`, and a name that would be empty, are kept as they are.
    pub fn opened_name(name: &str) -> String {
        if name == "." || name == ".." {
            return name.to_string();
        }
        let file = name.split(':').next().unwrap_or("");
        let plain = file.trim_end_matches(['.', ' ']);
        if plain.is_empty() { name.to_string() } else { plain.to_string() }
    }

    /// A canonical path without its `\\?\` prefix, when it has a plain spelling.
    pub fn without_verbatim(p: &str) -> String {
        if let Some(rest) = p.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{rest}");
        }
        match p.strip_prefix(r"\\?\") {
            Some(rest) if rest.len() >= 2 && rest.as_bytes()[0].is_ascii_alphabetic() && rest.as_bytes()[1] == b':' => rest.to_string(),
            _ => p.to_string(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{posix, win32};

    #[test]
    fn posix_paths_resolve_as_node_resolves_them() {
        assert_eq!(posix::resolve("/a/b", "c/../d"), "/a/b/d");
        assert_eq!(posix::resolve("/a/b", "/x/./y/"), "/x/y");
        assert_eq!(posix::resolve("/a", ".."), "/");
        assert_eq!(posix::resolve("/a/b", ""), "/a/b");
        assert_eq!((posix::dirname("/a/b/c"), posix::dirname("/a"), posix::dirname("/")), ("/a/b".into(), "/".into(), "/".into()));
        assert_eq!(posix::basename("/a/b/c.md/"), "c.md");
        assert_eq!(posix::join("/h", "../x/./y"), "/x/y");
        assert_eq!(posix::relative("/a/b", "/a/b/c/d"), "c/d");
        assert_eq!(posix::relative("/a/b", "/a/x"), "../x");
        assert_eq!(posix::relative("/a/b", "/a/b/"), "");
        assert!(posix::is_absolute("/a") && !posix::is_absolute("a/b"));
    }

    /// Each expected value is what Node's `path.win32` gives for the same arguments.
    #[test]
    fn windows_paths_resolve_as_node_resolves_them() {
        assert_eq!(win32::resolve(r"C:\Users\me\repo", r"src\..\lib/a.ts"), r"C:\Users\me\repo\lib\a.ts");
        assert_eq!(win32::resolve(r"C:\Users\me", r"D:\other\x"), r"D:\other\x");
        assert_eq!(win32::resolve(r"C:\Users\me", r"\Windows\System32"), r"C:\Windows\System32", "rooted without a drive: cwd's drive");
        assert_eq!(win32::resolve(r"C:\Users\me", "C:docs"), r"C:\Users\me\docs", "the same drive, relative");
        assert_eq!(win32::resolve(r"C:\Users\me", "D:docs"), r"D:\docs", "another drive, relative: its root");
        assert_eq!(win32::resolve(r"C:\a\b", r"..\..\..\x"), r"C:\x", "never above the root");
        assert_eq!(win32::resolve(r"C:\a\b", ""), r"C:\a\b");
        assert_eq!(win32::resolve(r"c:/a/b/", "."), r"c:\a\b", "forward slashes are separators too");
        assert_eq!(win32::resolve(r"C:\a", r"\\server\share\dir\..\f"), r"\\server\share\f");
        assert_eq!(win32::resolve(r"\\server\share\a", "b"), r"\\server\share\a\b");
        assert!(win32::is_absolute(r"C:\a") && win32::is_absolute("/a") && win32::is_absolute(r"\\s\sh\x"));
        assert!(!win32::is_absolute("C:a") && !win32::is_absolute(r"a\b") && !win32::is_absolute(""));
    }

    #[test]
    fn windows_names_split_on_either_separator() {
        assert_eq!(win32::dirname(r"C:\Users\me\soul.md"), r"C:\Users\me");
        assert_eq!(win32::dirname(r"C:\Users"), r"C:\");
        assert_eq!(win32::dirname(r"C:\"), r"C:\");
        assert_eq!(win32::dirname("C:/Users/me/"), "C:/Users", "as it was written");
        assert_eq!(win32::dirname(r"\\server\share\a"), r"\\server\share\");
        assert_eq!(win32::dirname("a"), ".");
        assert_eq!(win32::basename(r"C:\Users\me\soul.md"), "soul.md");
        assert_eq!(win32::basename("C:/Users/me/"), "me");
        assert_eq!(win32::join(r"C:\data", "user.md"), r"C:\data\user.md");
        assert_eq!(win32::join(r"C:\data\agents\a1", r"..\..\git-hooks"), r"C:\data\git-hooks");
        assert_eq!(win32::join(r"C:\h", "/x"), r"C:\h\x", "join never restarts at a root");
    }

    #[test]
    fn windows_relative_ignores_case_and_gives_another_drive_whole() {
        assert_eq!(win32::relative(r"C:\Users\Me\home", r"c:\users\me\HOME\soul.md"), "soul.md");
        assert_eq!(win32::relative(r"C:\a\b", r"C:\a\b"), "");
        assert_eq!(win32::relative(r"C:\a\b", r"C:\A\B\"), "");
        assert_eq!(win32::relative(r"C:\a\b", r"C:\a\x\y"), r"..\x\y");
        assert_eq!(win32::relative(r"C:\a\b", r"D:\a\b\soul.md"), r"D:\a\b\soul.md");
        assert_eq!(win32::relative(r"C:\a\b", "C:/a/b/sub/f"), r"sub\f");
        assert_eq!(win32::relative(r"\\s\share\a", r"\\s\share\a\f"), "f");
        assert_eq!(win32::relative(r"\\s\share\a", r"\\s\other\a\f"), r"..\..\other\a\f", "the server is a name in common");
    }

    #[test]
    fn a_windows_name_opens_the_file_without_trailing_dots_spaces_or_a_stream() {
        for spelling in ["memory.md", "memory.md.", "memory.md...", "memory.md ", "memory.md. .", "memory.md::$DATA", "memory.md:other", "memory.md.::$DATA", "memory.md :x:$DATA"] {
            assert_eq!(win32::opened_name(spelling), "memory.md", "{spelling:?}");
        }
        assert_eq!(win32::opened_name("soul.MD."), "soul.MD", "case is kept: the checks ignore it themselves");
        assert_eq!(win32::opened_name("notes.txt"), "notes.txt");
        assert_eq!(win32::opened_name(".dream"), ".dream", "a leading dot is part of the name");
        assert_eq!((win32::opened_name("."), win32::opened_name("..")), (".".into(), "..".into()));
        assert_eq!(win32::opened_name("..."), "...", "nothing left: kept as it is");
        assert_eq!(win32::opened_name(":stream"), ":stream");
    }

    #[test]
    fn a_canonical_windows_path_loses_its_verbatim_prefix() {
        assert_eq!(win32::without_verbatim(r"\\?\C:\Users\me\soul.md"), r"C:\Users\me\soul.md");
        assert_eq!(win32::without_verbatim(r"\\?\UNC\server\share\f"), r"\\server\share\f");
        assert_eq!(win32::without_verbatim(r"C:\plain"), r"C:\plain");
        assert_eq!(win32::without_verbatim(r"\\?\Volume{1234}\f"), r"\\?\Volume{1234}\f", "no plain spelling: kept");
    }
}
