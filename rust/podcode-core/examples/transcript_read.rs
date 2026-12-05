//! One read of a transcript, as the entries route does it (ACH-263): for the memory bench
//! (scripts/transcripts-memory-bench.mjs), which measures this process's peak RSS from outside.
//!
//!   transcript_read <file.jsonl> [--append <line>]   cold read; with --append, then a warm read after it
//!   transcript_read --idle                           the same process doing no read (the baseline)

#[path = "../src/transcripts.rs"]
#[allow(dead_code)]
mod transcripts;

use std::io::Write;
use std::time::Instant;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("--idle") {
        println!("idle");
        return;
    }
    let path = std::path::PathBuf::from(args.first().expect("usage: transcript_read <file.jsonl> [--append <line>]"));
    let mut t = transcripts::Transcript::new();
    let started = Instant::now();
    t.sync(&path).expect("read");
    let mut out = Vec::new();
    t.write_entries(None, &mut out);
    let cold = started.elapsed();
    // FNV-1a 64 of the answer, as the bench computes TypeScript's, so the two can be compared.
    let fnv = out.iter().fold(0xcbf29ce484222325u64, |h, &b| (h ^ u64::from(b)).wrapping_mul(0x100000001b3));
    let mut report = format!("cold {:.1} ms, {} bytes answered, fnv {fnv:016x}", cold.as_secs_f64() * 1000.0, out.len());
    if let Some(at) = args.iter().position(|a| a == "--append") {
        let line = &args[at + 1];
        std::fs::OpenOptions::new().append(true).open(&path).unwrap().write_all(format!("{line}\n").as_bytes()).unwrap();
        let started = Instant::now();
        t.sync(&path).expect("read");
        out.clear();
        t.write_entries(None, &mut out);
        report.push_str(&format!("; warm after an append {:.2} ms", started.elapsed().as_secs_f64() * 1000.0));
    }
    println!("{report}");
}
