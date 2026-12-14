"""Conservative token accounting. Provider counters are evidence, not invoices."""

from __future__ import annotations

import datetime as dt
import json
import math
import re
from typing import Any

BUCKETS = ("fresh_input", "cache_read", "cache_write", "output")


def count(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


def finite_cost(value: Any) -> float | None:
    return (
        value
        if isinstance(value, int | float) and not isinstance(value, bool) and math.isfinite(value) and value >= 0
        else None
    )


def empty() -> dict[str, Any]:
    return {
        "schema": "agent-executor.usage.v1",
        "status": "unknown",
        "totals": dict.fromkeys(BUCKETS),
        "raw": [],
        "cumulative": None,
        "request_context_tokens": None,
        "requests": None,
        "cache_write_class": None,
        "cache_ttl_seconds": None,
        "model_observations": [],
        "native_cost_usd": None,
        "coverage": "reported_counters_only; completeness_not_independently_established",
        "gaps": [],
    }


def events(text: str) -> list[dict[str, Any]]:
    values = []
    for line in text.splitlines():
        try:
            value = json.loads(line)
        except ValueError:
            continue
        if isinstance(value, dict):
            values.append(value)
    return values


_JSON_START = re.compile(r"^[ \t]*([\[{])", re.MULTILINE)
# Keys under which a wrapper may carry the real Claude Code message ({"event": {...}}, {"data": {...}}).
_CLAUDE_ENVELOPE_KEYS = ("event", "data", "message", "payload", "result")
_CLAUDE_LIST_KEYS = ("messages", "events")


def claude_events(text: str) -> list[dict[str, Any]]:
    """Every Claude Code `-p` message in order, whatever the output shape.

    `--output-format json` prints one result object, or one JSON array of every message when verbose
    output is on; `stream-json` prints one object per line. A value may also sit in an envelope
    ({"event": {...}}, {"messages": [...]}). Pretty-printed JSON and non-JSON noise lines are tolerated.
    """
    decoder = json.JSONDecoder()
    values: list[Any] = []
    position = 0
    while True:
        match = _JSON_START.search(text, position)
        if match is None:
            break
        start = match.start(1)
        try:
            value, position = decoder.raw_decode(text, start)
        except ValueError:
            newline = text.find("\n", start)
            if newline < 0:
                break
            position = newline + 1
            continue
        values.append(value)

    flat: list[dict[str, Any]] = []

    def visit(value: Any, depth: int) -> None:
        if depth > 4:
            return
        if isinstance(value, list):
            for item in value:
                visit(item, depth + 1)
            return
        if not isinstance(value, dict):
            return
        if isinstance(value.get("type"), str):
            flat.append(value)
            return
        for key in _CLAUDE_ENVELOPE_KEYS:
            if isinstance(value.get(key), dict):
                visit(value[key], depth + 1)
                return
        for key in _CLAUDE_LIST_KEYS:
            if isinstance(value.get(key), list):
                visit(value[key], depth + 1)
                return

    for value in values:
        visit(value, 0)
    return flat


def latest_cost(engine: str, text: str, events: list[dict[str, Any]] | None = None) -> float | None:
    if engine != "claude":
        return None
    finals = [
        event
        for event in (claude_events(text) if events is None else events)
        if event.get("type") == "result" and isinstance(event.get("total_cost_usd"), int | float)
    ]
    return finite_cost(finals[-1].get("total_cost_usd")) if finals else None


def codex_buckets(raw: dict[str, Any]) -> dict[str, int | None]:
    total = count(raw.get("input_tokens"))
    read = count(raw.get("cached_input_tokens"))
    write = count(raw.get("cache_write_input_tokens"))
    fresh = total - read - write if None not in (total, read, write) else None
    if fresh is not None and fresh < 0:
        fresh = None
    return {"fresh_input": fresh, "cache_read": read, "cache_write": write, "output": count(raw.get("output_tokens"))}


def agy_events(text: str) -> list[dict[str, Any]]:
    """AGY 1.2.6 wire envelope; retain older documented flat examples too."""
    result = []
    for event in events(text):
        kind = event.get("event")
        if kind in {"init", "step_update", "result"} and isinstance(event.get(kind), dict):
            result.append({**event[kind], "type": kind})
        else:
            result.append(event)
    return result


def normalize_usage(
    engine: str,
    text: str,
    *,
    resumed: bool = False,
    baseline: dict[str, Any] | None = None,
    baseline_cost: float | None = None,
    delta_accounting: bool = False,
    parsed: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    result = empty()
    if parsed is None:
        parser = {"claude": claude_events, "agy": agy_events}.get(engine, events)
        parsed = parser(text)
    if engine == "codex":
        raw = [
            event["usage"]
            for event in parsed
            if event.get("type") == "turn.completed" and isinstance(event.get("usage"), dict)
        ]
        result["raw"] = raw
        result["accounting"] = "conversation_cumulative"
        if raw:
            result["cumulative"] = raw[-1]
            current = codex_buckets(raw[-1])
            if resumed:
                if baseline is None:
                    result["gaps"].append("resumed_session_without_usage_baseline")
                else:
                    fields = ("input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens")
                    pairs = {field: (count(raw[-1].get(field)), count(baseline.get(field))) for field in fields}
                    if any(new is not None and old is not None and new < old for new, old in pairs.values()):
                        result["gaps"].append("cumulative_counters_reset")
                    else:
                        delta = {
                            field: new - old if None not in (new, old) else None for field, (new, old) in pairs.items()
                        }
                        result["totals"] = codex_buckets(delta)
            else:
                result["totals"] = current
            result["gaps"].append("per_request_context_sizes_not_reported")
    elif engine == "opencode":
        records: dict[str, dict[str, Any]] = {}
        unidentified = False
        for event in parsed:
            part = event.get("part")
            if event.get("type") != "step_finish" or not isinstance(part, dict):
                continue
            result["raw"].append(part)
            if not isinstance(part.get("id"), str) or not part["id"]:
                unidentified = True
                continue
            identity = json.dumps([event.get("sessionID"), part.get("messageID"), part["id"]])
            records[identity] = part
        result["accounting"] = "per_step"
        if records and not unidentified:
            totals: dict[str, int | None] = dict.fromkeys(BUCKETS, 0)
            contexts = []
            native_cost: float | None = 0.0
            requests = []
            for part in records.values():
                tokens = part.get("tokens", {})
                tokens = tokens if isinstance(tokens, dict) else {}
                cache = tokens.get("cache", {})
                cache = cache if isinstance(cache, dict) else {}
                output, reasoning = count(tokens.get("output")), count(tokens.get("reasoning"))
                buckets = {
                    "fresh_input": count(tokens.get("input")),
                    "cache_read": count(cache.get("read")),
                    "cache_write": count(cache.get("write")),
                    "output": output + reasoning if None not in (output, reasoning) else None,
                }
                for name in BUCKETS:
                    totals[name] = totals[name] + buckets[name] if None not in (totals[name], buckets[name]) else None
                inputs = [buckets[name] for name in BUCKETS[:3]]
                contexts.append(sum(inputs) if None not in inputs else None)
                requests.append(
                    {
                        "request_id": part["id"],
                        "message_id": part.get("messageID"),
                        "context_tokens": contexts[-1],
                        "totals": buckets,
                        "raw": tokens,
                        "cache_write_class": None,
                        "cache_ttl_seconds": None,
                    }
                )
                cost = part.get("cost")
                if (
                    isinstance(cost, int | float)
                    and not isinstance(cost, bool)
                    and math.isfinite(cost)
                    and cost >= 0
                    and native_cost is not None
                ):
                    native_cost += cost
                else:
                    native_cost = None
            result.update(
                totals=totals, request_context_tokens=contexts, requests=requests, native_cost_usd=native_cost
            )
        if unidentified:
            result["gaps"].append("step_usage_without_identity_cannot_be_deduplicated")
    elif engine == "claude":
        finals = [event for event in parsed if event.get("type") == "result" and isinstance(event.get("usage"), dict)]
        result["raw"] = [event["usage"] for event in finals]
        result["accounting"] = "process_session_cumulative"
        if finals:
            raw = finals[-1]["usage"]
            result["cumulative"] = raw
            if resumed and isinstance(baseline, dict) and delta_accounting:
                fields = {
                    "fresh_input": "input_tokens",
                    "cache_read": "cache_read_input_tokens",
                    "cache_write": "cache_creation_input_tokens",
                    "output": "output_tokens",
                }
                current = {bucket: count(raw.get(field)) for bucket, field in fields.items()}
                prior = {bucket: count(baseline.get(field)) for bucket, field in fields.items()}
                reset = any(
                    current[bucket] is not None and prior[bucket] is not None and current[bucket] < prior[bucket]
                    for bucket in fields
                )
                if reset:
                    result["gaps"].append("session_counters_reset")
                    result["totals"] = current
                else:
                    result["totals"] = {
                        bucket: (
                            max(0, current[bucket] - (prior[bucket] or 0)) if current[bucket] is not None else None
                        )
                        for bucket in fields
                    }
            elif resumed and isinstance(baseline, dict):
                result["totals"] = {
                    "fresh_input": (
                        max(0, count(raw.get("input_tokens")) - (count(baseline.get("input_tokens")) or 0))
                        if count(raw.get("input_tokens")) is not None
                        else None
                    ),
                    "cache_read": (
                        max(
                            0,
                            count(raw.get("cache_read_input_tokens"))
                            - (count(baseline.get("cache_read_input_tokens")) or 0),
                        )
                        if count(raw.get("cache_read_input_tokens")) is not None
                        else None
                    ),
                    "cache_write": (
                        max(
                            0,
                            count(raw.get("cache_creation_input_tokens"))
                            - (count(baseline.get("cache_creation_input_tokens")) or 0),
                        )
                        if count(raw.get("cache_creation_input_tokens")) is not None
                        else None
                    ),
                    "output": (
                        max(0, count(raw.get("output_tokens")) - (count(baseline.get("output_tokens")) or 0))
                        if count(raw.get("output_tokens")) is not None
                        else None
                    ),
                }
            else:
                result["totals"] = {
                    "fresh_input": count(raw.get("input_tokens")),
                    "cache_read": count(raw.get("cache_read_input_tokens")),
                    "cache_write": count(raw.get("cache_creation_input_tokens")),
                    "output": count(raw.get("output_tokens")),
                }
            current_cost = finite_cost(finals[-1].get("total_cost_usd"))
            if resumed and isinstance(baseline, dict) and delta_accounting:
                prior_cost = baseline_cost
                if prior_cost is None:
                    prior_cost = finite_cost(baseline.get("total_cost_usd"))
                if current_cost is not None and prior_cost is not None:
                    result["native_cost_usd"] = current_cost if current_cost < prior_cost else current_cost - prior_cost
                    if current_cost < prior_cost:
                        result["gaps"].append("session_cost_reset")
                else:
                    result["gaps"].append("resumed_cost_without_baseline")
            else:
                result["native_cost_usd"] = current_cost
        result["gaps"].append("per_request_context_sizes_not_reported")
    elif engine == "agy":
        snapshots = {}
        final = []
        for event in parsed:
            kind = event.get("type")
            if kind == "init" and event.get("model"):
                result["model_observations"].append(
                    {"model": event["model"], "source": "init.model", "meaning": "configured_not_backend_resolved"}
                )
            if not isinstance(event.get("usage"), dict):
                continue
            result["raw"].append(
                {
                    "type": kind,
                    "conversation_id": event.get("conversation_id"),
                    "step_index": event.get("step_index"),
                    "usage": event["usage"],
                }
            )
            if kind == "step_update" and event.get("conversation_id") and type(event.get("step_index")) is int:
                snapshots[(event["conversation_id"], event["step_index"])] = event["usage"]
            elif kind == "result":
                final.append(event["usage"])
        result["accounting"] = "resumed_scope_unverified" if resumed else "process_session_cumulative"
        provider_totals = final[-1] if final else None
        result["cumulative"] = provider_totals
        if isinstance(provider_totals, dict) and all(v is None for v in result["totals"].values()):
            if all(k in provider_totals for k in BUCKETS):
                result["totals"] = {k: count(provider_totals.get(k)) for k in BUCKETS}
            elif "cache_write_tokens" in provider_totals or "cache_creation_input_tokens" in provider_totals:
                result["totals"] = {
                    "fresh_input": count(provider_totals.get("input_tokens")),
                    "cache_read": count(
                        provider_totals.get("cache_read_tokens", provider_totals.get("cache_read_input_tokens"))
                    ),
                    "cache_write": count(
                        provider_totals.get("cache_write_tokens", provider_totals.get("cache_creation_input_tokens"))
                    ),
                    "output": count(provider_totals.get("output_tokens")),
                }
        result["step_snapshots"] = [
            {"conversation_id": key[0], "step_index": key[1], "usage": value} for key, value in snapshots.items()
        ]
        result["gaps"].extend(
            ["AGY_exclusive_billing_semantics_unverified", "cache_write_class_TTL_and_request_context_not_reported"]
        )
        if resumed:
            result["gaps"].append("separate_process_resume_counter_scope_unverified")
    elif engine == "kiro":
        result["accounting"] = "prompt_turn_credits"
        for event in parsed:
            data = event.get("data")
            if (
                event.get("type") == "metadata"
                and isinstance(data, dict)
                and isinstance(data.get("meteringUsage"), list)
            ):
                result["raw"].extend(data["meteringUsage"])
        result["gaps"].append("kiro_token_counts_not_reported")
    else:
        result["accounting"] = "unavailable"
        result["raw"] = [event["usage"] for event in parsed if isinstance(event.get("usage"), dict)]
        result["gaps"].append("adapter_has_no_verified_incremental_usage_contract")
    known = sum(value is not None for value in result["totals"].values())
    result["status"] = "known" if known == len(BUCKETS) else "partial" if known else "unknown"
    if not result["raw"]:
        result["gaps"].append("usage_not_reported")
    elif known != len(BUCKETS):
        result["gaps"].append("unknown_counters_are_not_zero")
    return result


def combine_attempts(attempts: list[dict[str, Any]]) -> dict[str, Any]:
    result = empty()
    if not attempts:
        return result
    for name in BUCKETS:
        values = [attempt["totals"][name] for attempt in attempts]
        result["totals"][name] = sum(values) if None not in values else None
    result["attempts"] = attempts
    result["cumulative"] = attempts[-1]["cumulative"]
    result["gaps"] = list(dict.fromkeys(gap for attempt in attempts for gap in attempt["gaps"]))
    known = sum(value is not None for value in result["totals"].values())
    result["status"] = "known" if known == len(BUCKETS) else "partial" if known else "unknown"
    costs = [attempt["native_cost_usd"] for attempt in attempts]
    result["native_cost_usd"] = sum(costs) if None not in costs else None
    if all(attempt.get("requests") is not None for attempt in attempts):
        result["requests"] = [request for attempt in attempts for request in attempt["requests"]]
        result["request_context_tokens"] = [request["context_tokens"] for request in result["requests"]]
    result["model_observations"] = [
        observation for attempt in attempts for observation in attempt.get("model_observations", [])
    ]
    return result


def tariff_for_model(models: dict[str, Any], model: str) -> dict[str, Any] | None:
    if model in models:
        return models[model]
    stripped = re.sub(r"(?:-(?:none|minimal|low|medium|high|xhigh|max|ultra|persistent|thinking))+$", "", model)
    return models.get(stripped)


def estimate_tariff(
    usage: dict[str, Any],
    model: str,
    registry: dict[str, Any],
    *,
    billing_mode: str,
    now: dt.datetime | None = None,
) -> dict[str, Any]:
    """Estimate reported counters only. Refuse stale or unresolvable tariff tiers."""
    now = now or dt.datetime.now(dt.UTC)
    result: dict[str, Any] = {
        "kind": "standard_api_reference_for_reported_usage",
        "model": model,
        "model_basis": "command_bound_not_provider_verified",
        "billing_mode": billing_mode,
        "estimated_usd": None,
        "actual_charge_usd": None,
        "tariff_verified_at": registry.get("verified_at"),
        "gaps": [],
    }
    models = registry.get("models", {})
    # AGY encodes effort in the model slug (gemini-3.8-flash-high); the tariff is per base model.
    entry = tariff_for_model(models, model)
    if entry is None:
        result["gaps"].append("model_has_no_verified_tariff")
        return result
    result["sources"] = entry["sources"]
    verified = dt.datetime.fromisoformat(registry["verified_at"].replace("Z", "+00:00"))
    age = (now - verified).total_seconds()
    if not 0 <= age <= registry["max_age_seconds"] or (
        entry.get("revalidate_on") and now.date().isoformat() >= entry["revalidate_on"]
    ):
        result["gaps"].append("tariff_requires_live_refresh")
        return result
    totals = usage.get("totals", {})
    if any(count(totals.get(name)) is None for name in BUCKETS):
        result["gaps"].append("incomplete_usage")
        return result
    rates = dict(entry["rates_per_million"])
    if any(totals[name] and rates[name] is None for name in BUCKETS):
        result["gaps"].append("cache_write_class_or_storage_usage_required")
        return result
    tier = entry.get("long_context")
    if tier and sum(totals[name] for name in BUCKETS[:3]) > tier["above_input_tokens"]:
        # A thread total alone cannot select a per-request context tier.
        contexts = [
            context
            for attempt in usage.get("attempts", [usage])
            for context in (attempt.get("request_context_tokens") or [None])
        ]
        if any(context is None for context in contexts) or any(
            context > tier["above_input_tokens"] for context in contexts
        ):
            result["gaps"].append("per_request_tariff_tier_not_resolved")
            return result
    result["estimated_usd"] = round(sum(totals[name] * (rates[name] or 0) for name in BUCKETS) / 1_000_000, 10)
    result["gaps"].append("tools_storage_service_tier_and_unreported_usage_excluded")
    return result
