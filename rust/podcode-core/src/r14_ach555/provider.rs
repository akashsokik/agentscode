//! ACH-555: rejected teardown gates and running-only side dispatch, with no processes.
use podcode_core::turns::scoped::{
    Disposal, Failure, Input, Resolve, ScopedHost, ScopedRunner, Token,
};
use serde_json::{json, Map, Value};
#[derive(Default)]
struct Host {
    children: Vec<u64>,
    cancelled: Vec<Value>,
    results: Vec<Map<String, Value>>,
    settled: Vec<Result<Option<bool>, Failure>>,
    sides: Vec<String>,
}
impl ScopedHost for Host {
    fn resolve(&mut self, _: Token) -> Resolve {
        Resolve::Ready("/tmp".into())
    }
    fn create(&mut self, g: u64, _: &str) -> Result<(), Failure> {
        self.children.push(g);
        Ok(())
    }
    fn send(&mut self, _: u64, _: &Input) -> Result<(), Failure> {
        Ok(())
    }
    fn dispose(&mut self, _: u64) -> Disposal {
        Disposal::Later
    }
    fn retired(&mut self) {}
    fn cancelled(&mut self, t: Option<&Value>, _: &str) {
        self.cancelled.push(
            t.and_then(|t| t.get("summary"))
                .cloned()
                .unwrap_or(Value::Null),
        );
    }
    fn turn_start(&mut self, _: Option<&Value>) {}
    fn turn_end(&mut self, r: Map<String, Value>) {
        self.results.push(r);
    }
    fn ready(&mut self) {}
    fn error_entry(&mut self, _: &str) {}
    fn closed(&mut self, _: Option<&str>) {}
    fn settled(&mut self, _: u64, r: Result<Option<bool>, Failure>) {
        self.settled.push(r);
    }
}
fn input(s: &str, task: bool) -> Input {
    Input {
        text: s.into(),
        task: task.then(|| json!({"source":"user","summary":s})),
        ..Default::default()
    }
}
#[test]
fn failed_interrupt_redirect_and_dispose_keep_the_gate_and_never_replace_the_provider() {
    for mode in ["interrupt", "redirect", "dispose"] {
        let mut h = Host::default();
        let mut r = ScopedRunner::new();
        r.send(&mut h, input("work", false)).unwrap();
        r.send(&mut h, input("queued", true)).unwrap();
        let g = r.child().unwrap();
        if mode == "dispose" {
            r.dispose(&mut h, 1)
        } else {
            r.interrupt(&mut h, mode == "redirect", 1);
            r.send(&mut h, input("during disposal", true)).unwrap();
        }
        r.disposed(&mut h, g, Err(Failure::new("still alive")));
        assert_eq!(h.settled[0].as_ref().unwrap_err().message, "still alive");
        assert!(!r.accepting(), "{mode}");
        assert!(r.busy(), "failed disposal remains a gate");
        assert_eq!(
            h.cancelled,
            if mode == "dispose" {
                vec![json!("queued")]
            } else {
                vec![json!("queued"), json!("during disposal")]
            }
        );
        assert_eq!(h.results.len(), 1);
        assert_eq!(h.results[0]["error"], "still alive");
        assert!(r
            .send(&mut h, input("unsafe replacement", false))
            .unwrap_err()
            .message
            .contains("closed"));
        r.ready(&mut h, g);
        for handle in [2, 3] {
            r.dispose(&mut h, handle);
            assert_eq!(
                h.settled.last().unwrap().as_ref().unwrap_err().message,
                "still alive"
            );
        }
        // ScopedRunner detaches the child while draining. The host still owns it:
        // the failed disposal has not confirmed an exit or created a replacement.
        assert_eq!(h.children, [g], "no confirmed provider exit");
        assert_eq!(h.children.len(), 1);
    }
}
#[test]
fn side_dispatch_only_reaches_a_provider_while_a_turn_runs() {
    let mut h = Host::default();
    let mut r = ScopedRunner::new();
    assert_eq!(r.side(), None);
    r.send(&mut h, input("Work", false)).unwrap();
    let g = r.child().unwrap();
    let side = r.side().map(|n| {
        assert_eq!(n, g);
        h.sides.push("Q?".into());
        json!({"ok":true,"text":"Yes."})
    });
    assert_eq!(side, Some(json!({"ok":true,"text":"Yes."})));
    r.turn_end(&mut h, g, json!({"ok":true}).as_object().unwrap().clone());
    assert_eq!(r.side(), None, "no turn, nothing to answer beside");
    assert_eq!(h.sides, ["Q?"]);
}
