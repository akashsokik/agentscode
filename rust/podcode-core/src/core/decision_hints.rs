//! Local handoffs suggest decisions in force (manager.ts decisionHintFor, projectRefs.ts).
use super::{agent_codes, Runtime};
use crate::state::{js, texts::DECISION_HINT_PREFIX};
use podcode_core::refs::{slice_lossy, writer::ALL_CODE, Entry};
use regex::Regex;
use std::{cmp::Reverse, collections::HashSet, sync::LazyLock};

fn topics(text: &str) -> HashSet<String> {
    static STOP: LazyLock<HashSet<&str>> = LazyLock::new(|| {
        "the and for with that this from into onto when then than what which while where have has had will would should could
         must make made keep only once every each them they their there here your yours about after before also just more most some such
         over under very does done doing using used task work agent agents please need needs want wants like file files code change changes"
            .split_ascii_whitespace().collect()
    });
    text.to_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|word| word.len() >= 4 && !STOP.contains(word))
        .map(|word| {
            if word.len() > 4 && !word.ends_with("ss") {
                word.strip_suffix('s').unwrap_or(word)
            } else {
                word
            }
            .to_owned()
        })
        .collect()
}

fn line(entries: impl Iterator<Item = Entry>, text: &str) -> String {
    static ID: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?-u:\b[A-Z][A-Z0-9]{1,5}-D[0-9]{1,6}\b)").unwrap());
    let words = topics(text);
    if words.is_empty() {
        return String::new();
    }
    let upper = text.to_uppercase();
    let named: HashSet<_> = ID.find_iter(&upper).map(|m| m.as_str()).collect();
    let mut matches = Vec::new();
    for entry in entries {
        if !entry.current() || named.contains(entry.id.as_str()) {
            continue;
        }
        let title = topics(&entry.title);
        let score = title.intersection(&words).count();
        if score >= 2 || (score == 1 && title.len() == 1) {
            matches.push((score, entry));
        }
    }
    if matches.is_empty() {
        return String::new();
    }
    matches.sort_by_key(|(score, entry)| Reverse((*score, entry.num)));
    let titles = matches
        .into_iter()
        .take(5)
        .map(|(_, e)| {
            let title = if js::len(&e.title) > 50 {
                format!("{}...", slice_lossy(&e.title, 49))
            } else {
                e.title
            };
            format!("{} {title}", e.id)
        })
        .collect::<Vec<_>>();
    format!("{DECISION_HINT_PREFIX}{}.", titles.join("; "))
}

/// Snapshot the recipient's projects, then release the store before reading decision files.
/// Hints are optional. A missing writer or an unreadable file never prevents delivery.
pub async fn decision_hint(
    core: &Runtime,
    to: &str,
    text: String,
    project: Option<&str>,
) -> String {
    let Some(writer) = core.presentation.refs_writer() else {
        return String::new();
    };
    let mut codes = if let Some(project) = project {
        vec![project.to_owned()]
    } else {
        let Some(codes) = core.store.routing(|store| {
            store.agent(to).map(|agent| agent_codes(store, agent))
        }).await else {
            return String::new();
        };
        codes
    };
    tokio::task::spawn_blocking(move || {
        if codes.is_empty() {
            codes = writer.files().codes();
        } else {
            codes.push(ALL_CODE.into());
        }
        let mut seen = HashSet::new();
        let entries = codes
            .into_iter()
            .filter(|code| seen.insert(code.clone()))
            .flat_map(|code| writer.files().entries(&code, 'D'));
        line(entries, &text)
    })
    .await
    .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use podcode_core::refs::writer::{DecisionInput, RefsWriter};
    use serde_json::json;

    #[tokio::test]
    async fn rank_active_titles_ignore_named_ids_and_cap_ties_at_five() {
        let dir = tempfile::tempdir().unwrap();
        let writer = RefsWriter::new(dir.path());
        let add = |title: &str, replaces: Option<&str>| DecisionInput {
            title: Some(json!(title)),
            decision: Some(json!("Rule")),
            why: Some(json!("Reason")),
            decided_by: Some(json!("You")),
            added_by: "Lead".into(),
            replaces: replaces.map(|id| json!(id)),
            ..Default::default()
        };
        for title in [
            "No shadows anywhere in the UI",
            "Sidebar agent rows are one line",
            "Transcript is one continuous conversation",
            "Old sidebar layout",
        ] {
            writer.add_decision("ACM", &add(title, None)).await.unwrap();
        }
        writer
            .add_decision("ACM", &add("New sidebar layout", Some("ACM-D4")))
            .await
            .unwrap();
        let hint = |text| line(writer.files().entries("ACM", 'D').into_iter(), text);
        assert_eq!(
            hint("Add a status dot to the sidebar agent rows"),
            format!("{DECISION_HINT_PREFIX}ACM-D2 Sidebar agent rows are one line.")
        );
        assert_eq!(
            hint("Rework the sidebar layout"),
            format!("{DECISION_HINT_PREFIX}ACM-D5 New sidebar layout.")
        );
        assert_eq!(hint("Fix the build script"), "");
        assert_eq!(hint("Per acm-d2, add a dot to the sidebar agent rows"), "");
        for i in 1..=9 {
            writer
                .add_decision("APP", &add(&format!("Panel spacing rule {i}"), None))
                .await
                .unwrap();
        }
        let capped = line(
            writer.files().entries("APP", 'D').into_iter(),
            "Change the panel spacing",
        );
        assert_eq!(capped, format!("{DECISION_HINT_PREFIX}APP-D9 Panel spacing rule 9; APP-D8 Panel spacing rule 8; APP-D7 Panel spacing rule 7; APP-D6 Panel spacing rule 6; APP-D5 Panel spacing rule 5."));
    }
}
