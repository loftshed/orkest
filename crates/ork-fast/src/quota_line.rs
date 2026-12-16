//! Turn-start quota line for coordinators and leads, read from monitor's cache.
//!
//! The per-account text mirrors `renderLine` in `src/lib/monitor/render.mjs`: every window named, its
//! reset time, and the age of the oldest reading. Both are checked against
//! `tests/crates/ork-fast/fixtures/quota-line.json`. Reading two small files keeps the hook fast; data past
//! monitor's max age starts a background refresh instead of blocking the turn. A closing note names the
//! pools whose expiring quota a lead spends to zero instead of handing off early.

use std::env;
use std::fs::{self, OpenOptions};
use std::os::fd::AsRawFd;
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::Value;

use crate::paths;

const EXHAUSTED_PCT: f64 = 0.5;
const DAY_MINS: f64 = 1440.0;
const HOUR_MS: f64 = 3_600_000.0;
const WEEK_MS: i64 = 7 * 24 * 3_600_000;
const DEFAULT_MAX_AGE_SECS: i64 = 180;
// Monitor's own threshold for stale lanes: older numbers are not shown at all.
const SHOWN_MAX_AGE_MS: i64 = 3_600_000;
const WEEKDAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

struct Window {
    id: String,
    label: String,
    mins: Option<f64>,
    pct: f64,
    resets_at: Option<i64>,
}

struct Gauge {
    mins: Option<f64>,
    pct: f64,
    resets_at: Option<i64>,
    expiring: bool,
}

fn number(value: Option<&Value>) -> Option<f64> {
    value.and_then(Value::as_f64).filter(|n| n.is_finite())
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

/// Windows as monitor uses them: a passed reset keeps the reading but no longer has a reset time.
fn windows(account: &Value, now: i64) -> Vec<Window> {
    account
        .get("windows")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|w| {
                    let id = w.get("id")?.as_str()?.to_string();
                    Some(Window {
                        label: w
                            .get("label")
                            .and_then(Value::as_str)
                            .map_or_else(|| id.clone(), str::to_string),
                        id,
                        mins: number(w.get("windowMins")),
                        pct: number(w.get("remainingPct"))?,
                        resets_at: number(w.get("resetsAt"))
                            .map(|r| r as i64)
                            .filter(|r| *r > now),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Pools that are not a per-model sub-limit of another pool (`independentPools` in analyze.mjs).
fn independent_pools(account: &Value) -> Vec<(String, String, Vec<String>)> {
    let pools: Vec<(String, String, Vec<String>)> = account
        .get("pools")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|p| {
                    let ids: Vec<String> = p
                        .get("windowIds")?
                        .as_array()?
                        .iter()
                        .filter_map(|id| id.as_str().map(str::to_string))
                        .collect();
                    let id = p
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let label = p
                        .get("label")
                        .and_then(Value::as_str)
                        .map_or_else(|| id.clone(), str::to_string);
                    (!ids.is_empty()).then_some((id, label, ids))
                })
                .collect()
        })
        .unwrap_or_default();
    pools
        .iter()
        .enumerate()
        .filter(|(i, (_, _, ids))| {
            !pools.iter().enumerate().any(|(j, (_, _, other))| {
                j != *i && other.len() < ids.len() && other.iter().all(|id| ids.contains(id))
            })
        })
        .map(|(_, pool)| pool.clone())
        .collect()
}

fn is_expiring(w: &Window, now: i64) -> bool {
    let (Some(resets_at), Some(mins)) = (w.resets_at, w.mins) else {
        return false;
    };
    if mins < DAY_MINS || w.pct < 5.0 {
        return false;
    }
    let hours_left = (resets_at - now) as f64 / HOUR_MS;
    hours_left > 0.0 && hours_left <= (mins / 60.0) * 0.2
}

/// Monitor's use-it-or-lose-it window without its 5% floor: a lead already on the pool loses any
/// remainder at the reset (`spend_to_zero` in src/py/quota.py).
fn in_expiry_phase(w: &Window, now: i64) -> bool {
    let (Some(resets_at), Some(mins)) = (w.resets_at, w.mins) else {
        return false;
    };
    let hours_left = (resets_at - now) as f64 / HOUR_MS;
    mins >= DAY_MINS
        && w.pct > EXHAUSTED_PCT
        && hours_left > 0.0
        && hours_left <= (mins / 60.0) * 0.2
}

/// The expiring window a lead spends to zero instead of handing off early (`spend_to_zero` in
/// src/py/quota.py): no window is exhausted, and every other window resets no later than it. Monitor
/// reports no measured pace, so a window that resets later is assumed to run out first.
fn spend_to_zero<'a>(ws: &[&'a Window], now: i64) -> Option<&'a Window> {
    if ws.iter().any(|w| w.pct <= EXHAUSTED_PCT) {
        return None;
    }
    let expiring = ws
        .iter()
        .filter(|w| in_expiry_phase(w, now))
        .min_by_key(|w| w.resets_at)?;
    let expires = expiring.resets_at?;
    ws.iter()
        .all(|w| std::ptr::eq(*w, *expiring) || w.resets_at.is_some_and(|r| r <= expires))
        .then_some(*expiring)
}

/// "Claude weekly 8% (↻4:00pm)" for every shown pool whose expiring quota is spent to zero.
fn spending_notes(accounts: &[(String, &Value)], now: i64) -> Vec<String> {
    let mut notes = Vec::new();
    for (label, account) in accounts {
        let all = windows(account, now);
        let pools = independent_pools(account);
        for (_, pool_label, ids) in &pools {
            let ws: Vec<&Window> = ids
                .iter()
                .filter_map(|id| all.iter().find(|w| &w.id == id))
                .collect();
            if let Some(w) = spend_to_zero(&ws, now) {
                let name = if pools.len() > 1 {
                    format!("{label} {pool_label}")
                } else {
                    label.clone()
                };
                let reset = w
                    .resets_at
                    .map(|r| format!(" (↻{})", reset_clock(r, now)))
                    .unwrap_or_default();
                notes.push(format!(
                    "{name} {} {}%{reset}",
                    w.label,
                    w.pct.floor() as i64
                ));
            }
        }
    }
    notes
}

fn gauge(w: &Window, now: i64) -> Gauge {
    Gauge {
        mins: w.mins,
        pct: w.pct,
        resets_at: w.resets_at,
        expiring: is_expiring(w, now),
    }
}

/// "5h", "wk", "1d", "30d" (`durationLabel` in analyze.mjs).
fn duration_label(mins: Option<f64>) -> String {
    let Some(mins) = mins.filter(|m| *m > 0.0) else {
        return "limit".to_string();
    };
    if (mins - 10_080.0).abs() < f64::EPSILON {
        return "wk".to_string();
    }
    if mins % 1440.0 == 0.0 {
        return format!("{}d", mins / 1440.0);
    }
    if mins % 60.0 == 0.0 {
        return format!("{}h", mins / 60.0);
    }
    format!("{mins}m")
}

unsafe extern "C" {
    // POSIX; the libc crate does not bind it. localtime_r alone may keep a time zone read earlier.
    fn tzset();
}

/// Local calendar fields of a UTC millisecond instant.
fn local_tm(ms: i64) -> Option<libc::tm> {
    let secs = libc::time_t::try_from(ms.div_euclid(1000)).ok()?;
    // SAFETY: tzset reads TZ; localtime_r writes into the zeroed struct we own and reads only `secs`.
    unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        tzset();
        (!libc::localtime_r(&raw const secs, &raw mut tm).is_null()).then_some(tm)
    }
}

/// Match `resetClock` in render.mjs, including a date and time for a later Monday viewed on Monday.
fn reset_clock(ms: i64, now: i64) -> String {
    let (Some(at), Some(today)) = (local_tm(ms), local_tm(now)) else {
        return String::new();
    };
    let hour = at.tm_hour;
    let time = format!(
        "{}:{:02}{}",
        if hour % 12 == 0 { 12 } else { hour % 12 },
        at.tm_min,
        if hour < 12 { "am" } else { "pm" }
    );
    if at.tm_year == today.tm_year && at.tm_yday == today.tm_yday {
        return time;
    }
    let weekday = usize::try_from(at.tm_wday).unwrap_or(0) % 7;
    let month = usize::try_from(at.tm_mon).unwrap_or(0) % 12;
    if ms > now && at.tm_wday == today.tm_wday {
        return format!("{} {} {time}", MONTHS[month], at.tm_mday);
    }
    if ms > now && ms - now < WEEK_MS {
        return format!("{} {time}", WEEKDAYS[weekday]);
    }
    format!("{} {}", MONTHS[month], at.tm_mday)
}

/// "0m", "12m", "3h", "2d" (`dataAge` in render.mjs).
fn data_age(ms: i64) -> String {
    let minutes = ms.max(0) / 60_000;
    if minutes < 60 {
        return format!("{minutes}m");
    }
    let hours = minutes / 60;
    if hours < 48 {
        format!("{hours}h")
    } else {
        format!("{}d", hours / 24)
    }
}

fn gauge_text(g: &Gauge, now: i64) -> String {
    let value = if g.pct <= EXHAUSTED_PCT {
        "☠".to_string()
    } else {
        format!("{}%", g.pct.floor() as i64)
    };
    let reset = g
        .resets_at
        .map(|r| format!(" (↻{})", reset_clock(r, now)))
        .unwrap_or_default();
    format!(
        "{} {value}{}{reset}",
        duration_label(g.mins),
        if g.expiring { "⏳" } else { "" }
    )
}

/// Codex's credit balance as monitor prints it: "62,261.91 cr", "<0.01 cr", "∞ cr".
fn credit_text(credits: &Value) -> Option<String> {
    let unlimited = credits.get("unlimited").is_some_and(paths::is_truthy_json);
    if unlimited {
        return Some("∞ cr".to_string());
    }
    let balance = number(credits.get("balance"))?;
    if credits["unit"] == "USD" {
        return Some(if balance > 0.0 && balance < 0.01 {
            "<$0.01".to_string()
        } else if balance < 0.0 {
            format!("-${:.2}", -balance)
        } else {
            format!("${balance:.2}")
        });
    }
    if balance > 0.0 && balance < 0.01 {
        return Some("<0.01 cr".to_string());
    }
    let fixed = format!("{:.10}", balance.abs());
    let (whole, fraction) = fixed.split_once('.').unwrap_or((&fixed, ""));
    let cents = fraction.get(..2).unwrap_or("").trim_end_matches('0');
    let mut grouped = String::new();
    for (i, c) in whole.chars().enumerate() {
        if i > 0 && (whole.len() - i) % 3 == 0 {
            grouped.push(',');
        }
        grouped.push(c);
    }
    let sign = if balance < 0.0 && (whole != "0" || !cents.is_empty()) {
        "-"
    } else {
        ""
    };
    let decimals = if cents.is_empty() {
        String::new()
    } else {
        format!(".{cents}")
    };
    Some(format!("{sign}{grouped}{decimals} cr"))
}

/// One account with every window named (`labeledAccountText` in render.mjs).
fn account_text(label: &str, account: &Value, now: i64) -> String {
    let failed = if account.get("ok") == Some(&Value::Bool(false)) {
        " (refresh failed)"
    } else {
        ""
    };
    let all = windows(account, now);
    if matches!(account["provider"].as_str(), Some("kiro" | "openrouter"))
        && let Some(credits) = credit_text(&account["credits"])
    {
        return format!("{label} {credits}{failed}");
    }
    let pools = if all.is_empty() {
        Vec::new()
    } else {
        independent_pools(account)
    };
    let tagged = pools.len() > 1;
    let is_codex = account.get("provider").and_then(Value::as_str) == Some("codex");
    let mut parts = Vec::new();
    for (pool_id, pool_label, ids) in &pools {
        let ws: Vec<&Window> = ids
            .iter()
            .filter_map(|id| all.iter().find(|w| &w.id == id))
            .collect();
        let short = ws
            .iter()
            .find(|w| w.mins.unwrap_or(f64::INFINITY) < DAY_MINS)
            .map(|w| gauge(w, now));
        let long = ws
            .iter()
            .filter(|w| w.mins.unwrap_or(0.0) >= DAY_MINS)
            .min_by(|a, b| a.pct.total_cmp(&b.pct))
            .map(|w| gauge(w, now));
        let long_exhausted = long.as_ref().is_some_and(|g| g.pct <= EXHAUSTED_PCT);
        let credits = (long_exhausted && is_codex && pool_id == "codex")
            .then(|| account.get("credits").and_then(credit_text))
            .flatten();
        let text = match (&long, credits) {
            (Some(week), Some(credit)) => {
                format!("{}, on credits {credit}", gauge_text(week, now))
            }
            (Some(week), None) if long_exhausted => gauge_text(week, now),
            _ => [short.as_ref(), long.as_ref()]
                .into_iter()
                .flatten()
                .map(|g| gauge_text(g, now))
                .collect::<Vec<_>>()
                .join(" · "),
        };
        parts.push(if tagged {
            format!("{pool_label} {text}")
        } else {
            text
        });
    }
    if parts.is_empty() {
        return format!("{label} no data{failed}");
    }
    format!("{label} {}{failed}", parts.join(", "))
}

/// Accounts joined as `renderLine` joins them, with the age of the oldest reading.
fn labeled_line(accounts: &[(String, &Value)], now: i64) -> String {
    let body = accounts
        .iter()
        .map(|(label, account)| account_text(label, account, now))
        .collect::<Vec<_>>()
        .join(" | ");
    let oldest = accounts
        .iter()
        .filter_map(|(_, a)| number(a.get("fetchedAt")))
        .map(|f| f as i64)
        .min();
    match oldest {
        Some(fetched) => format!("{body} · data {}", data_age(now - fetched)),
        None => body,
    }
}

fn default_label(id: &str, provider: &str) -> String {
    match provider {
        "claude" => "Claude".to_string(),
        "codex" => "Codex".to_string(),
        "antigravity" => "Antigravity".to_string(),
        _ => id.to_string(),
    }
}

/// The turn-start line, and whether any reading is past monitor's max age.
fn turn_line(snapshot: &Value, config: Option<&Value>, now: i64) -> (String, bool) {
    let Some(entries) = snapshot.get("accounts").and_then(Value::as_object) else {
        return (String::new(), false);
    };
    let max_age_secs = config
        .and_then(|c| number(c.get("maxAgeSeconds")))
        .map_or(DEFAULT_MAX_AGE_SECS, |n| n as i64);
    // Config order and labels when there is a config, as monitor itself lists accounts.
    let configured: Vec<(String, String, Option<f64>)> = match config
        .and_then(|c| c.get("accounts"))
        .and_then(Value::as_array)
    {
        Some(list) => list
            .iter()
            .filter_map(|a| {
                let id = a.get("id")?.as_str()?.to_string();
                let label = a
                    .get("label")
                    .and_then(Value::as_str)
                    .map_or_else(|| id.clone(), str::to_string);
                Some((id, label, number(a.get("minRefreshSeconds"))))
            })
            .collect(),
        None => entries
            .iter()
            .map(|(id, entry)| {
                let provider = entry.get("provider").and_then(Value::as_str).unwrap_or("");
                (id.clone(), default_label(id, provider), None)
            })
            .collect(),
    };
    let mut fresh = Vec::new();
    let mut cached = Vec::new();
    let mut too_old = Vec::new();
    let mut is_past_max_age = false;
    for (id, label, min_refresh) in configured {
        let Some(entry) = entries.get(&id) else {
            continue;
        };
        let Some(fetched) = number(entry.get("fetchedAt")).map(|f| f as i64) else {
            continue;
        };
        let provider = entry.get("provider").and_then(Value::as_str).unwrap_or("");
        // An expensive probe is not repeated more often than its floor (store.mjs MIN_REFRESH_SECONDS).
        let floor = min_refresh.map_or(if provider == "antigravity" { 600 } else { 0 }, |n| {
            n as i64
        });
        let age = now - fetched;
        if age > max_age_secs.max(floor) * 1000 {
            is_past_max_age = true;
        }
        if age > SHOWN_MAX_AGE_MS {
            too_old.push(format!("{label} data {} old", data_age(age)));
        } else if age > max_age_secs.max(floor) * 1000 {
            cached.push((label, entry));
        } else {
            fresh.push((label, entry));
        }
    }
    let is_all_fresh = cached.is_empty();
    let shown: Vec<(String, &Value)> = fresh.into_iter().chain(cached).collect();
    if shown.is_empty() {
        if too_old.is_empty() {
            return (String::new(), false);
        }
        return (
            format!(
                "Quota: monitor's readings are too old to use ({}); a refresh has started. Run ork quota --refresh before choosing workers.",
                too_old.join(", ")
            ),
            true,
        );
    }
    let mut line = labeled_line(&shown, now);
    if !too_old.is_empty() {
        line.push_str(&format!(" | not shown: {}", too_old.join(", ")));
    }
    let spending = spending_notes(&shown, now);
    if !spending.is_empty() {
        line.push_str(&format!(
            ". Use it or lose it, spending expiring quota to zero (handoff only on exhaustion): {}",
            spending.join(", ")
        ));
    }
    let prefix = if is_all_fresh {
        "Quota now (read at turn start; never reuse a quota number from an earlier turn)"
    } else {
        "Quota (cached past monitor's max age, refresh started; run ork quota --refresh before assigning)"
    };
    (format!("{prefix}: {line}"), is_past_max_age)
}

fn monitor_cache_dir() -> PathBuf {
    env::var("MONITOR_CACHE_DIR")
        .ok()
        .filter(|s| !s.is_empty())
        .map_or_else(
            || paths::expand_home("~/.cache/monitor", None),
            |s| paths::expand_home(&s, None),
        )
}

fn monitor_config_path() -> PathBuf {
    env::var("MONITOR_CONFIG")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map_or_else(
            || paths::expand_home("~/.config/monitor/config.json", None),
            |s| paths::expand_home(s.trim(), None),
        )
}

fn monitor_binary() -> PathBuf {
    if let Some(bin) = env::var_os("MONITOR_BIN").filter(|v| !v.is_empty()) {
        return PathBuf::from(bin);
    }
    let local = paths::expand_home("~/.local/bin/monitor", None);
    if local.is_file() {
        local
    } else {
        PathBuf::from("monitor")
    }
}

/// Starts `monitor line` detached so the next turn reads fresh data; never waits for it.
fn start_background_refresh(cache: &Path) {
    let isolated = cfg!(test)
        || env::var_os("PYTEST_CURRENT_TEST").is_some_and(|v| !v.is_empty())
        || env::var("ORKEST_TEST_MODE").as_deref() == Ok("1");
    // A refresh already holds monitor's lock; a second one would only wait for it.
    if isolated || cache.join("refresh.lock").exists() {
        return;
    }
    if fs::create_dir_all(cache).is_err() {
        return;
    }
    let gate = cache.join("statusline-refresh");
    let Ok(file) = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(gate)
    else {
        return;
    };
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0
        || file.metadata().is_ok_and(|metadata| {
            !metadata.is_file()
                || (metadata.len() > 0
                    && metadata
                        .modified()
                        .ok()
                        .and_then(|t| t.elapsed().ok())
                        .is_some_and(|age| age < Duration::from_secs(60)))
        })
    {
        return;
    }
    if file.set_len(1).is_err() || file.set_modified(SystemTime::now()).is_err() {
        return;
    }
    let _ = Command::new(monitor_binary())
        .arg("line")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn();
}

// An unavailable snapshot can be refreshed. Ambiguous identities cannot.
enum MissingReading {
    Unavailable,
    Ambiguous,
}

fn monitor_home<'a>(account: &'a Value, provider: &str) -> Option<&'a str> {
    if provider == "antigravity" {
        if let Some(home) = account["geminiCliHome"].as_str().filter(|s| !s.is_empty()) {
            return Some(home);
        }
        if let Some(dir) = account["appDataDir"].as_str().filter(|s| !s.is_empty()) {
            let path = Path::new(dir);
            if path.file_name()?.to_str()?.starts_with("antigravity") {
                return path.parent()?.to_str();
            }
            return Some(dir);
        }
    }
    account["accountHome"].as_str()
}

fn matched_account<'a>(
    snapshot: &'a Value,
    config: Option<&Value>,
    provider: &str,
    home: Option<&str>,
    now: i64,
) -> Result<(&'a Value, bool), MissingReading> {
    let Some(accounts) = snapshot["accounts"].as_object() else {
        return Err(MissingReading::Unavailable);
    };
    let configured = config.and_then(|c| c["accounts"].as_array());
    let mut matches = accounts.iter().filter(|(id, account)| {
        account["provider"] == provider
            && (provider == "openrouter"
                || home.is_some_and(|h| monitor_home(account, provider) == Some(h)))
            && configured.is_none_or(|list| {
                list.iter()
                    .any(|entry| entry["id"].as_str() == Some(id) && entry["provider"] == provider)
            })
    });
    let Some((id, account)) = matches.next() else {
        return Err(MissingReading::Unavailable);
    };
    if matches.next().is_some() {
        return Err(MissingReading::Ambiguous);
    }
    let Some(fetched) = account["fetchedAt"].as_i64() else {
        return Err(MissingReading::Unavailable);
    };
    let max_age = config
        .and_then(|c| c["maxAgeSeconds"].as_i64())
        .unwrap_or(DEFAULT_MAX_AGE_SECS);
    let floor = configured
        .and_then(|list| list.iter().find(|entry| entry["id"].as_str() == Some(id)))
        .and_then(|entry| entry["minRefreshSeconds"].as_i64())
        .unwrap_or(if provider == "antigravity" { 600 } else { 0 });
    let age = now - fetched;
    if !(0..=SHOWN_MAX_AGE_MS).contains(&age) {
        return Err(MissingReading::Unavailable);
    }
    Ok((account, age > max_age.max(floor).saturating_mul(1000)))
}

fn footer_reading(
    snapshot: &Value,
    config: Option<&Value>,
    provider: &str,
    home: Option<&str>,
    model: &str,
    now: i64,
) -> (Option<String>, bool) {
    let (account, expired) = match matched_account(snapshot, config, provider, home, now) {
        Ok(found) => found,
        Err(reason) => return (None, matches!(reason, MissingReading::Unavailable)),
    };
    let source_stale = account["ok"] == false;
    let mut refresh = source_stale || expired;
    let mut mark_stale = source_stale;
    if matches!(provider, "kiro" | "openrouter") {
        let credit = credit_text(&account["credits"]).map(|text| {
            let prefix = if provider == "openrouter" { "OR " } else { "" };
            let mark = if mark_stale { "~" } else { "" };
            format!("{prefix}{mark}{text}")
        });
        return (credit, refresh);
    }
    let (pct, rollover, _) = remaining(account, provider, model, now, 10080.0);
    mark_stale |= rollover;
    refresh |= rollover;
    let badge = pct.map(|pct| {
        let mark = if mark_stale { "~" } else { "" };
        format!("7d {mark}{}%", pct.clamp(0.0, 100.0).floor() as u32)
    });
    (badge, refresh)
}

fn remaining(
    account: &Value,
    provider: &str,
    model: &str,
    now: i64,
    mins: f64,
) -> (Option<f64>, bool, Option<i64>) {
    let model = model.to_ascii_lowercase();
    let agy_family = if model.contains("orchestrator") || model.contains("gemini") {
        "gemini"
    } else if model.contains("gpt-oss") {
        "gpt-oss"
    } else if model.contains("claude")
        || ["opus", "sonnet", "haiku"]
            .iter()
            .any(|m| model.contains(m))
    {
        "claude"
    } else if model.contains("gpt") {
        "gpt"
    } else {
        ""
    };
    let applicable = account["windows"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|window| {
            number(window.get("windowMins")) == Some(mins)
                && match provider {
                    "claude" => window["scope"].as_str().is_none_or(|scope| {
                        ["opus", "sonnet", "haiku"].iter().any(|family| {
                            scope.to_ascii_lowercase().contains(family) && model.contains(family)
                        })
                    }),
                    "codex" => window["id"] == if mins == 300.0 { "5h" } else { "weekly" },
                    "antigravity" => {
                        account["pools"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .any(|pool| {
                                pool["id"] == window["pool"]
                                    && pool["families"]
                                        .as_array()
                                        .into_iter()
                                        .flatten()
                                        .any(|family| family == agy_family)
                            })
                    }
                    _ => false,
                }
        });
    // Even a less restrictive window can reset while a remote terminal sits idle.
    let mut rollover = false;
    let mut reset: Option<i64> = None;
    let pct = applicable
        .filter_map(|window| {
            if let Some(at) = window["resetsAt"].as_i64() {
                reset = Some(reset.map_or(at, |prior| prior.min(at)));
                rollover |= at <= now;
            }
            let value = number(window.get("remainingPct")).filter(|v| (0.0..=100.0).contains(v));
            rollover |= window["resetAwaitingRefresh"] == true || value.is_none();
            value
        })
        .min_by(f64::total_cmp);
    (pct, rollover, reset)
}

fn agent_account(peer: &Value) -> Option<(&str, Option<String>)> {
    let harness = peer["harness"].as_str()?;
    let provider = match harness {
        "claude" | "codex" | "kiro" => harness,
        "gemini" => "antigravity",
        "opencode" => "openrouter",
        _ => return None,
    };
    let home = if harness == "kiro" {
        env::var("KIRO_HOME")
            .ok()
            .filter(|home| Path::new(home).is_absolute())
            .or_else(|| {
                Some(
                    paths::expand_home("~/.kiro", None)
                        .to_string_lossy()
                        .into_owned(),
                )
            })
    } else {
        peer["accountHome"]
            .as_str()
            .map(str::to_owned)
            .or_else(|| crate::identity::account_home(harness, None))
    };
    let home =
        home.map(|home| fs::canonicalize(&home).map_or(home, |p| p.to_string_lossy().into_owned()));
    Some((provider, home))
}

// A passive desktop read never schedules the turn hook's background refresh.
pub(crate) fn desktop_usage(session: &str, terminal: &str, model: &str) -> Option<Value> {
    let base = paths::cache_home(None, None).join("mailbox-v1");
    let peer = crate::mailbox_records::read_peer(&base, session)?;
    if terminal.is_empty() || peer["hcTerminalId"] != terminal || peer["session"] != session {
        return None;
    }
    peer_usage(&peer, model)
}

pub(crate) fn peer_usage(peer: &Value, model: &str) -> Option<Value> {
    // Never assign the Desktop process's default profile to an unidentified peer.
    if !matches!(peer["harness"].as_str(), Some("opencode" | "kiro"))
        && peer["accountHome"].as_str().is_none_or(str::is_empty)
    {
        return None;
    }
    let (provider, home) = agent_account(peer)?;
    let snapshot = paths::read_json_file(&monitor_cache_dir().join("snapshot.json"))?;
    let config = paths::read_json_file(&monitor_config_path());
    let now = now_ms();
    let (account, expired) =
        matched_account(&snapshot, config.as_ref(), provider, home.as_deref(), now).ok()?;
    Some(desktop_reading(account, provider, model, now, expired))
}

fn desktop_reading(account: &Value, provider: &str, model: &str, now: i64, expired: bool) -> Value {
    let mut result =
        serde_json::json!({"at":account["fetchedAt"],"stale":expired || account["ok"]==false});
    if matches!(provider, "kiro" | "openrouter") {
        if let Some(text) = credit_text(&account["credits"]) {
            result["credit"] = Value::String(text.replace('$', "USD "));
        }
    } else {
        for (key, mins) in [("5h", 300.0), ("7d", 10080.0)] {
            let (pct, rollover, reset) = remaining(account, provider, model, now, mins);
            if let Some(at) = reset {
                result[format!("{key}Reset")] = at.into();
            }
            if rollover {
                result["stale"] = Value::Bool(true);
            } else if let Some(value) = pct {
                result[key] = Value::from(value.clamp(0.0, 100.0).floor() as u32);
            }
        }
    }
    result
}

/// The current account's seven-day allowance, or its credit balance if billed in credits.
pub(crate) fn agent_badge(peer: &Value, model: &str) -> Option<String> {
    let (provider, home) = agent_account(peer)?;
    let cache = monitor_cache_dir();
    let config = paths::read_json_file(&monitor_config_path());
    let snapshot = paths::read_json_file(&cache.join("snapshot.json")).unwrap_or(Value::Null);
    let (badge, refresh) = footer_reading(
        &snapshot,
        config.as_ref(),
        provider,
        home.as_deref(),
        model,
        now_ms(),
    );
    if refresh {
        start_background_refresh(&cache);
    }
    badge.or_else(|| match provider {
        "kiro" => Some("cr —".to_string()),
        "openrouter" => Some("OR —".to_string()),
        _ => Some("7d —".to_string()),
    })
}

/// One line of current quota for a coordinator turn, or nothing when monitor has no data here.
#[must_use]
pub fn turn_quota_line() -> String {
    let cache = monitor_cache_dir();
    let Some(snapshot) = paths::read_json_file(&cache.join("snapshot.json")) else {
        return String::new();
    };
    let config = paths::read_json_file(&monitor_config_path());
    let (line, is_past_max_age) = turn_line(&snapshot, config.as_ref(), now_ms());
    if is_past_max_age {
        start_background_refresh(&cache);
    }
    line
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mailbox_lifecycle::tests::{EnvGuard, lock_test_env};

    fn fixture() -> Value {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../tests/crates/ork-fast/fixtures/quota-line.json");
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    #[test]
    fn antigravity_matching_uses_the_same_profile_as_mailbox_identity() {
        let mut snapshot = serde_json::json!({"accounts":{"one":{"provider":"antigravity","accountHome":"/profile/antigravity-cli",
            "appDataDir":"/profile/antigravity-cli","fetchedAt":100}}});
        assert!(matched_account(&snapshot, None, "antigravity", Some("/profile"), 120).is_ok());
        snapshot["accounts"]["two"] =
            serde_json::json!({"provider":"antigravity","accountHome":"/profile","fetchedAt":100});
        assert!(matches!(
            matched_account(&snapshot, None, "antigravity", Some("/profile"), 120),
            Err(MissingReading::Ambiguous)
        ));
        snapshot["accounts"]["one"]["geminiCliHome"] = serde_json::json!("/override");
        assert!(matched_account(&snapshot, None, "antigravity", Some("/override"), 120).is_ok());
    }

    #[test]
    fn footer_reads_only_the_active_accounts_applicable_week_and_marks_rollovers() {
        let snapshot = serde_json::json!({"accounts":{
            "work":{"provider":"claude","accountHome":"/work/.claude","ok":true,"fetchedAt":100,
                "windows":[
                    {"id":"5h","windowMins":300,"remainingPct":2},
                    {"id":"week","windowMins":10080,"remainingPct":60},
                    {"id":"week-sonnet","scope":"Sonnet","windowMins":10080,"remainingPct":28.7},
                    {"id":"week-opus","scope":"Opus","windowMins":10080,"remainingPct":7,"resetsAt":250}
                ]},
            "personal":{"provider":"claude","accountHome":"/personal/.claude","ok":true,"fetchedAt":100,
                "windows":[{"id":"week","windowMins":10080,"remainingPct":94}]},
            "kiro":{"provider":"kiro","accountHome":"/work/.kiro","ok":true,"fetchedAt":100,
                "credits":{"balance":8919.73,"hasCredits":true,"unlimited":false}},
            "openrouter":{"provider":"openrouter","ok":true,"fetchedAt":100,
                "credits":{"balance":56.701,"hasCredits":true,"unlimited":false,"unit":"USD"}}
        }});
        let work = &snapshot["accounts"]["work"];
        let bar = desktop_reading(work, "claude", "sonnet", 300, false);
        assert_eq!(
            bar,
            serde_json::json!({"at":100,"stale":false,"5h":2,"7d":28})
        );
        let live = desktop_reading(work, "claude", "opus", 200, false);
        assert_eq!(live["7dReset"], 250);
        assert_eq!(live["7d"], 7);
        let reset = desktop_reading(work, "claude", "opus", 300, false);
        assert!(reset["7d"].is_null());
        assert_eq!(reset["stale"], true);
        let credit = desktop_reading(
            &snapshot["accounts"]["openrouter"],
            "openrouter",
            "",
            300,
            true,
        );
        assert_eq!(credit["credit"], "USD 56.70");
        assert_eq!(credit["stale"], true);
        let read =
            |provider, home, model| footer_reading(&snapshot, None, provider, home, model, 300);
        assert_eq!(
            read("claude", Some("/work/.claude"), "claude-sonnet-5.5"),
            (Some("7d 28%".into()), false)
        );
        assert_eq!(
            read("claude", Some("/work/.claude"), "claude-opus-5.5"),
            (Some("7d ~7%".into()), true)
        );
        assert_eq!(
            read("claude", Some("/personal/.claude"), "claude-opus-5.5"),
            (Some("7d 94%".into()), false)
        );
        assert_eq!(
            read("claude", Some("/other/.claude"), "claude-sonnet-5.5").0,
            None
        );
        assert_eq!(
            read("kiro", Some("/work/.kiro"), "").0.as_deref(),
            Some("8,919.73 cr")
        );
        assert_eq!(read("openrouter", None, "").0.as_deref(), Some("OR $56.70"));
    }

    #[test]
    fn line_matches_the_js_renderer_on_the_shared_fixture() {
        let _lock = lock_test_env();
        let mut env = EnvGuard::new();
        env.set("TZ", "UTC");
        let fx = fixture();
        let now = fx["now"].as_i64().unwrap();
        let (line, is_past_max_age) = turn_line(&fx["snapshot"], Some(&fx["config"]), now);
        let expected = fx["line"].as_str().unwrap();
        assert_eq!(
            line,
            format!(
                "Quota now (read at turn start; never reuse a quota number from an earlier turn): {expected}"
            )
        );
        assert!(!is_past_max_age);
    }

    #[test]
    fn next_monday_in_less_than_168_hours_names_its_local_date() {
        let _lock = lock_test_env();
        let mut env = EnvGuard::new();
        env.set("TZ", "America/Toronto");
        // Monday Nov 30, 2026 at 4pm to Monday Dec 7 at 1:54am.
        assert_eq!(
            reset_clock(1_796_626_440_000, 1_796_072_400_000),
            "Dec 7 1:54am"
        );
    }

    #[test]
    fn old_readings_are_marked_and_very_old_ones_are_not_shown() {
        let _lock = lock_test_env();
        let mut env = EnvGuard::new();
        env.set("TZ", "UTC");
        let fx = fixture();
        let now = fx["now"].as_i64().unwrap();
        // Ten minutes later Claude and Codex are past the 180 s max age; Antigravity's floor is 600 s.
        let (line, is_past_max_age) =
            turn_line(&fx["snapshot"], Some(&fx["config"]), now + 10 * 60_000);
        assert!(is_past_max_age);
        assert!(line.starts_with("Quota (cached past monitor's max age"));
        assert!(line.ends_with("· data 15m"));
        // Two hours later nothing is usable.
        let (line, _) = turn_line(&fx["snapshot"], Some(&fx["config"]), now + 2 * 3_600_000);
        assert!(
            line.starts_with("Quota: monitor's readings are too old to use (Claude data 2h old")
        );
        assert!(line.contains("ork quota --refresh"));
        // Without a config: snapshot order and provider names.
        let (line, _) = turn_line(&fx["snapshot"], None, now);
        assert!(line.contains("Antigravity Gemini 5h 99%"));
        assert!(line.contains("Claude 5h 18%"));
    }

    #[test]
    fn expiring_quota_is_spent_only_when_every_other_window_resets_in_time() {
        let _lock = lock_test_env();
        let mut env = EnvGuard::new();
        env.set("TZ", "UTC");
        let now: i64 = 1_795_446_000_000; // 3:00pm UTC
        let hour = 3_600_000;
        let snapshot = |short: (f64, i64), week: (f64, i64)| {
            serde_json::json!({"accounts": {"claude": {
                "provider": "claude",
                "fetchedAt": now,
                "windows": [
                    {"id": "5h", "label": "5-hour", "windowMins": 300, "remainingPct": short.0, "resetsAt": now + short.1 * hour},
                    {"id": "week", "label": "weekly", "windowMins": 10_080, "remainingPct": week.0, "resetsAt": now + week.1 * hour},
                ],
                "pools": [{"id": "all", "label": "all models", "windowIds": ["5h", "week"]}],
            }}})
        };
        let note =
            ". Use it or lose it, spending expiring quota to zero (handoff only on exhaustion): ";
        // A low 5-hour window that refills before the weekly reset two hours away: keep spending.
        let (line, _) = turn_line(&snapshot((6.0, 1), (9.0, 2)), None, now);
        assert!(
            line.ends_with(&format!("data 0m{note}Claude weekly 9% (↻5:00pm)")),
            "{line}"
        );
        // The 5-hour window refills first, so the weekly limit is spent below monitor's 5% floor too.
        let (line, _) = turn_line(&snapshot((40.0, 1), (3.0, 2)), None, now);
        assert!(line.ends_with("Claude weekly 3% (↻5:00pm)"), "{line}");
        // A 5-hour window with more percent left can still stop the agent before the weekly reset.
        let (line, _) = turn_line(&snapshot((12.0, 4), (9.0, 2)), None, now);
        assert!(!line.contains(note), "{line}");
        // The 5-hour window runs out and refills only after the weekly reset: early handoff stays.
        let (line, _) = turn_line(&snapshot((3.0, 4), (20.0, 1)), None, now);
        assert!(!line.contains(note), "{line}");
        // A low weekly limit with three days left is not expiring.
        let (line, _) = turn_line(&snapshot((40.0, 3), (8.0, 72)), None, now);
        assert!(!line.contains(note), "{line}");
        // An exhausted window blocks the pool: it is not spent.
        let (line, _) = turn_line(&snapshot((0.0, 1), (9.0, 2)), None, now);
        assert!(!line.contains(note), "{line}");
    }

    #[test]
    fn nothing_without_monitor_data() {
        let _lock = lock_test_env();
        let mut env = EnvGuard::new();
        let dir = crate::mailbox_lifecycle::tests::TestDir::new("ork-fast-quota-line");
        env.set("MONITOR_CACHE_DIR", &dir.path);
        env.set("MONITOR_CONFIG", dir.path.join("config.json"));
        env.set("ORKEST_TEST_MODE", "1");
        assert_eq!(turn_quota_line(), "");
        std::fs::write(dir.path.join("snapshot.json"), "{}").unwrap();
        assert_eq!(turn_quota_line(), "");
        std::fs::write(dir.path.join("snapshot.json"), "not json").unwrap();
        assert_eq!(turn_quota_line(), "");
    }

    #[test]
    fn credit_and_age_text() {
        assert_eq!(
            credit_text(&serde_json::json!({"balance": 62_261.912_9})).as_deref(),
            Some("62,261.91 cr")
        );
        assert_eq!(
            credit_text(&serde_json::json!({"balance": 500})).as_deref(),
            Some("500 cr")
        );
        assert_eq!(
            credit_text(&serde_json::json!({"balance": 0.29})).as_deref(),
            Some("0.29 cr")
        );
        assert_eq!(
            credit_text(&serde_json::json!({"balance": 0.009})).as_deref(),
            Some("<0.01 cr")
        );
        assert_eq!(
            credit_text(&serde_json::json!({"unlimited": true})).as_deref(),
            Some("∞ cr")
        );
        assert_eq!(credit_text(&serde_json::json!({"balance": null})), None);
        assert_eq!(data_age(0), "0m");
        assert_eq!(data_age(61 * 60_000), "1h");
        assert_eq!(data_age(50 * 3_600_000), "2d");
        assert_eq!(duration_label(Some(300.0)), "5h");
        assert_eq!(duration_label(Some(10_080.0)), "wk");
        assert_eq!(duration_label(Some(1440.0)), "1d");
    }
}
