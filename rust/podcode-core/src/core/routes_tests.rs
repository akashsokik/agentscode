use super::*;
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::{WebSocketStream, tungstenite::protocol::Role};

fn runtime(dir: &Path) -> Arc<Runtime> {
    let core=Runtime::boot(dir,vec![]).unwrap();
    // Never discover an installed provider in a unit test.
    core.presentation.engines.set(json!({})).unwrap();
    core
}
#[tokio::test]
async fn accepted_settings_are_persisted_before_the_event_and_invalid_patch_is_atomic() {
    let dir=tempfile::tempdir().unwrap(); let core=runtime(dir.path());
    let (_id,mut events)=core.hub.join(None);
    let value=core.update_settings(json!({"superQuietFrom":" 9:00 ","messageLimit":0,"future":true})).await.unwrap();
    assert_eq!(value["superQuietFrom"],"9:00"); assert!(value.get("future").is_none());
    let bytes=std::fs::read(dir.path().join("state.json")).unwrap();
    let saved:Value=serde_json::from_slice(&bytes).unwrap();
    assert_eq!(saved["settings"],value);
    assert_eq!(serde_json::from_str::<Value>(&events.try_recv().unwrap()).unwrap(),json!({"type":"settings","settings":value}));
    let before=core.snapshot().await;
    assert_eq!(core.update_settings(json!({"messageLimit":12,"superQuietFrom":"25:00"})).await.unwrap_err().status,400);
    assert_eq!(core.snapshot().await,before); assert_eq!(std::fs::read(dir.path().join("state.json")).unwrap(),bytes);
    assert!(events.try_recv().is_err());
    let restarted=runtime(dir.path()); assert_eq!(restarted.snapshot().await["settings"],value);
}
#[tokio::test]
async fn reconnect_gets_current_settings_and_named_views_without_a_boot_copy() {
    let dir=tempfile::tempdir().unwrap(); let core=runtime(dir.path());
    let profile=Arc::new(RwLock::new(json!({"entries":[],"file":"fixture"})));
    let shared=profile.clone();core.set_snapshot_part("profile",Arc::new(move||shared.read().unwrap().clone())).unwrap();
    assert!(core.set_snapshot_part("agents",Arc::new(||json!([]))).is_err());
    core.update_settings(json!({"messageLimit":0})).await.unwrap();
    *profile.write().unwrap()=json!({"entries":[{"id":"new"}],"file":"fixture"});
    let (id,mut events)=core.join_events(None).await;
    let first:Value=serde_json::from_str(&events.try_recv().unwrap()).unwrap();
    assert_eq!(first["type"],"snapshot"); assert_eq!(first["data"]["settings"]["messageLimit"],0);
    assert_eq!(first["data"]["profile"]["entries"][0]["id"],"new");
    assert_eq!(serde_json::from_str::<Value>(&events.try_recv().unwrap()).unwrap()["type"],"terminals");
    assert_eq!(serde_json::from_str::<Value>(&events.try_recv().unwrap()).unwrap(),json!({"type":"build","id":null}));
    core.update_settings(json!({"messageLimit":7})).await.unwrap();
    assert_eq!(serde_json::from_str::<Value>(&events.try_recv().unwrap()).unwrap()["settings"]["messageLimit"],7);
    core.hub.leave(&id);
}
#[tokio::test]
async fn all_26_source_events_cross_the_live_websocket_in_order() {
    let cases:Value=serde_json::from_str(include_str!("../../testdata/core_routes/cases.json")).unwrap();
    let rows=cases["events"].as_array().unwrap(); assert_eq!(rows.len(),26);
    let hub=Arc::new(super::super::hub::CoreHub::default());
    let (id,rx)=hub.join_with_events(None,vec![]);
    let (server,client)=tokio::io::duplex(128*1024);
    let worker=tokio::spawn(hub.clone().serve_joined(server,id,rx));
    let mut client=WebSocketStream::from_raw_socket(client,Role::Client,None).await;
    for row in rows { hub.broadcast(&ServerEvent::parse(row.clone()).unwrap(),None,Audience::All); }
    for row in rows {
        let message=tokio::time::timeout(Duration::from_secs(2),client.next()).await.unwrap().unwrap().unwrap();
        assert_eq!(serde_json::from_str::<Value>(message.to_text().unwrap()).unwrap(),*row);
    }
    client.close(None).await.unwrap();tokio::time::timeout(Duration::from_secs(2),worker).await.unwrap().unwrap();
    assert_eq!(hub.clients(),0);
}
#[test]
fn build_stamp_is_read_each_time_and_allows_missing_version_and_commit() {
    let dir=tempfile::tempdir().unwrap(); assert_eq!(build_id(Some(dir.path())),Value::Null);
    std::fs::write(dir.path().join("build.json"),r#"{"date":"now"}"#).unwrap();
    assert_eq!(build_id(Some(dir.path())),"+@now");
    std::fs::write(dir.path().join("build.json"),r#"{"version":"v","commit":"c","date":"later"}"#).unwrap();
    assert_eq!(build_id(Some(dir.path())),"v+c@later");
}
