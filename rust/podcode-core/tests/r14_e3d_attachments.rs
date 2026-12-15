//! ACH-543: original attachment store assertions, using native public APIs.
use podcode_core::dreams::{
    attachments::{sniff_image, Attachments, MAX_IMAGE_BYTES},
    Runtime,
};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
const PNG: &[u8] = &[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0];
const JPEG: &[u8] = &[0xff, 0xd8, 0xff, 0xe0, 0, 0];
#[derive(Default)]
struct Clock(AtomicUsize);
impl Runtime for Clock {
    fn now(&self) -> i64 {
        0
    }
    fn uuid(&self) -> String {
        format!(
            "00000000-0000-4000-8000-{:012x}",
            self.0.fetch_add(1, Ordering::Relaxed)
        )
    }
}
fn store() -> (tempfile::TempDir, Attachments) {
    let dir = tempfile::tempdir().unwrap();
    let store = Attachments {
        root: dir.path().join("attachments"),
        runtime: Arc::new(Clock::default()),
    };
    (dir, store)
}
#[test]
fn image_types_come_from_bytes() {
    assert_eq!(sniff_image(PNG), Some("image/png"));
    assert_eq!(sniff_image(JPEG), Some("image/jpeg"));
    assert_eq!(
        sniff_image(b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>"),
        None
    );
    assert_eq!(sniff_image(b"hello"), None);
}
#[test]
fn save_checks_bytes_size_and_generated_name() {
    let (_dir, s) = store();
    let saved = s.save("a1", PNG, &json!("shot%20one.png")).unwrap();
    assert!(regex::Regex::new(r"^[0-9a-f-]{36}\.png$")
        .unwrap()
        .is_match(&saved.id));
    assert_eq!(saved.name, "shot one.png");
    assert_eq!(saved.media_type, "image/png");
    assert_eq!(s.file("a1", &saved.id).unwrap().2, PNG.len() as u64);
    assert_eq!(s.save("a1", &[], &Value::Null).unwrap_err().status, 400);
    assert_eq!(
        s.save("a1", b"<svg/>", &Value::Null).unwrap_err().status,
        415
    );
    let mut large = PNG.to_vec();
    large.extend(vec![0; MAX_IMAGE_BYTES]);
    assert_eq!(s.save("a1", &large, &Value::Null).unwrap_err().status, 413);
    assert_eq!(
        s.save("a1", JPEG, &json!("../../etc/passwd")).unwrap().name,
        "passwd"
    );
}
#[test]
fn ownership_generated_names_resolution_and_removal() {
    let (_dir, s) = store();
    let saved = s.save("a1", PNG, &Value::Null).unwrap();
    assert_eq!(s.file("a2", &saved.id).unwrap_err().status, 404);
    assert_eq!(
        s.file("a1", &format!("../a1/{}", saved.id))
            .unwrap_err()
            .status,
        404
    );
    assert_eq!(s.file("a1", "notes.txt").unwrap_err().status, 404);
    let resolved = s
        .resolve("a1", &json!([{"id":saved.id,"name":"mine.png"}]))
        .unwrap();
    assert_eq!(resolved[0].attachment.name, "mine.png");
    assert!(resolved[0].path.exists());
    assert_eq!(s.resolve("a2", &json!([saved.id])).unwrap_err().status, 400);
    assert_eq!(
        s.resolve("a1", &json!("not a list")).unwrap_err().status,
        400
    );
    assert_eq!(
        s.resolve("a1", &json!(vec![&saved.id; 5]))
            .unwrap_err()
            .status,
        400
    );
    assert!(s.resolve("a1", &Value::Null).unwrap().is_empty());
    s.remove("a1").unwrap();
    assert_eq!(s.file("a1", &saved.id).unwrap_err().status, 404);
}
