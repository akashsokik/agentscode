//! Local time as JavaScript's Date reads it (ACH-341, R11-3): the one place podcode-core turns the
//! clock into the local day and the minutes of the day, and a local wall time back into an instant.
//! Quiet hours (shared/superAgent.ts's inQuietHours), the morning brief and the spend day
//! (superAgent.ts's localDay), routines (routineDue's `new Date(y, m, d, h, min)`) and the tick read it;
//! R11-5 wires them. superstore/routines.rs (ACH-271) already does.
//!
//! The zone is the process's, as Node with ICU picks it ([`process_zone`]): TZ when set (on every
//! platform: chrono's Local ignores TZ on Windows, ACH-271's B1), else the machine's own zone by its
//! IANA name (the system zone on Windows, mapped as CLDR maps it). Either way a chrono-tz zone, so the
//! rules are the same tz database's everywhere. Everything else takes any chrono `TimeZone`.
//!
//! testdata/localtime/cases.json is JavaScript's own answers in five zones around every DST change
//! from 2025 to 2027 (oracle.mjs; tests/localtimeOracle.test.ts fails when it is stale).

use chrono::{DateTime, Datelike, Duration, NaiveDate, Offset, TimeZone, Timelike};
pub use chrono_tz::Tz;

/// A moment as `new Date(at)` shows it in a zone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LocalTime {
    pub year: i32,
    /// 1 to 12 (getMonth() + 1).
    pub month: u32,
    pub day: u32,
    pub hour: u32,
    pub minute: u32,
    pub second: u32,
    pub millisecond: u32,
    /// 0 for Sunday, as getDay().
    pub weekday: u32,
    /// Minutes east of UTC: -getTimezoneOffset().
    pub offset_minutes: i32,
}

impl LocalTime {
    /// `getHours() * 60 + getMinutes()`: what quiet hours compare.
    pub fn minute_of_day(&self) -> u32 {
        self.hour * 60 + self.minute
    }

    /// superAgent.ts's localDay, `${getFullYear()}-${getMonth() + 1}-${getDate()}`: unpadded (the morning
    /// brief's key, the spend day, routines' day).
    pub fn day_key(&self) -> String {
        format!("{}-{}-{}", self.year, self.month, self.day)
    }

    /// manager.ts's localDay: the year, then the month and day padded to two digits.
    pub fn date_key(&self) -> String {
        format!("{}-{:02}-{:02}", self.year, self.month, self.day)
    }
}

/// A chrono time in its own zone, as LocalTime.
pub fn local_of<Z: TimeZone>(at: &DateTime<Z>) -> LocalTime {
    LocalTime {
        year: at.year(),
        month: at.month(),
        day: at.day(),
        hour: at.hour(),
        minute: at.minute(),
        second: at.second(),
        millisecond: at.timestamp_subsec_millis(),
        weekday: at.weekday().num_days_from_sunday(),
        offset_minutes: at.offset().fix().local_minus_utc() / 60,
    }
}

/// `new Date(at)` in `zone`: the time value truncated toward zero, as TimeClip does; None where chrono
/// cannot hold it (past year 262143) or `at` is not finite.
pub fn local<Z: TimeZone>(zone: &Z, at: f64) -> Option<LocalTime> {
    if !at.is_finite() {
        return None;
    }
    zone.timestamp_millis_opt(at.trunc() as i64).single().map(|t| local_of(&t))
}

/// `new Date(year, month - 1, day, hour, minute).getTime()` in `zone`. `hour` and `minute` may run
/// over (25:00 is the next day's 01:00), as Date's own arithmetic allows. A wall time the clocks skip
/// (they go forward) is read with the offset from before the change, as ECMA-262's UTC(t) says; one
/// they pass twice (they go back) is the earlier instant. None for a month or day that does not exist.
pub fn instant<Z: TimeZone>(zone: &Z, year: i32, month: u32, day: u32, hour: i64, minute: i64) -> Option<f64> {
    let naive = NaiveDate::from_ymd_opt(year, month, day)?.and_hms_opt(0, 0, 0)? + Duration::try_minutes(hour.checked_mul(60)?.checked_add(minute)?)?;
    let ms = match zone.from_local_datetime(&naive) {
        chrono::LocalResult::Single(t) => t.timestamp_millis(),
        chrono::LocalResult::Ambiguous(a, b) => a.timestamp_millis().min(b.timestamp_millis()),
        chrono::LocalResult::None => {
            // The offset in force a day earlier: before the change (no zone changes twice in a day).
            let before = zone.offset_from_utc_datetime(&(naive - Duration::days(1))).fix();
            (naive - Duration::seconds(i64::from(before.local_minus_utc()))).and_utc().timestamp_millis()
        }
    };
    Some(ms as f64)
}

/// -getTimezoneOffset() at `at` in `zone`.
pub fn offset_minutes<Z: TimeZone>(zone: &Z, at: f64) -> Option<i32> {
    local(zone, at).map(|l| l.offset_minutes)
}

/// The zone `new Date()` uses in this process, as Node (ICU) picks it: see [`zone_for`]. Read on each
/// call, as Node reads TZ again when it changes.
pub fn process_zone() -> Tz {
    zone_for(std::env::var("TZ").ok().as_deref(), || iana_time_zone::get_timezone().ok())
}

/// The zone for a TZ value (None: not set) and the machine's own zone name:
/// - not set: the machine's zone;
/// - a zone name (one leading `:` dropped, as ICU does): that zone;
/// - empty, or shaped like a zone name but naming none (ICU's isValidOlsonID: letters and signs, at
///   most two digits at the end): UTC, as ICU's Etc/Unknown;
/// - anything else (a POSIX rule such as `EST5EDT,M3.2.0,M11.1.0`, which ICU does not read): the
///   machine's zone.
///
/// A machine zone without an IANA name chrono-tz knows is UTC. Known difference: on macOS Node takes
/// a wrongly cased name (`europe/berlin`) as the machine's zone; here it is UTC.
pub fn zone_for(tz: Option<&str>, machine: impl FnOnce() -> Option<String>) -> Tz {
    let machine_zone = move || machine().and_then(|name| name.parse::<Tz>().ok()).unwrap_or(Tz::UTC);
    let Some(raw) = tz else { return machine_zone() };
    let id = raw.strip_prefix(':').unwrap_or(raw);
    if let Ok(zone) = id.parse::<Tz>() {
        return zone;
    }
    if olson_shaped(id) { Tz::UTC } else { machine_zone() }
}

/// ICU's isValidOlsonID: no digit or comma until at most two digits at the very end (GMT+11), or one
/// of the four US rule names it lets through.
fn olson_shaped(id: &str) -> bool {
    let bytes = id.as_bytes();
    let mut i = bytes.iter().take_while(|b| !b.is_ascii_digit() && **b != b',').count();
    let digits_end = (i + 2).min(bytes.len());
    while i < digits_end && bytes[i].is_ascii_digit() {
        i += 1;
    }
    i == bytes.len() || matches!(id, "PST8PDT" | "MST7MDT" | "CST6CDT" | "EST5EDT")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn cases() -> Value {
        serde_json::from_str(include_str!("../testdata/localtime/cases.json")).unwrap()
    }

    fn as_json(l: &LocalTime) -> Value {
        json!({
            "offset": l.offset_minutes, "year": l.year, "month": l.month, "day": l.day, "hour": l.hour, "minute": l.minute,
            "second": l.second, "ms": l.millisecond, "weekday": l.weekday,
            "dayKey": l.day_key(), "dateKey": l.date_key(), "minuteOfDay": l.minute_of_day(),
        })
    }

    #[test]
    fn instants_read_as_javascript_reads_them_in_five_zones() {
        let all = cases();
        assert_eq!(all.as_array().unwrap().len(), 5);
        for case in all.as_array().unwrap() {
            let zone: Tz = case["zone"].as_str().unwrap().parse().unwrap();
            let instants = case["instants"].as_array().unwrap();
            assert!(!instants.is_empty());
            for i in instants {
                let at = i["at"].as_f64().unwrap();
                let got = local(&zone, at).map(|l| as_json(&l)).unwrap_or(Value::Null);
                assert_eq!(got, i["local"], "{zone} at {at}");
                assert_eq!(offset_minutes(&zone, at).map(Value::from).unwrap_or(Value::Null), i["local"]["offset"]);
            }
        }
    }

    #[test]
    fn wall_times_become_the_instants_javascript_gives_across_gaps_and_overlaps() {
        let all = cases();
        let mut changes = 0;
        for case in all.as_array().unwrap() {
            let zone: Tz = case["zone"].as_str().unwrap().parse().unwrap();
            changes += case["transitions"].as_array().unwrap().len();
            for w in case["walls"].as_array().unwrap() {
                let p: Vec<i64> = w["wall"].as_array().unwrap().iter().map(|v| v.as_i64().unwrap()).collect();
                let got = instant(&zone, p[0] as i32, p[1] as u32, p[2] as u32, p[3], p[4]);
                assert_eq!(got, w["at"].as_f64(), "{zone} wall {:?}", p);
            }
        }
        assert_eq!(changes, 24, "four zones with DST, two changes a year, 2025 to 2027");
    }

    #[test]
    fn a_skipped_wall_time_uses_the_offset_from_before_and_a_doubled_one_the_earlier_instant() {
        let berlin = chrono_tz::Europe::Berlin;
        // 2026-03-29: 02:00 to 03:00 does not exist; 02:30 reads as +01:00, which is 03:30 +02:00.
        assert_eq!(instant(&berlin, 2026, 3, 29, 2, 30), Some(1_774_747_800_000.0));
        assert_eq!(local(&berlin, 1_774_747_800_000.0).unwrap().hour, 3);
        // 2026-10-25: 02:30 happens twice; the first, at +02:00.
        assert_eq!(instant(&berlin, 2026, 10, 25, 2, 30), Some(1_792_888_200_000.0));
        assert_eq!(instant(&berlin, 2026, 2, 30, 9, 0), None, "no 30 February");
        assert_eq!(instant(&berlin, 2026, 1, 1, 24, 30), instant(&berlin, 2026, 1, 2, 0, 30), "25:00-style run-over, as Date allows");
    }

    #[test]
    fn the_process_zone_follows_node() {
        let machine = || Some("Europe/London".to_string());
        assert_eq!(zone_for(None, machine), chrono_tz::Europe::London, "TZ not set: the machine's");
        assert_eq!(zone_for(Some("Europe/Berlin"), machine), chrono_tz::Europe::Berlin);
        assert_eq!(zone_for(Some(":Europe/Berlin"), machine), chrono_tz::Europe::Berlin, "one leading colon dropped");
        assert_eq!(zone_for(Some("EST5EDT"), machine), chrono_tz::EST5EDT);
        assert_eq!(zone_for(Some("Etc/GMT-14"), machine), chrono_tz::Etc::GMTMinus14);
        assert_eq!(zone_for(Some(""), machine), Tz::UTC, "empty: Etc/Unknown");
        assert_eq!(zone_for(Some("Foo/Bar"), machine), Tz::UTC, "a name that names nothing: Etc/Unknown");
        assert_eq!(zone_for(Some("EST5EDT,M3.2.0,M11.1.0"), machine), chrono_tz::Europe::London, "a POSIX rule: ICU ignores it");
        assert_eq!(zone_for(None, || None), Tz::UTC, "no machine zone name");
        assert_eq!(zone_for(None, || Some("Not/AZone".into())), Tz::UTC);
        assert!(olson_shaped("GMT+11") && olson_shaped("America/New_York") && !olson_shaped("GMT+123") && !olson_shaped("A1B"));
        // Whatever this machine is, it is a zone (never a panic), and TZ-free.
        let _ = process_zone();
    }

    #[test]
    fn non_finite_and_out_of_range_instants_are_none() {
        let utc = Tz::UTC;
        assert_eq!(local(&utc, f64::NAN), None);
        assert_eq!(local(&utc, f64::INFINITY), None);
        assert_eq!(local(&utc, 8.64e15), None, "year 275760 is past chrono's range");
        assert_eq!(local(&utc, -1.5).unwrap().millisecond, 999, "-1.5 truncates to -1: 23:59:59.999");
    }
}
