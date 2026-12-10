//! The turn loop's own checks (ACH-346); the contract tests (turnLoop, approvals, comms) prove it
//! end to end under PODCODE_CONTRACT_CORE=rust.
use super::*;

#[test]
fn a_token_is_two_uuids() {
    let token = format!("{}{}", uuid(), uuid());
    assert_eq!(token.len(), 72);
    assert!(token.chars().all(|c| c.is_ascii_hexdigit() || c == '-'));
}
