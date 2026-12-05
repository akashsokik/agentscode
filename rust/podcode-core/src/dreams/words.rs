use regex::Regex;
use std::collections::BTreeSet;
use std::sync::LazyLock;
static COMMON: LazyLock<BTreeSet<&'static str>> = LazyLock::new(|| {
    include_str!("common-words.txt")
        .split_whitespace()
        .collect()
});
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Word {
    pub key: BTreeSet<String>,
    pub forms: BTreeSet<String>,
}
fn forms(word: &str) -> BTreeSet<String> {
    let mut out = BTreeSet::from([word.into()]);
    if word.len() <= 3 {
        return out;
    }
    if let Some(s) = word.strip_suffix("ies") {
        out.insert(format!("{s}y"));
    } else if ["sses", "ches", "shes", "xes"]
        .iter()
        .any(|s| word.ends_with(s))
    {
        out.insert(word[..word.len() - 2].into());
    } else if word.ends_with('s') && !word.ends_with("ss") {
        out.insert(word[..word.len() - 1].into());
    }
    let base = word.strip_suffix("ing").or_else(|| word.strip_suffix("ed"));
    if let Some(base) = base.filter(|s| s.len() >= 3) {
        out.insert(base.into());
        out.insert(format!("{base}e"));
        let b = base.as_bytes();
        if b[b.len() - 1] == b[b.len() - 2] && !b"aeiou".contains(&b[b.len() - 1]) {
            out.insert(base[..base.len() - 1].into());
        }
    }
    out
}
pub fn distinctive(text: &str) -> Vec<Word> {
    static TOKENS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[a-z0-9][a-z0-9_./@-]*").unwrap());
    let mut words: Vec<Word> = vec![];
    let lower = text.to_lowercase();
    for m in TOKENS.find_iter(&lower) {
        let token = m
            .as_str()
            .trim_end_matches(|c: char| !c.is_ascii_alphanumeric());
        let mut found = BTreeSet::new();
        for part in std::iter::once(token).chain(token.split(['.', '/', '_', '@', '-'])) {
            if part.len() < 3 || !part.bytes().any(|b| b.is_ascii_lowercase()) {
                continue;
            }
            let each = forms(part);
            if each.iter().any(|f| COMMON.contains(f.as_str())) {
                continue;
            }
            found.extend(each);
        }
        if found.is_empty() {
            continue;
        }
        let key = forms(token);
        if words.iter().any(|w| !key.is_disjoint(&w.key)) {
            continue;
        }
        words.push(Word { key, forms: found });
    }
    words
}
pub fn same_fact(a: &str, b: &str) -> bool {
    static NEG: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?-u:\b)(?:never|not|no|none|nothing|don'?t|doesn'?t|won'?t|shouldn'?t|avoid|without|stop)(?-u:\b)|n't(?-u:\b)").unwrap()
    });
    let negative = |s: &str| {
        NEG.is_match(
            &s.replace(['\u{2018}', '\u{2019}'], "'")
                .to_ascii_lowercase(),
        )
    };
    if negative(a) != negative(b) {
        return false;
    }
    let wa = distinctive(a);
    let wb = distinctive(b);
    if wa.is_empty() || wb.is_empty() {
        return false;
    }
    let shared = wa
        .iter()
        .filter(|w| wb.iter().any(|v| !w.forms.is_disjoint(&v.forms)))
        .count();
    let small = wa.len().min(wb.len());
    let large = wa.len().max(wb.len());
    shared >= small.min(2)
        && (shared as f64 / small as f64) >= 0.6
        && (shared as f64 / large as f64) >= 0.4
}
pub fn mentions(texts: &[&str], claim: &str) -> bool {
    let said = distinctive(&texts.join("\n"));
    let forms: BTreeSet<_> = said.iter().flat_map(|w| w.forms.iter()).collect();
    let words = distinctive(claim);
    let shared = words
        .iter()
        .filter(|w| w.forms.iter().any(|f| forms.contains(f)))
        .count();
    let needed = (if words.len() > 3 { 2 } else { 1 }).min(said.len()).max(1);
    shared >= needed
}
