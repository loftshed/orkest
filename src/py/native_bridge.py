"""Durable bridge between conductor-owned native tools and the shared audit.

The native host starts/waits/cancels its own tool. This process owns the worktree
lease and captures the audit while that tool is active; it never launches a peer
CLI. Its file wait consumes no model tokens.
"""

from __future__ import annotations

import datetime as dt
import importlib.util
import json
import os
import subprocess
import sys
import time
from pathlib import Path
from typing import Any


def process_identity(pid: int) -> str | None:
    # The command can change across exec() immediately after Popen. Birth time
    # remains stable and avoids treating that startup transition as PID reuse.
    proc = Path(f"/proc/{pid}/stat")
    if proc.is_file():
        try:
            fields = proc.read_text().rsplit(")", 1)[1].split()
            return "proc-start-ticks:" + fields[19]
        except (OSError, IndexError):
            return None
    result = subprocess.run(
        ["ps", "-p", str(pid), "-o", "lstart="],
        capture_output=True,
        text=True,
        check=False,
        env={**os.environ, "TZ": "UTC", "LC_ALL": "C"},
    )
    return result.stdout.strip() if result.returncode == 0 and result.stdout.strip() else None


ABANDONED_EXIT = 29


def process_state(run: dict[str, Any]) -> str:
    if not run.get("pid") or not run.get("process_identity"):
        return "unknown"
    current = process_identity(run["pid"])
    if current is None:
        return "exited"
    return "active" if current == run["process_identity"] else "pid_reused"


def start(directory: Path, run: dict[str, Any], runner: Any) -> None:
    folder = directory / "runs" / run["run_id"]
    with (
        runner.open_private_binary(folder / "guard.stdout") as stdout,
        runner.open_private_binary(folder / "guard.stderr") as stderr,
    ):
        child = subprocess.Popen(
            [sys.executable, str(Path(__file__)), str(directory), run["run_id"]],
            stdin=subprocess.DEVNULL,
            stdout=stdout,
            stderr=stderr,
            start_new_session=True,
        )
    run.update(pid=child.pid, process_identity=process_identity(child.pid), transport="native")
    until = time.monotonic() + 15
    while time.monotonic() < until:
        if (folder / "ready.json").exists():
            run["status"] = "reserved"
            run["native_instructions"] = {
                "dispatch": "Use the current host's native tool exactly once. Record its handle with native-attach before doing other work.",
                "deadline": "Host must stop its tool at the task deadline using native interruption; guard retains lease until terminal receipt.",
                "recovery": "Recover the native tool handle/event once; never spawn a replacement for an uncertain reservation.",
                "report": "Use the rendered brief and five report headings; save actual tool output for native-complete.",
                "completion_owner": "current_host",
                "communication": "Use the current host's native agent/thread tools for parent-worker communication; "
                "the run mailbox is only a fallback if native messaging is unavailable.",
                "brief_path": str(folder / "brief.md"),
            }
            run["native_instructions"]["settings"] = native_settings(run)
            if run.get("required_native_handle"):
                run["native_instructions"]["session"] = run["required_native_handle"]
                run["native_instructions"]["dispatch"] = (
                    "Resume the recorded session exactly once with the new brief; attach that same handle."
                )
            return
        if child.poll() is not None:
            raise ValueError("native audit guard exited before readiness; inspect guard.stderr")
        time.sleep(0.05)
    raise ValueError("native audit guard did not become ready; recover reservation before native dispatch")


def native_settings(run: dict[str, Any]) -> dict[str, Any]:
    """What to pass to the host's own tool, and how to report what it actually used."""
    provenance = run.get("settings_provenance") or {}
    resolved = provenance.get("resolved") or {}
    host = run.get("host") or run.get("engine")
    capabilities = {}
    try:
        spec = importlib.util.spec_from_file_location(
            "executor_handoff", Path(__file__).with_name("context_handoff.py")
        )
        if spec and spec.loader:
            handoff = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(handoff)
            capabilities = {
                name: handoff.host_capability(str(host), name)["status"]
                for name in ("request_model", "request_effort", "observe_settings", "intercept_launch")
            }
    except (OSError, ImportError, ValueError):
        capabilities = {}
    return {
        "model": resolved.get("model") or run.get("model"),
        "effort": resolved.get("effort"),
        "host_capabilities": capabilities,
        "observation": "Pass the model and effort above to the native tool where the host supports them. "
        'Report what the host itself used: "observed_settings": {"model", "effort", "source"} on native-attach, '
        "or observed_model/observed_effort on native-complete. Never copy the requested values as an observation.",
    }


def complete(directory: Path, state: dict[str, Any], run: dict[str, Any], packet: dict[str, Any], runner: Any) -> None:
    if not run.get("native_handle") or packet.get("native_handle") != run["native_handle"]:
        raise ValueError("completion must identify the exact attached native handle")
    if not packet.get("event_id") or not isinstance(packet["event_id"], str):
        raise ValueError("native completion requires the exact observed host event ID")
    if packet.get("terminal") is not True:
        raise ValueError("host must observe a terminal tool result before releasing the audit lease")
    folder = directory / "runs" / run["run_id"]
    result_path = Path(run["result_path"])
    if result_path.is_file():
        existing = json.loads(result_path.read_text())
        if existing.get("native_event_id") != packet["event_id"]:
            raise ValueError("native completion event differs from the persisted result")
        return
    if process_state(run) != "active":
        raise ValueError(
            "native guard is not active; preserve uncertainty and investigate, do not forge a completed audit"
        )
    request = folder / "completion.json"
    if request.exists() and json.loads(request.read_text()) != packet:
        raise ValueError("completion already reserved with different content")
    runner.write_json_atomic(request, packet)
    until = time.monotonic() + 60
    while time.monotonic() < until:
        if result_path.exists():
            return
        if process_state(run) != "active":
            raise ValueError("native guard exited without result; inspect artifacts and recover")
        time.sleep(0.1)
    raise ValueError("native verification still active; recover the same run, do not repeat native work")


def audit(
    state: dict[str, Any],
    run: dict[str, Any],
    ready: dict[str, Any],
    packet: dict[str, Any],
    runner: Any,
    support: Any,
    lease: int,
    ignored_before: dict[str, tuple[int, ...]] | None = None,
) -> dict[str, Any]:
    repository = Path(state["repository"])
    folder = Path(run["result_path"]).parent
    folder.mkdir(parents=True, exist_ok=True, mode=0o700)
    spec = json.loads((folder.parent / "task-spec.json").read_text())
    before, identity = ready["git_before"], ready["git_identity_before"]
    audit_paths = ready.get("audit_paths", spec.get("audit_paths", spec["track_paths"]))
    after_executor = runner.git_state(repository, audit_paths)
    identity_executor = runner.git_identity(repository)
    delta = runner.state_delta(before, after_executor)
    abandoned = packet.get("abandoned") is True
    if abandoned:
        # A later lead ended this run: record what the worktree holds, never verify or accept it.
        report, raw, extracted, violations, outcome = "", "", False, [], "failed"
        consultation = {"status": "not_requested", "request": None, "error": None}
    else:
        report_path = Path(packet["report_path"]).expanduser().resolve(strict=True)
        report = report_path.read_text(encoding="utf-8")
        raw, extracted = runner.extract_raw_final_report(report)
        violations = runner.report_contract_violations(raw, extracted)
        outcome = runner.parse_reported_outcome(raw, extracted)
        consultation = support.consultation_from_report(raw, outcome)
    if consultation["status"] == "invalid":
        violations.append("invalid_consultation_request")
    user_scope = spec.get("user_scope") if isinstance(spec.get("user_scope"), list) and spec.get("user_scope") else None
    allowed = list(dict.fromkeys(spec["allow_paths"] + spec["track_paths"]))
    if user_scope:
        allowed = support.intersect_repo_scope(allowed, user_scope)

    def changed_gates() -> list[str]:
        return [
            f"gate-edit:{path}"
            for path in ready.get("gate_files", [])
            if runner.gate_changed(
                repository / path,
                ready.get("gate_fingerprints", {}).get(path),
                releases=[repository / rule for rule in ready.get("released_paths", [])],
            )
        ]

    # Checked before any gate runs, so a gate program the worker changed is never executed.
    gate_violations = changed_gates()
    ignored_executor = runner.ignored_metadata(repository) if ignored_before is not None else None
    ignored_attempt = runner.ignored_changes(repository, ignored_before, after=ignored_executor)
    status, code = runner.classify_result(
        history_violations=runner.find_history_violations(identity, identity_executor),
        scope_violations=[*runner.find_scope_violations(delta, allowed, ignored_attempt), *gate_violations],
        timed_out=runner.deadline_remaining(state["deadline"]) <= 0,
        executor_exit_code=0 if packet.get("tool_status") == "completed" else 1,
        stdout_present=bool(report.strip()),
        report_extracted=extracted,
        expect_changes=bool(allowed),
        # A correction is judged with its implementation: the task as a whole must change something.
        workspace_changed=ready.get("task_git_before", before)["fingerprint"] != after_executor["fingerprint"]
        or bool(ignored_attempt),
        reported_outcome=outcome,
        report_contract_valid=not violations,
    )
    if abandoned and status not in {"history_violation", "scope_violation"}:
        status, code = "abandoned", ABANDONED_EXIT
    verification = runner.verification_summary(run["verification_commands"], status="skipped", skipped_reason=status)
    if status == "completed":
        verification = runner.run_verification_commands(
            run["verification_commands"],
            repo=repository,
            out_dir=folder,
            timeout_seconds=600,
            deadline=state["deadline"],
            lease=lease,
        )
    after, after_identity = (
        runner.git_state(repository, audit_paths),
        runner.git_identity(repository),
    )
    history = runner.find_history_violations(identity, after_identity)
    delta = runner.state_delta(before, after)
    ignored_after = (
        runner.ignored_metadata(repository)
        if ignored_before is not None and verification["completed_count"]
        else ignored_executor
    )
    ignored_final = runner.ignored_changes(repository, ignored_before, after=ignored_after)
    scope = runner.find_scope_violations(delta, allowed, ignored_final)
    scope = [*scope, *dict.fromkeys([*gate_violations, *changed_gates()])]
    if history:
        status, code = "history_violation", 21
    elif scope:
        status, code = "scope_violation", 22
    elif after["fingerprint"] != after_executor["fingerprint"] or ignored_after != ignored_executor:
        status, code = "verification_mutation", 26
    elif verification["status"] in {"failed", "timed_out"}:
        status, code = "verification_failed", 25
    usage = runner.bundled_module("usage").empty()
    usage["gaps"].append("native_host_did_not_expose_verified_provider_usage")
    extra: dict[str, Any] = {}
    if "protect_paths" in ready:
        # The guard never loops: a failed gate goes back to the host as the correction turn to send.
        corrector = runner.bundled_module("auto_correct")
        suggestion = None
        candidates = ready.get("gate_candidates", ready.get("gate_files", []))
        if status == "verification_failed" and run.get("auto_correct"):
            # The gates the host's correction turn must leave alone: named, pre-existing, unchanged so far,
            # and every explicit protect_paths entry.
            derived = [path for path in candidates if path not in delta["changed_paths"]]
            released_paths = ready.get("released_paths", [])
            gates = [
                path
                for path in dict.fromkeys([*derived, *ready.get("protect_paths", [])])
                if not corrector.released(path, released_paths)
            ]
            suggestion = corrector.correction_message(corrector.failed_command(verification), verification, gates=gates)
        extra["auto_correct"] = {
            "max_rounds": run["auto_correct"],
            "source": (run.get("auto_correct_source") or "cli") if run["auto_correct"] else None,
            "mode": "native",
            "rounds_used": 0,
            "outcome": "handed_to_host" if suggestion else "not_needed",
            "suggested_correction": suggestion,
            "gate_candidates": list(candidates),
            "protect_paths": list(ready.get("protect_paths", [])),
            "protect_fingerprints": ready["protect_fingerprints"],
            "released_paths": ready["released_paths"],
        }
    return {
        "schema": runner.RESULT_SCHEMA,
        "runner_version": "1.0",
        "status": status,
        "task_outcome": "completed" if outcome == "complete" else outcome,
        "exit_code": code,
        "repository": state["repository"],
        "engine": run["engine"],
        "model": run["model"],
        "requested_model": run["model"],
        "resolved_model": packet.get("observed_model"),
        "effort": {
            "requested": run.get("effort"),
            "bound": run.get("effort"),
            "observed": packet.get("observed_effort"),
            "binding": "host_native_tool",
        },
        "variant": run.get("variant"),
        "billing_mode": run["billing_mode"],
        "session_id": packet.get("native_handle"),
        "native_event_id": packet["event_id"],
        "resume_token": run["run_id"],
        "transport": "native",
        "mailbox": run.get("mailbox"),
        "git_before": before,
        **({"task_git_before": ready["task_git_before"]} if "task_git_before" in ready else {}),
        "git_identity_before": identity,
        "git_after_executor": after_executor,
        "git_after": after,
        "git_identity_after": after_identity,
        "run_delta": delta,
        "workspace_changed": bool(delta.get("changed", delta.get("changed_paths")) or ignored_final),
        "scope_violations": scope,
        "history_violations": history,
        "tracked_paths": spec["track_paths"],
        "audit_paths": audit_paths,
        "allowed_paths": allowed,
        **({"user_scope": list(user_scope)} if user_scope else {}),
        "verification_commands": run["verification_commands"],
        "verification": verification,
        "report_extracted": bool(raw),
        "report_contract_valid": not violations,
        "report_contract_violations": violations,
        "reported_outcome": outcome,
        "final_message": runner.bound_final_message(raw),
        "consultation": consultation,
        "usage": usage,
        "finished_at": runner.utc_now(),
        "started_at": run["reserved_at"],
        "duration_seconds": (
            dt.datetime.now(dt.UTC) - dt.datetime.fromisoformat(run["reserved_at"].replace("Z", "+00:00"))
        ).total_seconds(),
        "native_receipt": packet,
        "permission_basis": "existing_host_authority; unchanged_by_bridge",
        **extra,
    }


def main() -> None:
    directory, run_id = Path(sys.argv[1]), sys.argv[2]
    spec = importlib.util.spec_from_file_location("native_runner", Path(__file__).with_name("run_agent.py"))
    runner = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(runner)
    support = runner.bundled_module("execution_support")
    state = json.loads((directory / "task.json").read_text())
    run = next(value for value in state["runs"] if value["run_id"] == run_id)
    folder = directory / "runs" / run_id
    repository = Path(state["repository"])
    task = json.loads((folder / "task-spec.json").read_text())
    task_scope = task.get("user_scope") if isinstance(task.get("user_scope"), list) and task.get("user_scope") else None
    planned_scope = list(dict.fromkeys(task["allow_paths"] + task["track_paths"]))
    if task_scope:
        planned_scope = support.intersect_repo_scope(planned_scope, task_scope)
    with support.workspace_lease(repository, runner.default_agent_cache_dir(), read_only=not planned_scope) as lease:
        if not run.get("resume_result") and planned_scope:
            runner.bundled_module("repo_env").bootstrap_worktree_env(repository, overwrite=False)
        identity = runner.git_identity(repository)
        audit_paths = task.get("audit_paths", task["track_paths"])
        baseline = previous = None
        if run.get("resume_result"):
            baseline = previous = json.loads(Path(run["resume_result"]).read_text())
            support.validate_resume(
                previous,
                {
                    "repository": str(repository),
                    "session_id": run["required_native_handle"],
                    "engine": run["engine"],
                    "model": run["model"],
                    "user_scope": task_scope,
                },
            )
            if planned_scope and not previous.get("allowed_paths"):
                raise ValueError("a read-only session cannot resume with write access")
            if (
                previous["git_after"]["fingerprint"]
                != runner.git_state(repository, previous.get("audit_paths", previous["tracked_paths"]))["fingerprint"]
                or previous["git_identity_after"] != identity
            ):
                raise ValueError("native correction workspace differs from the prior audited result")
        # A continue resumes the session, but starts its own scope, gates and change baseline.
        if run["kind"] == "continue":
            previous = None
        elif previous:
            audit_paths = list(dict.fromkeys([*previous.get("audit_paths", previous["tracked_paths"]), *audit_paths]))
        if task_scope:
            paths = runner.bundled_module("repo_paths")
            paths.check_audit_boundaries(audit_paths, task_scope)
            paths.check_scoped_paths(repository, audit_paths)
        runner.bundled_module("repo_paths").check_audit_boundaries(audit_paths, planned_scope)
        before = runner.git_state(repository, audit_paths)
        ignored_before = runner.ignored_metadata(repository) if task_scope else None
        ready = {
            "audit_paths": audit_paths,
            "run_id": run_id,
            "git_before": before,
            "git_identity_before": identity,
            "pid": os.getpid(),
            "process_identity": process_identity(os.getpid()),
            "ready_at": runner.utc_now(),
        }
        if previous is not None and (task_before := previous.get("task_git_before") or previous.get("git_before")):
            ready["task_git_before"] = task_before
        saved_state = (previous or {}).get("auto_correct") or {}
        if run.get("auto_correct") or saved_state:
            corrector = runner.bundled_module("auto_correct")
            earlier_steers = ((previous or {}).get("steering") or {}).get("steers") or []
            changed_before_resume = (
                set(runner.state_delta(ready.get("task_git_before", before), before)["changed_paths"])
                if previous is not None
                else set()
            )
            protection = corrector.protection_state(
                repo=repository,
                verify_commands=run["verification_commands"],
                protect_entries=task.get("protect_paths", []),
                saved=saved_state,
                earlier_steers=earlier_steers,
                is_resume=previous is not None,
                changed_paths_before_resume=changed_before_resume,
                gate_fingerprint=runner.gate_fingerprint,
                enforce_on_first_turn=False,
            )
            candidates = protection["gate_candidates"]
            ready["gate_candidates"] = list(candidates)
            ready["protect_paths"] = list(protection["protect_paths"])
            ready["protect_fingerprints"] = protection["protect_fingerprints"]
            ready["released_paths"] = protection["released_paths"]
            # The implementation captures the task baseline. A correction checks it from its first turn.
            ready["gate_files"] = protection["gate_files"]
            ready["gate_fingerprints"] = {
                path: ready["protect_fingerprints"][path]
                if path in ready["protect_fingerprints"]
                else runner.gate_fingerprint(repository / path)
                for path in ready["gate_files"]
            }
        ready_path = folder / "ready.json"
        with runner.resume_handoff(baseline, ready=ready_path):
            runner.write_json_atomic(ready_path, ready)
        while not (folder / "completion.json").exists():
            if runner.deadline_remaining(state["deadline"]) <= 0 and not (folder / "deadline.json").exists():
                runner.write_json_atomic(
                    folder / "deadline.json",
                    {"run_id": run_id, "action": "host_interrupt_required", "at": runner.utc_now()},
                )
            time.sleep(0.2)
        packet = json.loads((folder / "completion.json").read_text())
        result = audit(state, run, ready, packet, runner, support, lease, ignored_before)
        runner.write_run_result(Path(run["result_path"]), result)


if __name__ == "__main__":
    main()
