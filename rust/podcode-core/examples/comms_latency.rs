//! Offline benchmark for the Rust mailbox and channels. Run with
//! cargo run --release -p podcode-core --example comms_latency
//! No listeners or agents. The host stays busy so enqueue timings exclude turn startup.
#[path = "../src/state/mod.rs"]
mod state;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use state::{
    channels::Channels,
    mailbox::{Ctx, Delivery, Mailbox},
    store::Store,
};
use std::{fs, hint::black_box, time::Instant};

struct Busy;
impl Delivery for Busy {
    fn ready(&mut self, _: &str) -> bool {
        false
    }
    fn send(&mut self, _: &str, _: &str, _: Value) -> Result<(), String> {
        unreachable!()
    }
    fn changed(&mut self, _: &mut Store, _: &Value) {}
    fn conversation_changed(&mut self, _: &Value) {}
}

fn measure<T: serde::Serialize>(
    digest: &mut Sha256,
    name: &str,
    n: usize,
    mut f: impl FnMut(usize) -> T,
) {
    let mut samples = Vec::with_capacity(n);
    for i in 0..n {
        let start = Instant::now();
        let result = black_box(f(i));
        samples.push(start.elapsed().as_nanos());
        digest.update(serde_json::to_vec(&result).unwrap());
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
    let home = dir.path();
    let body = "Project update ".repeat(32);
    let small = std::env::args().nth(1).as_deref() == Some("small");
    let (mail_count, post_count) = if small { (60, 40) } else { (1800, 1000) };
    let mut messages = Vec::new();
    for i in 0..mail_count {
        let (from, to) = if i % 2 == 0 { ("a", "b") } else { ("b", "a") };
        let mut m = json!({"id":format!("m{i}"),"conversationId":"prior","fromAgentId":from,"toAgentId":to,"ts":i,"status":"delivered","text":body});
        if i % 20 == 0 {
            m["delegation"] = json!({"task":"update"});
        }
        if i % 20 == 1 {
            m["replyTo"] = json!(format!("m{}", i - 1));
            m["report"] = json!({"outcome":"done"});
        }
        messages.push(m);
    }
    let fixture = json!({"agents":[{"id":"a","name":"Lead","role":"lead","projectIds":[]},{"id":"b","name":"Dev","role":"dev","projectIds":[]}],
        "settings":{"messageLimit":250},"messages":messages,"conversations":[{"id":"prior","stopped":false}],
        "channels":[{"id":"c","name":"team","memberIds":["a","b"]}]});
    fs::write(
        home.join("state.json"),
        serde_json::to_vec(&fixture).unwrap(),
    )
    .unwrap();
    fs::create_dir_all(home.join("channels")).unwrap();
    let mut posts = String::new();
    for i in 0..post_count {
        let mut post = json!({"id":format!("p{i}"),"channelId":"c","ts":i,"kind":"agent","fromName":"Dev","text":body});
        if i % 4 != 0 {
            post["threadId"] = json!(format!("p{}", i - i % 4));
        }
        posts.push_str(&post.to_string());
        posts.push('\n');
    }
    fs::write(home.join("channels/c.jsonl"), posts).unwrap();
    let mut store = Store::open(home).unwrap();
    let mut seq = 0;
    let mut mail = Mailbox::new(
        Box::new(|| 1_800_000_000_000.0),
        Box::new(move || {
            seq += 1;
            format!("new-{seq}")
        }),
    );
    let mut cx = Ctx {
        store: &mut store,
        host: &mut Busy,
    };
    let mut digest = Sha256::new();
    assert_eq!(cx.store.posts("c").len(), post_count);
    assert_eq!(mail.history(&cx, "a").unwrap().len(), 50);
    assert_eq!(mail.delegations(&cx, "a").unwrap().len(), mail_count / 20);
    measure(&mut digest, "history", 100, |_| {
        mail.history(&cx, "a").unwrap()
    });
    measure(&mut digest, "delegations", 50, |_| {
        mail.delegations(&cx, "a").unwrap()
    });
    measure(&mut digest, "urgent_check", 100, |_| {
        mail.take_urgent(&mut cx, "b")
    });
    measure(&mut digest, "channel", 100, |_| {
        Channels::read(cx.store, "a", "c", 30, None).unwrap()
    });
    let thread = json!(format!("p{}", post_count - 4));
    measure(&mut digest, "thread", 100, |_| {
        Channels::read(cx.store, "a", "c", 30, Some(&thread)).unwrap()
    });
    let mut requests = Vec::new();
    measure(&mut digest, "send", 100, |i| {
        let m = mail
            .send(
                &mut cx,
                "a",
                "b",
                &format!("Question {i}"),
                true,
                Default::default(),
            )
            .unwrap();
        mail.run_scheduled(&mut cx);
        requests.push(m["id"].as_str().unwrap().to_owned());
        m
    });
    measure(&mut digest, "reply", 100, |i| {
        let m = mail
            .reply(
                &mut cx,
                "b",
                &requests[i],
                &format!("Answer {i}"),
                false,
                Default::default(),
            )
            .unwrap();
        mail.run_scheduled(&mut cx);
        m
    });
    assert_eq!(cx.store.messages().len(), mail_count + 200);
    assert_eq!(mail.pending(&cx, "a"), 100);
    assert_eq!(mail.pending(&cx, "b"), 100);
    measure(&mut digest, "queue_counts", 100, |_| {
        (mail.pending(&cx, "a"), mail.pending(&cx, "b"))
    });
    cx.store.flush().unwrap();
    digest.update(fs::read(home.join("state.json")).unwrap());
    println!("sha256={:x}", digest.finalize());
}
