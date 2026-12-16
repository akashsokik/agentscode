//! Offline SuperStore timings. Run with cargo run --release -p podcode-core --example store_latency.
//! Only synthetic issues and a temporary home. No app, network or provider.
use podcode_core::superstore::{ClaimCheck, Env, NewIssue, SuperStore};
use std::hint::black_box;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
use std::time::Instant;

struct Clock(AtomicU64);
impl Env for Clock {
    fn now_ms(&self) -> f64 {
        1_800_000_000_000.0
    }
    fn uuid(&self) -> String {
        format!(
            "{:08x}-0000-4000-8000-000000000000",
            self.0.fetch_add(1, Ordering::Relaxed)
        )
    }
}

fn measure<T>(name: &str, n: usize, mut operation: impl FnMut(usize) -> T) {
    let mut samples = Vec::with_capacity(n);
    for i in 0..n {
        let start = Instant::now();
        drop(black_box(operation(i)));
        samples.push(start.elapsed().as_nanos());
    }
    samples.sort_unstable();
    println!(
        "{name} n={n} p50_ns={} p95_ns={}",
        samples[n / 2],
        samples[n * 95 / 100]
    );
}

fn main() {
    let dir = tempfile::tempdir().unwrap();
    let clock = Arc::new(Clock(AtomicU64::new(1)));
    let now = clock.now_ms();
    let open = || {
        SuperStore::new(
            dir.path(),
            Arc::new(|_: &str| Some("ACH".into())),
            clock.clone(),
        )
    };
    let store = open();
    let check = ClaimCheck {
        in_scope: &|_| true,
        name_of: &str::to_owned,
        role: None,
        reviews: false,
    };
    for i in 1..=40 {
        let issue = NewIssue {
            text: format!("Issue {i} {}", "detail text ".repeat(80)).into(),
            project_id: Some("p1".into()),
            by_user: true,
            ..NewIssue::default()
        };
        store.add_issue(&issue, now).unwrap();
    }
    let key = "ACH-40";
    store.claim_issue(key, "dev", &check, now).unwrap();
    assert_eq!(store.issues().unwrap().len(), 40);
    measure("lookup", 1000, |_| store.issue_by_ref(key).unwrap());
    measure("wake_count", 1000, |_| store.wakes_since(now).unwrap());
    measure("list", 300, |_| store.issues().unwrap());
    measure("scan", 300, |_| {
        let issues = store.issue_snapshot().unwrap();
        issues
            .iter()
            .filter(|issue| issue["status"] == "in_progress")
            .count()
    });
    measure("cold_lookup", 80, |_| open().issue_by_ref(key).unwrap());
    measure("claim_renewal", 100, |i| {
        let result = store
            .claim_issue(key, "dev", &check, now + i as f64)
            .unwrap();
        assert_eq!(result["renewed"], true);
        result
    });
    measure("wake_save", 100, |i| {
        store.note_wake(now + i as f64).unwrap()
    });
    assert_eq!(store.wakes_since(now).unwrap(), 100);
    let keys: Vec<_> = (1..40).map(|i| format!("ACH-{i}")).collect();
    measure("claim", keys.len(), |i| {
        let result = store
            .claim_issue(&keys[i], "dev", &check, now + 200.0 + i as f64)
            .unwrap();
        assert_eq!(result["renewed"], false);
        result
    });
    measure("submit", keys.len(), |i| {
        store
            .submit_issue(
                &keys[i],
                "dev",
                Some("Ready for review."),
                now + 300.0 + i as f64,
            )
            .unwrap()
    });
    assert_eq!(store.view(None).unwrap(), open().view(None).unwrap());
    for name in ["super.json", "issues.json"] {
        use sha2::{Digest, Sha256};
        let bytes = std::fs::read(dir.path().join(name)).unwrap();
        println!(
            "{name} bytes={} sha256={:x}",
            bytes.len(),
            Sha256::digest(&bytes)
        );
    }
}
