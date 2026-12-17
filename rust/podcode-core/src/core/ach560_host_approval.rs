use super::*;

#[tokio::test]
async fn approved_request_answers_once_but_cancelled_request_never_answers() {
    let dir = turn_dir();
    let mut actor = boot(dir.path());
    let core = actor.core.clone();
    {
        let mut store = core.store.lock().await;
        let agent = store.agent_mut("r").unwrap();
        agent["engine"] = json!("codex");
        agent["autonomy"] = json!("edits");
    }
    send(&mut actor, "go", json!([]));
    let generation = actor.rt.scoped["r"].child().unwrap();
    let mut provider = Provider::new("r", generation, "/w", None, "codex");
    let mut frames = provider.record_approval_frames();
    actor
        .rt
        .providers
        .insert(("r".into(), generation), provider);
    let mut store = core.store.lock().await;
    let line = |actor: &mut Loop, store: &mut Store, msg: Value| {
        actor.command(
            store,
            Cmd::Line {
                agent: "r".into(),
                generation,
                process: 7,
                msg,
            },
        );
        drain(actor, store);
    };
    let request = |id: &str| json!({"t":"approval.request","runner":"r","id":id,"request":{"type":"tool","toolName":"Bash","title":"Run ls?","detail":"ls","description":"","canAlwaysAllow":false}});
    line(&mut actor, &mut store, request("ap1"));
    let approvals = actor.glue.approvals();
    assert_eq!(approvals.len(), 1);
    assert_eq!(approvals[0]["title"], "Run ls?");
    let id = approvals[0]["id"].as_str().unwrap();
    actor
        .glue_call(&mut store, |g, h, a| {
            g.resolve_approval(h, a, id, &json!({"allow":true}))
        })
        .unwrap();
    drain(&mut actor, &mut store);
    let answer: Value = serde_json::from_str(&frames.try_recv().unwrap()).unwrap();
    assert_eq!(answer["t"], "approval.result");
    assert_eq!(answer["id"], "ap1");
    assert_eq!(answer["decision"]["allow"], true);
    line(&mut actor, &mut store, request("ap2"));
    assert_eq!(actor.glue.approvals().len(), 1);
    line(
        &mut actor,
        &mut store,
        json!({"t":"approval.cancel","runner":"r","id":"ap2"}),
    );
    assert!(actor.glue.approvals().is_empty());
    assert!(actor.st.approval_of.is_empty());
    assert!(matches!(
        frames.try_recv(),
        Err(mpsc::error::TryRecvError::Empty)
    ));
}
