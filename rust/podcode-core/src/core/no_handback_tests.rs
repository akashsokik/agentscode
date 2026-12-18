//! ACH-596: with the TypeScript server retired (R14), what a family hands back, or what reaches the
//! lane TypeScript used to answer, must not end in a 503. The requests themselves are walked end to end
//! on the core-only binary in tests/contract/noHandback.test.ts; these pin the pieces.

#[test]
fn only_the_bridge_routes_are_retired() {
    for path in ["/api/internal/browser/bridge-token", "/api/internal/machines/mirror", "/API/Internal/refs/read", "/api/internal/work/view"] {
        assert!(super::router::retired_bridge(path), "{path}");
    }
    for path in ["/api/internals", "/api/refs", "/api/remote/pairing", "/internal/x"] {
        assert!(!super::router::retired_bridge(path), "{path}");
    }
}
