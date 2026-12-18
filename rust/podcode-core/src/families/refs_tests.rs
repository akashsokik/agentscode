use super::*;

/// The Markdown read itself, with the core's context given as the core gives it (core_context):
/// the entry from the project's notes.md, its mention count and the places that cite it.
#[tokio::test]
async fn a_detail_read_comes_from_markdown_with_the_cores_counts_and_citations() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("projects/TST")).unwrap();
    std::fs::write(dir.path().join("projects/TST/notes.md"), "## TST-N1 Rust reader\n- author: Vic\n\nBody from Markdown.\n").unwrap();
    let ctx = Context::new(dir.path().to_owned(), None);
    let meta = json!({ "projects": [], "counts": { "TST-N1": 2 }, "citations": [{ "key": "citation" }] });
    let body = calculate(&ctx, Read::Detail("TST-N1".into()), meta.clone()).await.expect("the note is read");
    assert_eq!(body["body"], "Body from Markdown.");
    assert_eq!(body["mentions"], 2);
    assert_eq!(body["citations"], json!([{ "key": "citation" }]));
    assert!(calculate(&ctx, Read::Detail("TST-N99".into()), meta).await.is_none(), "no such note");
}

/// Without a core there is no context to read with: the family hands the request back, and no
/// TypeScript server is asked (ACH-581).
#[tokio::test]
async fn without_a_core_there_is_no_context() {
    let dir = tempfile::tempdir().unwrap();
    let ctx = Context::new(dir.path().to_owned(), Some("core-run-key".into()));
    assert!(metadata(&ctx, &Read::Index).await.is_none());
}
