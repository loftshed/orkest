//! Antigravity 1.5 reports the preset, even after the planner inside it changes.
//! Its settings are shared by interactive CLIs. Associate a settings revision
//! with a session only at startup or when that CLI logged the picker commit.
use crate::{identity, mailbox_records, paths, statusline};
use serde_json::{Value, json};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn model_text(value: &Value) -> Option<&str> {
    value
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 200 && !s.chars().any(char::is_control))
}

pub(crate) fn short_role(model: &str) -> &str {
    model
        .strip_prefix("Gemini ")
        .and_then(|s| s.split_once(' '))
        .filter(|(version, _)| version.bytes().all(|b| b.is_ascii_digit() || b == b'.'))
        .map_or(model, |(_, name)| name)
}

fn role_model(preset: &str, roles: &Value) -> Option<Value> {
    let planner = model_text(&roles["planner"])?;
    let executor = model_text(&roles["executor"])?;
    let (model, effort) = statusline::normalize_model_and_effort(planner, "");
    let short = short_role(&model);
    Some(json!({
        "preset": preset,
        "model": format!("Orchestrator ({short})"),
        "effort": (effort != "—").then_some(effort),
        "planner": planner,
        "executor": executor,
    }))
}

// Antigravity logs local month, day and time with microsecond precision.
// Allow a few milliseconds between the picker event and settings write,
// including across a second boundary.
fn log_has_commit(log: &mut File, modified: SystemTime, preset: &str) -> Option<bool> {
    let stamp = modified.duration_since(UNIX_EPOCH).ok()?;
    let micros = i64::from(stamp.subsec_micros());
    let mut prefixes = Vec::new();
    for delta in -1i64..=1 {
        let seconds = (i64::try_from(stamp.as_secs()).ok()? + delta) as libc::time_t;
        let mut tm = std::mem::MaybeUninit::<libc::tm>::uninit();
        let tm = unsafe { libc::localtime_r(&seconds, tm.as_mut_ptr()).as_ref()? };
        prefixes.push((
            format!(
                "I{:02}{:02} {:02}:{:02}:{:02}.",
                tm.tm_mon + 1,
                tm.tm_mday,
                tm.tm_hour,
                tm.tm_min,
                tm.tm_sec
            ),
            micros - delta * 1_000_000,
        ));
    }
    let message = format!("Resolving model {preset}");
    let end = log.metadata().ok()?.len();
    let recent = modified
        .elapsed()
        .is_ok_and(|age| age < Duration::from_secs(30));
    // A live switch is near the tail. Look further back once when upgrading a
    // running session. Never scan an entire unbounded CLI log on a redraw.
    let start = end.saturating_sub(if recent { 64 * 1024 } else { 4 * 1024 * 1024 });
    log.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::new();
    log.take(end - start).read_to_end(&mut bytes).ok()?;
    Some(String::from_utf8_lossy(&bytes).lines().rev().any(|line| {
        let Some((header, text)) = line.split_once("] ") else {
            return false;
        };
        if text != message
            || !header
                .split_whitespace()
                .next_back()
                .is_some_and(|s| s.starts_with("model_resolver.go:"))
        {
            return false;
        }
        prefixes.iter().any(|(prefix, target)| {
            header
                .strip_prefix(prefix)
                .and_then(|tail| tail.get(..6))
                .and_then(|s| s.parse::<i64>().ok())
                .is_some_and(|v| v.abs_diff(*target) <= 5_000)
        })
    }))
}

fn profile_selection(peer: &Value, preset: &str, previous: &Value) -> Option<Value> {
    let account = Path::new(peer["accountHome"].as_str()?);
    if !account.is_absolute() {
        return None;
    }
    let profile = account.join("antigravity-cli");
    let mut settings = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(profile.join("settings.json"))
        .ok()?;
    let meta = settings.metadata().ok()?;
    if !meta.is_file() || meta.len() > 2 * 1024 * 1024 {
        return None;
    }
    let modified = meta.modified().ok()?;
    let version = format!("{}:{}:{}", meta.ino(), meta.mtime(), meta.mtime_nsec());
    let fallback = || {
        if previous["preset"].as_str() == Some(preset) {
            previous.clone()
        } else {
            json!({"model":"Orchestrator", "preset":preset})
        }
    };
    if previous["revision"].as_str() == Some(&version)
        && previous["preset"].as_str() == Some(preset)
    {
        return Some(previous.clone());
    }

    // This CLI redirects stderr to its own regular log even in a plain TTY.
    // Peer PID comes from registration; check it still owns this conversation.
    let pid = peer["pid"].as_i64()?;
    let session = peer["session"].as_str()?;
    let proc = Path::new("/proc").join(pid.to_string());
    let presence = fs::canonicalize(
        profile
            .join("presence")
            .join(format!("{}.lock", paths::session_key(session).ok()?)),
    )
    .ok()?;
    if !fs::read_dir(proc.join("fd"))
        .ok()?
        .flatten()
        .any(|entry| fs::read_link(entry.path()).ok().as_ref() == Some(&presence))
    {
        return None;
    }
    let log_path = fs::read_link(proc.join("fd/2")).ok()?;
    if !log_path.is_absolute() || log_path.extension()?.to_str()? != "log" {
        return None;
    }
    let mut log = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(log_path)
        .ok()?;
    let log_meta = log.metadata().ok()?;
    if !log_meta.is_file() {
        return None;
    }
    let mut buf = Vec::new();
    (&mut settings)
        .take(2 * 1024 * 1024 + 1)
        .read_to_end(&mut buf)
        .ok()?;
    let config: Value = serde_json::from_slice(&buf).ok()?;
    // A concurrent rewrite must not attach new roles to an older timestamp.
    let after = settings.metadata().ok()?;
    if after.modified().ok()? != modified || after.len() != meta.len() {
        return None;
    }
    let argv = fs::read(proc.join("cmdline")).ok()?;
    let has_override = argv
        .split(|b| *b == 0)
        .any(|a| a == b"--settings" || a.starts_with(b"--settings="));
    let at_launch = !has_override && log_meta.created().is_ok_and(|birth| modified < birth);
    let confirmed = config["model"].as_str() == Some(preset)
        && (at_launch || log_has_commit(&mut log, modified, preset) == Some(true));
    let mut result = if confirmed {
        role_model(preset, &config["orchestrator"]).unwrap_or_else(fallback)
    } else {
        fallback()
    };
    // A redraw can beat the CLI's log flush. Retry fresh unconfirmed writes.
    if confirmed
        || modified
            .elapsed()
            .is_ok_and(|age| age > Duration::from_secs(10))
    {
        result["revision"] = json!(version);
    }
    Some(result)
}

pub fn observe(base: &Path, session: &str, payload: &mut Value) {
    if payload["product"].as_str() != Some("antigravity") {
        return;
    }
    let Some(peer) = mailbox_records::read_peer(base, session) else {
        return;
    };
    if !paths::valid_peer(&peer)
        || peer["harness"] != "gemini"
        || peer["session"] != session
        || paths::is_truthy_json(&peer["isSubagent"])
        || paths::is_truthy_json(&peer["delegatedRun"])
        || identity::is_run_peer(Some(&peer))
    {
        return;
    }
    let model = &payload["model"];
    let Some(id) = model_text(&model["id"])
        .or_else(|| model_text(&model["display_name"]))
        .or_else(|| model_text(model))
    else {
        return;
    };
    let previous = &peer["agySelection"];
    let preset = model_text(&model["display_name"]).unwrap_or(id);
    let mut selection = if preset.starts_with("Orchestrator (") || id.contains("-orchestrator") {
        role_model(preset, &payload["orchestrator"])
            .or_else(|| profile_selection(&peer, preset, previous))
            .or_else(|| (previous["preset"] == preset).then(|| previous.clone()))
            .unwrap_or_else(|| json!({"preset":preset,"model":"Orchestrator"}))
    } else {
        let (name, effort) =
            statusline::normalize_model_and_effort(id, model_text(&model["effort"]).unwrap_or(""));
        json!({"model":name, "effort":(effort != "—").then_some(effort)})
    };
    selection["pid"] = peer["pid"].clone();
    if &selection != previous
        || peer["sessionModel"] != selection["model"]
        || peer["effort"] != selection["effort"]
    {
        let registered = identity::register_peer(
            base,
            identity::RegisterArgs {
                session,
                harness: "gemini",
                model_source: "native-status",
                agy_selection: Some((previous, &selection)),
                ..Default::default()
            },
        );
        if registered.is_none() {
            return;
        }
    }
    payload["model"] = json!({"id":selection["model"], "effort":selection["effort"]});
}
