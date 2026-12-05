//! ACH-305 benchmark entry point; reads only a disposable source JSON supplied by the benchmark.
#[allow(dead_code)]
#[path = "../src/storage.rs"]
mod storage;
fn main() {
    let file = std::env::args_os().nth(1).expect("source JSON path");
    let source =
        serde_json::from_slice(&std::fs::read(file).expect("read source")).expect("source JSON");
    let start = std::time::Instant::now();
    let snapshot = storage::scan(source).expect("supported scan");
    println!(
        "{}",
        serde_json::json!({ "elapsedMs": start.elapsed().as_secs_f64() * 1000.0, "snapshot": snapshot })
    );
}
