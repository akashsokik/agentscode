//! remote_routes.rs against TypeScript's own answers (fixtures/remote-routes/, made by oracle.mjs).

use super::*;

fn fixture(name: &str) -> Value {
    let text = match name {
        "lists" => include_str!("../fixtures/remote-routes/lists.json"),
        "classify" => include_str!("../fixtures/remote-routes/classify.json"),
        "match" => include_str!("../fixtures/remote-routes/match.json"),
        "sockets" => include_str!("../fixtures/remote-routes/sockets.json"),
        "events" => include_str!("../fixtures/remote-routes/events.json"),
        "folders" => include_str!("../fixtures/remote-routes/folders.json"),
        "collation" => include_str!("../fixtures/remote-routes/collation.json"),
        "addresses" => include_str!("../fixtures/remote-routes/addresses.json"),
        _ => unreachable!(),
    };
    serde_json::from_str(text).unwrap()
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().unwrap().iter().map(|s| s.as_str().unwrap().to_string()).collect()
}

#[test]
fn the_lists_are_typescripts() {
    let lists = fixture("lists");
    assert_eq!(strings(&lists["remote"]), REMOTE_ROUTES);
    assert_eq!(strings(&lists["remoteOwn"]), REMOTE_OWN_ROUTES);
    // TypeScript still listed the aliases dropped at R14 (ACH-579); podcode-core has no such routes.
    let local: Vec<(String, String)> = lists["localOnly"].as_array().unwrap().iter().map(|p| (p[0].as_str().unwrap().to_string(), p[1].as_str().unwrap().to_string()))
        .filter(|(key, _)| key.split_once(' ').is_none_or(|(m, p)| !crate::core_routes::routes::dropped_at_r14(m, p))).collect();
    assert_eq!(local, LOCAL_ONLY_ROUTES.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect::<Vec<_>>());
    assert_eq!(strings(&lists["remoteSockets"]), REMOTE_SOCKETS);
    assert_eq!(strings(&lists["localOnlySockets"]), LOCAL_ONLY_SOCKETS);
    assert_eq!(strings(&lists["remoteEvents"]), REMOTE_EVENTS);
    // Each route in one list only.
    let mut keys: Vec<&str> = listed().map(|(k, _)| k).collect();
    let all = keys.len();
    keys.sort_unstable();
    keys.dedup();
    assert_eq!(keys.len(), all, "a route listed twice");
}

#[test]
fn every_route_of_the_app_is_classified_as_typescript_does() {
    let cases = fixture("classify");
    assert!(cases.as_array().unwrap().len() >= 100, "tests/contract/routes.json's routes");
    for case in cases.as_array().unwrap() {
        let (method, path) = (case["method"].as_str().unwrap(), case["path"].as_str().unwrap());
        // A route dropped at R14 (ACH-579) is no route of the app's now: neither list holds it.
        let expected = if crate::core_routes::routes::dropped_at_r14(method, path) { Class::Neither.as_str().into() } else { case["class"].clone() };
        assert_eq!(classify(method, path).as_str(), expected, "{method} {path}");
    }
    assert_eq!(classify("get", "/api/state"), Class::Remote, "the method in any case, as routeKey upper-cases it");
    assert_eq!(classify("GET", "/API/state"), Class::Neither, "the path exactly");
    assert_eq!(local_only_reason("GET /api/profile"), Some("user.md"));
    assert!(is_remote_route("GET", "/api/terminals") && !is_remote_route("POST", "/api/comms"));
}

#[test]
fn concrete_requests_reach_what_express_routes_them_to() {
    let cases = fixture("match");
    assert!(cases.as_array().unwrap().len() > 1000);
    for case in cases.as_array().unwrap() {
        let (method, url) = (case["method"].as_str().unwrap(), case["url"].as_str().unwrap());
        // TypeScript routed these to an alias dropped at R14 (ACH-579): never to that alias here.
        if case["result"]["key"].as_str().and_then(|k| k.split_once(' ')).is_some_and(|(m, p)| crate::core_routes::routes::dropped_at_r14(m, p)) {
            assert!(!matches!(match_request(method, url), RouteMatch::Route(m) if m.key == case["result"]["key"]), "{method} {url}");
            continue;
        }
        // Even a bad parameter in such a path is no route's error any more: the path is unknown.
        if crate::core_routes::routes::dropped_at_r14(method, url) {
            assert_eq!(match_request(method, url), RouteMatch::NoRoute, "{method} {url}");
            continue;
        }
        let got = match match_request(method, url) {
            RouteMatch::Route(m) => json!({ "key": m.key, "class": m.class.as_str(), "params": m.params.into_iter().map(|(k, v)| (k, Value::String(v))).collect::<Map<_, _>>() }),
            RouteMatch::BadParam(_) => json!({ "error": 400 }),
            RouteMatch::NoRoute => Value::Null,
        };
        assert_eq!(got, case["result"], "{method} {url}");
    }
    assert_eq!(match_request("GET", "/api/agents/bad%zz"), RouteMatch::BadParam("Failed to decode param 'bad%zz'".into()), "Express's message");
    assert!(device_may_reach("GET", "/api/agents/a1/entries?from=x"));
    assert!(device_may_reach("POST", "/api/remote/pair"));
    assert!(!device_may_reach("GET", "/api/profile"));
    assert!(!device_may_reach("GET", "/API/state"), "case-sensitive, as app.ts routes");
}

#[test]
fn a_target_parseurl_would_hand_to_url_parse_is_no_route() {
    // TypeScript serves some of these (url.parse strips the hash); here they fail closed.
    for target in ["/api/state#x", "/api/state ", "/api/state\t", "/api/st\u{a0}ate", "/api/state?\u{feff}", "api/state", ""] {
        assert_eq!(match_request("GET", target), RouteMatch::NoRoute, "{target:?}");
    }
    assert_eq!(pathname("/api/state?a=1?b"), Some("/api/state"));
}

#[test]
fn decode_uri_component_as_javascript() {
    assert_eq!(decode_uri_component("a%2Fb%E2%82%AC").as_deref(), Some("a/b\u{20ac}"));
    for bad in ["%", "%2", "%zz", "%+1", "%C0%80", "%ED%A0%80", "%E2%82", "%A9", "%C3x"] {
        assert_eq!(decode_uri_component(bad), None, "{bad}");
    }
    assert_eq!(decode_uri_component("caf\u{e9}").as_deref(), Some("caf\u{e9}"), "raw characters stay");
}

#[test]
fn sockets_by_the_remote_listeners_patterns() {
    for case in fixture("sockets").as_array().unwrap() {
        let got = match remote_socket(case["path"].as_str().unwrap()) {
            Some(Socket::Feed) => json!({ "kind": "feed" }),
            Some(Socket::Terminal(id)) => json!({ "kind": "terminal", "id": id }),
            Some(Socket::Browser(id)) => json!({ "kind": "browser", "id": id }),
            None => Value::Null,
        };
        assert_eq!(got, case["result"], "{}", case["path"]);
    }
}

#[test]
fn events_and_views_as_a_paired_device_gets_them() {
    let events = fixture("events");
    for case in events["events"].as_array().unwrap() {
        let device = case["device"].as_str();
        assert_eq!(remote_event(&case["event"], device).unwrap_or(Value::Null), case["result"], "{} for {device:?}", case["event"]);
    }
    assert_eq!(remote_dream(&events["dream"]["input"]), events["dream"]["result"]);
    assert_eq!(remote_dreams(&events["dreams"]["input"]), events["dreams"]["result"]);
    for case in events["snapshots"].as_array().unwrap() {
        let got = remote_snapshot(&case["input"], case["device"].as_str());
        assert_eq!(got, case["result"], "{:?}", case["device"]);
        // The key order too: what serde compares as a map, TypeScript sends in this order.
        let order = |v: &Value| v.as_object().unwrap().keys().cloned().collect::<Vec<_>>();
        assert_eq!(order(&got), order(&case["result"]));
        assert_eq!(order(&got["settings"]), order(&case["result"]["settings"]));
    }
    assert_eq!(split_peer_id("remote:dev:agent:x"), Some(("dev", "agent:x")));
    for not in ["remote:", "remote::a", "remote:dev:", "remote:dev", "agent"] {
        assert_eq!(split_peer_id(not), None, "{not}");
    }
}

#[test]
fn the_collation_table_is_intls() {
    let collation = fixture("collation");
    assert_eq!(collation["ascii"], ASCII_ORDER);
    for c in collation["ties"].as_str().unwrap().chars() {
        assert_eq!(weight(c), weight(c.to_ascii_uppercase()), "{c}");
    }
    assert_eq!(collate("Beta", "beta2"), Ordering::Less);
    assert_eq!(collate("_under", "-dash"), Ordering::Less);
    assert_eq!(collate("MiXed", "mixed"), Ordering::Equal);
}

/// The oracle's scratch home, made again: the same folders, files and links (oracle.mjs).
#[cfg(unix)]
fn scratch_home(name: &str) -> (PathBuf, PathBuf) {
    use std::os::unix::fs::symlink;
    let scratch = std::env::temp_dir().join(format!("podcode-remote-folders-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&scratch);
    let home = scratch.join("home");
    for d in ["proj/sub", ".hidden/in", "Library/Caches", "data/inner", "Zeta", "alpha", "Beta", "_under", "-dash", "123", "beta2", "x.y", "MiXed"] {
        std::fs::create_dir_all(home.join(d)).unwrap();
    }
    std::fs::create_dir_all(scratch.join("outside")).unwrap();
    std::fs::write(home.join("file.txt"), "x").unwrap();
    std::fs::write(home.join("proj/readme"), "x").unwrap();
    symlink(scratch.join("outside"), home.join("link-out")).unwrap();
    symlink(home.join("proj"), home.join("link-in")).unwrap();
    symlink(home.join(".hidden"), home.join("link-hidden")).unwrap();
    symlink(home.join("data"), home.join("link-data")).unwrap();
    symlink(home.join("file.txt"), home.join("link-file")).unwrap();
    symlink(home.join("nowhere"), home.join("link-broken")).unwrap();
    (scratch, home)
}

#[cfg(unix)]
#[test]
fn folders_are_checked_and_listed_as_typescript_does() {
    let (scratch, home) = scratch_home("check");
    let rules = FolderRules { home: home.clone(), data_dir: home.join("data") };
    let real_scratch = text(&realpath(&scratch).unwrap());
    let show = |v: Value| -> Value { serde_json::from_str(&v.to_string().replace(&real_scratch, "<root>").replace(&text(&scratch), "<root>")).unwrap() };
    let input = |case: &Value| -> Option<Value> {
        let input = &case["input"];
        if input["kind"] == "missing" {
            return None;
        }
        Some(match input["value"].as_str() {
            Some(s) => Value::String(s.replacen("<home>", &text(&home), 1).replacen("<root>", &text(&scratch), 1)),
            None => input["value"].clone(),
        })
    };
    let folders = fixture("folders");
    for case in folders["check"].as_array().unwrap() {
        let given = input(case);
        let got = match check_remote_folder(given.as_ref(), &rules, case["allowHome"].as_bool().unwrap()).unwrap() {
            Ok(path) => json!({ "ok": true, "path": text(&path) }),
            Err(refused) => refused.to_json(),
        };
        assert_eq!(show(got), case["result"], "check {} allowHome {}", case["input"], case["allowHome"]);
    }
    for case in folders["list"].as_array().unwrap() {
        let given = input(case);
        let got = match list_remote_folders(given.as_ref(), &rules, REMOTE_FOLDERS_MAX).unwrap() {
            Ok(listing) => listing.to_json(),
            Err(refused) => refused.to_json(),
        };
        assert_eq!(show(got), case["result"], "list {}", case["input"]);
    }
    let max = folders["listMax"]["max"].as_u64().unwrap() as usize;
    assert_eq!(show(list_remote_folders(None, &rules, max).unwrap().unwrap().to_json()), folders["listMax"]["result"]);
    assert_eq!(folders["foldersMax"], REMOTE_FOLDERS_MAX);
    assert_eq!(show(json!(text(&realpath(&home).unwrap()))), folders["realHome"]);
    let _ = std::fs::remove_dir_all(scratch);
}

#[test]
fn bind_addresses_as_typescript_checks_them() {
    let addresses = fixture("addresses");
    for case in addresses["check"].as_array().unwrap() {
        let got = match check_bind_address(&case["input"]) {
            Ok(ok) => ok.to_json(),
            Err(reason) => json!({ "ok": false, "reason": reason }),
        };
        assert_eq!(got, case["result"], "{:?}", case["input"]);
    }
    for case in addresses["hostFor"].as_array().unwrap() {
        assert_eq!(host_for(case["address"].as_str().unwrap(), case["port"].as_u64().unwrap() as u16), case["result"]);
    }
    let interfaces: Vec<(String, Vec<(String, bool)>)> = addresses["candidates"]["interfaces"]
        .as_array()
        .unwrap()
        .iter()
        .map(|pair| (pair[0].as_str().unwrap().to_string(), pair[1].as_array().unwrap().iter().map(|i| (i["address"].as_str().unwrap().to_string(), i["internal"].as_bool().unwrap())).collect()))
        .collect();
    let got: Vec<Value> = candidate_addresses(&interfaces).iter().map(Candidate::to_json).collect();
    assert_eq!(Value::Array(got), addresses["candidates"]["result"]);
}
