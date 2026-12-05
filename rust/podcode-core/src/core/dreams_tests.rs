//! The dreams service's own pieces; the routes are proved end to end by the contracts
//! (tests/contract/memory.test.ts, userProfile.test.ts, dreams.test.ts, walkthroughs.test.ts),
//! which run against TypeScript and against this core.

use super::*;

#[test]
fn a_transcript_reads_as_typescripts_store_reads_it() {
    let dir = std::env::temp_dir().join(format!("podcode-dreams-transcript-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("a.jsonl");
    std::fs::write(&file, "{\"id\":\"1\",\"text\":\"one\"}\n{\"id\":\"2\",\"text\":\"two\"}\n{\"id\":\"1\",\"text\":\"one, edited\"}\n{\"id\":\"3\",\"te").unwrap();
    let entries = read_transcript(&file);
    assert_eq!(entries, vec![json!({ "id": "1", "text": "one, edited" }), json!({ "id": "2", "text": "two" })]);
    assert!(read_transcript(&dir.join("missing.jsonl")).is_empty());
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn ids_are_version_4_uuids() {
    let id = dreams::Runtime::uuid(&SystemClock);
    assert_eq!(id.len(), 36);
    assert_eq!(&id[14..15], "4");
    assert!(matches!(&id[19..20], "8" | "9" | "a" | "b"));
    assert_ne!(id, dreams::Runtime::uuid(&SystemClock));
}
