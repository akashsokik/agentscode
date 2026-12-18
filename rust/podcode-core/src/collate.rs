//! JavaScript's `a.localeCompare(b)` as Node gives it with no locale set (ICU, en-US; Node reads
//! no LANG for Intl's default), through ICU4X's collator (ACH-402). Under core=rust there is no
//! TypeScript to hand an ICU-ordered list to, so the core sorts the same way itself.

use icu_collator::{options::{CollatorOptions, Strength}, Collator, CollatorBorrowed};
use std::cmp::Ordering;
use std::sync::OnceLock;

fn collator() -> &'static CollatorBorrowed<'static> {
    static COLLATOR: OnceLock<CollatorBorrowed<'static>> = OnceLock::new();
    COLLATOR.get_or_init(|| Collator::try_new(icu_locale_core::locale!("en").into(), CollatorOptions::default()).expect("the compiled en collation data"))
}

/// `a.localeCompare(b)`'s sign.
pub fn locale_compare(a: &str, b: &str) -> Ordering { collator().compare(a, b) }

fn base_collator() -> &'static CollatorBorrowed<'static> {
    static COLLATOR: OnceLock<CollatorBorrowed<'static>> = OnceLock::new();
    COLLATOR.get_or_init(|| {
        let mut options = CollatorOptions::default();
        options.strength = Some(Strength::Primary);
        Collator::try_new(icu_locale_core::locale!("en").into(), options).expect("the compiled en collation data")
    })
}

/// `a.localeCompare(b, undefined, { sensitivity: 'base' })`'s sign: case and accents are equal
/// (ICU's primary strength), as the folder picker and file tree sorted (ACH-595).
pub fn locale_compare_base(a: &str, b: &str) -> Ordering { base_collator().compare(a, b) }

#[cfg(test)]
mod tests {
    use super::*;

    /// Node 24's own order for the same words (`[...].sort((x, y) => x.localeCompare(y))`):
    /// punctuation and digits first, case and accents as tie-breaks, ß as ss.
    #[test]
    fn sorts_as_node_sorts() {
        let mut words = ["web", "Web", "Zeta", "alpha", "Ångström", "angstrom", "a-b", "ab", "a b", "10", "9", "éclair", "eclair", "Éclair", "_x", "~y", "straße", "strasse", "日本", "ß", "Z", "z"];
        words.sort_by(|a, b| locale_compare(a, b));
        assert_eq!(words, ["_x", "~y", "10", "9", "a b", "a-b", "ab", "alpha", "angstrom", "Ångström", "eclair", "éclair", "Éclair", "ß", "strasse", "straße", "web", "Web", "z", "Z", "Zeta", "日本"]);
    }

    /// Node 26's order for readdir's byte-sorted names then
    /// `.sort((x, y) => x.localeCompare(y, undefined, { sensitivity: 'base' }))` (ACH-595): case and
    /// accents tie, so ties keep the byte order.
    #[test]
    fn sorts_as_node_sorts_at_base_sensitivity() {
        let mut words = ["web", "Web", "Zeta", "alpha", "Ångström", "angstrom", "a-b", "ab", "a b", "10", "9", "éclair", "eclair", "Éclair", "_x", "~y", "straße", "strasse", "日本", "Z", "z", "fun-projects", "fun_projects", "Fun Projects", "OneDrive - Org", "node_modules", ".config"];
        words.sort();
        words.sort_by(|a, b| locale_compare_base(a, b));
        assert_eq!(words, ["_x", ".config", "~y", "10", "9", "a b", "a-b", "ab", "alpha", "angstrom", "Ångström", "eclair", "Éclair", "éclair", "Fun Projects", "fun_projects", "fun-projects", "node_modules", "OneDrive - Org", "strasse", "straße", "Web", "web", "Z", "z", "Zeta", "日本"]);
    }
}
