//! ACH-555: original project lead lifecycle and handover assertions, on native services.
use super::{issue_feed, lifecycle, wakeups, Runtime};
use crate::state::store::Store;
use serde_json::{json, Value};
use std::sync::Arc;
fn fixture() -> (tempfile::TempDir, Arc<Runtime>) {
    let dir = tempfile::tempdir().unwrap();
    for name in ["web", "api"] {
        std::fs::create_dir(dir.path().join(name)).unwrap();
    }
    std::fs::write(dir.path().join("state.json"),json!({"projects":[
 {"id":"web","name":"web","path":dir.path().join("web")},{"id":"api","name":"api","path":dir.path().join("api")}],
 "agents":[{"id":"dee","name":"Dee","role":"custom","engine":"claude","projectIds":["web","api"],"status":"idle"},
 {"id":"lea","name":"Lea","role":"lead","engine":"claude","projectIds":["web"],"status":"idle"},
 {"id":"cy","name":"Cy","role":"dev","engine":"claude","projectIds":["api"],"status":"idle"},
 {"id":"sup","name":"SuperAgent","role":"super","engine":"claude","projectIds":null,"status":"idle"}]}).to_string()).unwrap();
    let core = Runtime::boot(dir.path(), vec![]).unwrap();
    (dir, core)
}
async fn lead(core: &Arc<Runtime>, project: &str, id: Option<&str>) {
    lifecycle::set_project_lead(core, project, Some(&id.map_or(Value::Null, |id| json!(id))))
        .await
        .unwrap();
}
fn list(store: &Store, id: &str, key: &str) -> Value {
    store
        .agent(id)
        .unwrap()
        .get(key)
        .cloned()
        .unwrap_or(json!([]))
}
fn pending(store: &Store, prefix: &str) -> Vec<Value> {
    store
        .super_pending()
        .iter()
        .filter(|n| n["key"].as_str().unwrap().starts_with(prefix))
        .cloned()
        .collect()
}
#[tokio::test]
async fn removing_or_leaving_a_project_clears_only_that_pick_and_tells_the_superagent_once() {
    let (_dir, core) = fixture();
    lead(&core, "web", Some("dee")).await;
    lead(&core, "api", Some("cy")).await;
    lifecycle::remove_agent(&core, "dee", "keep").await.unwrap();
    {
        let s = core.store.lock().await;
        assert!(s.project("web").unwrap().get("leadId").is_none());
        assert_eq!(s.project("api").unwrap()["leadId"], "cy");
        let notes = pending(&s, "lead-cleared:web");
        assert_eq!(notes.len(), 1);
        assert!(notes[0]["text"]
            .as_str()
            .unwrap()
            .starts_with("Dee led web and was removed. web has no lead now, so you stand in"));
    }
    lifecycle::update_agent(&core, "cy", &json!({"projectIds":["web"]}))
        .await
        .unwrap();
    {
        let s = core.store.lock().await;
        assert!(s.project("api").unwrap().get("leadId").is_none());
        let notes = pending(&s, "lead-cleared:api");
        assert_eq!(notes.len(), 1);
        assert!(notes[0]["text"].as_str().unwrap().starts_with(
            "Cy led api and no longer works on it. api has no lead now, so you stand in"
        ));
    }
    lead(&core, "web", Some("cy")).await;
    lifecycle::update_agent(&core, "cy", &json!({"projectIds":["web","api"]}))
        .await
        .unwrap();
    assert_eq!(
        core.store.lock().await.project("web").unwrap()["leadId"],
        "cy"
    );
    core.shutdown();
}
#[tokio::test]
async fn boot_clears_a_missing_lead_but_keeps_a_valid_pick() {
    let (dir, core) = fixture();
    lead(&core, "web", Some("dee")).await;
    lead(&core, "api", Some("cy")).await;
    core.flush().await.unwrap();
    core.shutdown();
    drop(core);
    let mut state: Value =
        serde_json::from_str(&std::fs::read_to_string(dir.path().join("state.json")).unwrap())
            .unwrap();
    assert_eq!(state["projects"][0]["leadId"], "dee");
    state["agents"]
        .as_array_mut()
        .unwrap()
        .retain(|a| a["id"] != "dee");
    std::fs::write(dir.path().join("state.json"), state.to_string()).unwrap();
    let core = Runtime::boot(dir.path(), vec![]).unwrap();
    {
        let s = core.store.lock().await;
        assert!(s.project("web").unwrap().get("leadId").is_none());
        assert_eq!(s.project("api").unwrap()["leadId"], "cy");
        assert!(pending(&s, "lead-cleared:web").iter().any(|n| n["text"]
            .as_str()
            .unwrap()
            .starts_with("Its lead led web and was removed")));
    }
    core.shutdown();
}
#[tokio::test]
async fn handover_routes_each_project_once_and_preserves_personal_batch_updates() {
    let (_dir, core) = fixture();
    lead(&core, "web", Some("dee")).await;
    lead(&core, "api", Some("dee")).await;
    let web = "Ada claimed WEB-1 \"Port the parser\"";
    let api = "Cy claimed API-1 \"Rate limit the API\"";
    {
        let mut s = core.store.lock().await;
        let a = s.agent_mut("dee").unwrap();
        a["issueUpdates"] = json!([web, api]);
        a["ledUpdates"] = json!([{"projectId":"web","text":web},{"projectId":"api","text":api}]);
        assert_eq!(list(&s, "dee", "issueUpdates").as_array().unwrap().len(), 2);
    }
    lifecycle::update_agent(&core, "dee", &json!({"projectIds":["web"]}))
        .await
        .unwrap();
    {
        let mut s = core.store.lock().await;
        assert_eq!(
            pending(&s, "lead-update:")
                .iter()
                .map(|n| n["text"].clone())
                .collect::<Vec<_>>(),
            vec![json!(api)]
        );
        assert_eq!(list(&s, "dee", "issueUpdates"), json!([web]));
        s.set_super_pending(vec![]);
    }
    lead(&core, "web", Some("lea")).await;
    {
        let s = core.store.lock().await;
        assert_eq!(list(&s, "lea", "issueUpdates"), json!([web]));
        assert_eq!(list(&s, "dee", "issueUpdates"), json!([]));
        assert!(pending(&s, "lead-update:").is_empty());
    }
    lifecycle::remove_agent(&core, "lea", "keep").await.unwrap();
    {
        let mut s = core.store.lock().await;
        let notes = s.super_pending();
        let cleared = notes
            .iter()
            .position(|n| n["key"] == "lead-cleared:web")
            .unwrap();
        let handed = notes
            .iter()
            .position(|n| n["key"].as_str().unwrap().starts_with("lead-update:lea:"))
            .unwrap();
        assert!(cleared < handed);
        assert_eq!(notes[handed]["text"], web);
        s.set_super_pending(vec![]);
    }
    lead(&core, "web", Some("dee")).await;
    {
        let mut s = core.store.lock().await;
        let a = s.agent_mut("dee").unwrap();
        a["issueUpdates"] = json!(["Halfway."]);
        a["ledUpdates"] = json!([{"projectId":"web","text":"Halfway."}]);
    }
    lead(&core, "web", None).await;
    {
        let mut s = core.store.lock().await;
        assert_eq!(pending(&s, "lead-update:dee:").len(), 1);
        assert_eq!(list(&s, "dee", "issueUpdates"), json!([]));
        s.set_super_pending(vec![]);
        s.set_agent(json!({"id":"lia","name":"Lia","role":"lead","projectIds":["api"],"issueUpdates":["Cy claimed API-2 \"Own batch\""],"stoppedByUser":true}));
        assert_eq!(list(&s, "lia", "issueUpdates").as_array().unwrap().len(), 1);
        issue_feed::lead_stopped(&mut s, "lia");
        issue_feed::hand_over_updates(&mut s, "lia");
        assert_eq!(list(&s, "lia", "issueUpdates").as_array().unwrap().len(), 1);
        assert!(pending(&s, "lead-update:").is_empty());
    }
    core.shutdown();
}

#[tokio::test(start_paused = true)]
async fn twenty_watcher_notes_write_once_at_150ms_and_never_at_149ms() {
    let (dir, core) = fixture();
    // Let the scheduler establish its first 150ms deadline before producing the burst.
    tokio::task::yield_now().await;
    {
        let mut store = core.store.lock().await;
        store.flush().unwrap();
        let before = store.flushes();
        for i in 0..20 {
            wakeups::note_for_super(
                &mut store,
                "worker",
                &format!("burst:{i}"),
                &format!("Update {i}"),
            );
        }
        assert_eq!(store.flushes(), before, "no immediate writes");
    }
    let before = core.store.lock().await.flushes();
    tokio::time::advance(std::time::Duration::from_millis(149)).await;
    tokio::task::yield_now().await;
    assert_eq!(core.store.lock().await.flushes(), before);
    tokio::time::advance(std::time::Duration::from_millis(1)).await;
    // begin_flush happens on the scheduler task; the blocking writer settles independently.
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
    assert_eq!(core.store.lock().await.flushes(), before + 1);
    let writer = core.store.lock().await.state_writer();
    writer.settled().await;
    let saved: Value =
        serde_json::from_str(&std::fs::read_to_string(dir.path().join("state.json")).unwrap())
            .unwrap();
    assert_eq!(
        saved["superPending"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|n| n["key"].as_str().unwrap().starts_with("burst:"))
            .count(),
        20
    );
    core.shutdown();
}

#[derive(Default)]
struct FeedEvents {
    notes: Vec<Value>,
    wakes: Vec<Value>,
    batches: Vec<Value>,
}
impl issue_feed::FeedHost for FeedEvents {
    fn note(&mut self, id: &str, key: String, text: String) {
        self.notes.push(json!({"agentId":id,"key":key,"text":text}));
    }
    fn finish_batches(&mut self) -> Vec<Value> {
        std::mem::take(&mut self.batches)
    }
    fn wake_for_batch(&mut self, id: &str, text: &str) {
        self.wakes.push(json!({"leadId":id,"text":text}));
    }
}
fn record(
    feed: &issue_feed::IssueFeed,
    store: &mut Store,
    host: &mut FeedEvents,
    issue: &mut Value,
    event: Value,
) {
    issue["activity"].as_array_mut().unwrap().push(event);
    feed.record(store, &[issue.as_object().unwrap().clone()], host);
}
fn issue(id: &str, key: &str, title: &str, project: Value) -> Value {
    json!({"id":id,"key":key,"title":title,"projectId":project,"activity":[]})
}
fn event(kind: &str, actor: &str) -> Value {
    json!({"kind":kind,"by":{"kind":"agent","id":actor}})
}
#[tokio::test]
async fn worker_feeds_route_to_only_the_picked_lead_and_never_wake_it() {
    let (_dir, core) = fixture();
    let mut s = core.store.lock().await;
    for (id, name) in [("ada", "Ada"), ("bo", "Bo"), ("zed", "Zed")] {
        s.set_agent(json!({"id":id,"name":name,"role":"dev","projectIds":null}));
    }
    let feed = issue_feed::IssueFeed::from(&[]);
    let mut host = FeedEvents::default();
    let mut first = issue("first", "WEB-1", "Before a lead", json!("web"));
    record(&feed, &mut s, &mut host, &mut first, event("claim", "ada"));
    record(
        &feed,
        &mut s,
        &mut host,
        &mut first,
        json!({"kind":"comment","by":{"kind":"agent","id":"ada"},"text":"Started.","ref":"progress:1"}),
    );
    assert_eq!(
        host.notes
            .iter()
            .map(|n| n["key"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["issue-feed:first:claim", "issue-feed:first:progress"]
    );
    for id in ["dee", "lea"] {
        assert_eq!(list(&s, id, "issueUpdates"), json!([]));
    }
    host.notes.clear();
    s.project_mut("web").unwrap()["leadId"] = json!("dee");
    let mut x = issue("x", "WEB-2", "Port the parser", json!("web"));
    let mut y = issue("y", "WEB-3", "Port the printer", json!("web"));
    record(&feed, &mut s, &mut host, &mut x, event("claim", "ada"));
    record(
        &feed,
        &mut s,
        &mut host,
        &mut x,
        json!({"kind":"comment","by":{"kind":"agent","id":"ada"},"text":"Halfway.","ref":"progress:2"}),
    );
    record(
        &feed,
        &mut s,
        &mut host,
        &mut x,
        json!({"kind":"status","by":{"kind":"agent","id":"ada"},"to":"in_review"}),
    );
    record(&feed, &mut s, &mut host, &mut y, event("claim", "bo"));
    record(
        &feed,
        &mut s,
        &mut host,
        &mut y,
        json!({"kind":"status","by":{"kind":"agent","id":"bo"},"to":"needs_you","text":"failed: No access to the bucket."}),
    );
    assert_eq!(
        list(&s, "dee", "issueUpdates"),
        json!([
            "Ada claimed WEB-2 \"Port the parser\"",
            "Ada on WEB-2 \"Port the parser\": Halfway.",
            "Ada submitted WEB-2 \"Port the parser\" for review",
            "Bo claimed WEB-3 \"Port the printer\"",
            "Bo failed WEB-3 \"Port the printer\": No access to the bucket."
        ])
    );
    assert!(host.notes.is_empty());
    assert_eq!(list(&s, "lea", "issueUpdates"), json!([]));
    assert!(host.wakes.is_empty());
    record(
        &feed,
        &mut s,
        &mut host,
        &mut x,
        json!({"kind":"status","by":{"kind":"super"},"to":"done"}),
    );
    assert_eq!(
        list(&s, "dee", "issueUpdates")
            .as_array()
            .unwrap()
            .last()
            .unwrap(),
        "WEB-2 \"Port the parser\" is done (the SuperAgent)"
    );
    assert!(host.notes.is_empty());
    let mut z = issue("z", "WEB-4", "Port the lexer", json!("web"));
    let before = list(&s, "dee", "issueUpdates");
    record(&feed, &mut s, &mut host, &mut z, event("claim", "dee"));
    assert_eq!(list(&s, "dee", "issueUpdates"), before);
    assert!(host.notes.is_empty());
    s.agent_mut("dee")
        .unwrap()
        .as_object_mut()
        .unwrap()
        .remove("issueUpdates");
    s.agent_mut("dee")
        .unwrap()
        .as_object_mut()
        .unwrap()
        .remove("ledUpdates");
    for (id, key, title, project, actor) in [
        ("other", "API-1", "Rate limit the API", json!("api"), "cy"),
        ("loose", "ALL-1", "Tidy the notes", Value::Null, "zed"),
    ] {
        let mut other = issue(id, key, title, project);
        record(&feed, &mut s, &mut host, &mut other, event("claim", actor));
        assert_eq!(host.notes.len(), 1);
        assert_eq!(host.notes[0]["key"], format!("issue-feed:{id}:claim"));
        assert_eq!(list(&s, "dee", "issueUpdates"), json!([]));
        host.notes.clear();
    }
    s.project_mut("web")
        .unwrap()
        .as_object_mut()
        .unwrap()
        .remove("leadId");
    let mut w = issue("w", "WEB-5", "Port the linter", json!("web"));
    record(&feed, &mut s, &mut host, &mut w, event("claim", "bo"));
    assert_eq!(host.notes.len(), 1);
    assert_eq!(host.notes[0]["key"], "issue-feed:w:claim");
    assert_eq!(list(&s, "dee", "issueUpdates"), json!([]));
    assert!(host.wakes.is_empty());
    drop(s);
    core.shutdown();
}

#[test]
fn lead_context_sections_refresh_picks_and_clear_them_with_the_reporting_chain() {
    use podcode_core::prompts::instructions::{
        context_sections, refreshed_context, AgentView, PromptContext, CONTEXT_SECTIONS,
    };
    let a = AgentView {
        name: "Ada".into(),
        role: "dev".into(),
        instructions: String::new(),
        home: "/tmp/ada".into(),
        project_ids: Some(vec!["web".into()]),
        worktree: None,
    };
    assert!(CONTEXT_SECTIONS.contains(&"leads"));
    let index = CONTEXT_SECTIONS
        .iter()
        .position(|name| *name == "leads")
        .unwrap();
    assert_eq!(
        context_sections(
            &a,
            None,
            &PromptContext {
                leads: "Dee leads web.".into(),
                ..Default::default()
            }
        )[index],
        "Dee leads web."
    );
    assert_eq!(refreshed_context(&[("leads","Dee leads web.")],"Hi"),"Since this session started, the following changed. It replaces what you were given before:\n\nDee leads web.\n\n---\n\nHi");
    assert!(refreshed_context(&[("leads", "")], "Hi").contains(
        "No project you work on has a lead now: the SuperAgent stands in as lead (ALL-D18)."
    ));
    assert!(crate::superwatch::update_prompt(&[],&[],1_796_115_600_000.0,&[],None,&|_|0).contains("A project's lead follows its own project and sends you a rollup; you stand in as lead where a project has none and for issues in no project, so those updates come to you. Only the user picks a lead."));
}

#[tokio::test]
async fn paired_mail_and_reports_never_reach_the_project_lead_but_local_reports_do() {
    use super::{
        comms::{CommsService, CommsTokens, TurnHost},
        issues::IssuesService,
        super_commands::SuperDesk,
    };
    use podcode_core::superstore::NewIssue;
    struct Tokens;
    impl CommsTokens for Tokens {
        fn agent_for(&self, token: &str) -> Option<(String, bool)> {
            Some((token.to_owned(), false))
        }
    }
    #[derive(Default)]
    struct Busy(std::sync::Mutex<Vec<String>>);
    impl TurnHost for Busy {
        fn ready(&self, _: &str) -> bool { true }
        fn busy(&self, id: &str) -> bool { id == "sup" }
        fn send(&self, id: &str, _: &str, _: Value) -> Result<(), String> {
            self.0.lock().unwrap().push(id.to_owned()); Ok(())
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let agent = |id: &str, name: &str, role: &str| json!({"id":id,"name":name,"role":role,"engine":"claude","projectIds":["web"],"status":"working","autonomy":"full","home":dir.path().join(id),"instructions":"","currentTask":{"summary":"Go.","source":"user"}});
    std::fs::write(dir.path().join("state.json"),json!({"projects":[{"id":"web","name":"web","path":dir.path(),"code":"WEB","leadId":"lea"}],"agents":[agent("ada","Ada","dev"),agent("bo","Bo","dev"),agent("lea","Lea","lead"),agent("sup","SuperAgent","super")],"settings":{"messageLimit":0}}).to_string()).unwrap();
    let issue_service = Arc::new(IssuesService::default());
    let comms_service = Arc::new(CommsService::new(issue_service.clone()));
    let core = Runtime::boot(
        dir.path(),
        vec![issue_service.clone(), comms_service.clone()],
    )
    .unwrap();
    let issues = issue_service.issues().unwrap();
    let comms = comms_service.comms().unwrap();
    super::issue_tools::IssueTools::new(issues.clone(), comms.clone()).register();
    let turns = Arc::new(Busy::default());
    comms.set_turn_host(turns.clone());
    comms.set_tokens(Arc::new(Tokens));
    let desk = SuperDesk::new(
        issues.clone(),
        comms.clone(),
        Arc::new(|| 1_796_115_600_000.0),
    );
    desk.attach(&core);
    desk.register(&comms);
    let feed = Arc::new(issue_feed::IssueFeed::from(&[]));
    let events = Arc::new(std::sync::Mutex::new(FeedEvents::default()));
    issues.on_change({
        let events = events.clone();
        Arc::new(move |store, rows| feed.record(store, rows, &mut *events.lock().unwrap()))
    });
    comms.peer_message(&core,"dev_paired1",&json!({"id":"c-1","fromAgentId":"rex","fromName":"Rex","toAgentId":"ada","text":"Can you look at the export bug on my machine?","expectsReply":false})).await.unwrap();
    assert_eq!(
        list(&*core.store.lock().await, "lea", "issueUpdates"),
        json!([])
    );
    assert!(!turns.0.lock().unwrap().iter().any(|id| id == "lea"));
    let x = issues
        .store
        .add_issue(
            &NewIssue {
                text: json!("Ship dark mode"),
                project_id: Some("web".into()),
                ..Default::default()
            },
            1_796_115_600_000.0,
        )
        .unwrap();
    let receipt=comms.comms_call(&core,None,"sup",&json!("delegate_task"),&json!({"to_agent_id":"bo","kind":"implementation","task":"Build it","acceptance_criteria":"Tests pass","issue":x["key"]})).await.unwrap();
    let report = json!({"outcome":"done","summary":"Built on their machine."});
    comms
        .log_report(
            &core,
            Some(issues.clone()),
            "mach_0a1b2c3d--rex",
            receipt["id"].as_str().unwrap(),
            &report,
            &json!({"id":"remote-report-1","toAgentId":"sup"}),
            1_796_115_600_001.0,
        )
        .await
        .unwrap();
    // Drive the registered native issue feed after the separately tested report logger.
    // The HTTP port checks report_result dispatch and delivery as a whole.
    issues.publish(&core).await.unwrap();
    let all = issues.store.view(Some("sup")).unwrap();
    let x = all["issues"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["id"] == x["id"])
        .unwrap();
    assert_eq!(
        x["activity"].as_array().unwrap().last().unwrap()["text"],
        "Reported done: Built on their machine."
    );
    let reports = |s: &Store| {
        list(s, "lea", "issueUpdates")
            .as_array()
            .unwrap()
            .iter()
            .filter(|v| v.as_str().unwrap().contains("Reported done"))
            .count()
    };
    assert_eq!(reports(&*core.store.lock().await), 0);
    comms
        .log_report(
            &core,
            Some(issues.clone()),
            "bo",
            receipt["id"].as_str().unwrap(),
            &report,
            &json!({"id":"local-report-1","toAgentId":"sup"}),
            1_796_115_600_002.0,
        )
        .await
        .unwrap();
    issues.publish(&core).await.unwrap();
    assert_eq!(reports(&*core.store.lock().await), 1);
    assert!(events.lock().unwrap().wakes.is_empty());
    core.shutdown();
}

#[test]
fn paired_project_events_keep_the_user_pick_but_cannot_change_it() {
 use podcode_core::remote_routes::{remote_event,REMOTE_ROUTES,LOCAL_ONLY_ROUTES};
 assert!(LOCAL_ONLY_ROUTES.iter().any(|(route,_)|*route=="PATCH /api/projects/:id/lead"));
 assert!(!REMOTE_ROUTES.contains(&"PATCH /api/projects/:id/lead"));
 assert_eq!(remote_event(&json!({"type":"project","project":{"id":"web","leadId":"dee"}}),None).unwrap()["project"]["leadId"],"dee");
}
