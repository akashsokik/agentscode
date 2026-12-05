use fancy_regex::Regex;
use std::sync::LazyLock;

static PATTERNS: LazyLock<Vec<(Regex, bool)>> = LazyLock::new(|| {
    let patterns: Vec<serde_json::Value> =
        serde_json::from_str(include_str!("secret-patterns.json")).unwrap();
    patterns
        .iter()
        .map(|p| {
            let ignore_case = p["flags"] == "i";
            let source = super::js_pattern(p["source"].as_str().unwrap());
            // JS's /i without /u does not fold long-s or Kelvin into ASCII letters.
            let source = if ignore_case {
                source.to_ascii_lowercase()
            } else {
                source
            };
            (Regex::new(&source).unwrap(), ignore_case)
        })
        .collect()
});
static WORDY: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"[A-Z]?[a-z]{3,}").unwrap());
fn key(word: &str) -> bool {
    if ["data:image/", "iVBORw0KGgo", "/9j/", "R0lGOD", "UklGR"]
        .iter()
        .any(|p| word.starts_with(p))
    {
        return false;
    }
    let mixed = word.bytes().any(|b| b.is_ascii_lowercase())
        && word.bytes().any(|b| b.is_ascii_uppercase());
    let digits = word.bytes().filter(|b| b.is_ascii_digit()).count();
    let wordy =
        WORDY.find_iter(word).map(|m| m.len()).sum::<usize>() as f64 / word.len().max(1) as f64;
    if word.len() == 40
        && !word.starts_with('/')
        && word
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"/+".contains(&b))
        && mixed
        && digits > 0
        && wordy < 0.5
    {
        return true;
    }
    word.len() >= 32
        && word
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"+=_-".contains(&b))
        && mixed
        && digits >= 3
        && wordy < 0.5
}
/// Match the TS rules; a bounded-regex error refuses the candidate rather than storing a secret.
pub fn looks_secret(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    PATTERNS.iter().any(|(p, fold)| {
        p.is_match(if *fold { &lower } else { text })
            .unwrap_or(true)
    }) || text
        .split(|c| super::js_space(c) || matches!(c, ',' | ';' | '(' | ')' | '"' | '\'' | '`'))
        .any(key)
}
