#!/usr/bin/env python3
"""Record bounded conductor decisions and dispatch through the audited executor.

The host agent supplies decisions and reviews. This CLI does not invent a model
ranking, run a model to poll another model, or retry an uncertain dispatch.
"""

from __future__ import annotations

import argparse
import contextlib
import datetime as dt
import fcntl
import functools
import hashlib
import importlib.util
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Any


@functools.cache
def module(name: str) -> Any:
    spec = importlib.util.spec_from_file_location("executor_" + name, Path(__file__).with_name(name + ".py"))
    assert spec is not None and spec.loader is not None
    value = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = value
    spec.loader.exec_module(value)
    return value


RUNNER = module("run_agent")
WORKSPACE_AUDIT = module("workspace_audit")
SUPPORT = module("execution_support")
EVIDENCE = module("evidence")
POLICY = module("conductor_policy")
NATIVE = module("native_bridge")
QUOTA = module("quota")
MAILBOX = module("peer_mailbox")
AUTHORITY = module("authority")
AUTO_CORRECT = module("auto_correct")
CONTEXT_HANDOFF = module("context_handoff")
SCHEMA = "agent-executor.task.v1"
READ_ONLY_KINDS = {"consultation", "challenge", "investigation"}
WORK_KINDS = {"implementation", "correction", "continue"}
ABANDON_GRACE_SECONDS = 10.0


EXTEND_HINT = "extend the task with `ork hall extend-task --task-dir DIR --add DURATION --reason TEXT`"


class CoordinationError(ValueError):
    pass


# The caller's authority over the team task being changed, set by main() for one action.
FENCE: Any = None


@contextlib.contextmanager
def committing():
    """The action's first durable write or side effect re-checks the caller's authority under the team lock."""
    fence = FENCE
    if fence is None or fence.committed:
        yield
        return
    with fence.held():
        yield
    fence.committed = True


def read(path: Path) -> dict[str, Any]:
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise CoordinationError(f"expected JSON object: {path}")
    return value


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def timestamp(value: str) -> dt.datetime:
    result = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    if result.tzinfo is None:
        raise CoordinationError("timestamps must include a timezone")
    return result


def native(host: str, engine: str, model_id: str) -> bool:
    if host == engine and host in {"codex", "agy", "claude", "opencode"}:
        return True
    if engine in {"codex", "agy", "claude"}:
        return False
    families = RUNNER.load_model_families()
    selector = RUNNER.families_module().parse_selector(model_id, families)
    if selector:
        return host == families[selector[0]]["engine"]
    return host == RUNNER.native_engine_for(model_id)


def exact_model(engine: str, model_id: str, *, effort: str | None = None) -> str:
    """A family selector (`gpt:sol`) becomes the live ID it resolves to now, so the run records what ran."""
    if engine == "claude":
        model_id = RUNNER.normalize_claude_model_id(model_id)
    families = RUNNER.load_model_families()
    if engine == "claude":
        bare = RUNNER.parse_bare_tier_selector("claude", model_id, families)
        if bare:
            return str(families[bare[0]]["tiers"][bare[1]])
    is_selector = bool(RUNNER.families_module().parse_selector(model_id, families))
    is_agy_alias_or_stem = engine == "agy" and (
        bool(RUNNER.parse_bare_tier_selector("agy", model_id, families))
        or (effort is not None and RUNNER._MODEL_ROUTING_MOD._agy_explicit_effort_in_request(model_id) is None)
    )
    if not is_selector and not is_agy_alias_or_stem:
        if engine == "agy":
            catalog = RUNNER.discover_engine_catalog(engine)
            available = [item["id"] for item in catalog.get("models", []) if not item.get("hidden", False)]
            if model_id not in available:
                stem_resolved = RUNNER._MODEL_ROUTING_MOD._resolve_agy_base_stem(model_id, effort, available)
                if stem_resolved:
                    return stem_resolved
        return model_id
    return RUNNER.select_live_model(
        engine,
        model_id,
        RUNNER.discover_engine_catalog(engine),
        **({"requested_effort": effort} if engine == "agy" and effort else {}),
    )[0]


def inherited_user_scope(
    previous_result: dict[str, Any] | None, work: dict[str, Any] | None, state: dict[str, Any]
) -> list[str] | None:
    candidates = []
    if isinstance(previous_result, dict):
        candidates.append(previous_result.get("user_scope"))
    for spec in ((work or {}).get("task_spec"), state.get("task_spec")):
        if isinstance(spec, dict):
            candidates.append(spec.get("user_scope"))
    try:
        return module("repo_paths").recorded_ceiling(*candidates)
    except ValueError as exc:
        raise CoordinationError(f"invalid user_scope: {exc}") from exc


def enforce_inherited_user_scope(
    spec: dict[str, Any],
    previous_result: dict[str, Any] | None,
    work: dict[str, Any] | None,
    state: dict[str, Any],
    *,
    action: str,
) -> dict[str, Any]:
    """Keep a recorded user scope ceiling through correction and continuation; never expand it."""
    prior = inherited_user_scope(previous_result, work, state)
    if not prior:
        return spec
    renderer = RUNNER.brief_renderer_module()
    raw = spec.get("user_scope")
    current = (
        renderer.normalize_repo_paths(list(raw), "user_scope", allow_root=True)
        if isinstance(raw, list) and raw
        else None
    )
    if current is not None:
        if not renderer.scope_in_ceiling(current, prior):
            raise CoordinationError(
                f"{action} cannot expand user_scope beyond the recorded ceiling: {', '.join(prior)}"
            )
        return spec
    bounded = renderer.validate_spec({**spec, "user_scope": list(prior)})
    bounded["_declared_allow_paths"] = spec.get("_declared_allow_paths", spec.get("allow_paths", []))
    return bounded


def resolve_profiles(registry: dict[str, Any]) -> dict[str, Any]:
    """Fill each profile's model_ids with what its selectors resolve to now; an unresolvable one adds none."""
    families = RUNNER.load_model_families()
    for profile in registry["profiles"]:
        ids = list(profile.get("model_ids", []))
        for selector in profile.get("selectors", []):
            parsed = RUNNER.families_module().parse_selector(selector, families)
            if not parsed:
                raise CoordinationError(f"profile {profile['id']!r} names unknown selector {selector!r}")
            try:
                ids.append(exact_model(families[parsed[0]]["engine"], selector))
            except RUNNER.RunnerError:
                continue
        profile["model_ids"] = list(dict.fromkeys(ids))
    return registry


def choose_route(packet: dict[str, Any]) -> dict[str, str]:
    for field in ("host", "engine", "model"):
        if not isinstance(packet.get(field), str) or not packet[field]:
            raise CoordinationError(f"route requires {field}")
    if packet.get("consultation") is True:
        if not packet.get("decision_needed") or not packet.get("question"):
            raise CoordinationError("consultation requires a question and decision needed")
        owner = "current"
        action = "consult"
    elif not all(
        packet.get(field) is True for field in ("context_portable", "independent_acceptance", "handoff_worthwhile")
    ):
        return {"action": "continue", "owner": "current", "transport": "current_session"}
    else:
        owner, action = "fresh_worker", "delegate"
    return {
        "action": action,
        "owner": owner,
        "transport": "native" if native(packet["host"], packet["engine"], packet["model"]) else "executor",
    }


def check_evidence(path: Path, *, now: dt.datetime | None = None) -> dict[str, Any]:
    """Check artifacts, freshness, and version metadata; never semantic truth."""
    evidence = read(path)
    now = now or dt.datetime.now(dt.UTC)
    if not isinstance(evidence.get("conclusion"), str) or not evidence["conclusion"].strip():
        raise CoordinationError("evidence requires a conclusion")
    versions = evidence.get("versions")
    sources = evidence.get("sources")
    if not isinstance(versions, dict) or not isinstance(sources, list) or not sources:
        raise CoordinationError("evidence requires observed versions and at least one source")
    for source in sources:
        if not isinstance(source, dict):
            raise CoordinationError("source must be an object")
        for field in ("location", "component", "version", "retrieved_at", "artifact", "sha256"):
            if not isinstance(source.get(field), str) or not source[field]:
                raise CoordinationError(f"source requires {field}")
        if versions.get(source["component"]) != source["version"]:
            raise CoordinationError("source version differs from the observed version")
        age = (now - timestamp(source["retrieved_at"])).total_seconds()
        if not 0 <= age <= 24 * 60 * 60:
            raise CoordinationError("source is stale or dated in the future; retrieve it again")
        artifact = Path(source["artifact"]).expanduser()
        if not artifact.is_absolute() or not artifact.is_file() or digest(artifact) != source["sha256"]:
            raise CoordinationError("evidence artifact is missing or its content changed")
    return {
        "path": str(path.resolve()),
        "sha256": digest(path),
        "conclusion": evidence["conclusion"],
        "metadata_checked_at": now.isoformat(),
        "semantic_review": "conductor_responsibility",
    }


_TASK_LOCK_GUARD = threading.Lock()
_TASK_LOCK_HELD: dict[Path, tuple[int, int]] = {}


@contextlib.contextmanager
def task_json_lock(directory: Path) -> Iterator[None]:
    """Advisory per-task flock on `<directory>/task.json.lock`, shared with room-integrate.mjs."""
    directory_path = Path(directory)
    directory_path.mkdir(parents=True, exist_ok=True)
    lock_path = (directory_path / "task.json.lock").resolve()
    with _TASK_LOCK_GUARD:
        entry = _TASK_LOCK_HELD.get(lock_path)
        if entry is not None:
            fd, depth = entry
            _TASK_LOCK_HELD[lock_path] = (fd, depth + 1)
            reentered = True
        else:
            reentered = False
    if not reentered:
        fd = os.open(lock_path, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
        except BaseException:
            with contextlib.suppress(OSError):
                os.close(fd)
            raise
        with _TASK_LOCK_GUARD:
            _TASK_LOCK_HELD[lock_path] = (fd, 1)
    try:
        yield
    finally:
        to_close: int | None = None
        with _TASK_LOCK_GUARD:
            fd, depth = _TASK_LOCK_HELD[lock_path]
            if depth <= 1:
                del _TASK_LOCK_HELD[lock_path]
                to_close = fd
            else:
                _TASK_LOCK_HELD[lock_path] = (fd, depth - 1)
        if to_close is not None:
            with contextlib.suppress(OSError):
                os.close(to_close)


def save(directory: Path, state: dict[str, Any]) -> None:
    state["updated_at"] = RUNNER.utc_now()
    with task_json_lock(directory), committing():
        RUNNER.write_json_atomic(directory / "task.json", state)
    index_work(directory, state)
    request_continuations(directory, state)


def request_continuations(directory: Path, state: dict[str, Any]) -> None:
    """A run that became terminal asks its owning coordinator for a turn; deduplicated by its inputs."""
    runs = state.get("runs") or []
    pending = [run for run in runs if run.get("status") == "finished" and "continuation_key" not in run]
    if not pending:
        return
    try:
        continuations = module("continuation_requests")
        for run in pending:
            created = continuations.request_for_terminal(MAILBOX.root(), directory, state, run)
            run["continuation_key"] = created["key"] if created else None
    except Exception:  # noqa: BLE001 -- a continuation hint never fails the saved task transition
        return
    with task_json_lock(directory), committing():
        RUNNER.write_json_atomic(directory / "task.json", state)


def index_work(directory: Path, state: dict[str, Any]) -> None:
    """Discovery failure must not make a durably saved dispatch look safe to retry."""
    try:
        module("mailbox_work_sources").register_coordinator(MAILBOX.root(), directory, state)
    except (ValueError, OSError) as error:
        print(f"coordinator: task is saved; board discovery registration failed: {error}", file=sys.stderr)


def load(directory: Path) -> dict[str, Any]:
    with task_json_lock(directory):
        state = read(directory / "task.json")
    if state.get("schema") != SCHEMA:
        raise CoordinationError("unsupported task schema")
    # Old arbitrary task directories become discoverable when next opened, without copying state.
    index_work(directory, state)
    return state


def observe_settings(run: dict[str, Any], packet: dict[str, Any]) -> None:
    """Record the model/effort a native host reports for its own tool. Absent means unobserved, not inherited."""
    observed = packet.get("observed_settings")
    if observed is None:
        return
    if not isinstance(observed, dict) or not isinstance(observed.get("source"), str):
        raise CoordinationError("observed_settings needs model or effort and the source that reported them")
    try:
        run["settings_provenance"] = CONTEXT_HANDOFF.record_observation(
            run.get("settings_provenance"),
            model=observed.get("model"),
            effort=observed.get("effort"),
            source=observed["source"],
        )
    except ValueError as error:
        raise CoordinationError(str(error)) from error


def import_result(
    run: dict[str, Any],
    state: dict[str, Any],
    *,
    skip_event_publish: bool = False,
    directory: Path | None = None,
) -> bool:
    ctx = task_json_lock(directory) if directory is not None else contextlib.nullcontext()
    with ctx:
        return _import_result_unlocked(run, state, skip_event_publish=skip_event_publish)


def _import_result_unlocked(run: dict[str, Any], state: dict[str, Any], *, skip_event_publish: bool = False) -> bool:
    path = Path(run["result_path"])
    if not path.is_file():
        return False
    result = read(path)
    if result.get("schema") != RUNNER.RESULT_SCHEMA or result.get("repository") != state["repository"]:
        raise CoordinationError("result identity does not match task")
    if result.get("engine") != run["engine"] or result.get("model") != run["model"]:
        raise CoordinationError("result executor does not match reserved dispatch")
    if result.get("status") == "dry_run" or not result.get("finished_at"):
        raise CoordinationError("result is not a terminal executor invocation")
    run.update(
        status="finished",
        runner_status=result["status"],
        result_sha256=digest(path),
        usage=result.get("usage"),
        session_id=result.get("session_id"),
    )
    if result.get("native_event_id"):
        run["native_event_id"] = result["native_event_id"]
    observed_effort = (result.get("effort") or {}).get("observed") if isinstance(result.get("effort"), dict) else None
    observed_models = [model for model in result.get("model_observed") or [] if isinstance(model, str) and model]
    if (
        result.get("transport") == "native"
        and isinstance(result.get("resolved_model"), str)
        and result["resolved_model"]
    ):
        # A native receipt's observed_model lands here; only the host's own report counts as observed.
        observed_models.append(result["resolved_model"])
    if observed_effort or observed_models:
        run["settings_provenance"] = CONTEXT_HANDOFF.record_observation(
            run.get("settings_provenance"),
            model=observed_models[-1] if observed_models else None,
            effort=observed_effort,
            source="native_receipt" if result.get("transport") == "native" else "executor_result",
        )
    if (result.get("auto_correct") or {}).get("suggested_correction"):
        # A native run never loops: the host sends this to its own worker as the correction turn.
        run["suggested_correction"] = result["auto_correct"]["suggested_correction"]
    POLICY.settle(state, run, result)
    if not skip_event_publish and run.get("event_path") and not Path(run["event_path"]).exists():
        RUNNER.publish_completion_event(
            result=result,
            result_path=path,
            event_path=Path(run["event_path"]),
            notification_mode="none",
            completion_hook=None,
        )
    return True


def recover(directory: Path, state: dict[str, Any], *, skip_event_publish: bool = False) -> dict[str, Any]:
    with task_json_lock(directory):
        for run in state["runs"]:
            # import_result runs only for runs that may still be live.
            if run["status"] in {"dispatching", "uncertain", "active", "reserved"} and not import_result(
                run, state, skip_event_publish=skip_event_publish, directory=directory
            ):
                if run.get("transport") == "native" and not run.get("process_identity"):
                    ready = directory / "runs" / run["run_id"] / "ready.json"
                    if ready.is_file():
                        checkpoint = read(ready)
                        if checkpoint.get("run_id") == run["run_id"]:
                            run.update(pid=checkpoint["pid"], process_identity=checkpoint["process_identity"])
                run["process_state"] = NATIVE.process_state(run)
                run["status"] = "active" if run["process_state"] == "active" else "uncertain"
                run["recovery"] = (
                    "Use the recorded native handle or process; no terminal result yet. Never relaunch this request ID."
                )
        save(directory, state)
        return state


def auto_recover_task(directory: Path, *, skip_event_publish: bool = False) -> dict[str, Any] | None:
    """Attempt to acquire the coordinator task lease and settle any newly finished runs."""
    resolved = directory.expanduser().resolve()
    if not (resolved / "task.json").is_file():
        return None
    deadline = time.monotonic() + 0.5
    while True:
        try:
            with (
                SUPPORT.workspace_lease(resolved, RUNNER.default_agent_cache_dir() / "coordinator-locks"),
                task_json_lock(resolved),
            ):
                state = load(resolved)
                return recover(resolved, state, skip_event_publish=skip_event_publish)
        except Exception:
            if time.monotonic() >= deadline:
                return None
            time.sleep(0.01)


def pending_task_spec(path: Path) -> dict[str, Any]:
    """Keep the original guesses until dispatch knows which model will implement the task."""
    renderer = RUNNER.brief_renderer_module()
    raw = read(path)
    spec = renderer.validate_spec(raw)
    declared = renderer.normalize_repo_paths(raw["allow_paths"], "allow_paths", allow_root=True)
    if declared != spec["allow_paths"]:
        spec["_declared_allow_paths"] = declared
    return spec


def initialize(args: argparse.Namespace) -> dict[str, Any]:
    spec = pending_task_spec(args.task_spec)
    continues = continue_limit(getattr(args, "max_continues", None), spec)
    repository = RUNNER.git_root(Path(spec["repository_root"]).resolve())
    if repository != Path(spec["repository_root"]).resolve():
        raise CoordinationError("task spec must name the repository root")
    spec["repository_root"] = str(repository)
    directory = args.task_dir.expanduser().resolve()
    if directory == repository or repository in directory.parents:
        raise CoordinationError("task directory must be outside the repository")
    host = args.host
    if args.authority:
        if (directory / "task.json").exists():
            raise CoordinationError("task directory already holds a task")
        # Registered first, so a task fenced to the team always appears in its handoffs.
        host = AUTHORITY.host_of(
            AUTHORITY.register_task(args.authority, directory, args.lead_session, args.lead_generation)
        )
    elif not host:
        raise CoordinationError("init needs --host, or --authority for a team's task")
    duration = RUNNER.parse_duration(args.time_budget, option="--time-budget")
    budget = POLICY.invocation_budget(args.invocation_allowance)
    budget["limit"] = max(budget["limit"], 1 + continues + 1)  # Initial work and one correction.
    now = dt.datetime.now(dt.UTC)
    state = {
        "schema": SCHEMA,
        "task_id": uuid.uuid4().hex,
        "repository": str(repository),
        "host": host,
        "status": "active",
        "created_at": now.isoformat(),
        "deadline": (now + dt.timedelta(seconds=duration)).isoformat(),
        "limits": {"consultations": 3, "challenges": 1, "corrections": 1, "continues": continues},
        "task_spec": spec,
        "runs": [],
        "decisions": [],
        "budget": budget,
        "cost_ledger": {},
        "evidence": {"sources": {}, "reviews": {}, "resources": {}},
        "knowledge": [],
        "evidence_policy": "host_receipts_required",
        "cost_policy": "Measured invocation quota and deadline are enforced. Provider counters/estimates remain separate; no invoice or provider subscription-quota cap is claimed.",
    }
    if args.authority:
        state["authority"] = {"team": args.authority, "store": str(AUTHORITY.team_dir(args.authority))}
    directory.mkdir(parents=True, exist_ok=False, mode=0o700)
    save(directory, state)
    return state


def adopt_authority(directory: Path, team: str, *, release: bool = False, wait_seconds: float = 30.0) -> bool:
    """Put an existing task under a team (`release`: take it out again), under the task lease, so the team's
    fence applies from its next command. For an automatic handoff; waits briefly for a running command.
    Returns whether task.json changed; refuses a task already under another team."""
    resolved = directory.expanduser().resolve()
    deadline = time.monotonic() + wait_seconds
    while True:
        try:
            with (
                SUPPORT.workspace_lease(resolved, RUNNER.default_agent_cache_dir() / "coordinator-locks"),
                task_json_lock(resolved),
            ):
                state = load(resolved)
                current = (state.get("authority") or {}).get("team")
                if release:
                    if current != team:
                        return False
                    state.pop("authority", None)
                elif current == team:
                    return False
                elif current:
                    raise CoordinationError(f"task {state.get('task_id')} is already under team {current}")
                else:
                    state["authority"] = {"team": team, "store": str(AUTHORITY.team_dir(team))}
                save(resolved, state)
                return True
        except SUPPORT.ContractError:
            if time.monotonic() >= deadline:
                raise CoordinationError(f"a coordinator command holds task {resolved}; retry later") from None
            time.sleep(0.2)


def latest_work(state: dict[str, Any]) -> dict[str, Any] | None:
    return next(
        (run for run in reversed(state["runs"]) if run["kind"] in WORK_KINDS | {"verification"}),
        None,
    )


def implementation_work(state: dict[str, Any]) -> dict[str, Any] | None:
    return next((run for run in reversed(state["runs"]) if run["kind"] in {"implementation", "continue"}), None)


def session_work(state: dict[str, Any]) -> dict[str, Any] | None:
    return next((run for run in reversed(state["runs"]) if run["transport"] in {"native", "executor"}), None)


def continue_limit(value: int | None, spec: dict[str, Any]) -> int:
    value = spec.get("max_continues", 3) if value is None else value
    if type(value) is not int or not 0 <= value <= 6:
        raise CoordinationError("--max-continues must be an integer from 0 to 6 (hard ceiling 6)")
    return value


def reverify(args: argparse.Namespace, directory: Path, state: dict[str, Any]) -> dict[str, Any]:
    """A new host check record never rewrites a failed executor invocation."""
    if not args.reason.strip():
        raise CoordinationError("repeat verification requires a concrete reason")
    prior = next((run for run in state["runs"] if run["request_id"] == args.request_id), None)
    if prior:
        recover(directory, state)
        return prior
    work = next((run for run in state["runs"] if run["run_id"] == args.run_id), None)
    later = state["runs"][state["runs"].index(work) + 1 :] if work else []
    if (
        not work
        or work["kind"] not in WORK_KINDS | {"verification"}
        or any(run["kind"] != "verification" for run in later)
        or any(run["status"] != "finished" for run in state["runs"])
    ):
        raise CoordinationError("reverify requires the latest finished work and no active invocation")
    path = Path(work["result_path"])
    if digest(path) != work["result_sha256"]:
        raise CoordinationError("previous result changed")
    previous = read(path)
    is_legacy = WORKSPACE_AUDIT.is_legacy_pre_tree_state(previous.get("git_after"))
    was_accepted_legacy = state["status"] == "accepted" and is_legacy
    if state["status"] != "active" and not was_accepted_legacy:
        raise CoordinationError("reverify requires the latest finished work and no active invocation")
    converted = (previous.get("auto_correct") or {}).get("converted_from")
    if converted:
        raise CoordinationError(
            f"the run's last auto-correct round ended {converted}, so its report and gate results predate "
            "that round's changes; dispatch the bounded correction instead of rechecking"
        )
    if (
        previous["status"] not in {"completed", "verification_failed"}
        or previous.get("scope_violations")
        or previous.get("history_violations")
    ):
        raise CoordinationError("reverification cannot repair a failed executor report or safety violation")
    commands = args.verify_command or previous.get("verification_commands", [])
    if not commands or RUNNER.deadline_remaining(state["deadline"]) <= 0:
        raise CoordinationError("reverification requires checks and remaining task time")
    run_id = uuid.uuid4().hex
    folder = directory / "runs" / run_id / "artifacts"
    folder.mkdir(parents=True, mode=0o700)
    event_path = RUNNER.prepare_completion_event_path()
    run = {
        "run_id": run_id,
        "request_id": args.request_id,
        "kind": "verification",
        "status": "dispatching",
        "engine": previous["engine"],
        "model": previous["model"],
        "result_path": str(folder / "result.json"),
        "reserved_at": RUNNER.utc_now(),
        "event_id": event_path.stem,
        "event_path": str(event_path),
        "completion_owner": "coordinator",
        "transport": "host_checks",
        "reason": args.reason,
        "verification_of": work["run_id"],
        "pid": os.getpid(),
        "process_identity": NATIVE.process_identity(os.getpid()),
    }
    run["intervening_checks"] = [value["run_id"] for value in later]
    repository = Path(state["repository"])
    with SUPPORT.workspace_lease(repository, RUNNER.default_agent_cache_dir()) as lease:
        before, identity = (
            RUNNER.git_state(repository, previous.get("audit_paths", previous["tracked_paths"])),
            RUNNER.git_identity(repository),
        )
        if (
            not WORKSPACE_AUDIT.git_state_matches(before, previous["git_after"])
            or identity != previous["git_identity_after"]
        ):
            raise CoordinationError("work changed since the prior audit; investigate before rechecking")
        state["runs"].append(run)
        save(directory, state)
        started = time.monotonic()
        ignored_before = RUNNER.ignored_metadata(repository) if previous.get("user_scope") else None
        verification = RUNNER.run_verification_commands(
            commands, repo=repository, out_dir=folder, timeout_seconds=600, deadline=state["deadline"], lease=lease
        )
        after, after_identity = (
            RUNNER.git_state(repository, previous.get("audit_paths", previous["tracked_paths"])),
            RUNNER.git_identity(repository),
        )
        history = RUNNER.find_history_violations(identity, after_identity)
        ignored = RUNNER.ignored_changes(repository, ignored_before)
        changed = bool(ignored) or not WORKSPACE_AUDIT.git_state_matches(after, before, require_tree=True)
        delta = RUNNER.state_delta(previous["git_before"], after)
        scope = RUNNER.find_scope_violations(delta, previous["allowed_paths"], ignored)
        status = (
            "history_violation"
            if history
            else "scope_violation"
            if scope
            else "verification_mutation"
            if changed
            else "completed"
            if verification["status"] == "passed"
            else "verification_failed"
        )
        usage = RUNNER.bundled_module("usage").empty()
        usage.update(
            status="known",
            totals={name: 0 for name in usage["totals"]},
            cumulative=previous.get("usage", {}).get("cumulative"),
            coverage="host_checks_only; no_model_invocation",
            native_cost_usd=0,
        )
        result = {
            **previous,
            "status": status,
            "task_outcome": RUNNER.task_outcome_for_status(status),
            "exit_code": {
                "completed": 0,
                "history_violation": 21,
                "scope_violation": 22,
                "verification_mutation": 26,
            }.get(status, 25),
            "started_at": run["reserved_at"],
            "finished_at": RUNNER.utc_now(),
            "duration_seconds": time.monotonic() - started,
            "verification": verification,
            "verification_commands": commands,
            "git_after": after,
            "git_identity_after": after_identity,
            "history_violations": history,
            "scope_violations": scope,
            "run_delta": delta,
            "verification_changed_workspace": changed,
            "verification_delta": RUNNER.state_delta(before, after),
            "usage": usage,
            "tariff_estimate": None,
            "executor_attempts": [],
            "transport": "host_checks",
            "verification_of": {"path": str(path), "sha256": work["result_sha256"], "reason": args.reason},
            "model_invoked": False,
        }
        RUNNER.write_run_result(Path(run["result_path"]), result)
    with task_json_lock(directory):
        import_result(run, state, directory=directory)
        if was_accepted_legacy:
            state["status"] = "active"
        save(directory, state)
    return run


def dispatch(args: argparse.Namespace, directory: Path, state: dict[str, Any]) -> dict[str, Any]:
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,79}", args.request_id):
        raise CoordinationError("request ID must be 1-80 letters, digits, underscores, or hyphens")
    prior = next((run for run in state["runs"] if run["request_id"] == args.request_id), None)
    if prior is not None:
        # A repeated ID never launches another process, including after a crash.
        recover(directory, state)
        return prior
    if args.transport is None:
        args.transport = (
            (session_work(state) or {}).get("transport", "executor") if args.kind == "continue" else "executor"
        )
    if state["status"] != "active" and not (args.kind == "continue" and state["status"] == "accepted"):
        raise CoordinationError("task has been accepted or returned to the conductor")
    unresolved = [run for run in state["runs"] if run["status"] not in {"finished", "cancelled"}]
    if unresolved and not (
        args.kind in READ_ONLY_KINDS
        and all(run["kind"] in READ_ONLY_KINDS and run["status"] in {"active", "reserved"} for run in unresolved)
    ):
        raise CoordinationError(
            ("continue requires the previous run to be finished and reviewed; " if args.kind == "continue" else "")
            + "recover the unresolved dispatch before starting new work; only active read-only runs can overlap"
        )
    if RUNNER.deadline_remaining(state["deadline"]) <= 0:
        raise CoordinationError(
            "task deadline exhausted; " + EXTEND_HINT + " (coordinator.py extend), or investigate and replan"
        )
    if args.timeout is not None:
        if args.transport == "native":
            raise CoordinationError("--timeout limits the executor runner; a native run ends at the task deadline")
        RUNNER.parse_duration(args.timeout)
    work = latest_work(state)
    kind = args.kind
    limit = continue_limit(state["limits"].get("continues", 3), state["task_spec"])
    if getattr(args, "max_continues", None) is not None:
        limit = continue_limit(args.max_continues, state["task_spec"])
        if state["runs"]:
            raise CoordinationError("--max-continues is only settable on init or the member's first dispatch")
    if getattr(args, "task_spec", None) is not None and kind != "continue":
        raise CoordinationError("dispatch --task-spec is only for --kind continue")
    if kind == "continue":
        if sum(run["kind"] == "continue" for run in state["runs"]) >= limit:
            raise CoordinationError(f"continue budget exhausted ({limit} per member)")
        work = state["runs"][-1] if state["runs"] else None
        if (
            not work
            or work["status"] != "finished"
            or not any(decision["run_id"] == work["run_id"] for decision in state["decisions"])
        ):
            raise CoordinationError("continue requires the previous run to be finished and reviewed")
        if args.task_spec is None:
            raise CoordinationError("continue requires a new --task-spec with its own objective, scope and acceptance")
        spec = pending_task_spec(args.task_spec)
        if Path(spec["repository_root"]).resolve() != Path(state["repository"]).resolve():
            raise CoordinationError("continue task spec repository differs from the member's checkout")
        if "max_continues" in spec and spec["max_continues"] != limit:
            raise CoordinationError("continue cannot change the member's max_continues")
    if kind == "implementation" and work:
        raise CoordinationError("initial implementation already dispatched; use a bounded correction")
    if kind in {"consultation", "challenge"}:
        if (
            sum(run["kind"] in {"consultation", "challenge"} for run in state["runs"])
            >= state["limits"]["consultations"]
        ):
            raise CoordinationError("consultation budget exhausted; conductor takes over")
        if kind == "challenge" and (
            not any(run["kind"] == "consultation" for run in state["runs"])
            or any(run["kind"] == "challenge" for run in state["runs"])
        ):
            raise CoordinationError("one challenge is allowed after a consultation")
        if args.packet is None:
            raise CoordinationError("consultation requires --packet")
        packet = SUPPORT.validate_consultation(read(args.packet))
        spec = {
            **state["task_spec"],
            "objective": packet["question"],
            "current_state": "Decision needed: " + packet["decision_needed"],
            "plan": [
                "Inspect the evidence and applicable versioned official documentation. Do not edit.",
                "Return a cited conclusion, limitations, and one discriminating experiment if unresolved.",
            ],
            "allow_paths": [],
            "track_paths": [],
            "development_checks": [],
            "acceptance_criteria": ["Answer the question with applicable sources and identify remaining uncertainty."],
            "context_packet": {
                "decisions": packet["hypotheses"],
                "failed_attempts": packet["attempts"],
                "evidence": packet["observations"],
                "versions": packet["versions"],
            },
        }
        for field, values in state["task_spec"].get("context_packet", {}).items():
            spec["context_packet"][field] = list(values) + spec["context_packet"].get(field, [])
    elif kind == "investigation":
        if args.packet is not None:
            raise CoordinationError(
                "investigation uses the task objective and context; omit the narrow consultation packet"
            )
        spec = {
            **state["task_spec"],
            "allow_paths": [],
            "track_paths": [],
            "development_checks": [],
            "plan": [
                "Investigate the task objective without implementing changes. Choose and revise your own lines of inquiry.",
                "Trace relevant code, history, tests, logs and applicable official documentation. Follow evidence across components and challenge initial assumptions.",
                "Use non-mutating commands only. Ask the conductor about missing context or propose experiments that require writes.",
                "Report findings with file/line or source references, confidence, rejected hypotheses, unknowns and recommended next steps.",
            ],
            "acceptance_criteria": [
                "Provide evidence-backed findings relevant to the objective and identify unresolved questions; do not implement changes."
            ],
        }
    elif kind != "continue":
        spec = dict(state["task_spec"])
    if kind in READ_ONLY_KINDS:
        spec.update(
            scope_owner="conductor",
            allow_paths=[],
            track_paths=[],
            effective_scope=[],
        )
        if args.verify_command:
            raise CoordinationError(
                "read-only dispatches use evidence in the report; omit implementation verification commands"
            )
        if args.auto_correct is not None:
            raise CoordinationError("read-only dispatches have no verification gates to auto-correct")
        if args.protect_path:
            raise CoordinationError("read-only dispatches have no auto-correct rounds to protect files from")
    # Follow-up agents need the earlier findings, including failed approaches.
    prior_reports = [
        "Prior " + run["kind"] + " result: " + run["result_path"]
        for run in state["runs"]
        if run["status"] == "finished"
    ]
    if prior_reports:
        context = dict(spec.get("context_packet", {}))
        context["evidence"] = list(context.get("evidence", [])) + prior_reports
        spec["context_packet"] = context
    engine, model_id, effort, variant = args.engine, args.model, args.effort, args.variant
    agy_mode = getattr(args, "agy_mode", None)
    agy_planner = getattr(args, "agy_planner", None)
    agy_executor = getattr(args, "agy_executor", None)
    if (agy_mode or agy_planner or agy_executor) and engine and engine != "agy":
        raise CoordinationError("--agy-mode, --agy-planner, and --agy-executor are only valid with --engine agy")
    if (
        (agy_planner or agy_executor)
        and (engine == "agy" or not engine)
        and not model_id
        and kind not in ("continue", "correction")
    ):
        engine = engine or "agy"
        model_id = "gemini:orchestrator-neon" if "neon" in str(agy_planner or "").lower() else "gemini:orchestrator"
    verification = args.verify_command
    billing = args.billing_mode
    timeout = args.timeout
    rounds = args.auto_correct
    req_account = getattr(args, "account", None)
    account = req_account.strip() if isinstance(req_account, str) and req_account.strip() else None
    req_claude_dir = getattr(args, "claude_config_dir", None)
    claude_config_dir = (
        str(Path(req_claude_dir).expanduser()) if req_claude_dir is not None and str(req_claude_dir).strip() else None
    )
    previous_result = None
    evidence_record = None
    if kind == "continue":
        previous_result = read(Path(work["result_path"]))
        if digest(Path(work["result_path"])) != work["result_sha256"] or not previous_result.get("session_id"):
            raise CoordinationError("previous result changed or has no exact session id")
        SUPPORT.validate_resume(previous_result, {"repository": state["repository"]})
        spec = enforce_inherited_user_scope(spec, previous_result, work, state, action="continue")
        if (
            any(
                value is not None
                for value in (
                    args.engine,
                    args.model,
                    args.effort,
                    args.variant,
                    getattr(args, "agy_mode", None),
                    getattr(args, "agy_planner", None),
                    getattr(args, "agy_executor", None),
                )
            )
            or account is not None
            or claude_config_dir is not None
        ):
            raise CoordinationError("continue inherits engine, model, effort, variant, and account; omit overrides")
        prior_session = session_work(state) or {}
        if args.transport != prior_session["transport"]:
            raise CoordinationError("continue inherits the previous run's transport")
        engine, model_id = previous_result["engine"], previous_result["model"]
        effort, variant = previous_result.get("effort", {}).get("bound"), previous_result.get("variant")
        agy_mode = previous_result.get("agy_mode")
        prior_orch = previous_result.get("agy_orchestrator") or {}
        agy_planner = prior_orch.get("planner")
        agy_executor = prior_orch.get("executor")
        billing = previous_result.get("billing_mode", "unknown")
        account = prior_session.get("account")
        claude_config_dir = prior_session.get("claude_config_dir")
        if timeout is None and args.transport != "native":
            timeout = prior_session.get("timeout")
    if kind == "correction":
        if not work or work["status"] != "finished" or any(run["kind"] == "correction" for run in state["runs"]):
            raise CoordinationError("one correction requires a finished implementation")
        if args.evidence is None and not args.review_id:
            raise CoordinationError(
                "correction requires a host review receipt: pass --review-id from verify-evidence, or "
                "`ork hall dispatch --kind correction --evidence FILE` to capture and review it in one step"
            )
        previous_result = read(Path(work["result_path"]))
        if digest(Path(work["result_path"])) != work["result_sha256"] or not previous_result.get("session_id"):
            raise CoordinationError("previous result changed or has no exact session")
        SUPPORT.validate_resume(previous_result, {"repository": state["repository"]})
        spec = enforce_inherited_user_scope(spec, previous_result, work, state, action="correction")
        prior_impl = implementation_work(state) or {}
        engine, model_id = previous_result["engine"], previous_result["model"]
        effort, variant = previous_result.get("effort", {}).get("bound"), previous_result.get("variant")
        verification = previous_result.get("verification_commands", [])
        billing = previous_result.get("billing_mode", "unknown")
        if timeout is None and args.transport != "native":
            # The resumed session keeps the runner limit it was given; an explicit --timeout replaces it.
            timeout = prior_impl.get("timeout")
        if rounds is None:
            # Like the timeout, the auto-correct rounds carry over unless the correction sets its own.
            inherited = implementation_work(state) if work["kind"] == "verification" else work
            # Rounds the implementation took from the task spec stay the spec's: no --auto-correct is passed.
            if inherited and inherited.get("auto_correct_source") != "task_spec":
                rounds = inherited.get("auto_correct")
        if (
            any(
                value is not None
                for value in (
                    args.engine,
                    args.model,
                    args.effort,
                    args.variant,
                    getattr(args, "agy_mode", None),
                    getattr(args, "agy_planner", None),
                    getattr(args, "agy_executor", None),
                )
            )
            or args.verify_command
            or account is not None
            or claude_config_dir is not None
        ):
            raise CoordinationError(
                "correction inherits engine, model, effort, variant, verification, and account; omit overrides"
            )
        agy_mode = previous_result.get("agy_mode")
        prior_orch = previous_result.get("agy_orchestrator") or {}
        agy_planner = prior_orch.get("planner")
        agy_executor = prior_orch.get("executor")
        account = prior_impl.get("account")
        claude_config_dir = prior_impl.get("claude_config_dir")
        if state.get("evidence_policy") == "host_receipts_required":
            proof = EVIDENCE.receipt(state, args.review_id, RUNNER, correction=True)
            evidence_record = {"review_id": proof["review_id"]}
        else:
            evidence_record = check_evidence(args.evidence)
            proof = read(args.evidence)
        spec["plan"] = [
            "Continue the original objective in this exact session.",
            "Apply the conductor's reviewed evidence: " + proof["conclusion"],
        ]
        context = dict(spec.get("context_packet", {}))
        context["evidence"] = list(context.get("evidence", [])) + [
            "Conductor evidence: " + json.dumps(proof, ensure_ascii=True)
        ]
        spec["context_packet"] = context
    if rounds is not None:
        try:
            AUTO_CORRECT.validate_rounds(rounds, name="--auto-correct")
        except ValueError as error:
            raise CoordinationError(str(error)) from error
    protect: list[str] = []
    if kind in WORK_KINDS:
        # Explicit gate files: the spec's, the implementation's for a correction, and any added here.
        inherited_protect = (implementation_work(state) or {}).get("protect_paths", []) if kind == "correction" else []
        try:
            protect = RUNNER.normalize_repo_paths(
                [*spec.get("protect_paths", []), *inherited_protect, *args.protect_path], option="--protect-path"
            )
        except (RUNNER.RunnerError, ValueError) as error:
            raise CoordinationError(str(error)) from error
        if protect:
            spec["protect_paths"] = protect
    # Rounds from --auto-correct (or the implementation's), else the spec's; only work with gates uses them.
    auto_correct = (rounds if rounds is not None else spec.get("auto_correct") or 0) if kind in WORK_KINDS else 0
    if auto_correct and not verification:
        if rounds:
            raise CoordinationError("--auto-correct requires --verify-command gates to correct against")
        auto_correct = 0
    if timeout is not None:
        # Refused, never clamped: the runner would otherwise stop the worker earlier than the caller asked.
        remaining = RUNNER.deadline_remaining(state["deadline"])
        if RUNNER.parse_duration(timeout) > remaining:
            raise CoordinationError(
                f"{'--timeout' if args.timeout else 'inherited --timeout'} {timeout} exceeds the task's remaining "
                f"{int(remaining)}s; pass a shorter --timeout, or {EXTEND_HINT} (coordinator.py extend)"
            )
    if not engine or not model_id:
        raise CoordinationError("dispatch requires an exact --engine and --model")
    # What the caller asked for, kept apart from what Orkest resolved and what a host later observes.
    requested_model, requested_effort = model_id, effort or variant
    requested_source = "inherited" if previous_result else "dispatch"
    model_id = exact_model(engine, model_id, effort=effort)
    if engine == "codex" and effort is None and args.transport != "native":
        raise CoordinationError("recorded Codex dispatch requires explicit --effort for reproducible correction")
    authority = getattr(args, "authority_record", None)
    if authority and args.allow_credits and not authority.get("allow_credits"):
        raise CoordinationError("the user did not allow this team to spend credits; appoint with --allow-credits")
    host = AUTHORITY.host_of(authority) if authority else state["host"]
    is_native = native(host, engine, model_id)
    if is_native and args.transport != "native":
        raise CoordinationError("this executor is native to the host; use native tools and retain ownership there")
    if not is_native and args.transport == "native":
        raise CoordinationError("native transport requires the current host's native model family")
    if previous_result and previous_result.get("transport") == "native" and args.transport != "native":
        raise CoordinationError("native correction must use the recorded native host session")
    conductor_model = (
        getattr(args, "conductor_model", None)
        or spec.get("conductor_model")
        or RUNNER.detect_conductor_model(Path(state["repository"]))
    )
    declared = spec.pop("_declared_allow_paths", spec.get("allow_paths", []))
    if (
        kind in WORK_KINDS
        and (bool(declared) or spec.get("scope_owner") == "worker")
        and (
            SUPPORT.is_upward_delegation(conductor_model, model_id)
            or spec.get("scope_owner") == "worker"
            or "." in spec.get("allow_paths", [])
        )
    ):
        spec = RUNNER.brief_renderer_module().validate_spec(
            {
                **spec,
                "scope_owner": "worker",
                "allow_paths": declared,
                "conductor_model": conductor_model or spec.get("conductor_model"),
                "worker_model": model_id,
            }
        )
    if previous_result and spec.get("effective_scope") and not previous_result.get("allowed_paths"):
        raise CoordinationError("a read-only session cannot resume with write access. Start a new run")
    run_id = uuid.uuid4().hex
    run_dir = directory / "runs" / run_id
    run_dir.mkdir(parents=True, mode=0o700)
    spec_path = run_dir / "task-spec.json"
    RUNNER.write_json_atomic(spec_path, spec)
    (run_dir / "brief.md").write_text(RUNNER.brief_renderer_module().render_brief(spec), encoding="utf-8")
    result_path = run_dir / "artifacts" / "result.json"
    event_path = RUNNER.prepare_completion_event_path()
    mailbox_run_id = MAILBOX.run_id_for(event_path.stem)
    mailbox_info = {
        "run": mailbox_run_id,
        "conductor": f"run-{mailbox_run_id}-conductor",
        "worker": f"run-{mailbox_run_id}-worker",
    }
    command = [
        sys.executable,
        str(Path(__file__).with_name("run_agent.py")),
        "--cwd",
        state["repository"],
        "--task-spec",
        str(spec_path),
        "--engine",
        engine,
        "--transport",
        "executor",
        "--model",
        model_id,
        "--out-dir",
        str(result_path.parent),
        "--deadline",
        state["deadline"],
        "--billing-mode",
        billing,
        "--retry-read-only",
        "0",
        "--completion-event",
        str(event_path),
        "--mailbox-run-id",
        mailbox_run_id,
        "--task-archetype",
        kind,
    ]
    if conductor_model:
        command += ["--conductor-model", conductor_model]
    if timeout:
        command += ["--timeout", timeout]
    if effort:
        command += ["--effort", effort]
    if variant:
        command += ["--variant", variant]
    if agy_mode:
        command += ["--agy-mode", agy_mode]
    if agy_planner:
        command += ["--agy-planner", agy_planner]
    if agy_executor:
        command += ["--agy-executor", agy_executor]
    if account:
        command += ["--account", account]
    if claude_config_dir:
        command += ["--claude-config-dir", claude_config_dir]
    if args.allow_credits:
        command += ["--allow-credits"]
    if kind in WORK_KINDS:
        for check in verification:
            command += ["--verify-command", check]
        if rounds is not None:
            command += ["--auto-correct", str(auto_correct)]
        if spec["allow_paths"] or spec["track_paths"]:
            command += ["--expect-changes"]
            if kind == "correction":
                # The task as a whole must change something, judged from where the implementation began:
                # a correction that undoes the work ends no_changes, and one after a converted round whose
                # fix is already in place need not change more.
                command += ["--expect-task-changes"]
    if previous_result:
        command += ["--session", previous_result["session_id"], "--resume-result", work["result_path"]]
        if kind == "continue":
            command += ["--resume-new-task"]
    run = {
        "run_id": run_id,
        "request_id": args.request_id,
        "kind": kind,
        "task_spec": spec,
        "status": "dispatching",
        "engine": engine,
        "model": model_id,
        "scope_owner": spec.get("scope_owner", "conductor"),
        "conductor_model": conductor_model,
        **({"user_scope": list(spec["user_scope"])} if spec.get("user_scope") else {}),
        "result_path": str(result_path),
        "command": command,
        "mailbox": mailbox_info,
        "reserved_at": RUNNER.utc_now(),
        "evidence": evidence_record,
        "transport": args.transport,
        "effort": effort,
        "variant": variant,
        **({"account": account} if account else {}),
        **({"claude_config_dir": claude_config_dir} if claude_config_dir else {}),
        "billing_mode": billing,
        **({"timeout": timeout} if timeout else {}),
        # An explicit 0 is kept too, so a correction inherits the opt-out instead of the spec's default.
        **({"auto_correct": auto_correct} if auto_correct or rounds is not None else {}),
        **({"auto_correct_source": "task_spec"} if auto_correct and rounds is None else {}),
        "host": host,
        "generation": authority["generation"] if authority else None,
        "allow_credits": bool(args.allow_credits),
        "verification_commands": verification,
        **({"protect_paths": protect} if protect else {}),
        "event_id": event_path.stem,
        "event_path": str(event_path),
        "completion_owner": "coordinator",
        "resume_result": work["result_path"] if previous_result else None,
        "required_native_handle": previous_result["session_id"]
        if previous_result and args.transport == "native"
        else None,
        "settings_provenance": CONTEXT_HANDOFF.settings_provenance(
            requested_model=requested_model,
            requested_effort=requested_effort,
            requested_source=requested_source,
            resolved_model=model_id,
            resolved_effort=effort or variant,
            resolved_source="coordinator",
        ),
    }
    if "budget" not in state:
        raise CoordinationError(
            "older task has no enforceable allowance; finish/review it or create a new bounded task"
        )
    if not state["runs"] and getattr(args, "max_continues", None) is not None:
        state["budget"]["limit"] = max(state["budget"]["limit"], 1 + limit + state["limits"]["corrections"])
    POLICY.reserve(state, args.request_id)
    state["limits"]["continues"] = limit
    if kind == "continue":
        # Older records kept only the task-level spec; retain it before advancing the objective.
        for earlier in state["runs"]:
            earlier.setdefault("task_spec", state["task_spec"])
        state["task_spec"] = spec
        state["status"] = "active"
    state["runs"].append(run)
    save(directory, state)  # Durable intent precedes the external side effect.
    opened_mailbox = MAILBOX.open_run(
        MAILBOX.root(),
        mailbox_run_id,
        worker_harness=engine,
        repository=Path(state["repository"]),
        result_path=result_path,
        deadline=state["deadline"],
        worker_pid=None,
    )
    if opened_mailbox != mailbox_info:
        raise CoordinationError("mailbox run does not match the recorded dispatch")
    with (run_dir / "brief.md").open("a", encoding="utf-8") as brief:
        brief.write("\n\n" + MAILBOX.run_instructions(mailbox_run_id, transport=args.transport) + "\n")
    if args.transport == "native":
        NATIVE.start(directory, run, RUNNER)
        save(directory, state)
        return run
    with (
        RUNNER.open_private_binary(run_dir / "runner.stdout") as stdout,
        RUNNER.open_private_binary(run_dir / "runner.stderr") as stderr,
    ):
        process = subprocess.Popen(
            command, stdout=stdout, stderr=stderr, stdin=subprocess.DEVNULL, start_new_session=True
        )
        run["pid"] = process.pid
        run["process_identity"] = NATIVE.process_identity(process.pid)
        save(directory, state)
        if args.background:
            run["status"] = "active"
            save(directory, state)
            threading.Thread(target=process.wait, daemon=True).start()
            return run
        run["process_exit_code"] = process.wait()
    with task_json_lock(directory):
        if not import_result(run, state, directory=directory):
            run["status"] = "uncertain"
            run["recovery"] = (
                "Runner exited without a terminal result; inspect artifacts before taking over. No automatic retry."
            )
        save(directory, state)
    return run


def abandon(args: argparse.Namespace, directory: Path, state: dict[str, Any]) -> dict[str, Any]:
    """End a live run a superseded lead left behind. A native run's guard audits what the worktree holds and
    releases its lease; an executor run's runner stops its executor and exits unaudited. Never completed."""
    run = next((value for value in state["runs"] if value["run_id"] == args.run_id), None)
    if run is None or run["status"] not in {"dispatching", "reserved", "active", "uncertain"}:
        raise CoordinationError("abandon needs a live run ID; recover first if it already finished")
    authority = getattr(args, "authority_record", None)
    note = {"reason": args.reason, "at": RUNNER.utc_now(), "generation": authority["generation"] if authority else None}
    alive = NATIVE.process_state(run) == "active"
    if run.get("transport") == "native":
        request = directory / "runs" / run["run_id"] / "completion.json"
        if request.exists():
            raise CoordinationError("a terminal packet is already recorded for this run; recover it instead")
        if alive:
            # Under the task lease, so this and a late native-complete cannot both write a terminal packet.
            with committing():
                RUNNER.write_json_atomic(
                    request,
                    {
                        "abandoned": True,
                        "terminal": True,
                        "event_id": "abandoned-" + run["run_id"],
                        "native_handle": run.get("native_handle"),
                        **note,
                    },
                )
            until = time.monotonic() + 60
            while not Path(run["result_path"]).exists() and NATIVE.process_state(run) == "active":
                if time.monotonic() > until:
                    raise CoordinationError("the native guard is still auditing; recover this run shortly")
                time.sleep(0.1)
            run["abandoned"] = note
            with task_json_lock(directory):
                if not import_result(run, state, directory=directory):
                    run.update(
                        status="uncertain", recovery="guard exited without an abandoned result; inspect artifacts"
                    )
        else:
            run.update(status="cancelled", abandoned=note, recovery="guard not running; nothing was audited")
    elif alive:
        # The runner stops its executor on these signals and exits, releasing the checkout's lease. It is
        # never killed outright: the executor inherits every lease descriptor and may keep
        # the checkout leased until it and any inheriting descendants exit.
        sent = []
        for number in (signal.SIGINT, signal.SIGTERM):
            # Only the first signal is the commit point; the waits run outside the team lock.
            with committing(), contextlib.suppress(ProcessLookupError):
                os.killpg(run["pid"], number)
                sent.append(signal.Signals(number).name)
            until = time.monotonic() + ABANDON_GRACE_SECONDS
            while NATIVE.process_state(run) == "active" and time.monotonic() < until:
                time.sleep(0.1)
            if NATIVE.process_state(run) != "active":
                break
        run["abandoned"] = {**note, "signals": sent}
        with task_json_lock(directory):
            if not import_result(run, state, directory=directory):
                if NATIVE.process_state(run) == "active":
                    run["recovery"] = (
                        f"runner {run['pid']} survived {', '.join(sent)}; inspect it before the checkout is used"
                    )
                else:
                    run.update(
                        status="cancelled",
                        recovery="abandoned: the runner stopped its executor without an audit; partial changes stay "
                        "in the worktree (authority show lists them)",
                    )
    else:
        run.update(status="cancelled", abandoned=note, recovery="runner not running; recover its result if any")
    save(directory, state)
    return run


def review(args: argparse.Namespace, directory: Path, state: dict[str, Any]) -> dict[str, Any]:
    run = next((value for value in state["runs"] if value["run_id"] == args.run_id), None)
    if run is None or run["status"] != "finished":
        raise CoordinationError("review requires an exact finished run")
    result_path = Path(run["result_path"])
    if digest(result_path) != run["result_sha256"]:
        raise CoordinationError("result changed since collection")
    result = read(result_path)
    review_state = {**state, "task_spec": run.get("task_spec", state["task_spec"])}
    record = {"run_id": args.run_id, "decision": args.decision, "at": RUNNER.utc_now()}
    if getattr(args, "authority_record", None):
        record["generation"] = args.authority_record["generation"]
    if args.decision in {"accept", "supported"}:
        if run.get("abandoned"):
            raise CoordinationError("an abandoned run is never accepted; take over or reject it")
        if result["status"] != "completed" or result.get("scope_violations") or result.get("history_violations"):
            raise CoordinationError("only a completed, audited run can be accepted or supported")
        if args.evidence is None and not args.review_id:
            raise CoordinationError("review requires conductor evidence")

        def validate_evidence() -> dict[str, Any]:
            if state.get("evidence_policy") == "host_receipts_required":
                evidence = EVIDENCE.receipt(review_state, args.review_id, RUNNER, acceptance=args.decision == "accept")
                record["evidence"] = {"review_id": evidence["review_id"], "owner": evidence["owner"]}
            else:
                evidence = read(args.evidence)
                record["evidence"] = check_evidence(args.evidence)
            return evidence

        if args.decision == "accept":
            repository = Path(state["repository"])
            with SUPPORT.workspace_lease(repository, RUNNER.default_agent_cache_dir()):
                evidence = validate_evidence()
                if run is not latest_work(state):
                    raise CoordinationError("accept only the latest implementation, correction or continue")
                if (
                    state.get("evidence_policy") != "host_receipts_required"
                    and evidence.get("criteria") != review_state["task_spec"]["acceptance_criteria"]
                ):
                    raise CoordinationError("evidence must list every original acceptance criterion in order")
                current_state = RUNNER.git_state(repository, result.get("audit_paths", result["tracked_paths"]))
                git_identity = RUNNER.git_identity(repository)
                if WORKSPACE_AUDIT.is_legacy_pre_tree_state(result.get("git_after")):
                    raise CoordinationError(
                        "accepted result has a legacy pre-tree receipt without git_after.tree_oid; run coordinator reverify first"
                    )
                if (
                    not WORKSPACE_AUDIT.git_state_matches(current_state, result["git_after"], require_tree=True)
                    or git_identity != result["git_identity_after"]
                ):
                    raise CoordinationError("workspace changed since verification")
                record["candidate"] = {
                    "fingerprint": current_state["fingerprint"],
                    "fingerprint_version": current_state.get("fingerprint_version", 2),
                    "tree_oid": current_state["tree_oid"],
                    "git_identity": git_identity,
                }
                state["status"] = "accepted"
                state["decisions"].append(record)
                save(directory, state)
            return record
        validate_evidence()
        if run["kind"] not in READ_ONLY_KINDS:
            raise CoordinationError("supported is a consultation decision")
    elif args.decision == "takeover":
        state["status"] = "conductor_takeover"
    state["decisions"].append(record)
    save(directory, state)
    return record


def extend(args: argparse.Namespace, directory: Path, state: dict[str, Any]) -> dict[str, Any]:
    """Add time to a task's deadline. Runs already launched keep the deadline they were given."""
    if state["status"] not in {"active", "accepted"}:
        raise CoordinationError("only an active or accepted task can be extended; start a new bounded task")
    if not args.reason.strip():
        raise CoordinationError("extend requires a --reason")
    added = RUNNER.parse_duration(args.add, option="--add")
    now = dt.datetime.now(dt.UTC)
    previous = state["deadline"]
    deadline = (max(timestamp(previous), now) + dt.timedelta(seconds=added)).isoformat()
    state.setdefault("deadline_extensions", []).append(
        {"previous": previous, "deadline": deadline, "added": args.add, "reason": args.reason, "at": now.isoformat()}
    )
    state["deadline"] = deadline
    save(directory, state)
    return {
        "previous_deadline": previous,
        "deadline": deadline,
        "remaining_seconds": int(RUNNER.deadline_remaining(deadline)),
    }


def review_correction(args: argparse.Namespace, directory: Path, state: dict[str, Any]) -> dict[str, Any]:
    """Capture a correction's cited files and mint its host review receipt in one step."""
    work = latest_work(state)
    if state["status"] != "active":
        raise CoordinationError("task has been accepted or returned to the conductor")
    if not work or work["status"] != "finished" or any(run["kind"] == "correction" for run in state["runs"]):
        raise CoordinationError("one correction requires a finished implementation")
    if state.get("evidence_policy") != "host_receipts_required":
        raise CoordinationError("this older task takes dispatch --evidence directly")
    if RUNNER.deadline_remaining(state["deadline"]) <= 0:
        raise CoordinationError("task deadline exhausted; " + EXTEND_HINT + " (coordinator.py extend)")
    return EVIDENCE.review_correction(state, directory, args.evidence, RUNNER, SUPPORT)


def host_action(args: argparse.Namespace, directory: Path, state: dict[str, Any]) -> Any:
    action = args.action
    if action in {"verify-evidence", "review-correction", "record-decision"} and any(
        run["status"] not in {"finished", "cancelled"} for run in state["runs"]
    ):
        raise CoordinationError("finish/recover the active audit before evidence review")
    if action == "next":
        observation = read(args.packet) if args.packet else {}
        if observation.get("review_id"):
            EVIDENCE.receipt(state, observation["review_id"], RUNNER)
        remaining = RUNNER.deadline_remaining(state["deadline"])
        # Unread run mail comes first even past the task deadline: it may hold the reason the run stopped.
        for run in state["runs"]:
            mailbox = run.get("mailbox")
            if not mailbox or not MAILBOX.run_info(MAILBOX.root(), mailbox.get("run", "")):
                continue
            incoming = MAILBOX.run_inbox(MAILBOX.root(), mailbox["run"], "conductor")
            if incoming:
                ended = MAILBOX.run_status(MAILBOX.root(), mailbox["run"])
                return {
                    "action": "review_message" if ended else "respond",
                    "owner": "conductor",
                    "run_id": run["run_id"],
                    "run_status": ended,
                    "mailbox": mailbox["conductor"],
                    "messages": incoming,
                }
        return POLICY.next_action(state, observation, remaining)
    if action == "knowledge":
        for entry in state.get("knowledge", []):
            if entry.get("evidence_review_id"):
                try:
                    EVIDENCE.receipt(state, entry["evidence_review_id"], RUNNER)
                except ValueError as error:
                    entry["invalidated"] = str(error)
        save(directory, state)
        return state.get("knowledge", [])
    if action == "capture":
        result = EVIDENCE.capture(state, directory, args, RUNNER, SUPPORT)
    elif action == "verify-evidence":
        result = EVIDENCE.verify(state, read(args.packet), RUNNER)
    elif action == "review-correction":
        result = review_correction(args, directory, state)
    elif action == "register":
        result = EVIDENCE.register(state, read(args.packet))
    elif action == "record-decision":
        proof = EVIDENCE.receipt(state, args.review_id, RUNNER) if args.review_id else None
        result = POLICY.decision(state, read(args.packet), proof)
    else:
        run = next((value for value in state["runs"] if value["run_id"] == args.run_id), None)
        if run is None:
            raise CoordinationError("unknown run ID")
        if action == "capture-checks":
            result = EVIDENCE.capture_checks(state, directory, run, args.component, args.version)
        elif action == "ack":
            if run["status"] != "finished" or not any(value["run_id"] == run["run_id"] for value in state["decisions"]):
                raise CoordinationError("persist a review decision before acknowledging its exact event")
            if args.event_id != run.get("event_id"):
                raise CoordinationError("ack requires the exact recorded event ID")
            event = RUNNER.read_completion_event(Path(run["event_path"]))
            if (
                event is None
                or event["result_path"] != run["result_path"]
                or digest(Path(run["result_path"])) != run["result_sha256"]
            ):
                raise CoordinationError("completion event/result no longer matches the reviewed run")
            # Review already durable. Save ack intent before the side effect;
            # retrying this exact event is idempotent after a crash.
            run["ack_intent_at"] = RUNNER.utc_now()
            save(directory, state)
            RUNNER.acknowledge_completion_event(event)
            run["acknowledged_at"] = RUNNER.utc_now()
            result = run
        elif action in {"native-attach", "native-complete"}:
            if run.get("transport") != "native":
                raise CoordinationError("this is not a native reservation")
            packet = read(args.packet)
            if action == "native-attach":
                handle = packet.get("native_handle")
                if not isinstance(handle, str) or not handle:
                    raise CoordinationError("native-attach requires the observed tool handle")
                if run.get("native_handle") not in (None, handle) or run.get("required_native_handle") not in (
                    None,
                    handle,
                ):
                    raise CoordinationError("native handle differs from the reserved original session")
                if run["status"] not in {"reserved", "active"}:
                    raise CoordinationError("recover reservation readiness before attaching")
                run.update(native_handle=handle, status="active", attached_at=RUNNER.utc_now())
                observe_settings(run, packet)
                if (run.get("mailbox") or {}).get("run"):
                    # The native worker gets no AGENT_MAILBOX_SESSION; tell presence which session it is.
                    MAILBOX.delegate(MAILBOX.root(), handle, run["mailbox"]["run"])
            else:
                NATIVE.complete(directory, state, run, packet, RUNNER)
                import_result(run, state, directory=directory)
                observe_settings(run, packet)
            result = run
        else:
            raise CoordinationError("unsupported host action")
    save(directory, state)
    return result


def main(argv: list[str] | None = None) -> int:
    global FENCE
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    route = commands.add_parser("route")
    route.add_argument("--packet", type=Path, required=True)
    recommend = commands.add_parser("recommend")
    recommend.add_argument("--packet", type=Path, required=True)
    init = commands.add_parser("init", aliases=["init-task"])
    init.add_argument("--task-spec", type=Path, required=True)
    init.add_argument("--host", choices=("codex", "agy", "claude", "opencode", "other"))
    init.add_argument("--authority", help="team whose lead may change this task (see authority.py)")
    init.add_argument("--time-budget", default="1h")
    init.add_argument("--invocation-allowance", type=int, default=5)
    init.add_argument("--max-continues", type=int, help="Per-member continue cap, 0-6 (default 3)")
    for action in (
        "init",
        "dispatch",
        "recover",
        "review",
        "reverify",
        "show",
        "next",
        "knowledge",
        "capture",
        "capture-checks",
        "verify-evidence",
        "review-correction",
        "register",
        "extend",
        "record-decision",
        "ack",
        "native-attach",
        "native-complete",
        "abandon",
    ):
        sub = init if action == "init" else commands.add_parser(action)
        sub.add_argument("--task-dir", type=Path, required=True)
        sub.add_argument("--lead-session", help="for a team's task: the lead's own session")
        sub.add_argument("--lead-generation", type=int, help="for a team's task: the lead's authority generation")
        if action == "abandon":
            sub.add_argument("--run-id", required=True)
            sub.add_argument("--reason", required=True)
        if action == "dispatch":
            sub.add_argument(
                "--kind",
                choices=("implementation", "consultation", "challenge", "correction", "investigation", "continue"),
                required=True,
            )
            sub.add_argument(
                "--background",
                action="store_true",
                help="Return the durable run handle immediately; supervise messages and completion",
            )
            sub.add_argument("--request-id", required=True)
            sub.add_argument("--task-spec", type=Path, help="New bounded task for --kind continue")
            sub.add_argument("--max-continues", type=int, help="Per-member cap on the first dispatch only, 0-6")
            sub.add_argument("--engine", choices=RUNNER.EXECUTION_ENGINES)
            sub.add_argument("--transport", choices=("executor", "native"))
            sub.add_argument("--model")
            sub.add_argument("--effort")
            sub.add_argument("--variant")
            sub.add_argument("--agy-mode", choices=RUNNER.AGY_EXECUTION_MODES)
            sub.add_argument("--agy-planner")
            sub.add_argument("--agy-executor")
            sub.add_argument(
                "--account",
                help="Configured Monitor account ID or alias to execute under",
            )
            sub.add_argument(
                "--claude-config-dir",
                type=Path,
                help="Claude account profile (CLAUDE_CONFIG_DIR) for --engine claude",
            )
            sub.add_argument(
                "--conductor-model",
                help="Calling conductor model ID or selector (auto-detected when omitted)",
            )
            sub.add_argument("--billing-mode", choices=("unknown", "subscription", "api"), default="unknown")
            sub.add_argument(
                "--timeout",
                help=(
                    "Executor runner limit such as 25m (default: the runner's 15m, 30m for codex); must fit the task's "
                    "remaining time. A correction inherits the implementation's value unless given its own"
                ),
            )
            sub.add_argument(
                "--allow-credits",
                action="store_true",
                help="Let a Codex run bill the account's credit balance; only when the user allows spending credits",
            )
            sub.add_argument("--verify-command", action="append", default=[])
            sub.add_argument(
                "--protect-path",
                action="append",
                default=[],
                help=(
                    "File or directory an auto-correct round may not change, Git-ignored or not; repeatable and "
                    "added to the task spec's protect_paths. A correction inherits the implementation's"
                ),
            )
            sub.add_argument(
                "--auto-correct",
                type=int,
                metavar="ROUNDS",
                help=(
                    "When a --verify-command gate fails, the runner resumes the same session up to ROUNDS times "
                    "(0-2) before its report. Default: the task spec's auto_correct, else 0. Separate from the "
                    "correction allowance; a correction inherits it unless given its own"
                ),
            )
            sub.add_argument("--packet", type=Path)
            sub.add_argument("--evidence", type=Path)
            sub.add_argument("--review-id")
        elif action == "review":
            sub.add_argument("--run-id", required=True)
            sub.add_argument("--decision", choices=("accept", "supported", "reject", "takeover"), required=True)
            sub.add_argument("--evidence", type=Path)
            sub.add_argument("--review-id")
        elif action == "capture":
            source = sub.add_mutually_exclusive_group(required=True)
            source.add_argument("--url")
            source.add_argument("--path", type=Path)
            source.add_argument("--command")
            sub.add_argument(
                "--source-kind", choices=("documentation", "version", "config", "check", "observation"), required=True
            )
            sub.add_argument("--component", required=True)
            sub.add_argument("--version", required=True)
            sub.add_argument("--authority", choices=("official", "local", "secondary"), default="local")
            sub.add_argument("--updated-at")
        elif action in {"next", "verify-evidence", "register", "record-decision", "native-attach", "native-complete"}:
            sub.add_argument("--packet", type=Path, required=action != "next")
            if action.startswith("native-"):
                sub.add_argument("--run-id", required=True)
            elif action == "record-decision":
                sub.add_argument("--review-id")
        elif action == "ack":
            sub.add_argument("--run-id", required=True)
            sub.add_argument("--event-id", required=True)
        elif action == "review-correction":
            sub.add_argument("--evidence", type=Path, required=True, help="correction evidence JSON; see swarm.md")
        elif action == "extend":
            sub.add_argument("--add", required=True, help="time to add to the deadline, such as 30m")
            sub.add_argument("--reason", required=True)
        elif action == "capture-checks":
            sub.add_argument("--run-id", required=True)
            sub.add_argument("--component", required=True)
            sub.add_argument("--version", required=True)
        elif action == "reverify":
            sub.add_argument("--run-id", required=True)
            sub.add_argument("--request-id", required=True)
            sub.add_argument("--reason", required=True)
            sub.add_argument("--verify-command", action="append", default=[])
    args = parser.parse_args(argv)
    if args.action == "init-task":
        args.action = "init"
    try:
        if args.action == "route":
            output = choose_route(read(args.packet))
        elif args.action == "recommend":
            registry = resolve_profiles(
                read(module("runtime_paths").runtime_root(__file__) / "references/profiles.json")
            )
            packet = read(args.packet)
            if packet.get("access") == "live":
                packet["access"] = QUOTA.access_records(QUOTA.snapshot(), registry, packet.get("host"))
            output = POLICY.recommend(packet, registry)
        elif args.action == "init":
            output = initialize(args)
        else:
            directory = args.task_dir.expanduser().resolve()
            # Atomic snapshots and the independent message mailbox remain readable
            # while a foreground dispatch owns the task's mutation lease.
            if args.action in {"show", "next"}:
                state = load(directory)
                output = state if args.action == "show" else host_action(args, directory, state)
                print(json.dumps(output, indent=2, ensure_ascii=True))
                return 0
            # Separate from the worktree lease held by the child runner. A task
            # lease prevents duplicate decisions while its dispatch is running.
            with SUPPORT.workspace_lease(directory, RUNNER.default_agent_cache_dir() / "coordinator-locks"):
                state = load(directory)
                # A team's task is fenced by default: every mutation names the lead's current generation.
                # A pending successor may only recover and abandon; a native result's arrival is evidence.
                if state.get("authority") and args.action != "native-complete":
                    FENCE = AUTHORITY.Fence(
                        state["authority"]["team"],
                        args.lead_session,
                        args.lead_generation,
                        allow_pending=args.action in {"abandon", "recover"},
                        task_dir=directory,
                        store=state["authority"].get("store"),
                    )
                    args.authority_record = FENCE.record
                try:
                    if args.action == "dispatch":
                        output = dispatch(args, directory, state)
                    elif args.action == "recover":
                        output = recover(directory, state)
                    elif args.action == "review":
                        with task_json_lock(directory):
                            output = review(args, directory, state)
                    elif args.action == "reverify":
                        output = reverify(args, directory, state)
                    elif args.action == "abandon":
                        output = abandon(args, directory, state)
                    elif args.action == "extend":
                        with task_json_lock(directory):
                            output = extend(args, directory, state)
                    elif args.action == "show":
                        output = state
                    else:
                        with task_json_lock(directory):
                            output = host_action(args, directory, state)
                finally:
                    FENCE = None
        print(json.dumps(output, indent=2, ensure_ascii=True))
        return 0
    except (ValueError, OSError, RUNNER.RunnerError) as exc:
        print(f"coordinator: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
