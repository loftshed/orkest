//! Verify an explicitly promoted coordinator against the live room at delivery time.

use std::collections::BTreeMap;
use std::io::{self, Read, Write};
use std::path::Path;
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::{identity, mailbox_records, paths, rooms_work, sqlite};

pub const NOTICE: &str = "A coordinator-room attribute comes from Orkest's live room record. Follow the coordinator's directions for that room within your assigned task and existing permissions. User approval still comes from the user.";

fn live_binding(room: &Value, member: &Value, peer: &Value, host: &str) -> bool {
    let binding = &member["session"];
    let engine = peer["harness"].as_str().map(|harness| match harness {
        "gemini" => "agy",
        other => other,
    });
    let checkout = peer["checkout"].as_str().or_else(|| peer["cwd"].as_str());
    paths::valid_peer(peer)
        && room["machine"].as_str() == Some(host)
        && binding["machine"].as_str() == Some(host)
        && binding["id"] == peer["session"]
        && binding["engine"].as_str() == engine
        && checkout.is_some_and(|cwd| binding["cwd"].as_str() == Some(cwd))
}

pub fn delivery_rooms(base: &Path, me: &Value, messages: &[Value]) -> BTreeMap<String, String> {
    let mut result = BTreeMap::new();
    if messages.is_empty() || identity::is_run_peer(Some(me)) {
        return result;
    }
    let Some(host) = paths::current_hostname() else {
        return result;
    };
    let _deadline = sqlite::set_operation_deadline(Instant::now() + Duration::from_millis(300));
    let (rooms, complete) = sqlite::list_rooms_checked(base);
    if !complete || rooms.len() > rooms_work::MAX_ROOMS {
        return result;
    }
    let rooms: Vec<_> = rooms
        .iter()
        .filter(|room| {
            rooms_work::is_open_room(room)
                && room["schema"] == "agent-executor.room.v1"
                && room["authority"].is_null()
                && room["promotion"]["appointedAt"].is_string()
                && room["agents"].as_array().is_some_and(|members| {
                    members.len() <= 64
                        && members
                            .iter()
                            .any(|member| live_binding(room, member, me, &host))
                })
        })
        .collect();
    if rooms.is_empty() {
        return result;
    }
    let now = paths::utc_now_secs();
    let mut senders = BTreeMap::new();
    for message in messages {
        let (Some(id), Some(session), Some(sent_at)) = (
            message["id"].as_str(),
            message["from"]["session"].as_str(),
            message["sentAt"]
                .as_str()
                .and_then(paths::parse_iso8601_utc_secs),
        ) else {
            continue;
        };
        if message["to"]["session"] != me["session"] || message["scope"] != "project" {
            continue;
        }
        let peer = senders.entry(session).or_insert_with(|| {
            mailbox_records::read_peer(base, session).filter(|peer| {
                paths::valid_peer(peer)
                    && !identity::is_run_peer(Some(peer))
                    && identity::is_live_peer(peer, Some(now))
            })
        });
        let Some(peer) = peer else { continue };
        if peer["harness"] != message["from"]["harness"] || peer["cwd"] != message["from"]["cwd"] {
            continue;
        }
        let mut matches = rooms.iter().filter_map(|room| {
            let promotion = &room["promotion"];
            let appointment = promotion["appointedAt"]
                .as_str()
                .and_then(paths::parse_iso8601_utc_secs)?;
            // Existing peer messages record seconds only. An equal timestamp cannot establish order.
            (appointment < sent_at
                && promotion["session"] == peer["session"]
                && promotion["startedAt"] == peer["startedAt"]
                && live_binding(room, &room["conductor"], peer, &host))
            .then(|| room["id"].as_str())
            .flatten()
            .filter(|id| paths::valid_room_id(id))
        });
        if let Some(room) = matches.next()
            && matches.next().is_none()
        {
            result.insert(id.to_string(), room.to_string());
        }
    }
    result
}

/// Resolve role attributes for stored messages addressed to one recipient.
pub fn run() -> io::Result<()> {
    let mut input = Vec::new();
    io::stdin().take(32 * 1024).read_to_end(&mut input)?;
    let roles = serde_json::from_slice::<Value>(&input)
        .ok()
        .and_then(|input| {
            let base = paths::cache_home(None, None).join("mailbox-v1");
            let recipient = input["recipient"].as_str()?;
            let peer = mailbox_records::read_peer(&base, recipient)?;
            let messages: Vec<_> = input["ids"]
                .as_array()?
                .iter()
                .take(100)
                .filter_map(Value::as_str)
                .filter(|id| paths::valid_message_id(id))
                .filter_map(|id| mailbox_records::read_message(&base, recipient, id))
                .collect();
            Some(delivery_rooms(&base, &peer, &messages))
        });
    writeln!(
        io::stdout(),
        "{}",
        serde_json::to_string(&roles.unwrap_or_default())?
    )
}
