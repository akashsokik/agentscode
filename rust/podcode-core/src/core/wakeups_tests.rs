//! The wake-ups' tests (ACH-344).

use super::*;

#[test]
fn the_clock_reads_hh_mm_in_this_zone() {
    let at = 1_800_000_000_000.0;
    let t = local(at).unwrap();
    assert_eq!(clock_time(at), format!("{:02}:{:02}", t.hour, t.minute));
}
