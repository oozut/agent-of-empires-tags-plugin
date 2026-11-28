//! The clock, and the two spellings of a moment this crate needs.
//!
//! Hand-rolled like the rest of this crate's small primitives: these timestamps
//! are informational (`accepted_at` in a receipt, `set_at` next to an activity),
//! and a date crate for two lines of arithmetic is not worth the dependency. The
//! epoch form exists because it is the only one that can be compared with
//! `SystemTime::now()` without parsing.

/// Seconds since the Unix epoch, or `0` for a clock before it.
pub fn now_epoch() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or(0)
}

/// `YYYY-MM-DDTHH:MM:SSZ`, from the system clock.
pub fn now_rfc3339() -> String {
    rfc3339(now_epoch())
}

/// The same spelling for a moment already known.
pub fn rfc3339(epoch: u64) -> String {
    let secs = epoch as i64;
    let (year, month, day) = civil_from_days(secs.div_euclid(86_400));
    let rem = secs.rem_euclid(86_400);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rem / 3_600,
        (rem % 3_600) / 60,
        rem % 60
    )
}

/// How long ago a moment was, in the shortest form that is still true:
/// `just now`, `12s ago`, `4m ago`, `3h ago`, `2d ago`.
///
/// A moment in the future is `just now` rather than a negative age: the clock can
/// be moved, and a badge apologising for arithmetic is worse than a vague one.
pub fn ago(epoch: u64) -> String {
    let now = now_epoch();
    if epoch == 0 || epoch >= now {
        return "just now".to_string();
    }
    let delta = now - epoch;
    match delta {
        ..=59 => format!("{delta}s ago"),
        60..=3_599 => format!("{}m ago", delta / 60),
        3_600..=86_399 => format!("{}h ago", delta / 3_600),
        _ => format!("{}d ago", delta / 86_400),
    }
}

/// Days since 1970-01-01 → `(year, month, day)` (Howard Hinnant's civil_from_days).
pub fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if month <= 2 { year + 1 } else { year }, month, day)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_date_is_the_one_the_civil_calendar_says() {
        assert_eq!(civil_from_days(20_764), (2026, 11, 7));
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(rfc3339(0), "1970-01-01T00:00:00Z");
        assert_eq!(rfc3339(20_764 * 86_400 + 3_661), "2026-11-07T01:01:01Z");
    }

    #[test]
    fn an_age_is_the_shortest_true_form() {
        let now = now_epoch();
        assert_eq!(ago(now), "just now");
        assert_eq!(ago(now + 60), "just now");
        assert_eq!(ago(0), "just now");
        assert_eq!(ago(now.saturating_sub(12)), "12s ago");
        assert_eq!(ago(now.saturating_sub(4 * 60)), "4m ago");
        assert_eq!(ago(now.saturating_sub(3 * 3_600)), "3h ago");
        assert_eq!(ago(now.saturating_sub(2 * 86_400)), "2d ago");
    }
}
