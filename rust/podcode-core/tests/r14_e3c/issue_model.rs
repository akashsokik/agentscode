//! ACH-536: the original issueModel.test.ts on-disk store scenarios.
use podcode_core::superstore::{Actor, NewIssue, Patch, SuperStore, SystemEnv};
use serde_json::{json, Value};
use std::{fs, path::Path, sync::Arc};
fn store(dir: &Path) -> SuperStore {
    SuperStore::new(
        dir,
        Arc::new(|_: &str| Some("ACH".to_string())),
        Arc::new(SystemEnv),
    )
}
fn read(dir: &Path, file: &str) -> Value {
    serde_json::from_str(&fs::read_to_string(dir.join(file)).unwrap()).unwrap()
}
fn write(dir: &Path, file: &str, value: &Value) {
    fs::write(dir.join(file), serde_json::to_vec(value).unwrap()).unwrap();
}
fn id(v: &Value) -> &str {
    v["id"].as_str().unwrap()
}
fn fields(v: &Value, names: &[&str]) -> Value {
    Value::Array(names.iter().map(|k| v[*k].clone()).collect())
}
fn input(v: Value) -> NewIssue {
    NewIssue {
        text: v["text"].clone(),
        project_id: v["projectId"].as_str().map(str::to_string),
        by_user: v["by"] == "user",
        title: v.get("title").cloned(),
        status: v.get("status").cloned(),
        priority: v.get("priority").cloned(),
        due_date: v.get("dueDate").cloned(),
        labels: v.get("labels").cloned(),
        ..Default::default()
    }
}
fn add(s: &SuperStore, v: Value, now: f64) -> Value {
    Value::Object(s.add_issue(&input(v), now).unwrap())
}
fn patch(s: &SuperStore, id: &str, v: Value, now: f64, by: Actor) -> Value {
    Value::Object(
        s.update_issue(id, &Patch::from_json(v.as_object().unwrap()), now, &by)
            .unwrap(),
    )
}
fn issue(s: &SuperStore, id: &str) -> Value {
    Value::Object(s.issue(id).unwrap())
}
fn list(s: &SuperStore) -> Vec<Value> {
    s.issues().unwrap().into_iter().map(Value::Object).collect()
}
fn legacy(id: &str, extra: Value) -> Value {
    let mut v = json!({"id":id,"text":format!("Issue {id}. With more detail after the first sentence."),"projectId":"p-ach","status":"queued","order":0,"createdAt":1000,"updatedAt":1000,"by":"super"});
    v.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    v
}
fn older_write(dir: &Path, change: impl FnOnce(Vec<Value>) -> Vec<Value>) {
    let raw = read(dir, "super.json");
    let issues = change(raw["issues"].as_array().unwrap().clone());
    let mut out = json!({"issues":issues,"goals":issues});
    for key in ["asks", "log", "wakes", "autoSpend", "briefDay", "routines"] {
        if let Some(v) = raw.get(key) {
            out[key] = v.clone();
        }
    }
    write(dir, "super.json", &out);
}

#[test]
fn store_migrates_once_in_creation_order_without_loss() {
    let d = tempfile::tempdir().unwrap();
    let p = d.path();
    let old = json!([
        legacy(
            "late",
            json!({"createdAt":3000,"updatedAt":3000,"order":1,"projectId":"p-ach"})
        ),
        legacy(
            "early",
            json!({"order":0,"projectId":"p-ach","agentId":"ada","notes":"Ada has it","status":"in_progress"})
        ),
        legacy(
            "other",
            json!({"createdAt":2000,"updatedAt":2000,"order":2,"projectId":"p-obx","status":"blocked"})
        ),
        legacy(
            "none",
            json!({"createdAt":2500,"updatedAt":2500,"order":3,"projectId":null})
        ),
        legacy(
            "gone",
            json!({"createdAt":500,"updatedAt":4000,"status":"done","doneAt":4000,"projectId":"p-unknown"})
        )
    ]);
    write(
        p,
        "super.json",
        &json!({"asks":[],"log":[],"wakes":[],"issues":old,"goals":old,"routines":[]}),
    );
    let make = || {
        SuperStore::new(
            p,
            Arc::new(|id: &str| match id {
                "p-ach" => Some("ACH".into()),
                "p-obx" => Some("OBX".into()),
                _ => None,
            }),
            Arc::new(SystemEnv),
        )
    };
    let s = make();
    let all = list(&s);
    assert_eq!(
        ["early", "late", "other", "gone", "none"].map(|id| issue(&s, id)["key"].clone()),
        [
            json!("ACH-1"),
            json!("ACH-2"),
            json!("OBX-1"),
            json!("ALL-1"),
            json!("ALL-2")
        ]
    );
    assert_eq!(
        all.iter().map(id).collect::<Vec<_>>(),
        ["early", "late", "other", "none", "gone"]
    );
    assert_eq!(
        ["early", "other", "gone"].map(|id| issue(&s, id)["status"].clone()),
        [json!("in_progress"), json!("needs_you"), json!("done")]
    );
    assert_eq!(issue(&s, "early")["agentId"], "ada");
    assert_eq!(issue(&s, "early")["notes"], "Ada has it");
    let raw = read(p, "super.json");
    let own = read(p, "issues.json");
    assert_eq!(own["issues"].as_array().unwrap().len(), 5);
    assert_eq!(own["issueKeys"], json!({"ACH":2,"OBX":1,"ALL":2}));
    assert!(raw.get("issues2").is_none());
    assert_eq!(raw["issueKeys"], own["issueKeys"]);
    assert_eq!(
        raw["issues"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| fields(v, &["id", "status"]))
            .collect::<Vec<_>>(),
        vec![
            json!(["early", "in_progress"]),
            json!(["late", "queued"]),
            json!(["other", "blocked"]),
            json!(["none", "queued"]),
            json!(["gone", "done"])
        ]
    );
    assert_eq!(raw["goals"], raw["issues"]);
    let a = fs::read(p.join("super.json")).unwrap();
    let b = fs::read(p.join("issues.json")).unwrap();
    make().issues().unwrap();
    assert_eq!(fs::read(p.join("super.json")).unwrap(), a);
    assert_eq!(fs::read(p.join("issues.json")).unwrap(), b);
}
#[test]
fn new_keys_validation_activity_and_titles() {
    let d = tempfile::tempdir().unwrap();
    let s = store(d.path());
    let a = add(&s, json!({"text":"One","projectId":"p","by":"user"}), 1000.);
    let b = add(
        &s,
        json!({"text":"Two","projectId":"p","by":"super","priority":"high","dueDate":"2026-11-20","labels":["UI","ui"]}),
        1000.,
    );
    assert_eq!(
        json!([
            a["key"],
            b["key"],
            a["status"],
            b["priority"],
            b["dueDate"],
            b["labels"]
        ]),
        json!(["ACH-1", "ACH-2", "todo", "high", "2026-11-20", ["ui"]])
    );
    s.remove_issue(id(&b)).unwrap();
    let c = add(
        &s,
        json!({"text":"Three","projectId":"p","by":"user"}),
        1000.,
    );
    assert_eq!(c["key"], "ACH-3");
    for (extra, message) in [
        (json!({"status":"someday"}), "status is one of"),
        (json!({"dueDate":"2026-02-30"}), "due date"),
        (json!({"priority":"asap"}), "priority is one of"),
    ] {
        let mut v = json!({"text":"Bad","projectId":"p","by":"user"});
        v.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        assert!(s
            .add_issue(&input(v), 1000.)
            .unwrap_err()
            .message
            .contains(message));
    }
    patch(
        &s,
        id(&a),
        json!({"status":"in_review","agentId":"fen","priority":"urgent"}),
        2000.,
        Actor::Agent("fen".into()),
    );
    let canceled = patch(&s, id(&a), json!({"status":"canceled"}), 3000., Actor::User);
    assert_eq!(canceled["canceledAt"], 3000);
    let events = canceled["activity"]
        .as_array()
        .unwrap()
        .iter()
        .skip(1)
        .map(|e| {
            json!([
                e["kind"],
                e["by"]["kind"],
                e.get("from").unwrap_or(&json!("")),
                e.get("to").unwrap_or(&json!(""))
            ])
        })
        .collect::<Vec<_>>();
    assert_eq!(
        events,
        vec![
            json!(["priority", "agent", "none", "urgent"]),
            json!(["assignee", "agent", "", "fen"]),
            json!(["status", "agent", "todo", "in_review"]),
            json!(["status", "user", "in_review", "canceled"])
        ]
    );
    assert_eq!(id(list(&s).last().unwrap()), id(&a));
    assert_eq!(
        patch(
            &s,
            id(&c),
            json!({"text":"Three, reworded. More."}),
            4000.,
            Actor::User
        )["title"],
        "Three"
    );
    patch(
        &s,
        id(&c),
        json!({"title":"My own title"}),
        4100.,
        Actor::User,
    );
    assert_eq!(
        patch(
            &s,
            id(&c),
            json!({"text":"Changed again."}),
            4200.,
            Actor::User
        )["title"],
        "My own title"
    );
}
#[test]
fn old_format_undo_restores_the_issue() {
    let d = tempfile::tempdir().unwrap();
    let s = store(d.path());
    let a = add(
        &s,
        json!({"text":"Keep me","projectId":"p","by":"user"}),
        1000.,
    );
    let mut recorded = read(d.path(), "super.json")["issues"][0].clone();
    recorded["status"] = json!("blocked");
    s.remove_issue(id(&a)).unwrap();
    s.restore_issue(id(&a), Some(&recorded), true).unwrap();
    let back = issue(&s, id(&a));
    assert_eq!(
        json!([
            back["status"],
            back["text"],
            back["key"].as_str().unwrap().starts_with("ACH-")
        ]),
        json!(["needs_you", "Keep me", true])
    );
}
#[test]
fn downgrade_keeps_new_fields_keys_activity_and_removals() {
    let d = tempfile::tempdir().unwrap();
    let p = d.path();
    let s = store(p);
    let a = add(
        &s,
        json!({"text":"Ship the thing. With detail.","projectId":"p","by":"user","title":"Custom title","priority":"urgent","labels":["infra"],"dueDate":"2026-12-01"}),
        1000.,
    );
    let b = add(
        &s,
        json!({"text":"Second one","projectId":"p","by":"user"}),
        1000.,
    );
    let c = add(
        &s,
        json!({"text":"Third one","projectId":"p","by":"user"}),
        1000.,
    );
    patch(
        &s,
        id(&a),
        json!({"status":"in_review","notes":"Looks close"}),
        1100.,
        Actor::Agent("fen".into()),
    );
    patch(
        &s,
        id(&a),
        json!({"branch":"feat/thing"}),
        1150.,
        Actor::Super,
    );
    let fourth = add(
        &s,
        json!({"text":"Fourth","projectId":"p","by":"user"}),
        1200.,
    );
    s.remove_issue(id(&fourth)).unwrap();
    assert_eq!(fourth["key"], "ACH-4");
    older_write(p, |items| {
        let mut kept = items
            .into_iter()
            .filter(|g| id(g) != id(&b))
            .map(|mut g| {
                if id(&g) == id(&a) {
                    g["status"] = json!("blocked");
                    g["updatedAt"] = json!(2000);
                }
                g
            })
            .collect::<Vec<_>>();
        kept.push(legacy("added-old",json!({"text":"Added by the older build","projectId":"p","createdAt":2100,"updatedAt":2100,"order":5})));
        kept
    });
    assert!(p.join("issues.json").exists());
    let s = store(p);
    let back = issue(&s, id(&a));
    assert_eq!(
        fields(
            &back,
            &["title", "priority", "labels", "dueDate", "branch", "status"]
        ),
        json!([
            "Custom title",
            "urgent",
            ["infra"],
            "2026-12-01",
            "feat/thing",
            "needs_you"
        ])
    );
    assert_eq!(
        back["activity"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["kind"].clone())
            .collect::<Vec<_>>(),
        vec![
            json!("created"),
            json!("comment"),
            json!("status"),
            json!("status")
        ]
    );
    assert!(!list(&s).iter().any(|g| id(g) == id(&b)));
    assert_eq!(issue(&s, id(&c))["key"], "ACH-3");
    assert_eq!(issue(&s, "added-old")["key"], "ACH-5");
    assert_eq!(
        add(
            &store(p),
            json!({"text":"Next","projectId":"p","by":"user"}),
            3000.
        )["key"],
        "ACH-6"
    );
}
#[test]
fn own_file_d2d_migration_missing_super_and_corrupt_file() {
    let d = tempfile::tempdir().unwrap();
    let p = d.path();
    let s = store(p);
    let a = add(
        &s,
        json!({"text":"One","projectId":"p","by":"user","priority":"high"}),
        1000.,
    );
    let mut raw = read(p, "super.json");
    raw["log"] = json!([]);
    write(p, "super.json", &raw);
    assert_eq!(issue(&store(p), id(&a))["priority"], "high");
    fs::remove_file(p.join("super.json")).unwrap();
    assert_eq!(issue(&store(p), id(&a))["priority"], "high");
    let old = tempfile::tempdir().unwrap();
    let kept = read(p, "issues.json");
    let legacy_copy = raw["issues"].clone();
    write(
        old.path(),
        "super.json",
        &json!({"asks":[],"log":[],"wakes":[],"issues2":kept["issues"],"issueKeys":{"ACH":7},"issues":legacy_copy,"goals":legacy_copy,"routines":[]}),
    );
    let s = store(old.path());
    assert_eq!(issue(&s, id(&a))["priority"], "high");
    assert_eq!(
        add(&s, json!({"text":"Two","projectId":"p","by":"user"}), 2000.)["key"],
        "ACH-8"
    );
    let sup = read(old.path(), "super.json");
    assert!(sup.get("issues2").is_none());
    assert_eq!(sup["issueKeys"], json!({"ACH":8}));
    let bad = tempfile::tempdir().unwrap();
    fs::write(bad.path().join("issues.json"), "{not json").unwrap();
    store(bad.path()).issues().unwrap();
    assert!(fs::read_dir(bad.path()).unwrap().any(|f| f
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with("issues.json.unreadable-")));
}
#[test]
fn git_close_actor_reason_branch_and_comment() {
    let d = tempfile::tempdir().unwrap();
    let s = store(d.path());
    let a = add(
        &s,
        json!({"text":"Work","projectId":"p","by":"user"}),
        1000.,
    );
    patch(
        &s,
        id(&a),
        json!({"branch":" feat/other-name "}),
        1100.,
        Actor::Super,
    );
    let done = patch(
        &s,
        id(&a),
        json!({"status":"done","activityText":"Merged abc123 from feat/other-name."}),
        1200.,
        Actor::Git,
    );
    assert_eq!(done["branch"], "feat/other-name");
    assert_eq!(
        done["activity"].as_array().unwrap().last().unwrap(),
        &json!({"at":1200,"by":{"kind":"git"},"kind":"status","from":"todo","to":"done","text":"Merged abc123 from feat/other-name."})
    );
    let again = patch(
        &s,
        id(&a),
        json!({"status":"done","activityText":"Merged def456 in o/r#3."}),
        1300.,
        Actor::Git,
    );
    assert_eq!(
        again["activity"].as_array().unwrap().last().unwrap(),
        &json!({"at":1300,"by":{"kind":"git"},"kind":"comment","text":"Merged def456 in o/r#3."})
    );
    assert!(patch(&s, id(&a), json!({"branch":""}), 1400., Actor::Super)
        .get("branch")
        .is_none());
}
#[test]
fn markdown_roundtrip_titles_and_length_limits() {
    let d = tempfile::tempdir().unwrap();
    let p = d.path();
    let s = store(p);
    let text =
        "Steps to reproduce:\r\n\n- open the view   \n- press S\n\n\n\n```\n  indented  code\n```";
    let kept = "Steps to reproduce:\n\n- open the view\n- press S\n\n```\n  indented  code\n```";
    let a = add(&s, json!({"text":text,"projectId":"p","by":"user"}), 1000.);
    assert_eq!(a["text"], kept);
    assert_eq!(a["title"], "Steps to reproduce:");
    assert_eq!(issue(&store(p), id(&a))["text"], kept);
    let edited = patch(
        &s,
        id(&a),
        json!({"text":"Something else entirely.\n\nMore."}),
        1100.,
        Actor::User,
    );
    assert_eq!(edited["title"], "Steps to reproduce:");
    assert_eq!(edited["text"], "Something else entirely.\n\nMore.");
    assert_eq!(
        add(
            &s,
            json!({"text":"x".repeat(4000),"projectId":"p","by":"user"}),
            1200.
        )["text"]
            .as_str()
            .unwrap()
            .len(),
        4000
    );
    assert!(s
        .add_issue(
            &input(json!({"text":"y".repeat(4001),"projectId":"p","by":"user"})),
            1200.
        )
        .unwrap_err()
        .message
        .contains("under 4000"));
    assert!(s
        .update_issue(
            id(&a),
            &Patch::from_json(json!({"title":"t".repeat(121)}).as_object().unwrap()),
            1200.,
            &Actor::User
        )
        .unwrap_err()
        .message
        .contains("under 120"));
    assert_eq!(
        read(p, "super.json")["issues"]
            .as_array()
            .unwrap()
            .iter()
            .find(|g| id(g) == id(&a))
            .unwrap()["text"],
        "Something else entirely.\n\nMore."
    );
}
#[test]
fn lost_issues_file_never_reissues_keys() {
    let d = tempfile::tempdir().unwrap();
    let p = d.path();
    let s = store(p);
    let a = add(&s, json!({"text":"One","projectId":"p","by":"user"}), 1000.);
    let b = add(&s, json!({"text":"Two","projectId":"p","by":"user"}), 1000.);
    let c = add(
        &s,
        json!({"text":"Three","projectId":"p","by":"user","priority":"high"}),
        1000.,
    );
    s.remove_issue(id(&b)).unwrap();
    let sup = read(p, "super.json");
    assert_eq!(
        sup["issues"]
            .as_array()
            .unwrap()
            .iter()
            .map(|g| g["key"].clone())
            .collect::<Vec<_>>(),
        vec![json!("ACH-1"), json!("ACH-3")]
    );
    assert_eq!(sup["issueKeys"], json!({"ACH":3}));
    fs::write(p.join("issues.json"), "{broken").unwrap();
    let back = store(p);
    back.issues().unwrap();
    assert_eq!(
        json!([issue(&back, id(&a))["key"], issue(&back, id(&c))["key"]]),
        json!(["ACH-1", "ACH-3"])
    );
    assert_eq!(
        add(
            &back,
            json!({"text":"Four","projectId":"p","by":"user"}),
            2000.
        )["key"],
        "ACH-4"
    );
}
#[test]
fn interrupted_d2d_move_keeps_keys_and_counters() {
    let d = tempfile::tempdir().unwrap();
    let p = d.path();
    let s = store(p);
    add(&s, json!({"text":"One","projectId":"p","by":"user"}), 1000.);
    let two = add(&s, json!({"text":"Two","projectId":"p","by":"user"}), 1000.);
    let gone = add(
        &s,
        json!({"text":"Gone","projectId":"p","by":"user"}),
        1000.,
    );
    s.remove_issue(id(&gone)).unwrap();
    fs::remove_file(p.join("issues.json")).unwrap();
    let back = store(p);
    assert_eq!(issue(&back, id(&two))["key"], "ACH-2");
    assert_eq!(
        add(
            &back,
            json!({"text":"Next","projectId":"p","by":"user"}),
            2000.
        )["key"],
        "ACH-4"
    );
}
#[test]
fn interrupted_save_and_older_closed_dates_remain_consistent() {
    let d = tempfile::tempdir().unwrap();
    let p = d.path();
    let s = store(p);
    let a = add(&s, json!({"text":"One","projectId":"p","by":"user"}), 1000.);
    let own = fs::read(p.join("issues.json")).unwrap();
    patch(
        &s,
        id(&a),
        json!({"status":"needs_you"}),
        2000.,
        Actor::Super,
    );
    fs::write(p.join("issues.json"), own).unwrap();
    let back = issue(&store(p), id(&a));
    assert_eq!(back["status"], "needs_you");
    assert_eq!(
        back["activity"].as_array().unwrap().last().unwrap()["text"],
        "Recovered after a save was cut short."
    );
    let old = tempfile::tempdir().unwrap();
    let s = store(old.path());
    let x = add(
        &s,
        json!({"text":"Dropped","projectId":"p","by":"user"}),
        1000.,
    );
    let y = add(
        &s,
        json!({"text":"Dropped too","projectId":"p","by":"user"}),
        1000.,
    );
    patch(
        &s,
        id(&x),
        json!({"status":"canceled"}),
        1100.,
        Actor::Super,
    );
    patch(
        &s,
        id(&y),
        json!({"status":"canceled"}),
        1100.,
        Actor::Super,
    );
    older_write(old.path(), |items| {
        items
            .into_iter()
            .map(|mut g| {
                if id(&g) == id(&x) {
                    g["text"] = json!("Dropped, reworded");
                    g["updatedAt"] = json!(3000);
                } else if id(&g) == id(&y) {
                    g["status"] = json!("queued");
                    g.as_object_mut().unwrap().remove("doneAt");
                    g["updatedAt"] = json!(3000);
                }
                g
            })
            .collect()
    });
    let after = store(old.path());
    assert_eq!(
        fields(&issue(&after, id(&x)), &["status", "canceledAt", "doneAt"]),
        json!(["canceled", 1100, null])
    );
    assert_eq!(
        fields(&issue(&after, id(&y)), &["status", "canceledAt", "doneAt"]),
        json!(["todo", null, null])
    );
    assert!(issue(&after, id(&x)).get("doneAt").is_none());
    assert!(issue(&after, id(&y)).get("canceledAt").is_none());
    assert!(issue(&after, id(&y)).get("doneAt").is_none());
    assert_eq!(
        issue(&after, id(&y))["activity"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()["text"],
        "Changed by an older PodCode build."
    );
}

#[test]
fn update_issue_title_schema_and_native_validation_agree() {
    let catalog: Value =
        serde_json::from_str(include_str!("../../../podcode-mcp/tools.json")).unwrap();
    let update = catalog["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == "update_issue")
        .unwrap();
    let title = &update["inputSchema"]["properties"]["title"];
    assert_eq!(
        title,
        &json!({"type":"string","minLength":1,"maxLength":120})
    );
    let d = tempfile::tempdir().unwrap();
    let s = store(d.path());
    let a = add(&s, json!({"text":"One","projectId":"p","by":"user"}), 1000.);
    assert_eq!(
        patch(
            &s,
            id(&a),
            json!({"title":"Fixed title"}),
            1100.,
            Actor::Super
        )["title"],
        "Fixed title"
    );
    assert!(s
        .update_issue(
            id(&a),
            &Patch::from_json(json!({"title":"t".repeat(121)}).as_object().unwrap()),
            1200.,
            &Actor::Super
        )
        .is_err());
}
