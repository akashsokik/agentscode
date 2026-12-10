use super::*;

#[test]
fn a_machines_socket_is_one_of_its_ids_as_the_upgrade_handler_reads_it() {
    assert_eq!(remote_socket("/ws/terminal/mach_0123abcd--t1"), Some((Socket::Terminal, "mach_0123abcd--t1".into())));
    assert_eq!(remote_socket("/ws/browser/mach_0123abcd--tab1"), Some((Socket::Browser, "mach_0123abcd--tab1".into())));
    assert_eq!(remote_socket("/ws/terminal/term_1"), None, "this machine's own terminal");
    assert_eq!(remote_socket("/ws/terminal/mach_0123abcd--t%201"), None, "only [\\w-], as app.ts's pattern");
    assert_eq!(remote_socket(&format!("/ws/terminal/mach_0123abcd--{}", "t".repeat(60))), None, "at most 64");
    assert!(remote_socket(&format!("/ws/browser/mach_0123abcd--{}", "t".repeat(60))).is_some(), "tabs to 80");
    assert_eq!(remote_socket("/ws"), None);
}

#[test]
fn the_routers_routes_are_the_listed_ones_outside_machines_and_remote() {
    assert!(router_route("GET", "/api/agents/x/entries"));
    assert!(router_route("HEAD", "/api/agents/x/entries"), "HEAD reaches GET routes");
    assert!(router_route("POST", "/api/agents"));
    assert!(router_route("POST", "/api/terminals"));
    assert!(router_route("GET", "/api/terminals/busy"));
    assert!(router_route("GET", "/api/storage"), "a local-only route: a machine's id there is refused");
    assert!(router_route("GET", "/api/agents/x/entries/"), "one trailing slash");
    assert!(!router_route("GET", "/API/agents/x/entries"), "case-sensitive");
    assert!(!router_route("GET", "/api/agents//entries"), "a parameter is one non-empty segment");
    assert!(!router_route("PUT", "/api/agents"));
    assert!(!router_route("GET", "/api/machines"), "the machine routes are their own");
    assert!(!router_route("GET", "/api/remote/devices"), "remote access is R12d's");
    assert!(!router_route("GET", "/login"));
}

#[test]
fn a_target_names_a_machine_by_its_namespaced_id_encoded_or_not() {
    assert!(names_machine("/api/agents/mach_0123abcd--a1/entries"));
    assert!(names_machine("/api/work?agent=mach_0123abcd--a1"));
    assert!(names_machine("/api/terminals/busy?ids=t1,mach_0123abcd--t2"));
    assert!(names_machine("/api/work?agent=mach_0123abcd%2D%2Da1"), "percent-encoded");
    assert!(!names_machine("/api/agents/a1/entries"));
    assert!(!names_machine("/api/work?agent=mach_0123abc--a1"), "seven hex digits");
    assert!(!names_machine("/api/work?agent=mach_0123abcg--a1"), "not hex");
    assert!(!names_machine("/api/work?agent=mach_0123abcd-a1"), "one dash");
    assert!(!names_machine("/api/work?q=mach_"), "cut short");
}

#[test]
fn the_views_and_the_machine_routes() {
    assert_eq!(view_route(&Method::GET, "/api/state"), Some(View::State));
    assert_eq!(view_route(&Method::HEAD, "/api/state/"), Some(View::State));
    assert_eq!(view_route(&Method::GET, "/api/terminals"), Some(View::Terminals));
    assert_eq!(view_route(&Method::POST, "/api/terminals"), None);
    assert_eq!(view_route(&Method::GET, "/api/terminals/busy"), None);
    assert_eq!(view_route(&Method::GET, "/API/state"), None);
    assert!(machine_route("/api/machines"));
    assert!(machine_route("/api/machines/mach_0123abcd/prs"));
    assert!(!machine_route("/api/machinesx"));
}

#[test]
fn outside_a_contract_run_a_machine_is_dialled_at_its_own_address() {
    // CONTRACT_RUN is never set in unit tests: the environment cannot redirect a dial.
    std::env::set_var("PODCODE_CONTRACT_MACHINES_DIAL", "100.64.0.7=1");
    assert_eq!(contract_dial("100.64.0.7", 4330), MachineTarget { host: "100.64.0.7".into(), port: 4330, prefix: None });
    std::env::remove_var("PODCODE_CONTRACT_MACHINES_DIAL");
}

#[test]
fn the_device_name_is_the_hosts_without_dot_local() {
    let name = device_name();
    assert!(!name.is_empty());
    assert!(!name.to_ascii_lowercase().ends_with(".local"), "{name}");
}
