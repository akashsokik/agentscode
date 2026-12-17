//! ACH-560: tests/dreaming.test.ts's trigger and route cases against the native turn loop, dreams
//! service and front door. The model is a stand-in that records each request and answers from a
//! queue, as tests/helpers.ts FakeDreamEngine does; everything else is the production path.
use super::*;
use crate::core_runtime::dreams::DreamsService;
use podcode_core::dreams::dream::{Model, ModelRequest, ModelResult};
use std::collections::VecDeque;
use std::sync::Mutex;

const KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const NOTHING: &str = r#"{"memory":[],"soul":null,"diary":"Nothing to change.","corrections":[]}"#;

#[derive(Default)]
struct Fake {
    requests: Mutex<Vec<String>>,
    replies: Mutex<VecDeque<String>>,
}

impl Fake {
    fn asked(&self) -> usize {
        self.requests.lock().unwrap().len()
    }
    fn reply(&self, value: Value) {
        self.replies.lock().unwrap().push_back(value.to_string());
    }
}

impl Model for Fake {
    fn run<'a>(&'a self, request: ModelRequest<'a>) -> std::pin::Pin<Box<dyn std::future::Future<Output = podcode_core::dreams::Result<ModelResult>> + Send + 'a>> {
        Box::pin(async move {
            self.requests.lock().unwrap().push(request.agent.id.clone());
            let text = self.replies.lock().unwrap().pop_front().unwrap_or_else(|| NOTHING.into());
            Ok(ModelResult { text, tokens: Some(1200), cost_usd: Some(0.004) })
        })
    }
}

struct Rig {
    actor: Loop,
    core: Arc<Runtime>,
    model: Arc<Fake>,
    port: u16,
    _dir: tempfile::TempDir,
}

async fn rig(agents: Value) -> Rig {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("state.json"), json!({
        "agents": agents,
        "settings": { "superQuietFrom": "00:00", "superQuietTo": "00:00" },
    }).to_string()).unwrap();
    let model = Arc::new(Fake::default());
    let issues = Arc::new(crate::core_runtime::issues::IssuesService::default());
    let comms = Arc::new(CommsService::new(issues.clone()));
    let tools = Arc::new(crate::core_runtime::issue_tools::IssueToolsService::new(issues.clone(), comms.clone()));
    let dreams = Arc::new(DreamsService::with_model(model.clone()));
    let core = Runtime::boot(dir.path(), vec![issues.clone(), comms.clone(), tools, dreams]).unwrap();
    let (tx, _rx) = mpsc::unbounded_channel();
    let mut actor = Loop::new(core.clone(), comms.comms(), issues, tx, Arc::new(RwLock::new(View::default())));
    actor.st.capture_inputs = Some(Vec::new());
    {
        let mut store = core.store.lock().await;
        actor.boot(&mut store);
        drain(&mut actor, &mut store);
    }
    let context = crate::family::Context::new(dir.path().to_path_buf(), 1, Some(KEY.into()));
    context.set_core(core.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(crate::proxy::serve(listener, Some(Arc::new(crate::proxy::Front { upstream: 1, hooks: Arc::new(crate::events::NoHooks), families: Vec::new(), context }))));
    Rig { actor, core, model, port, _dir: dir }
}

fn agent(id: &str, name: &str, engine: &str) -> Value {
    json!({ "id": id, "name": name, "engine": engine, "role": "dev", "autonomy": "full", "projectIds": null, "status": "idle",
        "dreaming": true, "instructions": format!("{name} builds it."), "createdAt": 1 })
}

fn drain(actor: &mut Loop, store: &mut Store) {
    while let Some(w) = actor.st.work.pop_front() { actor.work(store, w); }
    actor.st.queues.flush();
    store.flush().unwrap();
}

impl Rig {
    /// One user turn answered: the prompt, the agent's reply in the transcript, turnEnd and ready.
    async fn turn(&mut self, id: &str, ask: &str, answer: &str) {
        let core = self.core.clone();
        let mut store = core.store.lock().await;
        self.actor.send(&mut store, id, &json!({ "text": ask, "images": [] }), "local").unwrap();
        drain(&mut self.actor, &mut store);
        let generation = self.actor.rt.scoped[id].child().unwrap();
        let draft = json!({ "kind": "agent", "text": answer });
        self.actor.glue_call(&mut store, |g, h, a| g.entry(h, a, id, &draft));
        self.actor.scoped_call(&mut store, id, |r, h| {
            r.turn_end(h, generation, json!({ "ok": true }).as_object().unwrap().clone());
            r.ready(h, generation);
        });
        drain(&mut self.actor, &mut store);
    }

    async fn session(&mut self, id: &str, turns: &[(&str, &str)]) {
        for (ask, answer) in turns { self.turn(id, ask, answer).await; }
    }

    async fn new_session(&mut self, id: &str) {
        let core = self.core.clone();
        let mut store = core.store.lock().await;
        let (reply, _) = oneshot::channel();
        self.actor.command(&mut store, Cmd::NewSession { agent: id.into(), reply });
        drain(&mut self.actor, &mut store);
    }

    async fn http(&self, method: &str, path: &str, body: Option<Value>) -> (u16, Value) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", self.port)).await.unwrap();
        let text = body.map(|b| b.to_string()).unwrap_or_default();
        let head = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\nx-podcode-user: {KEY}\r\nOrigin: http://127.0.0.1:{}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{text}", self.port, self.port, text.len());
        socket.write_all(head.as_bytes()).await.unwrap();
        let mut answer = String::new();
        tokio::time::timeout(std::time::Duration::from_secs(10), socket.read_to_string(&mut answer)).await.expect("an answer in time").unwrap();
        let (head, body) = answer.split_once("\r\n\r\n").unwrap();
        (head.split_whitespace().nth(1).unwrap().parse().unwrap(), serde_json::from_str(body).unwrap_or(Value::Null))
    }

    async fn dreams(&self, id: &str) -> Value {
        let (status, view) = self.http("GET", &format!("/api/agents/{id}/dreams"), None).await;
        assert_eq!(status, 200, "{view}");
        view
    }

    fn entries(&self, id: &str) -> Vec<Value> {
        crate::transcripts::Transcript::read_recent(&self.core.data_dir.join(format!("transcripts/{id}.jsonl")), 500)
    }

    /// Lets a background dream finish: its record is on disk and its effects are applied.
    async fn settle(&self, id: &str, records: usize) {
        for _ in 0..2000 {
            if self.dreams(id).await["dreams"].as_array().map_or(0, Vec::len) >= records
                && self.entries(id).iter().filter(|e| str_of(e, "text").starts_with("Dreamed:")).count() >= records {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!("no dream record {records} for {id}");
    }

    async fn quiet(&self) {
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
    }
}

/// Distinct milliseconds between phases (ACH-526): a toggle must not share a session's end time.
async fn tick() {
    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
}

/// dreaming.test.ts "a new session after three turns starts a dream; the toggle turns dreaming off".
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_new_session_after_three_turns_dreams_and_the_switch_turns_it_off() {
    let mut rig = rig(json!([agent("ada", "Ada", "claude")])).await;
    let (_client, mut events) = rig.core.hub.join(None);
    rig.session("ada", &[("Add a health check", "Added it with console.log."), ("No, never use console.log.", "Switched to the logger.")]).await;
    rig.new_session("ada").await;
    rig.quiet().await;
    assert_eq!(rig.model.asked(), 0, "two turns are not enough");

    tick().await;
    rig.session("ada", &[("Add tests", "Added.")]).await;
    rig.model.reply(json!({ "memory": [{ "op": "add", "text": "Never use console.log; use the logger.", "why": "The user corrected it.", "evidence": ["d1"] }], "soul": null, "diary": "x", "corrections": [{ "digestId": "d1", "matchesMemoryId": null }] }));
    rig.new_session("ada").await;
    rig.settle("ada", 1).await;
    assert_eq!(rig.model.asked(), 1);
    let view = rig.dreams("ada").await;
    let (dreams, stats) = (&view["dreams"], &view["stats"]);
    assert_eq!(stats["sessions"], 0, "the sessions before its first dream do not count for the agent");
    assert_eq!(dreams[0]["reason"], "session-end");
    assert_eq!(dreams[0]["status"], "applied");
    assert_eq!(stats["dreams"], 1);
    assert_eq!(stats["corrections"], 1);
    assert_eq!(stats["repeatCorrectionRate"], 0);
    assert!(rig.entries("ada").iter().any(|e| e["kind"] == "system" && e["text"] == "Dreamed: +1"));
    let dream_id = dreams[0]["id"].clone();
    let mut memory_events = Vec::new();
    while let Ok(text) = events.try_recv() {
        let event: Value = serde_json::from_str(&text).unwrap();
        if event["type"] == "memory" && event["agentId"] == "ada" { memory_events.push(event); }
    }
    assert!(memory_events.iter().any(|e| e["entries"].as_array().unwrap().iter().any(|m| m["dreamId"] == dream_id)));

    // Your edit of a dream-made entry counts as a revert.
    let (_, memory) = rig.http("GET", "/api/agents/ada/memory", None).await;
    let made = memory.as_array().unwrap().iter().find(|e| !e["dreamId"].is_null()).unwrap().clone();
    let (status, _) = rig.http("PATCH", &format!("/api/agents/ada/memory/{}", str_of(&made, "id")), Some(json!({ "text": "Never use console.log in server code." }))).await;
    assert_eq!(status, 200);
    assert_eq!(rig.dreams("ada").await["stats"]["dreamEntriesReverted"], 1);

    // A session that begins after the first dream counts for the agent, and for the "on" group.
    tick().await;
    rig.session("ada", &[("Add a ready endpoint", "Added.")]).await;
    rig.new_session("ada").await;
    rig.quiet().await;
    assert_eq!(rig.model.asked(), 1, "one turn is not enough for another dream");
    assert_eq!(rig.dreams("ada").await["stats"]["sessions"], 1);

    // Off: no dream runs, not even Dream now.
    tick().await;
    crate::core_runtime::lifecycle::update_agent(&rig.core, "ada", &json!({ "dreaming": false })).await.unwrap();
    assert_eq!(rig.core.store.lock().await.agent("ada").unwrap()["dreaming"], false);
    assert_eq!(crate::core_runtime::lifecycle::update_agent(&rig.core, "ada", &json!({ "dreaming": "yes" })).await.unwrap_err().status, 400);
    tick().await;
    rig.session("ada", &[("a", "b"), ("c", "d"), ("e", "f")]).await;
    rig.new_session("ada").await;
    rig.quiet().await;
    assert_eq!(rig.model.asked(), 1);
    assert_eq!(rig.http("POST", "/api/agents/ada/dream", None).await.0, 409);
    // The groups follow the setting each session had: the session after the dream is "on", the one
    // after turning it off is "off", and the sessions before any dream are in neither.
    let (status, report) = rig.http("GET", "/api/dream-stats", None).await;
    assert_eq!(status, 200);
    assert_eq!(report["dreamingOn"]["dreams"], 1, "Ada's dream stays with the on group");
    assert_eq!(report["dreamingOff"]["dreams"], 0);
    assert!(report["dreamingOff"]["repeatCorrectionRate"].is_null(), "the off group never has dream-judged corrections");
    assert_eq!(report["dreamingOff"]["sessions"], 1);
    assert_eq!(report["dreamingOn"]["sessions"], 1);
    assert_eq!(report["agents"]["ada"]["sessions"], 1, "the agent counts only its sessions with dreaming after its first dream, like the on group");
}

/// dreaming.test.ts "an idle agent dreams when its process closes".
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_idle_agent_dreams_when_its_process_closes() {
    let mut rig = rig(json!([agent("ada", "Ada", "claude")])).await;
    rig.actor.glue.idle_process_ms = 20;
    rig.session("ada", &[("one", "done one"), ("two", "done two"), ("three", "done three")]).await;
    tokio::time::sleep(std::time::Duration::from_millis(60)).await;
    {
        let core = rig.core.clone();
        let mut store = core.store.lock().await;
        rig.actor.command(&mut store, Cmd::Tick);
        drain(&mut rig.actor, &mut store);
    }
    rig.settle("ada", 1).await;
    assert_eq!(rig.model.asked(), 1);
    assert_eq!(rig.dreams("ada").await["dreams"][0]["reason"], "idle");
}

/// dreaming.test.ts "the dream routes: list, Dream now, undo, soul proposal and the stats report".
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_dream_routes_list_dream_now_undo_soul_proposal_and_stats() {
    let mut bo = agent("bo", "Bo", "codex");
    bo["dreaming"] = json!(false);
    let mut rig = rig(json!([agent("ada", "Ada", "claude"), bo])).await;
    let (_client, mut events) = rig.core.hub.join(None);
    rig.session("ada", &[("Fix the bug", "Fixed it."), ("No, never touch the config.", "Reverted the config.")]).await;
    let instructions = str_of(rig.core.store.lock().await.agent("ada").unwrap(), "instructions").to_owned();
    rig.model.reply(json!({
        "memory": [{ "op": "add", "text": "Never touch the config.", "why": "Corrected.", "evidence": ["d1"] }],
        "soul": { "proposal": format!("{instructions}\nNever touch the config."), "why": "Stated rule.", "evidence": ["d1"] },
        "diary": "Fixed a bug.", "corrections": [{ "digestId": "d1", "matchesMemoryId": null }],
    }));
    assert_eq!(rig.http("POST", "/api/agents/ada/dream", None).await.0, 202);
    rig.settle("ada", 1).await;
    let listed = rig.dreams("ada").await;
    assert_eq!(listed["dreams"].as_array().unwrap().len(), 1);
    assert_eq!(listed["stats"]["dreams"], 1);
    assert!(str_of(&listed["proposal"], "text").contains("Never touch the config."));
    assert_eq!(rig.http("POST", "/api/agents/bo/dream", None).await.0, 409, "dreaming is off for Bo");

    assert_eq!(rig.http("POST", "/api/agents/ada/soul-proposal", Some(json!({ "action": "maybe" }))).await.0, 400);
    assert_eq!(rig.http("POST", "/api/agents/ada/soul-proposal", Some(json!({ "action": "accept" }))).await.0, 200);
    assert!(str_of(rig.core.store.lock().await.agent("ada").unwrap(), "instructions").contains("Never touch the config."));
    let mut agent_events = Vec::new();
    while let Ok(text) = events.try_recv() {
        let event: Value = serde_json::from_str(&text).unwrap();
        if event["type"] == "agent" && event["agent"]["id"] == "ada" { agent_events.push(event); }
    }
    assert!(agent_events.iter().any(|e| str_of(&e["agent"], "instructions").contains("Never touch the config")));
    assert_eq!(rig.http("POST", "/api/agents/ada/soul-proposal", Some(json!({ "action": "reject" }))).await.0, 404);

    let dream_id = str_of(&listed["dreams"][0], "id").to_owned();
    let (status, undone) = rig.http("POST", &format!("/api/agents/ada/dreams/{dream_id}/undo"), None).await;
    assert_eq!(status, 200);
    assert!(!undone["undoneAt"].is_null() && undone["undoneAt"] != false && undone["undoneAt"] != 0);
    let (_, memory) = rig.http("GET", "/api/agents/ada/memory", None).await;
    assert!(!memory.as_array().unwrap().iter().any(|e| e["text"] == "Never touch the config."));
    assert_eq!(rig.http("POST", "/api/agents/ada/dreams/nope/undo", None).await.0, 404);

    let (_, report) = rig.http("GET", "/api/dream-stats", None).await;
    let mut agents: Vec<&String> = report["agents"].as_object().unwrap().keys().collect();
    agents.sort();
    assert_eq!(agents, ["ada", "bo"]);
    assert_eq!(report["dreamingOn"]["dreams"], 1);
    assert_eq!(report["dreamingOn"]["soulAccepted"], 1);
    assert_eq!(report["dreamingOff"]["dreams"], 0);
}
