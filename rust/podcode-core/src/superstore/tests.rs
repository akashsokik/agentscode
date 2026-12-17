//! The SuperStore against TypeScript's own (testdata/superstore/oracle.mjs): every case's steps run
//! here on a fresh data dir with the same clock and ids, and each answer (value or error) and every
//! file left in the dir must match what TypeScript gave, byte for byte.

use super::*;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};

/// The oracle's clock and ids: `now` per step, and 00000001-0000-4000-8000-000000000001 onward.
struct FakeEnv {
    now: Mutex<f64>,
    ids: AtomicU64,
}

impl Env for FakeEnv {
    fn now_ms(&self) -> f64 {
        *self.now.lock().unwrap()
    }
    fn uuid(&self) -> String {
        let n = self.ids.fetch_add(1, Ordering::SeqCst) + 1;
        format!("{n:08x}-0000-4000-8000-{n:012x}")
    }
}

fn files(dir: &std::path::Path) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for entry in std::fs::read_dir(dir).unwrap().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        out.insert(name, std::fs::read_to_string(entry.path()).unwrap());
    }
    out
}

fn issues_value(list: Vec<Issue>) -> Value {
    Value::Array(list.into_iter().map(Value::Object).collect())
}

/// The oracle's `resolve`: "@prev" the last answer, "@stepN" step N's, "@ACH-3" that issue's id.
fn resolve(store: &SuperStore, value: &Value, prev: &Value, done: &[Value]) -> Value {
    match value {
        Value::String(s) if s == "@prev" => prev.clone(),
        Value::String(s) if s.starts_with("@step") && s[5..].split('.').next().is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())) => {
            let (n, field) = s[5..].split_once('.').map_or((&s[5..], None), |(n, f)| (n, Some(f)));
            let v = done.get(n.parse::<usize>().unwrap()).cloned().unwrap_or(Value::Null);
            match field {
                Some(f) => v.get(f).cloned().unwrap_or(Value::Null),
                None => v,
            }
        }
        Value::String(s) if s.starts_with('@') => store.issues().unwrap().iter().find(|g| js::string(g.get("key")) == Some(&s[1..])).and_then(|g| g.get("id").cloned()).unwrap_or_else(|| value.clone()),
        Value::Array(items) => Value::Array(items.iter().map(|v| resolve(store, v, prev, done)).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(k, v)| (k.clone(), resolve(store, v, prev, done))).collect()),
        other => other.clone(),
    }
}

fn actor(v: Option<&Value>) -> Actor {
    match v.and_then(|b| b.get("kind")).and_then(Value::as_str) {
        Some("agent") => Actor::Agent(v.and_then(|b| b.get("id")).and_then(Value::as_str).unwrap_or_default().to_string()),
        Some("user") => Actor::User,
        Some("podcode") => Actor::Podcode,
        _ => Actor::Super,
    }
}

/// The oracle's scope: true, false, or the project ids in scope (null for none).
fn scope(v: Option<&Value>) -> impl Fn(&Issue) -> bool {
    let v = v.cloned().unwrap_or(Value::Bool(true));
    move |g: &Issue| match &v {
        Value::Bool(b) => *b,
        Value::Array(list) => list.contains(g.get("projectId").unwrap_or(&Value::Null)),
        _ => true,
    }
}

/// A list of ids as a predicate; null (or missing) picks everything.
fn listed(v: Option<&Value>) -> impl Fn(&str) -> bool {
    let list: Option<Vec<String>> = v.and_then(Value::as_array).map(|l| l.iter().filter_map(Value::as_str).map(str::to_string).collect());
    move |x: &str| list.as_ref().is_none_or(|l| l.iter().any(|y| y == x))
}

fn opt_str(v: Option<&Value>) -> Option<&str> {
    v.and_then(Value::as_str)
}

fn as_str(v: Option<&Value>) -> String {
    opt_str(v).unwrap_or_default().to_string()
}

/// One step's call, as the oracle's `call` makes it, with its arguments resolved.
fn call(store: &SuperStore, step: &Value, a: &[Value]) -> Result<Value, StoreError> {
    let op = step["op"].as_str().unwrap();
    let now = step["now"].as_f64().unwrap();
    let at = |i: usize| a.get(i);
    let issue = |r: Result<Issue, StoreError>| r.map(Value::Object);
    let list = |r: Result<Vec<Issue>, StoreError>| r.map(issues_value);
    match op {
        "issues" => list(store.issues()),
        "routines" => store.routines().map(Value::Array),
        "view" => store.view(opt_str(at(0))),
        "issue" => issue(store.issue(&as_str(at(0)))),
        "issueByRef" => issue(store.issue_by_ref(&as_str(at(0)))),
        "readyIssues" => {
            let who_v = at(2).cloned().unwrap_or(Value::Null);
            let taken: Option<Vec<String>> = who_v.get("reviewTaken").and_then(Value::as_array).map(|l| l.iter().filter_map(Value::as_str).map(str::to_string).collect());
            let taken_fn = |g: &Issue| taken.as_ref().is_some_and(|t| t.iter().any(|x| Some(x.as_str()) == js::string(g.get("id"))));
            let labels: Vec<String> = at(1).and_then(Value::as_array).map(|l| l.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
            let who = Who { agent_id: opt_str(who_v.get("agentId")), role: opt_str(who_v.get("role")), reviews: who_v.get("reviews").and_then(Value::as_bool).unwrap_or(false), review_taken: taken.is_some().then_some(&taken_fn as &dyn Fn(&Issue) -> bool) };
            store.ready_issues(&scope(at(0)), &labels, &who)
        }
        "claimIssue" => {
            let c = at(2).cloned().unwrap_or(Value::Null);
            let names = c.get("names").cloned().unwrap_or(Value::Null);
            let name_of = |id: &str| names.get(id).and_then(Value::as_str).unwrap_or(id).to_string();
            let in_scope = scope(c.get("scope"));
            let check = ClaimCheck { in_scope: &in_scope, name_of: &name_of, role: opt_str(c.get("role")), reviews: c.get("reviews").and_then(Value::as_bool).unwrap_or(false) };
            store.claim_issue(&as_str(at(0)), &as_str(at(1)), &check, now)
        }
        "releaseIssue" => issue(store.release_issue(&as_str(at(0)), &actor(at(1)), opt_str(at(2)), now)),
        "retryIssue" => issue(store.retry_issue(&as_str(at(0)), &actor(at(1)), now)),
        "submitIssue" => issue(store.submit_issue(&as_str(at(0)), &as_str(at(1)), opt_str(at(2)), now)),
        "postProgress" => issue(store.post_progress(&as_str(at(0)), &as_str(at(1)), &as_str(at(2)), now)),
        "failIssue" => issue(store.fail_issue(&as_str(at(0)), &as_str(at(1)), &as_str(at(2)), now)),
        "cancelIssue" => issue(store.cancel_issue(&as_str(at(0)), &actor(at(1)), opt_str(at(2)), now, opt_str(at(3)))),
        "reopenIssue" => issue(store.reopen_issue(&as_str(at(0)), &as_str(at(1)), opt_str(at(2)), now)),
        "addIssueBatch" => {
            let input = at(0).cloned().unwrap_or(Value::Null);
            let items: Vec<BatchItem> = input["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|i| BatchItem {
                    reference: as_str(i.get("ref")),
                    text: i.get("text").cloned().unwrap_or(Value::Null),
                    title: i.get("title").cloned(),
                    labels: i.get("labels").cloned(),
                    priority: i.get("priority").cloned(),
                    agent_id: opt_str(i.get("agentId")).map(str::to_string),
                    needs: i.get("needs").and_then(Value::as_array).map(|n| n.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default(),
                })
                .collect();
            list(store.add_issue_batch(opt_str(input.get("projectId")), &as_str(input.get("leadId")), &scope(input.get("scope")), &items, opt_str(input.get("parentId")), now))
        }
        "finishBatches" => store.finish_batches().map(Value::Array),
        "takeDelegatedClaim" => store.take_delegated_claim(&as_str(at(0)), &as_str(at(1)), opt_str(at(2)) == Some("review"), &actor(at(3)), now).map(|o| o.map_or(Value::Null, Value::Object)),
        "releaseSplitParents" => list(store.release_split_parents(&actor(at(0)), now)),
        "freeClaims" | "freeReviews" => {
            let who = at(0).and_then(|w| w.get("agentId")).and_then(Value::as_str).map(str::to_string);
            let by = if at(2).is_some_and(|b| !b.is_null()) { actor(at(2)) } else { Actor::Podcode };
            let why = as_str(at(1));
            if op == "freeClaims" {
                let which = |g: &Issue| who.as_deref().is_none_or(|w| g.get("claim").and_then(|c| c.get("agentId")).and_then(Value::as_str) == Some(w));
                list(store.free_claims(&which, &why, now, &by))
            } else {
                let which = |r: &Map<String, Value>, _: &Issue| who.as_deref().is_none_or(|w| r.get("agentId").and_then(Value::as_str) == Some(w));
                list(store.free_reviews(&which, &why, now, &by))
            }
        }
        "refreshLeases" => store.refresh_leases(&listed(at(0)), now).map(Value::from),
        "expireClaims" => {
            let pairs: Vec<(String, String)> = at(0).and_then(Value::as_array).map(|l| l.iter().map(|p| (as_str(p.get(0)), as_str(p.get(1)))).collect()).unwrap_or_default();
            list(store.expire_claims(&|agent: &str, issue_id: &str, _: &[Issue]| pairs.iter().any(|(x, y)| x == agent && y == issue_id), now))
        }
        "reviewIssue" => issue(store.review_issue(&as_str(at(0)), &as_str(at(1)), opt_str(at(2)) == Some("passed"), &as_str(at(3)), now)),
        "renewClaims" => {
            let touched = listed(at(1));
            let working_ids = listed(at(2));
            store.renew_claims(&as_str(at(0)), now, &touched, &|g: &Issue| working_ids(js::string(g.get("id")).unwrap_or(""))).map(Value::Bool)
        }
        "addIssue" => {
            let i = at(0).cloned().unwrap_or(Value::Null);
            let input = NewIssue {
                text: i.get("text").cloned().unwrap_or(Value::Null),
                project_id: opt_str(i.get("projectId")).map(str::to_string),
                by_user: opt_str(i.get("by")) == Some("user"),
                title: i.get("title").cloned(),
                status: i.get("status").cloned(),
                priority: i.get("priority").cloned(),
                due_date: i.get("dueDate").cloned(),
                labels: i.get("labels").cloned(),
                parent_id: opt_str(i.get("parentId")).map(str::to_string),
            };
            issue(store.add_issue(&input, now))
        }
        "updateIssue" => {
            let patch = Patch::from_json(at(1).and_then(Value::as_object).unwrap_or(&Map::new()));
            let by = if at(2).is_some_and(|b| !b.is_null()) { actor(at(2)) } else { Actor::Super };
            issue(store.update_issue(&as_str(at(0)), &patch, now, &by))
        }
        "removeIssue" => issue(store.remove_issue(&as_str(at(0)))),
        "moveIssue" => list(store.move_issue(&as_str(at(0)), at(1).and_then(Value::as_f64).unwrap_or(f64::NAN))),
        "restoreIssue" => store.restore_issue(&as_str(at(0)), at(1).filter(|v| !v.is_null()), at(2).and_then(Value::as_bool).unwrap_or(false)).map(|()| Value::Null),
        "addRoutine" => store.add_routine(at(0).and_then(Value::as_object).unwrap(), opt_str(at(1)) == Some("user"), now),
        "updateRoutine" => store.update_routine(&as_str(at(0)), at(1).and_then(Value::as_object).unwrap()),
        "removeRoutine" => store.remove_routine(&as_str(at(0))),
        "takeDueRoutines" => store.take_due_routines(&local(now)).map(|due| Value::Array(due.into_iter().map(|(r, at)| serde_json::json!({ "routine": r, "dueAt": js::js_num(at) })).collect())),
        "consumeAsk" => store.consume_ask(&as_str(at(0)), &as_str(at(1)), now).map(|()| Value::Null),
        "openAsks" => store.open_asks().map(Value::Array),
        "ask" => store.ask(at(0).and_then(Value::as_object).unwrap(), now),
        "expireAsks" => store.expire_asks(at(0).and_then(Value::as_f64).unwrap(), now).map(Value::Array),
        "answer" => store.answer(&as_str(at(0)), opt_str(at(1)), now),
        "record" => store.record(at(0).and_then(Value::as_object).unwrap(), now),
        "action" => store.action(&as_str(at(0))),
        "updateAction" => store.update_action(&as_str(at(0)), at(1).and_then(Value::as_object).unwrap()),
        "markUndone" => store.mark_undone(&as_str(at(0)), now),
        "createdSince" => store.created_since(at(0).and_then(Value::as_f64).unwrap()).map(Value::from),
        "wakesSince" => store.wakes_since(at(0).and_then(Value::as_f64).unwrap()).map(Value::from),
        "takeBrief" => store.take_brief(&local(now)).map(Value::Bool),
        "spentToday" => store.spent_today(&local(now)).map(js::js_num),
        "addAutonomousCost" => store.add_autonomous_cost(at(0).and_then(Value::as_f64).unwrap(), &local(now)).map(|()| Value::Null),
        "noteWake" => store.note_wake(now).map(|()| Value::Null),
        other => panic!("unknown op {other}"),
    }
}

/// `new Date(now)` in the oracle's zone, Europe/Berlin, named here rather than read from TZ: chrono's
/// Local ignores TZ on Windows, and setting it races other test threads.
fn local(now: f64) -> chrono::DateTime<chrono_tz::Tz> {
    use chrono::TimeZone;
    chrono_tz::Europe::Berlin.timestamp_millis_opt(now as i64).unwrap()
}

/// Where two texts first differ, with some context, for a readable failure.
fn first_difference(a: &str, b: &str) -> String {
    let at = a.chars().zip(b.chars()).position(|(x, y)| x != y).unwrap_or(a.len().min(b.len()));
    let around = |s: &str| s.chars().skip(at.saturating_sub(80)).take(200).collect::<String>();
    format!("at char {at}:\n  rust: …{}…\n  ts:   …{}…", around(a), around(b))
}

#[test]
fn super_store_matches_typescript_byte_for_byte() {
    let cases: Value = js::parse(include_str!("../../testdata/superstore/cases.json")).expect("cases.json");
    let mut failures = Vec::new();
    for (n, case) in cases.as_array().unwrap().iter().enumerate() {
        let name = case["name"].as_str().unwrap();
        let dir = std::env::temp_dir().join(format!("podcode-superstore-test-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        if let Some(seed) = case.get("seed").and_then(Value::as_object) {
            for (file, text) in seed {
                std::fs::write(dir.join(file), text.as_str().unwrap()).unwrap();
            }
        }
        let codes: Map<String, Value> = case.get("codes").and_then(Value::as_object).cloned().unwrap_or_default();
        let env = Arc::new(FakeEnv { now: Mutex::new(0.0), ids: AtomicU64::new(0) });
        let store = SuperStore::new(&dir, Arc::new(move |id: &str| codes.get(id).and_then(Value::as_str).map(str::to_string)), env.clone());
        let (mut prev, mut done) = (Value::Null, Vec::new());
        for (s, step) in case["steps"].as_array().unwrap().iter().enumerate() {
            *env.now.lock().unwrap() = step["now"].as_f64().unwrap();
            let label = format!("case {n} \"{name}\", step {s} ({})", step["op"]);
            let args = resolve(&store, step.get("args").unwrap_or(&Value::Array(Vec::new())), &prev, &done);
            let got = call(&store, step, args.as_array().map(Vec::as_slice).unwrap_or(&[]));
            prev = got.as_ref().cloned().unwrap_or(Value::Null);
            done.push(prev.clone());
            match (&got, step.get("value"), step.get("error")) {
                (Ok(value), Some(want), _) => {
                    let (rust, ts) = (js::stringify(value), js::stringify(want));
                    if rust != ts {
                        failures.push(format!("{label}: value differs {}", first_difference(&rust, &ts)));
                    }
                }
                (Err(err), _, Some(want)) => {
                    let want = StoreError::new(want["status"].as_u64().unwrap() as u16, want["message"].as_str().unwrap());
                    if *err != want {
                        failures.push(format!("{label}: error {err} where TypeScript gave {want}"));
                    }
                }
                _ => failures.push(format!("{label}: {got:?} where TypeScript gave {}", js::stringify(step))),
            }
            let ids = env.ids.load(Ordering::SeqCst);
            if Some(ids) != step["ids"].as_u64() {
                failures.push(format!("{label}: {ids} ids taken where TypeScript took {}", step["ids"]));
            }
            let want: BTreeMap<String, String> = step["files"].as_object().unwrap().iter().map(|(k, v)| (k.clone(), v.as_str().unwrap().to_string())).collect();
            let have = files(&dir);
            if have.keys().ne(want.keys()) {
                failures.push(format!("{label}: files {:?} where TypeScript left {:?}", have.keys().collect::<Vec<_>>(), want.keys().collect::<Vec<_>>()));
            }
            for (file, text) in &want {
                if let Some(mine) = have.get(file).filter(|mine| *mine != text) {
                    failures.push(format!("{label}: {file} differs {}", first_difference(mine, text)));
                }
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
    assert!(failures.is_empty(), "{} difference(s) from TypeScript:\n{}", failures.len(), failures.join("\n\n"));
}

#[test]
fn numbers_print_as_javascript_prints_them() {
    let cases = [(0.0, "0"), (-0.0, "0"), (3.0, "3"), (2.5, "2.5"), (1796399460000.0, "1796399460000"), (1e21, "1e+21"), (1.5e21, "1.5e+21"), (1e-7, "1e-7"), (1.25e-7, "1.25e-7"), (0.000001, "0.000001"), (123456789012345680000.0, "123456789012345680000"), (0.1 + 0.2, "0.30000000000000004"), (-42.75, "-42.75")];
    for (x, want) in cases {
        assert_eq!(js::number_string(x), want, "{x:e}");
    }
    assert_eq!(js::stringify(&js::parse(r#"{"b":1,"10":2,"a":[3.0,1.79639946e12],"2":"x\u0001\"\\\n"}"#).unwrap()), r#"{"2":"x\u0001\"\\\n","10":2,"b":1,"a":[3,1796399460000]}"#);
}

/// R2's read cache (ACH-257): with both files settled, reads come from the kept copy, and a change
/// made outside the store (a hand edit, an older build) is still seen at the next read.
#[test]
fn a_hand_edit_is_seen_after_the_cache_is_warm() {
    let dir = std::env::temp_dir().join(format!("podcode-superstore-cache-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    // Well past the racy window: every read may be kept.
    let later = SystemEnv.now_ms() + 600_000.0;
    let env = Arc::new(FakeEnv { now: Mutex::new(later), ids: AtomicU64::new(0) });
    let store = SuperStore::new(&dir, Arc::new(|_: &str| Some("ACH".to_string())), env);
    let input = NewIssue { text: Value::from("Cached"), project_id: Some("p1".into()), by_user: true, ..NewIssue::default() };
    store.add_issue(&input, later).unwrap();
    assert_eq!(js::string(store.issues().unwrap()[0].get("title")), Some("Cached"));
    assert_eq!(js::string(store.issues().unwrap()[0].get("title")), Some("Cached"), "a kept read");
    // A hand edit of issues.json alone: super.json's old-format copy is unchanged, so the edit stands.
    let path = dir.join("issues.json");
    let edited = std::fs::read_to_string(&path).unwrap().replace("\"title\":\"Cached\"", "\"title\":\"Edited by hand\"");
    std::fs::write(&path, edited).unwrap();
    assert_eq!(js::string(store.issues().unwrap()[0].get("title")), Some("Edited by hand"));
    // Both files gone: nothing is kept past them.
    std::fs::remove_file(&path).unwrap();
    std::fs::remove_file(dir.join("super.json")).unwrap();
    assert!(store.issues().unwrap().is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

/// ACH-436: a fail of an earlier submission's commit, run after the developer resubmitted, is refused
/// with staleReview.ts's words; findings that name the latest commit, or no submitted one, apply.
#[test]
fn a_fail_of_an_earlier_submission_is_stale() {
    let sha = |c: &str| format!("{c}1").repeat(20);
    let submit = |s: &str| serde_json::json!({ "kind": "status", "to": "in_review", "by": { "kind": "agent", "id": "a" }, "text": format!("Submitted feat/XY-1 at {s}.") });
    let issue = |submits: &[&str]| serde_json::json!({ "key": "XY-1", "activity": submits.iter().map(|s| submit(s)).collect::<Vec<_>>() }).as_object().unwrap().clone();
    let (a, b) = (sha("a"), sha("b"));
    assert_eq!(super::issues::stale_fail(&issue(&[&a]), &format!("at {a}")), None, "one submission: nothing earlier");
    assert_eq!(super::issues::stale_fail(&issue(&[&a, &b]), "no commit named"), None);
    assert_eq!(super::issues::stale_fail(&issue(&[&a, &b]), &format!("at {b}: still wrong, as at {}", &a[..7])), None, "the latest named");
    assert_eq!(
        super::issues::stale_fail(&issue(&[&a, &b]), &format!("FAIL: at {}: a test is missing.", &a[..7])),
        Some(format!("XY-1 was resubmitted at {b} after the commit this review names ({}). Review the new submission; this fail was not applied.", &a[..7]))
    );
}

/// ACH-439 (Rhea's ACH-436 follow-up): review_issue itself refuses a stale fail, so a review handed
/// out for an earlier submission that runs late never sends the newer one back. Submit A, fail it,
/// submit B: a fail naming only A is refused and the issue stays in review; a fail naming B applies.
#[test]
fn review_issue_refuses_a_fail_of_an_earlier_submission() {
    let dir = tempfile::tempdir().unwrap();
    let mut now = SystemEnv.now_ms() + 600_000.0;
    let env = Arc::new(FakeEnv { now: Mutex::new(now), ids: AtomicU64::new(0) });
    let store = SuperStore::new(dir.path(), Arc::new(|_: &str| Some("XY".to_string())), env);
    let input = NewIssue { text: Value::from("Make it work"), project_id: Some("p1".into()), by_user: true, ..NewIssue::default() };
    let key = js::string(store.add_issue(&input, now).unwrap().get("key")).unwrap().to_string();
    let (a, b) = ("a1".repeat(20), "b2".repeat(20));
    let named = |_: &str| String::new();
    let developer = ClaimCheck { in_scope: &|_| true, name_of: &named, role: Some("dev"), reviews: false };
    let reviewer = ClaimCheck { in_scope: &|_| true, name_of: &named, role: Some("reviewer"), reviews: true };
    let mut tick = || { now += 1_000.0; now };
    store.claim_issue(&key, "dev", &developer, tick()).unwrap();
    let submit = |sha: &str, at: f64| store.submit_issue(&key, "dev", Some(&format!("Submitted feat/{key}-work at {sha}.")), at).unwrap();
    let now_of = |store: &SuperStore| store.issues().unwrap().into_iter().find(|g| js::string(g.get("key")) == Some(key.as_str())).unwrap();
    let status = |store: &SuperStore| js::string(now_of(store).get("status")).map(str::to_string);

    // A is submitted and failed: that fail applies.
    submit(&a, tick());
    store.claim_issue(&key, "rev", &reviewer, tick()).unwrap();
    store.review_issue(&key, "rev", false, &format!("FAIL at {}: a test is missing.", &a[..7]), tick()).unwrap();
    assert_eq!(status(&store).as_deref(), Some("in_progress"), "the first fail goes back to the developer");

    // B is submitted; a fail that names only A (a review that ran late) is refused.
    submit(&b, tick());
    store.claim_issue(&key, "rev", &reviewer, tick()).unwrap();
    let stale = store.review_issue(&key, "rev", false, &format!("FAIL at {a}: still no test."), tick()).unwrap_err();
    assert_eq!(stale.status, 409);
    assert_eq!(stale.message, format!("{key} was resubmitted at {b} after the commit this review names ({a}). Review the new submission; this fail was not applied."));
    let held = now_of(&store);
    assert_eq!(js::string(held.get("status")), Some("in_review"), "the newer submission stays in review");
    assert_eq!(js::string(held.get("review").and_then(|r| r.get("agentId"))), Some("rev"), "its review is still held");

    // A fail that names B applies.
    store.review_issue(&key, "rev", false, &format!("FAIL at {}: the test is flaky.", &b[..7]), tick()).unwrap();
    assert_eq!(status(&store).as_deref(), Some("in_progress"));
}

// ACH-547: tests/superStoreCache.test.ts. Observe the synchronous store on this test
// thread only. The actual reads, temporary files and renames still go through the OS.
thread_local! {
    static IO: std::cell::RefCell<Option<Vec<String>>> = const { std::cell::RefCell::new(None) };
}

pub(super) fn observe_io(path: &std::path::Path) {
    IO.with_borrow_mut(|calls| {
        if let Some(calls) = calls {
            calls.push(path.file_name().unwrap().to_string_lossy().into_owned());
        }
    });
}

fn seeded_cache() -> (tempfile::TempDir, SuperStore) {
    let dir = tempfile::tempdir().unwrap();
    let store = SuperStore::new(dir.path(), Arc::new(|_: &str| Some("ACH".to_string())), Arc::new(SystemEnv));
    let now = SystemEnv.now_ms();
    for n in 0..12 {
        let input = NewIssue {
            text: Value::from(format!("Issue {n}: {}", "detail ".repeat(40))),
            project_id: Some("p1".into()), by_user: true, ..NewIssue::default()
        };
        store.add_issue(&input, now).unwrap();
    }
    let entry = serde_json::json!({"tool":"add_issue", "summary":"Added twelve issues.", "why":"Seeding."});
    store.record(entry.as_object().unwrap(), now).unwrap();
    let past = std::time::SystemTime::now() - std::time::Duration::from_secs(60);
    for name in ["super.json", "issues.json"] {
        std::fs::File::options().write(true).open(dir.path().join(name)).unwrap().set_modified(past).unwrap();
    }
    (dir, store)
}

#[test]
fn cache_reads_once_and_each_mutation_writes_one_ordered_pair() {
    let (dir, store) = seeded_cache();
    let check = ClaimCheck { in_scope: &|_| true, name_of: &str::to_owned, role: None, reviews: false };
    IO.set(Some(Vec::new()));
    let calls = || IO.with_borrow_mut(|log| std::mem::take(log.as_mut().unwrap()));
    let key = store.issues().unwrap()[0]["key"].as_str().unwrap().to_owned();
    store.issues().unwrap();
    store.issue_by_ref(&key).unwrap();
    store.view(Some("super")).unwrap();
    assert_eq!(calls(), ["super.json", "issues.json"]);
    let claim = store.claim_issue(&key, "ada", &check, SystemEnv.now_ms()).unwrap();
    assert_eq!(claim["issue"]["status"], "in_progress");
    assert_eq!(calls(), ["super.json.tmp", "issues.json.tmp"], "claim needs no disk read");
    store.submit_issue(&key, "ada", Some("On its branch."), SystemEnv.now_ms()).unwrap();
    store.issues().unwrap();
    store.view(Some("super")).unwrap();
    assert_eq!(calls(), ["super.json.tmp", "issues.json.tmp"], "no reread after a write");
    IO.set(None);
    let fresh = SuperStore::new(dir.path(), store.codes.clone(), Arc::new(SystemEnv));
    assert_eq!(store.view(Some("super")).unwrap(), fresh.view(Some("super")).unwrap());
}

#[test]
fn callers_cannot_mutate_cached_issues_or_steal_a_claim() {
    let (_dir, store) = seeded_cache();
    // Rust returns an owned copy instead of a frozen JS object. Mutate all three
    // levels from the original test and check the entire cached result again.
    let original = store.issues().unwrap();
    let mut mine = store.issues().unwrap();
    mine[0].insert("title".into(), Value::from("changed"));
    mine.push(mine[0].clone());
    let activity = mine[0].get_mut("activity").unwrap().as_array_mut().unwrap();
    activity.push(activity[0].clone());
    assert_ne!(mine, original);
    assert_eq!(store.issues().unwrap(), original);
    let key = original[3]["key"].as_str().unwrap();
    let check = ClaimCheck { in_scope: &|_| true, name_of: &str::to_owned, role: None, reviews: false };
    store.claim_issue(key, "ada", &check, SystemEnv.now_ms()).unwrap();
    let error = store.claim_issue(key, "bo", &check, SystemEnv.now_ms()).unwrap_err();
    assert!(error.message.contains("claimed by ada"), "{error}");
    assert_eq!(store.issue_by_ref(key).unwrap()["claim"]["agentId"], "ada");
}

#[test]
fn readers_share_a_snapshot_until_a_successful_mutation() {
    let (dir, store) = seeded_cache();
    let original = store.stored().unwrap();
    let snapshot = store.issue_snapshot().unwrap();
    let issue = &snapshot[3];
    let id = issue["id"].as_str().unwrap();
    let key = issue["key"].as_str().unwrap();
    let mut returned = store.issue(id).unwrap();
    returned["activity"].as_array_mut().unwrap().clear();
    assert_eq!(store.issue_by_ref(key).unwrap(), *issue);
    assert!(Arc::ptr_eq(&original, &store.stored().unwrap()));

    // A refused claim must leave both the snapshot and the files alone.
    let before = files(dir.path());
    let refused = ClaimCheck { in_scope: &|_| false, name_of: &str::to_owned, role: None, reviews: false };
    assert_eq!(store.claim_issue(key, "ada", &refused, SystemEnv.now_ms()).unwrap_err().status, 403);
    assert!(Arc::ptr_eq(&original, &store.stored().unwrap()));
    assert_eq!(files(dir.path()), before);

    let check = ClaimCheck { in_scope: &|_| true, ..refused };
    store.claim_issue(key, "ada", &check, SystemEnv.now_ms()).unwrap();
    let updated = store.stored().unwrap();
    assert!(!Arc::ptr_eq(&original, &updated));
    assert_eq!(issue["status"], "todo");
    assert_eq!(store.issue_snapshot().unwrap()[3]["claim"]["agentId"], "ada");
    assert_eq!(store.issue(id).unwrap()["claim"]["agentId"], "ada");
    let fresh = SuperStore::new(dir.path(), store.codes.clone(), Arc::new(SystemEnv));
    assert_eq!(fresh.issue_by_ref(key).unwrap(), store.issue(id).unwrap());
}

#[test]
fn parsing_preserves_nested_javascript_index_order_and_ordinary_key_order() {
    let raw = r#"{"z":[{"first":true,"4294967295":null,"10":0,"02":2,"4294967294":5,"2":{"s":1,"1":0},"0":3}],"a":"end"}"#;
    let value = js::parse(raw).unwrap();
    // Check actual iteration order, independent of the JS writer's own key sorting.
    assert_eq!(js::stringify(&serde_json::from_str(raw).unwrap()), serde_json::to_string(&value).unwrap());
    assert_eq!(serde_json::to_string(&value).unwrap(),
        r#"{"z":[{"0":3,"2":{"1":0,"s":1},"10":0,"4294967294":5,"first":true,"4294967295":null,"02":2}],"a":"end"}"#);
}

/// ACH-436, ACH-564: tests/staleReviewEvents.test.ts "the staleness rules, on their own" for
/// sentBackStale and sentBackNotice, with its vectors, and currentSentBack's one line.
#[test]
fn a_sent_back_notice_is_checked_against_the_issue_as_it_is_now() {
    use super::issues::{current_sent_back, sent_back_notice, sent_back_stale};
    use serde_json::json;
    let sha = |c: &str| format!("{c}1").repeat(20);
    let submit = |s: &str| json!({ "at": 1, "by": { "kind": "agent", "id": "a" }, "kind": "status", "from": "in_progress", "to": "in_review", "text": format!("Submitted feat/XY-1 at {s}.") });
    let fail = |findings: &str| vec![
        json!({ "at": 2, "by": { "kind": "agent", "id": "r" }, "kind": "comment", "text": format!("Review failed: {findings}") }),
        json!({ "at": 2, "by": { "kind": "agent", "id": "r" }, "kind": "status", "from": "in_review", "to": "in_progress", "text": "review failed" }),
    ];
    let with = |status: &str, activity: Vec<serde_json::Value>| json!({ "key": "XY-1", "status": status, "claim": { "agentId": "a", "claimedAt": 0, "leaseUntil": 1 }, "activity": activity }).as_object().unwrap().clone();
    let base = || { let mut a = vec![submit(&sha("a"))]; a.extend(fail("at a1a1a1a: no test.")); a };
    let issue = with("in_progress", base());
    assert_eq!(sent_back_stale(&issue, "a", "at a1a1a1a: no test."), None);
    assert_eq!(sent_back_stale(&issue, "a", "at  a1a1a1a:\nno test. "), None, "the findings compare by their words");
    assert_eq!(sent_back_stale(&issue, "b", "at a1a1a1a: no test.").as_deref(), Some("XY-1 is not yours now"));
    assert_eq!(sent_back_stale(&with("in_review", base()), "a", "x").as_deref(), Some("XY-1 is in review now"));
    assert_eq!(sent_back_stale(&with("done", base()), "a", "x").as_deref(), Some("XY-1 is done now"));
    let mut reviewed_again = base();
    reviewed_again.extend(fail("at a1a1a1a: other."));
    assert_eq!(sent_back_stale(&with("in_progress", reviewed_again), "a", "at a1a1a1a: no test.").as_deref(), Some("a later review of XY-1 replaced it"));
    let mut resubmitted = base();
    resubmitted.push(submit(&sha("b")));
    assert_eq!(sent_back_stale(&with("in_progress", resubmitted), "a", "at a1a1a1a: no test.").as_deref(), Some("XY-1 was submitted again since that review"));

    let notice = "PodCode (ACH-131): Rhea reviewed XY-1 \"T\" and it failed. Their findings:\nat a1a1a1a: no test.\n\nIt is in progress with you again. Fix what they found on its branch, then submit_issue XY-1 for another review.";
    assert_eq!(sent_back_notice(notice), Some(("XY-1".to_string(), "at a1a1a1a: no test.".to_string())));
    assert_eq!(sent_back_notice("Something else"), None);
    let lines = "PodCode (ACH-131): Rhea reviewed XY-1 \"A \"quoted\" title\" and it failed. Their findings:\none\n\ntwo\n\nIt is in progress with you again. Fix it.";
    assert_eq!(sent_back_notice(lines), Some(("XY-1".to_string(), "one\n\ntwo".to_string())), "findings of several paragraphs");

    // currentSentBack: unchanged while it holds; one line when it is out of date or the issue is gone.
    assert_eq!(current_sent_back(notice, "a", |_| Some(issue.clone())), notice);
    assert_eq!(current_sent_back("Any other prompt", "a", |_| panic!("not looked up")), "Any other prompt");
    assert_eq!(current_sent_back(notice, "a", |key| { assert_eq!(key, "XY-1"); Some(with("done", base())) }),
        "PodCode (ACH-436): an earlier notice that XY-1 failed review is out of date, so it was not delivered: XY-1 is done now. Nothing to do for it.");
    assert_eq!(current_sent_back(notice, "a", |_| None),
        "PodCode (ACH-436): an earlier notice that XY-1 failed review is out of date, so it was not delivered: XY-1 is gone. Nothing to do for it.");
}
