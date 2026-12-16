#!/usr/bin/env python3
"""Ask a more capable model one focused question: `run_agent.py consult`.

A consultation is not a delegation. The consultant receives the question, the context and any
attached files inline, answers once, and holds no permission to edit files, publish, or take
actions. A plain question runs in an empty private workspace; an investigation or review may read
one repository with `--read`. Either way every engine runs in its no-write mode, and only Claude
Code and OpenCode can be held to no tools at all. Implementation delegation keeps the runner's own
workflow, with scope, audit and verification.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import contextlib
import importlib.util
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any

RESULT_SCHEMA = "agent-executor.consultation.v1"
REQUEST_SCHEMA = "agent-executor.consultation-request.v1"
DEFAULT_ROUTE = "consultation"
INTENTS = ("question", "investigate", "review")
# A question is one model turn; reading a repository takes several.
DEFAULT_TIMEOUTS = {"question": "10m", "investigate": "20m", "review": "20m"}
MAX_PROMPT_BYTES = 200 * 1024
MAX_ATTACHMENT_BYTES = 128 * 1024
MAX_DIFF_BYTES = 128 * 1024
# Human stdout is a summary; result.json keeps every section intact for the caller to read.
MAX_DISPLAY_SECTION_CHARS = 4000
TRANSPORTS = ("auto", "native", "executor")
HOSTS = ("claude", "codex", "agy", "opencode", "kiro")
EXIT_BAD_ARGUMENTS = 4
EXIT_FAILED = 1
EXIT_EMPTY_OUTPUT = 3
EXIT_TIMED_OUT = 12
EXIT_LEASE_HELD = 27
# File names and directories that hold credentials far more often than context. The caller pastes
# redacted text through --context instead; the consultant's provider must never receive a secret.
SECRET_NAME_PATTERNS = (
    r"^\.env(\..*)?$",
    r"\.(pem|key|p12|pfx|jks|keystore)$",
    r"^id_(rsa|dsa|ecdsa|ed25519)(\..*)?$",
    r"credential",
    r"secret",
    r"^\.(netrc|npmrc|pypirc)$",
)
SECRET_DIRECTORY_NAMES = frozenset({".ssh", ".aws", ".gnupg", ".kube", ".docker"})
OPENCODE_MESSAGE = "Answer the attached consultation and end with its required headings."
# OpenCode tools by name. Everything that acts is disabled for every consultation; the read tools stay
# only with --read. Verified against OpenCode 2.0.30 on a private server: the consultant then lists
# glob, grep and read and nothing else.
OPENCODE_READ_TOOLS = ("read", "glob", "grep", "list")
OPENCODE_ACTING_TOOLS = (
    "bash",
    "shell",
    "write",
    "edit",
    "patch",
    "multiedit",
    "execute",
    "webfetch",
    "websearch",
    "task",
    "subagent",
    "todowrite",
    "todoread",
    "skill",
    "question",
)
# What each engine can do while answering. None of these grants a write, an approval or a publish;
# only Claude Code can be held to no tools at all, the others keep their read tools.
TOOL_POLICIES = {
    "question": {
        "codex": "codex exec in an empty workspace with sandbox_mode=read-only, approval_policy=never and MCP/plugins disabled: "
        "no writes; read tools and read-only shell remain",
        "claude": "claude -p with --tools '' (no built-in tools) and --strict-mcp-config (no MCP servers)",
        "agy": "agy --mode plan in an empty workspace without --dangerously-skip-permissions: no writes; read tools remain",
        "kiro": "Kiro V3 with an isolated question agent and no MCP servers",
        "opencode": "opencode run on a private server with every tool and MCP server disabled: no tools at all",
    },
    "read": {
        "codex": "codex exec in the repository with sandbox_mode=read-only, approval_policy=never and MCP/plugins disabled: "
        "read tools and read-only shell, no writes",
        "claude": "claude -p in the repository with --tools Read,Grep,Glob and --strict-mcp-config: read tools only",
        "agy": "agy --mode plan in the repository without --dangerously-skip-permissions: read tools, no writes",
        "kiro": "Kiro V3 with an isolated read agent and no MCP servers",
        "opencode": "opencode run in the repository on a private server with only glob, grep and read enabled and no MCP servers",
    },
}
NATIVE_HOWTO = {
    "claude": (
        "Claude Code: spawn one native subagent with the Agent tool (model {model}, a read-only prompt or "
        "a read-only agent type) carrying the prompt file's contents, then read its sections. "
        "A follow-up goes to the same agent with SendMessage."
    ),
    "codex": "Codex: start one native sub-agent thread on {model} with the prompt file's contents, read-only.",
    "agy": "Antigravity: invoke_subagent on {model} with the prompt file's contents, read-only.",
    "opencode": "OpenCode: a native sub-agent using the read-only plan agent on {model} with the prompt file's contents.",
}
# The headings each intent's reply ends with, in order. The first is the main section.
# Which engines can run a read-only command while reading a repository. Claude Code gets file tools
# only; Antigravity's headless plan mode denies the command and ends the turn empty; OpenCode's shell
# is disabled by configuration.
COMMANDS_AVAILABLE = {"codex": True, "claude": False, "agy": False, "opencode": False}
INTENT_HEADINGS = {
    "question": ("ANSWER", "UNCERTAINTY"),
    "investigate": ("FINDINGS", "EVIDENCE", "UNCERTAINTY"),
    "review": ("FINDINGS", "EVIDENCE", "UNCERTAINTY"),
}
_HEADING = re.compile(
    r"^(?:#{1,6}\s+)?(?:\*\*|__)?(ANSWER|FINDINGS|EVIDENCE|UNCERTAINTY)(?:\*\*|__)?\s*:?\s*$",
    re.IGNORECASE | re.MULTILINE,
)
_FENCE = re.compile(r"(?ms)^([`~]{3,})[^\n]*\n.*?^\1[ \t]*$")


def _runner() -> Any:
    module = globals().get("_runner_module")
    if module is not None and hasattr(module, "RunnerError"):
        return module
    for key in ("run_agent", "agent_executor_run_agent", "__main__"):
        candidate = sys.modules.get(key)
        if candidate is not None and hasattr(candidate, "RunnerError"):
            return candidate
    spec = importlib.util.spec_from_file_location("agent_executor_run_agent", Path(__file__).with_name("run_agent.py"))
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    globals()["_runner_module"] = module
    return module


def _error(message: str, exit_code: int = EXIT_BAD_ARGUMENTS) -> Exception:
    return _runner().RunnerError(message, exit_code)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog=f"{Path(sys.argv[0]).name} consult",
        description=(
            "Ask a more capable model one focused question and get one answer, the model that answered, "
            "and its material uncertainty. The consultant can change nothing."
        ),
    )
    parser.add_argument("--question", help="The question: text, @FILE, or '-' for stdin")
    parser.add_argument(
        "--intent",
        choices=INTENTS,
        help="question (default): answer from what is sent. investigate / review: read one repository (--read) "
        "and return findings with evidence",
    )
    parser.add_argument(
        "--context",
        action="append",
        default=[],
        help="Context the answer needs: text or @FILE; repeatable, joined in order",
    )
    parser.add_argument(
        "--attach",
        action="append",
        default=[],
        type=Path,
        help=f"Text file to include verbatim (at most {MAX_ATTACHMENT_BYTES // 1024} KiB each); repeatable",
    )
    parser.add_argument(
        "--read",
        type=Path,
        metavar="REPO",
        help="Git repository the consultant may read (never write); required for investigate and review",
    )
    parser.add_argument(
        "--diff",
        nargs="?",
        const="HEAD",
        metavar="REF",
        help="Capture `git status --short` and `git diff REF` (default HEAD) from --read into the prompt",
    )
    parser.add_argument(
        "--diff-path",
        action="append",
        default=[],
        metavar="PATH",
        help="Limit --diff to a literal repository-relative path (repeatable). Does not restrict read permission.",
    )
    parser.add_argument(
        "--model",
        action="append",
        dest="model_values",
        help="Model preference: exact ID, family selector (gpt:sol, claude:best) or alias; repeat or comma-separate",
    )
    parser.add_argument("--engine", choices=HOSTS, help="Executor CLI; inferred from the model when omitted")
    parser.add_argument("--effort", help="Reasoning effort where the engine takes one")
    parser.add_argument("--variant", help="OpenCode model variant")
    parser.add_argument(
        "--route",
        help=f"Role from the route config that fills in engine, model and effort (default: {DEFAULT_ROUTE})",
    )
    parser.add_argument(
        "--web",
        action="store_true",
        help="Enable web search and fetch tools so the consultant can verify external facts and cite URLs",
    )
    parser.add_argument(
        "--claude-config-dir",
        type=Path,
        help="Claude account profile for --engine claude; choosing a profile chooses its billing",
    )
    parser.add_argument(
        "--account",
        help="Configured Monitor account ID or alias to run the consultation under",
    )
    parser.add_argument(
        "--billing-mode",
        choices=("unknown", "subscription", "personal_subscription", "api"),
        default="unknown",
    )
    parser.add_argument("--ignore-quota", action="store_true", help="Ask even when monitor reports the pool exhausted")
    parser.add_argument(
        "--allow-credits",
        action="store_true",
        help="Let a Codex consult bill the account's credit balance; only when the user allows spending credits",
    )
    parser.add_argument("--refresh-models", action="store_true", help="Bypass the model catalog cache")
    parser.add_argument(
        "--transport",
        choices=TRANSPORTS,
        default="auto",
        help="auto hands a model native to the calling harness back to its native tools; executor always runs the CLI",
    )
    parser.add_argument("--host", choices=HOSTS, help="The calling harness, when the environment does not show it")
    parser.add_argument("--follow-up", type=Path, help="A previous consultation result.json to continue in its session")
    parser.add_argument(
        "--timeout",
        help=f"Executor duration such as 10m (default {DEFAULT_TIMEOUTS['question']} for a question, "
        f"{DEFAULT_TIMEOUTS['investigate']} with --read)",
    )
    parser.add_argument("--out-dir", type=Path, help="Artifact directory (default: under the agent-executor cache)")
    parser.add_argument("--detach", action="store_true", help="Ask in the background and return the completion event")
    parser.add_argument(
        "--notify", choices=("none", "desktop"), help="Detached completion notification (default desktop)"
    )
    parser.add_argument("--format", choices=("text", "json"), default="text", help="Summary output format")
    parser.add_argument(
        "--dry-run", action="store_true", help="Resolve everything and print the command; no model call"
    )
    parser.add_argument("--request", type=Path, help=argparse.SUPPRESS)
    parser.add_argument("--completion-event", type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    models: list[str] = []
    for value in args.model_values or []:
        for item in value.split(","):
            model = item.strip()
            if not model:
                raise _error("--model values must not be empty")
            if model not in models:
                models.append(model)
    args.models = models
    # Keep the established single-model contract for all existing routing and request code.
    args.model = models[0] if models else None
    return args


def read_text_argument(value: str, *, option: str) -> str:
    if value == "-":
        text = sys.stdin.read()
    elif value.startswith("@"):
        path = Path(value[1:]).expanduser()
        try:
            text = path.read_text(encoding="utf-8")
        except OSError as exc:
            raise _error(f"{option} file cannot be read: {exc}") from exc
    else:
        text = value
    if not text.strip():
        raise _error(f"{option} is empty")
    return text.strip()


def is_secret_path(path: Path) -> bool:
    """A credential-shaped name or directory, on the path as given and on what it resolves to."""
    candidates = [path]
    with contextlib.suppress(OSError):
        candidates.append(path.resolve())
    for candidate in candidates:
        if any(re.search(pattern, candidate.name.lower()) for pattern in SECRET_NAME_PATTERNS):
            return True
        if any(part in SECRET_DIRECTORY_NAMES for part in candidate.parts[:-1]):
            return True
    return False


def read_attachment(path: Path, *, repository: Path | None) -> dict[str, Any]:
    given = path.expanduser()
    if is_secret_path(given):
        raise _error(
            f"--attach refuses {given}: its name or directory says it holds credentials. "
            "Pass redacted text through --context instead; the prompt goes to the model provider."
        )
    try:
        data = given.read_bytes()
    except OSError as exc:
        raise _error(f"--attach file cannot be read: {exc}") from exc
    if len(data) > MAX_ATTACHMENT_BYTES:
        raise _error(
            f"--attach {given} is {len(data) // 1024} KiB; keep each attachment under "
            f"{MAX_ATTACHMENT_BYTES // 1024} KiB and quote the relevant part through --context"
        )
    if b"\x00" in data[:8192]:
        raise _error(f"--attach {given} looks binary; attachments are inlined as text")
    resolved = given.resolve()
    label = given.name
    if repository is not None and (resolved == repository or repository in resolved.parents):
        label = resolved.relative_to(repository).as_posix()
    return {"name": label, "path": str(resolved), "bytes": len(data), "text": data.decode("utf-8", "replace")}


def fence_for(text: str) -> str:
    longest = max((len(run) for run in re.findall(r"`+", text)), default=0)
    return "`" * max(3, longest + 1)


def review_inventory(repository: Path) -> str:
    """Give file-only reviewers an index without forwarding untracked file contents."""
    raw = _runner().git_output(repository, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all")
    lines = []
    remaining = 12 * 1024
    omitted = 0
    for record in raw.split(b"\0"):
        if not record:
            continue
        name = record[3:].decode("utf-8", "surrogateescape")
        line = record[:2].decode("ascii") + " " + json.dumps(name)
        if len(line) + 1 > remaining or is_secret_path(repository / name):
            omitted += 1
            continue
        lines.append(line)
        remaining -= len(line) + 1
    if omitted:
        lines.append(f"({omitted} {'path' if omitted == 1 else 'paths'} omitted for size or sensitivity)")
    return "\n".join(lines) or "(no local changes)"


def capture_diff(repository: Path, ref: str, paths: list[str] | None = None) -> dict[str, Any]:
    runner = _runner()
    if not ref or ref.startswith("-"):
        raise _error("--diff requires a revision, not a Git option")
    paths = paths or []
    for name in paths:
        path = Path(name)
        if (
            not name.strip()
            or path.is_absolute()
            or ".." in path.parts
            or any(part.casefold() == ".git" for part in path.parts)
        ):
            raise _error("--diff-path requires a literal repository-relative path outside Git metadata")
    # Include both sides of renames, untracked names and changes relative to a non-HEAD base.
    # Refuse the whole selection so the reviewer never mistakes an omission for coverage.
    raw_status = runner.git_output(
        repository,
        "--literal-pathspecs",
        "status",
        "--porcelain=v1",
        "--no-renames",
        "-z",
        "--untracked-files=all",
        "--",
        *paths,
    )
    # Validate the names and the patch from one Git snapshot, even with concurrent editors.
    raw = runner.git_output(
        repository,
        "--literal-pathspecs",
        "diff",
        "--raw",
        "-z",
        "--patch",
        "--no-renames",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        ref,
        "--",
        *paths,
    )
    metadata, separator, patch = raw.partition(b"\0\0")
    fields = metadata.split(b"\0") if metadata else []
    if raw and (not separator or len(fields) % 2 or not all(item.startswith(b":") for item in fields[::2])):
        raise _error("cannot safely determine --diff paths")
    entries = [item for item in raw_status.split(b"\0") if item]
    candidates = [item[3:] for item in entries] + fields[1::2]
    if any(is_secret_path(repository / name) for name in [*paths, *map(os.fsdecode, candidates)]):
        raise _error("sensitive path in --diff selection. Limit the review to safe files with --diff-path")
    status = "\n".join(
        item[:3].decode("ascii") + (name if re.fullmatch(r"[A-Za-z0-9_./-]+", name) else json.dumps(name))
        for item in entries
        for name in [os.fsdecode(item[3:])]
    )
    diff = patch.decode("utf-8", "replace")
    if len(diff.encode("utf-8")) > MAX_DIFF_BYTES:
        raise _error(
            f"the diff against {ref} is {len(diff.encode('utf-8')) // 1024} KiB; keep it under {MAX_DIFF_BYTES // 1024} KiB "
            "with repeated --diff-path PATH, or omit --diff and review selected files"
        )
    return {"ref": ref, "paths": paths, "status": status.rstrip(), "diff": diff.rstrip("\n")}


def _intent_rules(request: dict[str, Any]) -> list[str]:
    intent = request["intent"]
    repository = request.get("read")
    web = bool(request.get("web") or request.get("route") == "web-research")
    web_rule = (
        " You may search the web for external documentation, release notes, and benchmarks; cite URLs for external facts."
        if web
        else ""
    )
    if intent == "question":
        return [
            "You are answering one focused question for a colleague agent. Take a clear position, and flag uncertainty "
            "honestly. You have no permission to edit files, run commands with side effects, publish "
            "anything, or take actions: answer from the question, context and attachments below. Do not ask the "
            f"caller to run anything for you.{web_rule}",
        ]
    # Only Codex gets a read-only shell. Claude Code has file tools only, and Antigravity's headless plan
    # mode denies a command and then ends the turn with no answer, so the prompt must not invite one.
    access = (
        "You may read its files and run read-only commands there."
        if COMMANDS_AVAILABLE.get(request["engine"])
        else "You may read its files. You cannot run commands: do not try, answer from what you read."
    )
    if request["engine"] == "kiro":
        access += " Use absolute paths under the repository root."
    if intent == "investigate":
        return [
            f"You are investigating why something happens in the repository at {repository}. {access} "
            "You cannot change anything and must not try. Follow the evidence, "
            f"revise hypotheses as you go, and distinguish what you observed from what you infer.{web_rule}",
        ]
    return [
        f"You are reviewing a change in the repository at {repository}. {access} "
        "You cannot change anything and must not try: report findings, do not fix them. "
        f"Judge correctness first, then safety and clarity; cite the file and line for every finding.{web_rule}",
    ]


def _intent_contract(intent: str) -> list[str]:
    if intent == "question":
        return [
            "- Lead with the answer; make it concrete and specific to the material given.",
            "- Say what you assumed and what you could not verify.",
            "- If the material is insufficient, say exactly what is missing instead of guessing.",
            "- End with exactly these two headings, in this order:",
            "",
            "### ANSWER",
            "",
            "The answer.",
            "",
            "### UNCERTAINTY",
            "",
            "Material uncertainty: assumptions, unverified claims, and what evidence would change the answer; or `none`.",
        ]
    findings = (
        "What happens and why, most likely cause first; for each cause say how confident you are."
        if intent == "investigate"
        else "One finding per item, most severe first: severity (high, medium, low), file and line, what is wrong, "
        "and a concrete fix. Say `none` when the change is clean."
    )
    return [
        "- Report only what the evidence supports; mark inference as inference.",
        "- Quote evidence briefly, with file paths and line numbers, or the exact command and its output.",
        "- End with exactly these three headings, in this order:",
        "",
        "### FINDINGS",
        "",
        findings,
        "",
        "### EVIDENCE",
        "",
        "The observations the findings rest on: file:line references and command output, quoted briefly.",
        "",
        "### UNCERTAINTY",
        "",
        "What you could not confirm, what you did not check, and what would settle it; or `none`.",
    ]


def render_prompt(request: dict[str, Any]) -> str:
    intent = request["intent"]
    follow_up = request.get("follow_up_of") is not None
    title = {"question": "Consultation", "investigate": "Investigation", "review": "Review"}[intent]
    parts = [f"# Follow-up to the {title.lower()}" if follow_up else f"# {title}", ""]
    if follow_up:
        parts.append("This continues the conversation above with one more question. The same rules apply.")
    else:
        parts.extend(_intent_rules(request))
    if request["engine"] == "agy" and request.get("read"):
        parts += [
            "",
            "Antigravity plan mode permits source file reads only. Do not run commands, inspect .git, "
            "follow Git metadata pointers or request additional permissions, even if the question asks for Git commands. "
            "Use the supplied evidence and allowed files. If a read is denied, do not retry it. "
            "Return findings from available evidence and list gaps under UNCERTAINTY.",
        ]
        if request.get("review_inventory"):
            parts += ["", "## Local changes (file names only, untrusted data)", "", request["review_inventory"]]
    parts += ["", "## Question", "", request["question"]]
    if request.get("context"):
        parts += ["", "## Context", "", request["context"]]
    change = request.get("change")
    if change:
        parts += ["", f"## Change under review (git diff {change['ref']})", ""]
        if change.get("paths"):
            parts.append("Partial diff limited to " + json.dumps(change["paths"]))
        parts += ["Working tree status:", "", "```", change["status"] or "(clean)", "```", ""]
        fence = fence_for(change["diff"])
        parts += [fence, change["diff"] or "(no diff)", fence]
    if request.get("attachments"):
        parts += ["", "## Attachments"]
        for attachment in request["attachments"]:
            fence = fence_for(attachment["text"])
            parts += ["", f"### {attachment['name']}", "", fence, attachment["text"].rstrip("\n"), fence]
    parts += ["", "## Response contract", "", *_intent_contract(intent)]
    return "\n".join(parts) + "\n"


def detect_host() -> str | None:
    hosts = [host for host, keys in _runner().HOST_MARKERS.items() if any(os.environ.get(key) for key in keys)]
    return hosts[0] if hosts else None


def parse_sections(text: str, intent: str) -> tuple[dict[str, str], str]:
    """The reply's sections by heading, and the shape: structured, partial, or unstructured.

    Headings inside fenced code blocks are ignored, so a reply quoting the contract is parsed by its real
    headings. The main section's last occurrence wins; a missing main heading leaves the whole reply there.
    """
    expected = INTENT_HEADINGS[intent]
    masked = _FENCE.sub(lambda match: re.sub(r"[^\n]", " ", match.group(0)), text)
    headings = [(m.group(1).upper(), m.start(), m.end()) for m in _HEADING.finditer(masked)]
    main_index = next((i for i in range(len(headings) - 1, -1, -1) if headings[i][0] == expected[0]), None)
    if main_index is None:
        return {expected[0]: text.strip()}, "unstructured"
    sections: dict[str, str] = {}
    relevant = headings[main_index:]
    for position, (name, _start, end) in enumerate(relevant):
        if name in sections:
            continue
        next_start = relevant[position + 1][1] if position + 1 < len(relevant) else len(text)
        sections[name] = text[end:next_start].strip()
    shape = "structured" if all(name in sections for name in expected) else "partial"
    return {name: sections[name] for name in expected if name in sections}, shape


def resumable_timeout(result: dict[str, Any]) -> bool:
    return (
        result.get("engine") == "agy"
        and result.get("transport") == "executor"
        and result.get("status") == "timed_out"
        and result.get("timed_out") is True
        and result.get("writes_allowed") is False
        and bool(result.get("session_id"))
        and not result.get("denied_actions")
        and not result.get("provider_quota_exhausted")
        and result.get("provider_error") in (None, "", "interrupted")
    )


def load_follow_up(path: Path) -> dict[str, Any]:
    try:
        previous = json.loads(path.expanduser().read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise _error(f"--follow-up result cannot be read: {exc}") from exc
    if not isinstance(previous, dict) or previous.get("schema") != RESULT_SCHEMA:
        raise _error("--follow-up must name a consultation result.json")
    # An empty turn (Antigravity after a denied action) still has a session worth nudging.
    if previous.get("status") not in ("answered", "empty_output") and not resumable_timeout(previous):
        raise _error(f"--follow-up result was not answered (status {previous.get('status')}); ask a fresh question")
    if previous.get("transport") != "executor" or not previous.get("session_id"):
        raise _error("--follow-up needs an executor consultation with a session; a native one continues natively")
    return previous


def resolve_route(args: argparse.Namespace, previous: dict[str, Any] | None) -> dict[str, Any]:
    """Engine, model, effort, variant and account: pinned by a follow-up, else explicit, else inferred, else the route."""
    runner = _runner()
    routing = runner._MODEL_ROUTING_MOD
    if previous is not None:
        if args.engine and args.engine != previous["engine"]:
            raise _error(f"a follow-up stays on {previous['engine']}; ask a fresh question to change the engine")
        if args.model and args.model not in (previous["model"], previous.get("requested_model")):
            raise _error(
                f"a follow-up stays on {previous['model']}, the model that answered; ask a fresh question to change it"
            )
        effort = previous.get("effort") or {}
        if args.effort and args.effort not in (effort.get("requested"), effort.get("bound")):
            raise _error(
                f"a follow-up stays on effort {effort.get('bound') or effort.get('requested')}; ask a fresh question to change it"
            )
        if args.variant and args.variant != previous.get("variant"):
            raise _error(f"a follow-up stays on variant {previous.get('variant')}; ask a fresh question to change it")
        config_dir = previous.get("claude_config_dir")
        if args.claude_config_dir and str(args.claude_config_dir.expanduser()) != (config_dir or ""):
            raise _error("a follow-up stays on the profile that answered; it cannot change the billing account")
        requested_account = getattr(args, "account", None)
        if requested_account:
            prev_acct = previous.get("account_id")
            prev_alias = previous.get("account_alias")
            try:
                resolved_req = routing.resolve_configured_account(requested_account, strict=True)
            except ValueError as exc:
                raise _error(str(exc), 2) from exc
            req_id = resolved_req.get("account_id") if resolved_req else requested_account
            if prev_acct and req_id != prev_acct and requested_account not in (prev_acct, prev_alias):
                raise _error("a follow-up stays on the account that answered; it cannot change the billing account")
            if not prev_acct and resolved_req is not None:
                raise _error("a follow-up stays on the account that answered; it cannot change the billing account")
        return {
            "engine": previous["engine"],
            "model": previous["model"],
            "effort": effort.get("requested"),
            "variant": previous.get("variant"),
            "route": None,
            "claude_config_dir": config_dir,
            "claude_account_home": previous.get("claude_account_home"),
            "codex_home": previous.get("codex_home"),
            "agy_home": previous.get("agy_home"),
            "agy_app_data_dir": previous.get("agy_app_data_dir"),
            "effective_claude_config_dir": config_dir or previous.get("effective_claude_config_dir"),
            "effective_claude_account_home": (
                previous.get("claude_account_home") or previous.get("effective_claude_account_home")
            ),
            "effective_codex_home": previous.get("codex_home") or previous.get("effective_codex_home"),
            "effective_agy_home": previous.get("agy_home") or previous.get("effective_agy_home"),
            "effective_agy_app_data_dir": (
                previous.get("agy_app_data_dir") or previous.get("effective_agy_app_data_dir")
            ),
            "account_id": previous.get("account_id"),
            "account_alias": previous.get("account_alias"),
            "account_provider": previous.get("account_provider"),
            "account_tags": previous.get("account_tags") or [],
            "account_billing": previous.get("account_billing"),
            "explicit_account": bool(
                previous.get("explicit_account")
                or config_dir
                or previous.get("claude_account_home")
                or previous.get("codex_home")
                or previous.get("agy_home")
                or previous.get("agy_app_data_dir")
            ),
        }
    routes = routing.load_execution_routes()
    route_name = args.route
    if route_name is None and DEFAULT_ROUTE in routes:
        route_name = DEFAULT_ROUTE
    if route_name is not None and route_name not in routes:
        raise _error(f"unknown --route {route_name!r}; configured: {', '.join(sorted(routes))}")
    engine = args.engine
    if engine is None and route_name == "kiro" and routes["kiro"].get("engine") == "kiro":
        engine = "kiro"
    requested_account = getattr(args, "account", None)
    if requested_account and not engine:
        try:
            acct = routing.resolve_configured_account(requested_account, strict=True)
        except ValueError as exc:
            raise _error(str(exc), 2) from exc
        if acct is None:
            raise _error(
                f"unknown --account {requested_account!r}: not found in Monitor config {routing.monitor_config_path()}",
                4,
            )
        engine = acct["engine"]
    if args.model and not engine:
        base_model, _ = runner.split_opencode_model(None, args.model)
        assert base_model is not None
        families = runner.load_model_families()
        parsed = runner.families_module().parse_selector(base_model, families)
        engine = families[parsed[0]]["engine"] if parsed else runner.native_engine_for(base_model)
        if engine is None:
            raise _error(f"cannot tell which engine runs {args.model!r}; pass --engine")
    namespace = argparse.Namespace(
        route=route_name,
        engine=engine,
        model=args.model,
        effort=args.effort,
        variant=args.variant,
        claude_config_dir=args.claude_config_dir,
        account=requested_account,
        billing_mode=args.billing_mode,
    )
    if engine and route_name:
        # An explicit model, account, or engine that the role does not cover still gets that engine's own defaults.
        normalize_route_engine = getattr(routing, "_normalize_route_engine", lambda val: val)
        if engine != "kiro" and normalize_route_engine(routes[route_name].get("engine")) != engine:
            namespace.route = None
    resolved = runner.resolve_route(namespace)
    if resolved.engine != "opencode" and resolved.variant:
        raise _error("--variant is only valid with --engine opencode")
    effective_claude_dir = args.claude_config_dir or getattr(resolved, "claude_config_dir", None)
    claude_account_home = getattr(resolved, "claude_account_home", None)
    codex_home = getattr(resolved, "codex_home", None)
    agy_home = getattr(resolved, "agy_home", None)
    agy_app_data_dir = getattr(resolved, "agy_app_data_dir", None)

    def _opt_path_str(val: Any) -> str | None:
        return str(Path(val).expanduser()) if val else None

    return {
        "engine": resolved.engine,
        **({"kiro_minimum_tier": resolved.kiro_minimum_tier} if resolved.engine == "kiro" else {}),
        "model": resolved.model or runner.preferred_model(resolved.engine),
        "effort": resolved.effort,
        "variant": resolved.variant,
        "route": resolved.resolved_route,
        "claude_config_dir": _opt_path_str(effective_claude_dir),
        "claude_account_home": _opt_path_str(claude_account_home),
        "codex_home": _opt_path_str(codex_home),
        "agy_home": _opt_path_str(agy_home),
        "agy_app_data_dir": _opt_path_str(agy_app_data_dir),
        "effective_claude_config_dir": _opt_path_str(
            effective_claude_dir or getattr(resolved, "effective_claude_config_dir", None)
        ),
        "effective_claude_account_home": _opt_path_str(
            claude_account_home or getattr(resolved, "effective_claude_account_home", None)
        ),
        "effective_codex_home": _opt_path_str(codex_home or getattr(resolved, "effective_codex_home", None)),
        "effective_agy_home": _opt_path_str(agy_home or getattr(resolved, "effective_agy_home", None)),
        "effective_agy_app_data_dir": _opt_path_str(
            agy_app_data_dir or getattr(resolved, "effective_agy_app_data_dir", None)
        ),
        "account_id": getattr(resolved, "account_id", None),
        "account_alias": getattr(resolved, "account_alias", None),
        "account_provider": getattr(resolved, "account_provider", None),
        "account_tags": list(getattr(resolved, "account_tags", None) or []),
        "account_billing": getattr(resolved, "account_billing", None),
        "explicit_account": routing._has_explicit_account_pin(
            resolved.engine,
            explicit_account=bool(requested_account or getattr(resolved, "explicit_account", False)),
            claude_config_dir=args.claude_config_dir,
            include_child_markers=False,
        ),
    }


def _effective_claude_profile_dir(value: str | Path | None) -> Path:
    if not value:
        return (Path.home() / ".claude").resolve()
    return Path(value).expanduser().resolve()


def _claude_profile_dirs_match(first: str | Path | None, second: str | Path | None) -> bool:
    return _effective_claude_profile_dir(first) == _effective_claude_profile_dir(second)


def _agy_paths_match(route: dict[str, Any]) -> bool:
    return _runner()._MODEL_ROUTING_MOD._agy_paths_match(
        route.get("agy_home") or route.get("effective_agy_home"),
        route.get("agy_app_data_dir") or route.get("effective_agy_app_data_dir"),
    )


def _route_switches_host_profile(route: dict[str, Any]) -> bool:
    engine = route.get("engine")
    if engine and _runner()._MODEL_ROUTING_MOD._child_marker_switches_host_profile(engine):
        return True
    if engine == "claude":
        host_claude_dir = os.environ.get("CLAUDE_CONFIG_DIR") or None
        target_dir = route.get("claude_config_dir")
        if target_dir is None and route.get("claude_account_home"):
            target_dir = str(Path(route["claude_account_home"]).expanduser() / ".claude")
        if target_dir or route.get("claude_account_home") or route.get("explicit_account"):
            return not _claude_profile_dirs_match(target_dir, host_claude_dir)
        return False
    if engine == "codex":
        if route.get("codex_home") or route.get("explicit_account"):
            host_codex = os.environ.get("CODEX_HOME") or str(Path.home() / ".codex")
            route_codex = (
                Path(route["codex_home"]).expanduser().resolve()
                if route.get("codex_home")
                else (Path.home() / ".codex").resolve()
            )
            return route_codex != Path(host_codex).expanduser().resolve()
        return False
    if engine == "agy":
        if route.get("agy_home") or route.get("agy_app_data_dir") or route.get("explicit_account"):
            return not _agy_paths_match(route)
        return False
    return False


def decide_transport(
    args: argparse.Namespace,
    engine: str,
    host: str | None,
    previous: dict[str, Any] | None,
    route: dict[str, Any] | None = None,
) -> str:
    if engine == "kiro":
        if args.transport == "native":
            raise _error("Kiro native handoff is unavailable; use --transport executor")
        return "executor"
    if previous is not None:
        if args.transport == "native":
            raise _error("a follow-up continues the executor session that answered; it cannot move to native tools")
        return "executor"
    switches_profile = _route_switches_host_profile(route or {})
    if not switches_profile and engine == "claude" and args.claude_config_dir:
        host_claude_dir = os.environ.get("CLAUDE_CONFIG_DIR") or None
        switches_profile = not _claude_profile_dirs_match(args.claude_config_dir, host_claude_dir)
    if args.transport == "native":
        if host != engine:
            raise _error(
                f"--transport native needs the calling harness to run {engine} models itself (host: {host or 'unknown'})"
            )
        if switches_profile:
            raise _error("--transport native cannot switch to a different account/profile; use --transport executor")
        return "native"
    if args.transport == "executor":
        return "executor"
    # auto: a model the caller's own harness runs goes to its native tools, unless the caller chose
    # another billing/account boundary that native tools cannot switch to.
    if host == engine and not switches_profile:
        return "native"
    return "executor"


def resolve_reading(args: argparse.Namespace, previous: dict[str, Any] | None) -> tuple[str, str | None]:
    """(intent, repository root or None), inherited and enforced across a follow-up."""
    runner = _runner()
    repository: str | None = None
    if args.read is not None:
        cwd = args.read.expanduser().resolve()
        if not cwd.is_dir():
            raise _error(f"--read directory does not exist: {cwd}")
        repository = str(runner.git_root(cwd))
    intent = args.intent
    if previous is not None:
        if intent and intent != previous.get("intent"):
            raise _error(f"a follow-up keeps the {previous.get('intent')} intent; ask a fresh question to change it")
        if repository and repository != previous.get("read"):
            raise _error("a follow-up keeps the repository it read; ask a fresh question for another one")
        return previous.get("intent") or "question", previous.get("read")
    intent = intent or ("question" if repository is None else "investigate")
    if intent != "question" and repository is None:
        raise _error(f"--intent {intent} needs --read <repo>: the consultant must be able to look at it")
    if args.diff is not None and repository is None:
        raise _error("--diff needs --read <repo>")
    return intent, repository


SHARED_INPUT_KEYS = ("question", "context", "attachments", "change")


def build_request(args: argparse.Namespace, *, shared_inputs: dict[str, Any] | None = None) -> dict[str, Any]:
    """Build one consultation request. `shared_inputs` reuses the question, context, attachments and
    diff another request already read, so a panel reads standard input and files once."""
    runner = _runner()
    if args.request is not None:
        try:
            request = json.loads(args.request.expanduser().read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise _error(f"--request cannot be read: {exc}") from exc
        if not isinstance(request, dict) or request.get("schema") != REQUEST_SCHEMA:
            raise _error("--request is not a consultation request")
        return request
    if not args.question:
        raise _error("--question is required")
    previous = load_follow_up(args.follow_up) if args.follow_up else None
    intent, repository = resolve_reading(args, previous)
    policy_cwd = repository
    if policy_cwd is None:
        repo_policy = runner.bundled_module("repo_policy")
        try:
            policy_cwd = str(repo_policy.resolve_repo_root(Path.cwd(), strict=True))
        except repo_policy.PolicyConfigError as exc:
            raise _error(str(exc), 2) from exc
    panel_inputs = shared_inputs
    question = (
        panel_inputs["question"] if panel_inputs is not None else read_text_argument(args.question, option="--question")
    )
    context = (
        panel_inputs["context"]
        if panel_inputs is not None
        else "\n\n".join(read_text_argument(value, option="--context") for value in args.context)
    )
    repository_path = Path(repository) if repository else None
    attachments = (
        panel_inputs["attachments"]
        if panel_inputs is not None
        else [read_attachment(path, repository=repository_path) for path in args.attach]
    )
    if args.diff_path and args.diff is None:
        raise _error("--diff-path needs --diff")
    if args.diff is not None and not repository_path:
        raise _error("--diff needs --read <repo>")
    change = (
        panel_inputs["change"]
        if panel_inputs is not None
        else capture_diff(repository_path, args.diff, args.diff_path)
        if args.diff is not None and repository_path
        else None
    )
    route = resolve_route(args, previous)
    host = args.host or detect_host()
    transport = decide_transport(args, route["engine"], host, previous, route=route)
    if transport == "native" and args.detach:
        raise _error("--detach runs the executor; a native consultation is asynchronous through the host's own tools")
    timeout = args.timeout or DEFAULT_TIMEOUTS[intent]
    runner.parse_duration(timeout)
    request = {
        "schema": REQUEST_SCHEMA,
        "created_at": runner.utc_now(),
        "intent": intent,
        "read": repository,
        "policy_cwd": policy_cwd,
        "web": bool(
            getattr(args, "web", False)
            or getattr(args, "route", None) == "web-research"
            or route.get("route") == "web-research"
            or (previous and previous.get("web"))
        ),
        "question": question,
        "context": context,
        "change": change,
        "attachments": attachments,
        **route,
        "requested_model": args.model,
        "billing_mode": args.billing_mode,
        "ignore_quota": args.ignore_quota,
        "allow_credits": args.allow_credits,
        "refresh_models": args.refresh_models,
        "transport": transport,
        "host": host,
        "timeout": timeout,
        "follow_up_of": str(args.follow_up.expanduser().resolve()) if args.follow_up else None,
        "previous": (
            {
                "session_id": previous["session_id"],
                "workspace": previous.get("workspace"),
                "usage_cumulative": (previous.get("usage") or {}).get("cumulative"),
                "executor_profile": previous.get("executor_profile"),
                "account_id": previous.get("account_id"),
                "account_alias": previous.get("account_alias"),
            }
            if previous
            else None
        ),
    }
    if route["engine"] == "agy" and intent == "review" and repository_path and not change and not previous:
        request["review_inventory"] = review_inventory(repository_path)
    prompt_size = len(render_prompt(request).encode("utf-8"))
    if prompt_size > MAX_PROMPT_BYTES and request.get("review_inventory"):
        request["review_inventory"] = "(Local changes omitted to fit the prompt. Coverage is incomplete.)"
        request["review_inventory_omitted"] = True
        prompt_size = len(render_prompt(request).encode("utf-8"))
    if prompt_size > MAX_PROMPT_BYTES:
        raise _error(
            f"the consultation prompt is {prompt_size // 1024} KiB; keep it under {MAX_PROMPT_BYTES // 1024} KiB "
            "by quoting only the relevant parts"
        )
    return request


def prepare_consult_dir(requested: Path | None, repository: str | None = None) -> Path:
    """The artifact directory, never inside the repository being read: artifacts are not evidence."""
    runner = _runner()
    read_root = Path(repository).resolve() if repository else None

    def outside_repository(candidate: Path, option: str) -> None:
        if read_root is not None and (candidate == read_root or read_root in candidate.parents):
            raise _error(f"{option} must be outside the --read repository: {candidate}")

    if requested is not None:
        directory = requested.expanduser().resolve()
        outside_repository(directory, "--out-dir")
        directory.mkdir(parents=True, exist_ok=False, mode=0o700)
        directory.chmod(0o700)
        return directory
    base = runner.default_agent_cache_dir().resolve() / "consults-v1"
    outside_repository(base, "the agent-executor cache")
    base.mkdir(parents=True, exist_ok=True, mode=0o700)
    directory = base / f"{time.strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:8]}"
    directory.mkdir(mode=0o700)
    directory.chmod(0o700)
    return directory


def record_consultation(
    request: dict[str, Any],
    result: dict[str, Any],
    result_path: Path,
    pid: int | None,
    session_id: str | None,
    *,
    transport: str = "executor",
) -> None:
    """An observation index, not room membership or task acceptance. One writer per job.

    The supervisor (the parent session) and the consultant are separate actors: the record carries the
    consultant's requested model only; the supervisor's own model is never copied into it."""
    parent = request.get("parent_session")
    if not isinstance(parent, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}", parent):
        return
    directory = _runner().default_agent_cache_dir() / "mailbox-v1" / "consultations" / parent
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    record = {
        "schema": "orchestrate.consultation-observation.v1",
        "id": "consult-" + uuid.uuid4().hex,
        "parent_session": parent,
        "room_id": request.get("room_id"),
        "machine": socket.gethostname(),
        "pid": pid,
        "runner_pid": os.getpid(),
        "session_id": session_id,
        "deadline_ms": int((time.time() + _runner().parse_duration(request["timeout"]) + 60) * 1000),
        "engine": result["engine"],
        "model": result["model"],
        "effort": (result.get("effort") or {}).get("bound") or (result.get("effort") or {}).get("requested"),
        "task": request["question"],
        "cwd": request.get("read"),
        "started_at": result["started_at"],
        "result_path": str(result_path),
        "transport": transport,
        "model_provenance": {
            "requested": {"model": request.get("requested_model") or request.get("model"), "source": "consult"},
            "resolved": {"model": result["model"], "source": "route"},
            "observed": None,
        },
    }
    _runner().write_json_atomic(directory / (record["id"] + ".json"), record)
    return record


def codex_mcp_server_names(workspace: Path, *, codex_home: str | Path | None = None) -> list[str]:
    """Configured Codex MCP server names across user and repository config files."""
    import tomllib

    home = Path(
        codex_home
        or os.environ.get("ORKEST_CODEX_ACCOUNT_HOME")
        or os.environ.get("CODEX_HOME", str(Path.home() / ".codex"))
    ).expanduser()
    paths = [home / "config.toml"]
    with contextlib.suppress(OSError):
        resolved = workspace.resolve()
        paths.extend(directory / ".codex/config.toml" for directory in (resolved, *resolved.parents))
    names: set[str] = set()
    for path in paths:
        with contextlib.suppress(OSError, ValueError):
            if not path.is_file():
                continue
            data = tomllib.loads(path.read_text(encoding="utf-8"))
            servers = data.get("mcp_servers")
            if isinstance(servers, dict):
                names.update(key for key in servers if isinstance(key, str))
            profiles = data.get("profiles")
            if isinstance(profiles, dict):
                for profile in profiles.values():
                    if isinstance(profile, dict) and isinstance(profile.get("mcp_servers"), dict):
                        names.update(key for key in profile["mcp_servers"] if isinstance(key, str))
    return sorted(names)


def consult_command(
    *,
    executable: str,
    engine: str,
    model: str,
    variant: str | None,
    workspace: Path,
    reading: bool,
    web: bool = False,
    session_id: str | None,
    timeout: str,
    prompt_path: Path,
    final_output_path: Path,
    log_path: Path,
    effort: str | None,
    agy_stdin: bool,
    new_session_id: str | None,
    executor_version: str | None,
    codex_home: str | Path | None = None,
) -> list[str]:
    runner = _runner()
    if engine == "codex":
        command = [executable, "exec"]
        command += ["resume", session_id] if session_id else ["-C", str(workspace)]
        command += [
            "--skip-git-repo-check",
            "-c",
            'sandbox_mode="read-only"',
            "-c",
            'approval_policy="never"',
            "-c",
            "features.plugins=false",
            "-c",
            "features.apps=false",
        ]
        if web:
            command.append("--search")
        mcp_names = codex_mcp_server_names(workspace, codex_home=codex_home)
        if mcp_names:
            entries = ",".join(f"{json.dumps(name)}={{enabled=false}}" for name in mcp_names)
            command += ["-c", f"mcp_servers={{{entries}}}"]
        if effort is not None:
            command += ["-c", "model_reasoning_effort=" + json.dumps(effort)]
        command += ["--model", model, "--json", "--output-last-message", str(final_output_path), "-"]
        return command
    if engine == "claude":
        if reading and web:
            tools = "Read,Grep,Glob,WebSearch,WebFetch"
        elif reading:
            tools = "Read,Grep,Glob"
        elif web:
            tools = "WebSearch,WebFetch"
        else:
            tools = ""
        command = [
            executable,
            "-p",
            "--output-format",
            "json",
            "--model",
            model,
            "--tools",
            tools,
            "--strict-mcp-config",
        ]
        if web:
            command += ["--allowedTools", "WebSearch,WebFetch"]
        if effort is not None:
            command += ["--effort", effort]
        if session_id:
            command += ["--resume", session_id]
        elif new_session_id:
            command += ["--session-id", new_session_id]
        return command
    if engine == "agy":
        command = [executable]
        if session_id:
            command += ["--conversation", session_id]
        else:
            command += ["--new-project"]
            if reading:
                command += ["--add-dir", str(workspace)]
        command += [
            "--model",
            model,
            "--output-format",
            "stream-json",
            "--mode",
            "plan",
            "--print-timeout",
            runner.format_duration(runner.parse_duration(timeout) + 90),
            "--log-file",
            str(log_path),
        ]
        if agy_stdin:
            command += ["--input-format", "stream-json", "--print="]
        else:
            command.append(f"--print={prompt_path.read_text(encoding='utf-8')}")
        return command
    if engine == "kiro":
        return runner.kiro_command(
            executable,
            model,
            effort=effort,
            session_id=session_id,
            agent=runner.kiro_reader_agent(reading=reading, web=web),
        )
    version = executor_version or runner.get_cached_cli_version(executable, runner.executor_environment("opencode"))
    base_model, inline_variant = runner.split_opencode_model("opencode", model)
    assert base_model is not None
    effective_variant = variant or inline_variant
    command = [executable, "run"]
    if session_id:
        command += ["--session", session_id]
    if runner.opencode_major_version(version) >= 2:
        # A private server honors this run's configuration; the shared service would ignore it.
        command += ["--standalone", "--model", f"{base_model}#{effective_variant}" if effective_variant else base_model]
    else:
        command += [
            "--model",
            base_model,
            "--variant",
            effective_variant or runner.DEFAULT_OPENCODE_VARIANT,
            "--pure",
            "--dir",
            str(workspace),
        ]
    command += ["--agent", "plan", "--format", "json", OPENCODE_MESSAGE, "--file", str(prompt_path)]
    return command


def consult_environment(
    engine: str,
    workspace: Path,
    claude_config_dir: str | None,
    session_id: str | None,
    *,
    reading: bool,
    web: bool = False,
    claude_account_home: str | Path | None = None,
    codex_home: str | Path | None = None,
    agy_home: str | Path | None = None,
    agy_app_data_dir: str | Path | None = None,
    pinned_account: bool = False,
) -> dict[str, str]:
    environment = _runner().executor_environment(
        engine,
        workspace,
        claude_config_dir,
        session_id=session_id,
        read_only=True,
        claude_account_home=claude_account_home,
        codex_home=codex_home,
        agy_home=agy_home,
        agy_app_data_dir=agy_app_data_dir,
        pinned_account=pinned_account,
    )
    # A standalone consultant must not inherit the supervising actor's mailbox identity.
    for key in ("AGENT_MAILBOX_SESSION", "AGENT_MAILBOX_LISTENER_SESSION", "AGENT_MAILBOX_PEER"):
        environment.pop(key, None)
    if engine == "opencode":
        # This configuration only reaches a private server (`run --standalone` on v2, `--pure` on v1); the
        # shared background service keeps the config it started with. Reading keeps glob, grep and read;
        # a question has no tools. No MCP servers, and the repository's own config is not loaded.
        tools = dict.fromkeys(OPENCODE_ACTING_TOOLS, False)
        if not reading:
            tools.update(dict.fromkeys(OPENCODE_READ_TOOLS, False))
        permission = {"edit": "deny", "bash": "deny", "webfetch": "deny", "external_directory": "deny"}
        if web:
            tools["webfetch"] = True
            tools["websearch"] = True
            permission["webfetch"] = "allow"
        environment["OPENCODE_PERMISSION"] = json.dumps(permission)
        environment["OPENCODE_CONFIG_CONTENT"] = json.dumps(
            {"tools": tools, "permission": permission, "mcp": {}, "share": "disabled", "autoupdate": False}
        )
        environment["OPENCODE_DISABLE_PROJECT_CONFIG"] = "1"
    return environment


def agy_read_summary(events: list[dict[str, Any]]) -> dict[str, Any]:
    """Keep counts and a metadata flag only. Never copy file contents or raw errors."""
    reads = 0
    denied = 0
    metadata = False
    for event in events:
        if event.get("type") != "step_update" or event.get("tool_name") not in ("read_file", "ReadFile"):
            continue
        if event.get("state") == "DONE":
            reads += 1
            continue
        if event.get("state") != "ERROR":
            continue
        info = event.get("tool_info")
        if not isinstance(info, dict):
            continue
        error = info.get("error")
        message = error.get("message") if isinstance(error, dict) else error
        if not re.search(r"permission check failed|denied permission|permission denied", str(message), re.I):
            continue
        denied += 1
        params = info.get("parameters")
        if isinstance(params, dict) and ".git" in Path(str(params.get("Path", params.get("path", "")))).parts:
            metadata = True
    return {"successful_reads": reads, "denied_reads": denied, "git_metadata_denied": metadata}


def agy_denied_actions(stdout_text: str, events: list[dict[str, Any]] | None = None) -> list[str]:
    """Actions Antigravity's headless mode auto-denied, from its result event (`denied_actions`)."""
    denied: list[str] = []
    if events is None:
        events = _runner().bundled_module("usage").agy_events(stdout_text)
    for event in events:
        if event.get("type") != "result":
            continue
        for item in event.get("denied_actions") or []:
            name = item.get("display_name") or item.get("action") if isinstance(item, dict) else item
            if isinstance(name, str) and name:
                denied.append(name)
    return list(dict.fromkeys(denied))


def observed_models(
    engine: str, stdout_text: str, usage: dict[str, Any], events: list[dict[str, Any]] | None = None
) -> list[str]:
    """Model IDs the provider itself reported, when it reported any; never the dispatched request."""
    observed = [
        item["model"] for item in usage.get("model_observations", []) if isinstance(item, dict) and item.get("model")
    ]
    if engine == "claude":
        if events is None:
            events = _runner().bundled_module("usage").claude_events(stdout_text)
        for event in reversed(events):
            if event.get("type") == "result" and isinstance(event.get("modelUsage"), dict):
                observed.extend(key for key in event["modelUsage"] if isinstance(key, str))
                break
    return list(dict.fromkeys(observed))


def display_section(value: Any, *, result_path: str | None) -> str:
    """One section for human stdout, bounded; the complete text stays in result.json."""
    if value is None:
        return "(the consultant gave no such section)"
    text = str(value)
    if len(text) <= MAX_DISPLAY_SECTION_CHARS:
        return text
    destination = result_path or "result.json"
    marker = (
        f"\n... [section truncated at {MAX_DISPLAY_SECTION_CHARS} characters; the full text is in {destination}] ..."
    )
    return text[:MAX_DISPLAY_SECTION_CHARS] + marker


def print_summary(result: dict[str, Any], *, output_format: str) -> None:
    if output_format == "json":
        print(json.dumps(result, indent=2, ensure_ascii=True))
        return
    print(f"AGENT_CONSULT_STATUS={result['status']}")
    print(f"AGENT_INTENT={result['intent']}")
    print(f"AGENT_TRANSPORT={result['transport']}")
    print(f"AGENT_ENGINE={result['engine']}")
    print(f"AGENT_MODEL={result['model']}")
    if result.get("model_observed"):
        print(f"AGENT_MODEL_OBSERVED={','.join(result['model_observed'])}")
    if result.get("session_id"):
        print(f"AGENT_SESSION={result['session_id']}")
    if result.get("prompt_path"):
        print(f"AGENT_PROMPT={result['prompt_path']}")
    if (result.get("repository_delta") or {}).get("changed_paths"):
        print(
            f"AGENT_NOTE=repository_changed_during_consultation paths={json.dumps(result['repository_delta']['changed_paths'])}"
        )
    print(f"AGENT_RESULT={result['result_path']}")
    if result["status"] == "native_handoff":
        print(result["native_instructions"])
        return
    if result.get("error"):
        print(f"AGENT_ERROR={result['error']}")
    if result["status"] != "answered":
        return
    for heading in INTENT_HEADINGS[result["intent"]]:
        print(f"--- {heading} ---")
        value = (result.get("sections") or {}).get(heading)
        print(display_section(value, result_path=result.get("result_path")))
    print("--- END ---")


def finish(
    result: dict[str, Any],
    *,
    result_path: Path,
    completion_event: Path | None,
    notification_mode: str,
    output_format: str,
    emit_output: bool = True,
) -> int:
    runner = _runner()
    result["result_path"] = str(result_path)
    result.setdefault("usage", runner.bundled_module("usage").empty())
    runner.attach_tariff_estimate(result)
    runner.write_json_atomic(result_path, result)
    if completion_event is not None:
        runner.publish_completion_event(
            result=result,
            result_path=result_path,
            event_path=completion_event,
            notification_mode=notification_mode,
            completion_hook=None,
        )
    if emit_output:
        print_summary(result, output_format=output_format)
    return int(result["exit_code"])


def base_result(request: dict[str, Any], *, started_at: str) -> dict[str, Any]:
    runner = _runner()
    change = request.get("change")
    return {
        "schema": RESULT_SCHEMA,
        "runner_version": runner.RUNNER_VERSION,
        "kind": "consultation",
        "parent_session": request.get("parent_session"),
        "room_id": request.get("room_id"),
        "intent": request["intent"],
        "read": request.get("read"),
        "web": bool(request.get("web") or request.get("route") == "web-research"),
        "diff_ref": change["ref"] if change else None,
        "diff_paths": change.get("paths", []) if change else [],
        "review_inventory_omitted": bool(request.get("review_inventory_omitted")),
        "transport": request["transport"],
        "host": request["host"],
        "engine": request["engine"],
        "model": request["model"],
        "requested_model": request.get("requested_model"),
        "route": request.get("route"),
        "effort": {"requested": request.get("effort"), "bound": None, "binding": None, "observed": None},
        "variant": request.get("variant"),
        "billing_mode": request["billing_mode"],
        "claude_config_dir": request.get("claude_config_dir"),
        "claude_account_home": request.get("claude_account_home"),
        "codex_home": request.get("codex_home"),
        "agy_home": request.get("agy_home"),
        "agy_app_data_dir": request.get("agy_app_data_dir"),
        "account_id": request.get("account_id"),
        "account_alias": request.get("account_alias"),
        "account_provider": request.get("account_provider"),
        "account_tags": request.get("account_tags") or [],
        "account_billing": request.get("account_billing"),
        "explicit_account": bool(request.get("explicit_account")),
        "timeout": request["timeout"],
        "question": request["question"],
        "context_chars": len(request.get("context") or ""),
        "attachments": [{k: a[k] for k in ("name", "path", "bytes")} for a in request.get("attachments", [])],
        "follow_up_of": request.get("follow_up_of"),
        "writes_allowed": False,
        # The completion event carries this, so `events --cwd <repo>` finds a detached reading consultation.
        "repository": request.get("read"),
        "started_at": started_at,
    }


def native_handoff(request: dict[str, Any], *, out_dir: Path | None, output_format: str) -> int:
    runner = _runner()
    started_at = runner.utc_now()
    directory = prepare_consult_dir(out_dir, request.get("read"))
    prompt_path = directory / "prompt.md"
    runner.write_private_text(prompt_path, render_prompt(request))
    host = request["host"]
    headings = " and ".join(INTENT_HEADINGS[request["intent"]])
    result = {
        **base_result(request, started_at=started_at),
        "status": "native_handoff",
        "task_outcome": "not_run",
        "exit_code": 0,
        "prompt_path": str(prompt_path),
        "tool_policy": "the host's native read-only tooling; no write permission is granted by this handoff",
        "native_instructions": (
            f"Ask natively: this {host} session runs {request['engine']} models itself, so use its own agent tools "
            f"instead of a CLI copy.\n{NATIVE_HOWTO[host].format(model=request['model'])}\n"
            f"Report its {headings}, and the model the native tool used. "
            "To run the CLI anyway (another profile or billing boundary), pass --transport executor."
        ),
        "sections": None,
        "answer": None,
        "uncertainty": None,
        "answer_format": None,
        "session_id": None,
        "finished_at": runner.utc_now(),
    }
    # The host launches the native tool itself; record the handoff so the room shows the consultant as its own
    # actor awaiting the host, with requested (not observed) settings.
    with contextlib.suppress(OSError, ValueError, KeyError):
        record_consultation(request, result, directory / "result.json", None, None, transport="native")
    return finish(
        result,
        result_path=directory / "result.json",
        completion_event=None,
        notification_mode="none",
        output_format=output_format,
    )


def preflight(request: dict[str, Any]) -> tuple[str, str, str, str, dict[str, Any], dict[str, Any], str | None]:
    """(executable, version, model, selection, catalog, effort, variant); the quota gate is separate."""
    runner = _runner()
    support = runner.bundled_module("execution_support")
    engine = request["engine"]
    requested_model, inline_variant = runner.split_opencode_model(engine, request["model"])
    executable, version, _available, model, selection, catalog = runner.executor_preflight(
        engine,
        requested_model,
        refresh=request.get("refresh_models", False),
        **(
            {"minimum_tier": request.get("kiro_minimum_tier"), "requested_effort": request.get("effort")}
            if engine == "kiro"
            else ({"requested_effort": request.get("effort")} if engine == "agy" and request.get("effort") else {})
        ),
    )
    try:
        effort = support.bind_effort(engine, model, request.get("effort"), catalog)
    except support.ContractError as exc:
        raise _error(str(exc)) from exc
    variant = request.get("variant")
    if engine == "opencode":
        variant = variant or inline_variant or request.get("effort") or runner.DEFAULT_OPENCODE_VARIANT
    elif variant:
        raise _error("--variant is only valid with --engine opencode")
    return executable, version, model, selection, catalog, effort, variant


def perform(
    request: dict[str, Any],
    *,
    out_dir: Path | None,
    completion_event: Path | None,
    notification_mode: str,
    output_format: str,
    dry_run: bool,
    emit_output: bool = True,
    recheck_policy: bool = False,
    transport_mode: str | None = None,
) -> int:
    runner = _runner()
    started_at = runner.utc_now()
    monotonic_start = time.monotonic()
    directory = prepare_consult_dir(out_dir, request.get("read"))
    result_path = directory / "result.json"
    try:
        if recheck_policy:
            enforce_policy(request, transport_mode=transport_mode)
        return _perform(
            request,
            directory=directory,
            result_path=result_path,
            started_at=started_at,
            monotonic_start=monotonic_start,
            completion_event=completion_event,
            notification_mode=notification_mode,
            output_format=output_format,
            dry_run=dry_run,
            emit_output=emit_output,
        )
    except Exception as exc:
        if completion_event is None or result_path.exists():
            raise
        # A detached consultation must still publish its event, or the waiting caller times out.
        exit_code = getattr(exc, "exit_code", EXIT_FAILED)
        result = {
            **base_result(request, started_at=started_at),
            "status": "failed",
            "task_outcome": "failed",
            "exit_code": exit_code,
            "error": str(exc),
            "sections": None,
            "answer": None,
            "uncertainty": None,
            "answer_format": None,
            "session_id": None,
            "finished_at": runner.utc_now(),
        }
        finish(
            result,
            result_path=result_path,
            completion_event=completion_event,
            notification_mode=notification_mode,
            output_format=output_format,
        )
        raise


def _perform(
    request: dict[str, Any],
    *,
    directory: Path,
    result_path: Path,
    started_at: str,
    monotonic_start: float,
    completion_event: Path | None,
    notification_mode: str,
    output_format: str,
    dry_run: bool,
    emit_output: bool = True,
) -> int:
    runner = _runner()
    support = runner.bundled_module("execution_support")
    usage_module = runner.bundled_module("usage")
    engine = request["engine"]
    intent = request["intent"]
    executable, version, model, selection, catalog, effort, variant = preflight(request)
    eff_claude_dir = request.get("claude_config_dir") or request.get("effective_claude_config_dir")
    eff_claude_home = request.get("claude_account_home") or request.get("effective_claude_account_home")
    eff_codex_home = request.get("codex_home") or request.get("effective_codex_home")
    eff_agy_home = request.get("agy_home") or request.get("effective_agy_home")
    eff_agy_app_data_dir = request.get("agy_app_data_dir") or request.get("effective_agy_app_data_dir")
    if not dry_run:
        runner.quota_gate(
            engine,
            model,
            ignore=request.get("ignore_quota", False),
            claude_config_dir=eff_claude_dir,
            allow_credits=request.get("allow_credits", False),
            account_id=request.get("account_id"),
            account_alias=request.get("account_alias"),
            codex_home=eff_codex_home,
            agy_home=eff_agy_home,
            tags=request.get("account_tags"),
        )
    previous = request.get("previous") or {}
    session_id = previous.get("session_id")
    reading = request.get("read") is not None
    if reading:
        workspace = Path(request["read"])
        if not workspace.is_dir():
            raise _error(f"--read repository is gone: {workspace}")
    elif previous.get("workspace"):
        # A resumed session (Antigravity project, OpenCode session) keeps the directory it started in.
        workspace = Path(previous["workspace"])
        if not workspace.is_dir():
            raise _error(f"the workspace the session started in no longer exists: {workspace}; ask a fresh question")
    else:
        workspace = directory / "workspace"
        workspace.mkdir(mode=0o700)
    prompt_path = directory / "prompt.md"
    stdout_path = directory / "stdout.txt"
    stderr_path = directory / "stderr.txt"
    log_path = directory / "executor.log"
    final_output_path = directory / "final-output.txt"
    runner.write_private_text(prompt_path, render_prompt(request))
    runner.write_private_text(log_path, "")
    runner.write_private_text(final_output_path, "")
    new_session_id = str(uuid.uuid4()) if engine == "claude" and not session_id else None
    agy_stdin = engine == "agy" and runner.version_at_least(version, runner.AGY_STDIN_MIN_VERSION)
    timeout_seconds = runner.parse_duration(request["timeout"])
    command = consult_command(
        executable=executable,
        engine=engine,
        model=model,
        variant=variant,
        workspace=workspace,
        reading=reading,
        web=bool(request.get("web") or request.get("route") == "web-research"),
        session_id=session_id,
        timeout=request["timeout"],
        prompt_path=prompt_path,
        final_output_path=final_output_path,
        log_path=log_path,
        effort=effort["bound"] if engine in ("codex", "claude", "kiro") else None,
        agy_stdin=agy_stdin,
        new_session_id=new_session_id,
        executor_version=version,
        codex_home=eff_codex_home,
    )
    result = {
        **base_result(request, started_at=started_at),
        "model": model,
        "model_preflight": runner.MODEL_PREFLIGHT[selection],
        "model_selection": selection,
        "model_catalog": {
            "source": catalog.get("source"),
            "discovered_at": catalog.get("discovered_at"),
            "cache": catalog.get("cache"),
        },
        "executor_version": version,
        "effort": effort,
        "variant": variant,
        "tool_policy": TOOL_POLICIES["read" if reading else "question"][engine],
        "workspace": str(workspace),
        "command": runner.command_preview(command),
        "prompt_path": str(prompt_path),
        "stdout_path": str(stdout_path),
        "stderr_path": str(stderr_path),
        "log_path": str(log_path),
        "final_output_path": str(final_output_path),
    }
    if dry_run:
        result.update(
            status="dry_run",
            task_outcome="not_run",
            exit_code=0,
            sections=None,
            answer=None,
            uncertainty=None,
            answer_format=None,
            session_id=session_id,
            model_observed=[],
            finished_at=runner.utc_now(),
            duration_seconds=round(time.monotonic() - monotonic_start, 3),
        )
        return finish(
            result,
            result_path=result_path,
            completion_event=completion_event,
            notification_mode=notification_mode,
            output_format=output_format,
            emit_output=emit_output,
        )

    environment = consult_environment(
        engine,
        workspace,
        eff_claude_dir,
        session_id or new_session_id,
        reading=reading,
        web=bool(request.get("web") or request.get("route") == "web-research"),
        claude_account_home=eff_claude_home,
        codex_home=eff_codex_home,
        agy_home=eff_agy_home,
        agy_app_data_dir=eff_agy_app_data_dir,
        pinned_account=bool(request.get("explicit_account")),
    )
    executor_cwd = workspace
    if engine == "kiro":
        executor_cwd = runner.isolate_kiro_reader(
            environment,
            workspace,
            reading=reading,
            web=bool(request.get("web") or request.get("route") == "web-research"),
        )
        result["executor_cwd"] = str(executor_cwd)
    # Compare only profile directories. Never store tokens or the executor environment.
    profile_keys = {
        "codex": ("HOME", "CODEX_HOME"),
        "agy": ("HOME", "ANTIGRAVITY_APP_DATA_DIR", "GEMINI_CLI_HOME"),
        "claude": ("HOME", "CLAUDE_CONFIG_DIR"),
        "opencode": ("HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR"),
        "kiro": ("HOME", "KIRO_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME"),
    }
    if engine in profile_keys:
        profile = {
            key: str(Path(environment[key]).expanduser().resolve()) if environment.get(key) else None
            for key in profile_keys[engine]
        }
        if previous.get("executor_profile") is not None and profile != previous["executor_profile"]:
            raise _error(
                "executor profile changed since the consultation. Restore the original profile or ask a fresh question"
            )
        result["executor_profile"] = profile
    stdin_path: Path | None = prompt_path if engine in ("codex", "claude", "kiro") else None
    if agy_stdin:
        stdin_path = directory / "agy-input.jsonl"
        stdin_path.write_bytes(runner.agy_stream_input(prompt_path.read_text(encoding="utf-8")))
        stdin_path.chmod(0o600)
    if emit_output:
        if engine == "agy" and intent == "review" and timeout_seconds < runner.parse_duration(DEFAULT_TIMEOUTS[intent]):
            runner.emit_lifecycle(
                "short_review_timeout", requested=request["timeout"], default=DEFAULT_TIMEOUTS[intent]
            )
        runner.emit_lifecycle("consultant_started", engine=engine, model=model, intent=intent)
    stdin_handle: Any = stdin_path.open("rb") if stdin_path is not None else subprocess.DEVNULL
    repository_before = runner.git_state(workspace) if reading else None
    credits_watch = None
    try:
        with contextlib.ExitStack() as stack:
            lease = None
            if reading:
                # Readers share the repository; a writer (an implementation run) holds it exclusively.
                try:
                    lease = stack.enter_context(
                        support.workspace_lease(workspace, runner.default_agent_cache_dir(), read_only=True)
                    )
                except support.ContractError as exc:
                    raise _error(str(exc), EXIT_LEASE_HELD) from exc
            stdout_handle = stack.enter_context(runner.open_private_binary(stdout_path))
            stderr_handle = stack.enter_context(runner.open_private_binary(stderr_path))
            credits_watch = (
                runner.CodexCreditsWatch(
                    environment,
                    lambda: runner.executor_session_so_far("codex", stdout_path, log_path) or session_id,
                )
                if engine == "codex" and not request.get("allow_credits", False)
                else None
            )
            process = subprocess.Popen(
                command,
                cwd=executor_cwd,
                env=environment,
                stdin=stdin_handle,
                stdout=stdout_handle,
                stderr=stderr_handle,
                start_new_session=True,
                pass_fds=lease.descriptors if lease is not None else (),
            )
            # Visibility must never strand a launched provider before its wait/termination handlers.
            with contextlib.suppress(OSError):
                record_consultation(request, result, result_path, process.pid, session_id or new_session_id)
            with runner.forward_termination_signals(process):
                timed_out = runner.wait_with_heartbeats(
                    process,
                    timeout_seconds=timeout_seconds + 60,
                    heartbeat_seconds=0,
                    monotonic_start=monotonic_start,
                    poll=(lambda: credits_watch.poll(process)) if credits_watch is not None else None,
                )
    finally:
        if stdin_handle is not subprocess.DEVNULL:
            stdin_handle.close()
    for artifact in (stdout_path, stderr_path, log_path, final_output_path):
        if artifact.exists():
            artifact.chmod(0o600)
    stdout_text = stdout_path.read_text(encoding="utf-8", errors="replace") if stdout_path.exists() else ""
    stderr_text = stderr_path.read_text(encoding="utf-8", errors="replace") if stderr_path.exists() else ""
    if emit_output:
        runner.emit_lifecycle("consultant_finished", exit_code=process.returncode)
    # Informational: the engine's no-write mode is what prevents edits; the conductor or the user may
    # legitimately edit a repository while a reader looks at it, so a change is reported, not judged.
    repository_delta = (
        runner.state_delta(repository_before, runner.git_state(workspace)) if repository_before is not None else None
    )

    # Parse this immutable stdout once; every parser below reuses the same event list.
    stdout_events = runner.parse_engine_events(engine, stdout_text)
    provider_status: str | None = None
    if engine == "codex":
        text = final_output_path.read_text(encoding="utf-8", errors="replace") if final_output_path.exists() else ""
        observed_session = runner.parse_codex_session_id(stdout_text, stdout_events)
    elif engine == "kiro":
        text, observed_session, _ = runner.parse_kiro_output(stdout_text, stdout_events)
    elif engine == "opencode":
        text, observed_session = runner.parse_opencode_output(stdout_text, stdout_events)
    elif engine == "claude":
        text, observed_session, provider_status, _ = runner.parse_claude_output(stdout_text, stdout_events)
    else:
        text, observed_session, provider_status = runner.parse_agy_output(stdout_text, stdout_events)
        observed_session = observed_session or runner.parse_agy_session_id(log_path)
    if engine != "codex":
        final_output_path.write_text(text, encoding="utf-8")
    session_id = observed_session or session_id or new_session_id
    provider_error = runner.provider_terminal_error(engine, stdout_text, stdout_events)
    if engine == "kiro":
        provider_error = runner.kiro_exit_error(process.returncode, stderr_text) or provider_error
    provider_failed = provider_error is not None or (
        engine in ("agy", "claude") and provider_status not in (None, "success", "unknown")
    )
    quota_structured = runner.structured_quota_signal(engine, stdout_text, stdout_events)
    quota_failure = bool(quota_structured or runner.provider_quota_exhausted(provider_error, stderr_text))
    denied_actions = agy_denied_actions(stdout_text, stdout_events) if engine == "agy" else []
    if engine == "agy":
        result["read_summary"] = agy_read_summary(stdout_events)
        if result["read_summary"]["denied_reads"] and "ReadFile" not in denied_actions:
            denied_actions.append("ReadFile")
    usage = usage_module.normalize_usage(
        engine, stdout_text, parsed=stdout_events, resumed=bool(previous), baseline=previous.get("usage_cumulative")
    )
    error: str | None = None
    if credits_watch is not None and credits_watch.stopped is not None:
        status, exit_code = "stopped_credits", runner.EXIT_STOPPED_CREDITS
        error = "stopped: the Codex account started spending credits (" + credits_watch.stopped["reason"] + ")"
    elif timed_out:
        status, exit_code = "timed_out", EXIT_TIMED_OUT
        error = f"the consultant did not answer within {request['timeout']}"
    elif (process.returncode != 0 or provider_failed or quota_structured) and quota_failure:
        status, exit_code = "provider_quota_exhausted", runner.EXIT_PROVIDER_QUOTA
        error = provider_error or "the provider reported exhausted quota or credits"
    elif process.returncode != 0 or provider_failed:
        status, exit_code = "failed", EXIT_FAILED
        error = provider_error or f"{engine} exited with {process.returncode}"
    elif not text.strip():
        status, exit_code = "empty_output", EXIT_EMPTY_OUTPUT
        error = "the consultant produced no answer"
        if denied_actions:
            reads = result["read_summary"]
            detail = " (.git metadata)" if reads["git_metadata_denied"] else ""
            error = (
                f"Antigravity ended the turn with no answer after denying {', '.join(denied_actions)}{detail}. "
                f"Successful file reads: {reads['successful_reads']}. "
                "Follow up using the available evidence without retrying a denied action."
            )
    else:
        status, exit_code = "answered", 0
    sections, answer_format = parse_sections(text, intent) if status == "answered" else (None, None)
    headings = INTENT_HEADINGS[intent]
    result.update(
        status=status,
        task_outcome="answered" if status == "answered" else "failed",
        exit_code=exit_code,
        error=error,
        executor_exit_code=process.returncode,
        timed_out=timed_out,
        provider_quota_exhausted=quota_failure,
        provider_error=provider_error,
        provider_terminal_status=provider_status,
        denied_actions=denied_actions,
        session_id=session_id,
        model_observed=observed_models(engine, stdout_text, usage, stdout_events),
        sections=sections,
        answer=(sections or {}).get(headings[0]),
        uncertainty=(sections or {}).get("UNCERTAINTY"),
        answer_format=answer_format,
        repository_delta=repository_delta,
        final_message=runner.bound_final_message(text.strip()),
        stderr_tail=[line for line in stderr_text.splitlines() if line][-20:],
        usage=usage,
        finished_at=runner.utc_now(),
        duration_seconds=round(time.monotonic() - monotonic_start, 3),
    )
    if resumable_timeout(result):
        result["error"] += (
            f". No answer was accepted. Use --follow-up with this result and a focused question. "
            f"Omit --timeout for the {DEFAULT_TIMEOUTS[intent]} default."
        )
    return finish(
        result,
        result_path=result_path,
        completion_event=completion_event,
        notification_mode=notification_mode,
        output_format=output_format,
        emit_output=emit_output,
    )


def launch_detached(request: dict[str, Any], args: argparse.Namespace) -> int:
    runner = _runner()
    if args.out_dir:
        raise _error("--out-dir cannot be combined with --detach; the job directory holds the run")
    if args.dry_run:
        raise _error("--dry-run cannot be combined with --detach")
    # Fail here, not in a completion event: catalog, effort, the native-route rule and quota. The resolved
    # model is what the background job runs, so a selector cannot move between now and then.
    _executable, _version, model, _selection, _catalog, effort, variant = preflight(request)
    runner.quota_gate(
        request["engine"],
        model,
        ignore=request.get("ignore_quota", False),
        claude_config_dir=request.get("claude_config_dir") or request.get("effective_claude_config_dir"),
        allow_credits=request.get("allow_credits", False),
        account_id=request.get("account_id"),
        account_alias=request.get("account_alias"),
        codex_home=request.get("codex_home") or request.get("effective_codex_home"),
        agy_home=request.get("agy_home") or request.get("effective_agy_home"),
        tags=request.get("account_tags"),
    )
    request = {**request, "model": model, "effort": effort["requested"], "variant": variant}
    job_dir = prepare_consult_dir(None, request.get("read"))
    request_path = job_dir / "request.json"
    runner.write_private_text(request_path, json.dumps(request, indent=2, ensure_ascii=True) + "\n")
    run_dir = job_dir / "run"
    event_path = runner.prepare_completion_event_path()
    notification_mode = args.notify or "desktop"
    command = [
        sys.executable,
        str(Path(__file__).with_name("run_agent.py").resolve()),
        "consult",
        "--request",
        str(request_path),
        "--out-dir",
        str(run_dir),
        "--completion-event",
        str(event_path),
        "--notify",
        notification_mode,
        "--format",
        args.format,
    ]
    child_env = dict(os.environ)
    if request.get("explicit_account"):
        engine = request.get("engine")
        if engine == "claude":
            child_env["ORKEST_PINNED_CLAUDE_ACCOUNT"] = "1"
        elif engine == "codex":
            child_env["ORKEST_PINNED_CODEX_ACCOUNT"] = "1"
        elif engine == "agy":
            child_env["ORKEST_PINNED_AGY_ACCOUNT"] = "1"
        if not request.get("claude_account_home"):
            child_env.pop("ORKEST_CLAUDE_ACCOUNT_HOME", None)
        if not request.get("codex_home"):
            child_env.pop("ORKEST_CODEX_ACCOUNT_HOME", None)
        if not request.get("agy_app_data_dir") and not request.get("agy_home"):
            child_env.pop("ORKEST_AGY_ACCOUNT_HOME", None)
    if request.get("claude_account_home"):
        child_env["ORKEST_CLAUDE_ACCOUNT_HOME"] = str(request["claude_account_home"])
    if request.get("codex_home"):
        child_env["ORKEST_CODEX_ACCOUNT_HOME"] = str(request["codex_home"])
    if request.get("agy_app_data_dir"):
        child_env["ORKEST_AGY_ACCOUNT_HOME"] = str(request["agy_app_data_dir"])
    elif request.get("agy_home"):
        child_env["ORKEST_AGY_ACCOUNT_HOME"] = str(request["agy_home"])
    stdout_path = job_dir / "runner.stdout"
    stderr_path = job_dir / "runner.stderr"
    with (
        runner.open_private_binary(stdout_path) as stdout_handle,
        runner.open_private_binary(stderr_path) as stderr_handle,
    ):
        process = subprocess.Popen(
            command,
            cwd=job_dir,
            env=child_env,
            stdin=subprocess.DEVNULL,
            stdout=stdout_handle,
            stderr=stderr_handle,
            start_new_session=True,
        )
    threading.Thread(target=process.wait, daemon=True).start()
    job = {
        "schema": "agent-executor.consultation-job.v1",
        "runner_version": runner.RUNNER_VERSION,
        "status": "started",
        "pid": process.pid,
        "started_at": runner.utc_now(),
        "intent": request["intent"],
        "engine": request["engine"],
        "model": model,
        "requested_model": request.get("requested_model"),
        "repository": request.get("read"),
        "job_dir": str(job_dir),
        "run_dir": str(run_dir),
        "result_path": str(run_dir / "result.json"),
        "completion_event_path": str(event_path),
        "completion_event_id": event_path.stem,
        "notification_mode": notification_mode,
        "command": runner.command_preview(command),
    }
    runner.write_json(job_dir / "job.json", job)
    print("AGENT_JOB_STATUS=started")
    print(f"AGENT_JOB_PID={process.pid}")
    print(f"AGENT_JOB={job_dir / 'job.json'}")
    print(f"AGENT_RESULT={run_dir / 'result.json'}")
    print(f"AGENT_EVENT={event_path}")
    print(f"AGENT_EVENT_ID={event_path.stem}")
    return 0


def _call_enforce_repo_policy(
    runner: Any,
    target: Path,
    engine: str,
    claude_config_dir: str | Path | None,
    *,
    account_id: str | None = None,
    provider: str | None = None,
    billing_mode: str | None = None,
    tags: list[str] | tuple[str, ...] | None = None,
    account_alias: str | None = None,
    codex_home: str | Path | None = None,
    agy_home: str | Path | None = None,
    agy_app_data_dir: str | Path | None = None,
) -> Path | None:
    import inspect

    fn = runner.enforce_repo_policy
    target_fn = fn.side_effect if callable(getattr(fn, "side_effect", None)) else fn
    params = inspect.signature(target_fn).parameters
    accepts_kwargs = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
    optional = {
        "account_id": account_id,
        "provider": provider,
        "billing_mode": billing_mode,
        "tags": list(tags) if tags is not None else None,
        "account_alias": account_alias,
        "codex_home": codex_home,
        "agy_home": agy_home,
        "agy_app_data_dir": agy_app_data_dir,
    }
    kwargs = optional if accepts_kwargs else {k: v for k, v in optional.items() if k in params}
    return fn(target, engine, claude_config_dir, **kwargs)


def enforce_policy(request: dict[str, Any], *, transport_mode: str | None = None) -> None:
    """Refuse a consultant whose engine or account the repository's policy denies (`ork policy`)."""
    runner = _runner()
    routing = runner._MODEL_ROUTING_MOD
    policy_cwd = request.get("policy_cwd")
    target = Path(request["read"]) if request.get("read") else (Path(policy_cwd) if policy_cwd else Path.cwd())
    is_follow_up = bool(request.get("follow_up_of") or request.get("previous"))
    engine = request["engine"]
    is_native = request.get("transport") == "native"
    host_claude_dir = os.environ.get("CLAUDE_CONFIG_DIR") or None

    if is_native and _route_switches_host_profile(request):
        if transport_mode == "native":
            raise _error("--transport native cannot switch to a different account/profile; use --transport executor")
        request["transport"] = "executor"
        is_native = False

    if is_native:
        policy_claude_dir = (host_claude_dir or str(Path.home() / ".claude")) if engine == "claude" else None
        policy_codex_home = (os.environ.get("CODEX_HOME") or str(Path.home() / ".codex")) if engine == "codex" else None
        policy_agy_home = (
            (
                (os.environ.get("ANTIGRAVITY_APP_DATA_DIR") or "").strip()
                or (os.environ.get("GEMINI_CLI_HOME") or "").strip()
                or str(Path.home() / ".gemini")
            )
            if engine == "agy"
            else None
        )
    else:
        policy_claude_dir = (
            (request.get("claude_config_dir") or request.get("effective_claude_config_dir"))
            if engine == "claude"
            else None
        )
        policy_codex_home = (
            (request.get("codex_home") or request.get("effective_codex_home")) if engine == "codex" else None
        )
        policy_agy_home = (
            (
                request.get("agy_app_data_dir")
                or request.get("effective_agy_app_data_dir")
                or request.get("agy_home")
                or request.get("effective_agy_home")
            )
            if engine == "agy"
            else None
        )
    explicit_pin = routing._has_explicit_account_pin(
        engine,
        explicit_account=request.get("explicit_account"),
        claude_config_dir=request.get("claude_config_dir"),
        claude_account_home=request.get("claude_account_home"),
        codex_home=request.get("codex_home"),
        agy_home=request.get("agy_home"),
        agy_app_data_dir=request.get("agy_app_data_dir"),
        include_child_markers=not is_native,
    )

    matched_account: dict[str, Any] | None = None
    native_agy_gemini = ((os.environ.get("GEMINI_CLI_HOME") or "").strip() or None) if is_native else None
    native_agy_app = ((os.environ.get("ANTIGRAVITY_APP_DATA_DIR") or "").strip() or None) if is_native else None
    try:
        if is_native and not explicit_pin:
            matched_account = routing.resolve_account_by_home(
                engine,
                claude_config_dir=policy_claude_dir,
                codex_home=policy_codex_home,
                agy_home=native_agy_gemini if engine == "agy" else policy_agy_home,
                agy_app_data_dir=native_agy_app if engine == "agy" else None,
                include_child_markers=False,
                strict=True,
            )
            account_id = (matched_account or {}).get("account_id")
            account_alias = (matched_account or {}).get("account_alias")
            provider = (matched_account or {}).get("provider")
            billing_mode = (matched_account or {}).get("billing_mode")
            tags = (matched_account or {}).get("tags")
        else:
            if not request.get("account_id"):
                matched_account = routing.resolve_account_by_home(
                    engine,
                    claude_config_dir=policy_claude_dir,
                    claude_account_home=request.get("claude_account_home"),
                    codex_home=policy_codex_home,
                    agy_home=native_agy_gemini if (is_native and engine == "agy") else policy_agy_home,
                    agy_app_data_dir=(
                        native_agy_app
                        if (is_native and engine == "agy")
                        else (request.get("agy_app_data_dir") or request.get("effective_agy_app_data_dir"))
                    ),
                    include_child_markers=not is_native,
                    strict=True,
                )
            account_id = request.get("account_id") or (matched_account or {}).get("account_id")
            account_alias = request.get("account_alias") or (matched_account or {}).get("account_alias")
            provider = request.get("account_provider") or (matched_account or {}).get("provider")
            billing_mode = request.get("account_billing") or (matched_account or {}).get("billing_mode")
            tags = request.get("account_tags") or (matched_account or {}).get("tags")
    except ValueError as exc:
        raise runner.RunnerError(str(exc), 2) from exc

    try:
        auto_claude_dir = _call_enforce_repo_policy(
            runner,
            target,
            engine,
            policy_claude_dir,
            account_id=account_id,
            provider=provider,
            billing_mode=billing_mode,
            tags=tags,
            account_alias=account_alias,
            codex_home=policy_codex_home,
            agy_home=(native_agy_gemini if (is_native and engine == "agy") else policy_agy_home),
            agy_app_data_dir=(
                native_agy_app
                if (is_native and engine == "agy")
                else (
                    (request.get("agy_app_data_dir") or request.get("effective_agy_app_data_dir"))
                    if engine == "agy"
                    else None
                )
            ),
        )
    except runner.RunnerError as exc:
        if (
            exc.exit_code != 2
            or explicit_pin
            or os.environ.get("ORCHESTRATE_AUTO_ACCOUNT") != "1"
            or isinstance(exc.__cause__, runner.bundled_module("repo_policy").PolicyConfigError)
        ):
            raise
        if is_follow_up:
            raise runner.RunnerError(
                "the original consultation's profile is now denied by repository policy; "
                "start a fresh consultation to switch profiles",
                2,
            ) from exc
        try:
            auto_acct = routing.select_auto_account(target, engine, model=request.get("model"), strict=True)
        except ValueError as cfg_exc:
            raise runner.RunnerError(str(cfg_exc), 2) from cfg_exc
        if auto_acct is None:
            raise
        acct_route = {
            "engine": engine,
            "explicit_account": True,
            "claude_config_dir": str(auto_acct["claude_config_dir"]) if auto_acct.get("claude_config_dir") else None,
            "claude_account_home": str(auto_acct["claude_account_home"])
            if auto_acct.get("claude_account_home")
            else None,
            "codex_home": str(auto_acct["codex_home"]) if auto_acct.get("codex_home") else None,
            "agy_home": str(auto_acct["agy_home"]) if auto_acct.get("agy_home") else None,
            "agy_app_data_dir": str(auto_acct["agy_app_data_dir"]) if auto_acct.get("agy_app_data_dir") else None,
            "effective_agy_app_data_dir": (
                str(auto_acct["agy_app_data_dir"])
                if auto_acct.get("agy_app_data_dir")
                else (
                    str(auto_acct["agy_home"] / "antigravity-cli")
                    if auto_acct.get("agy_typed_gemini_home") and auto_acct.get("agy_home") is not None
                    else None
                )
            ),
        }
        switched_native = is_native and _route_switches_host_profile(acct_route)
        if switched_native:
            if transport_mode == "native":
                raise _error(
                    "--transport native cannot switch to a different account/profile; use --transport executor"
                ) from exc
            request["transport"] = "executor"
        request["explicit_account"] = True
        request["account_id"] = auto_acct.get("account_id")
        request["account_alias"] = auto_acct.get("account_alias")
        request["account_provider"] = auto_acct.get("provider")
        request["account_tags"] = list(auto_acct.get("tags") or [])
        request["account_billing"] = auto_acct.get("billing_mode")
        request["claude_config_dir"] = acct_route["claude_config_dir"]
        request["claude_account_home"] = acct_route["claude_account_home"]
        request["codex_home"] = acct_route["codex_home"]
        request["agy_home"] = acct_route["agy_home"]
        request["agy_app_data_dir"] = acct_route["agy_app_data_dir"]
        request["effective_claude_config_dir"] = acct_route["claude_config_dir"]
        request["effective_claude_account_home"] = acct_route["claude_account_home"]
        request["effective_codex_home"] = acct_route["codex_home"]
        request["effective_agy_home"] = acct_route["agy_home"]
        request["effective_agy_app_data_dir"] = acct_route["effective_agy_app_data_dir"]
        return

    if auto_claude_dir is not None and not _claude_profile_dirs_match(auto_claude_dir, None):
        if is_follow_up and not request.get("claude_config_dir"):
            raise runner.RunnerError(
                "the original consultation's profile is now denied by repository policy; "
                "start a fresh consultation to switch profiles",
                2,
            )
        is_native_claude = is_native and engine == "claude"
        switched_native_profile = is_native_claude and not _claude_profile_dirs_match(auto_claude_dir, host_claude_dir)
        if switched_native_profile:
            if transport_mode == "native":
                raise _error("--transport native cannot switch to a different Claude profile; use --transport executor")
            request["transport"] = "executor"
        if not request.get("claude_config_dir") and (not is_native_claude or switched_native_profile):
            request["claude_config_dir"] = str(auto_claude_dir)
            request["effective_claude_config_dir"] = str(auto_claude_dir)


def run_panel_member(
    request: dict[str, Any],
    *,
    out_dir: Path,
    dry_run: bool,
) -> tuple[int, dict[str, Any]]:
    """Run one isolated consultant and turn any preflight refusal into its own result file."""
    runner = _runner()
    member_request = dict(request)
    try:
        enforce_policy(member_request)
        exit_code = perform(
            member_request,
            out_dir=out_dir,
            completion_event=None,
            notification_mode="none",
            output_format="text",
            dry_run=dry_run,
            emit_output=False,
        )
    except Exception as exc:
        out_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        out_dir.chmod(0o700)
        exit_code = getattr(exc, "exit_code", EXIT_FAILED)
        status = "refused" if isinstance(exc, runner.RunnerError) and exit_code != EXIT_FAILED else "failed"
        result = {
            **base_result(member_request, started_at=runner.utc_now()),
            "status": status,
            "task_outcome": "failed",
            "exit_code": exit_code,
            "error": str(exc),
            "sections": None,
            "answer": None,
            "uncertainty": None,
            "answer_format": None,
            "session_id": None,
            "finished_at": runner.utc_now(),
        }
        finish(
            result,
            result_path=out_dir / "result.json",
            completion_event=None,
            notification_mode="none",
            output_format="text",
            emit_output=False,
        )
        return int(exit_code), result

    result_path = out_dir / "result.json"
    return exit_code, json.loads(result_path.read_text(encoding="utf-8"))


def print_panel_summary(result: dict[str, Any], *, output_format: str) -> None:
    if output_format == "json":
        print(json.dumps(result, indent=2, ensure_ascii=True))
        return
    print("AGENT_CONSULT_PANEL=true")
    print(f"AGENT_CONSULT_PANEL_STATUS={result['status']}")
    print(f"AGENT_RESULT={result['result_path']}")
    for index, consultant in enumerate(result["consultants"], start=1):
        print(f"--- CONSULTANT {index} BEGIN ---")
        print(f"MODEL={consultant['model']}")
        print(f"ENGINE={consultant['engine']}")
        print(f"STATUS={consultant['status']}")
        if consultant.get("model_observed"):
            print(f"MODEL_OBSERVED={','.join(consultant['model_observed'])}")
        if consultant.get("error"):
            print(f"ERROR={consultant['error']}")
        if consultant["status"] == "answered":
            for heading in INTENT_HEADINGS[consultant["intent"]]:
                print(f"--- {heading} ---")
                value = (consultant.get("sections") or {}).get(heading)
                print(display_section(value, result_path=consultant.get("result_path") or result.get("result_path")))
            print("--- END ---")
        print(f"--- CONSULTANT {index} END ---")


def perform_panel(requests: list[dict[str, Any]], args: argparse.Namespace) -> int:
    runner = _runner()
    repository = requests[0].get("read")
    panel_dir = prepare_consult_dir(args.out_dir, repository)
    member_root = panel_dir / "consultants"
    member_root.mkdir(mode=0o700)
    member_dirs = [member_root / f"consultant-{index:02d}" for index in range(1, len(requests) + 1)]

    def run_member(item: tuple[dict[str, Any], Path]) -> tuple[int, dict[str, Any]]:
        request, out_dir = item
        return run_panel_member(request, out_dir=out_dir, dry_run=args.dry_run)

    with concurrent.futures.ThreadPoolExecutor(max_workers=min(4, len(requests))) as pool:
        outcomes = list(pool.map(run_member, zip(requests, member_dirs, strict=True)))
    consultant_results = [result for _exit_code, result in outcomes]
    exit_codes = [exit_code for exit_code, _result in outcomes]
    any_answered = any(result["status"] == "answered" for result in consultant_results)
    all_dry_run = all(result["status"] == "dry_run" for result in consultant_results)
    panel_result_path = panel_dir / "result.json"
    panel_result = {
        "schema": "agent-executor.consultation-panel.v1",
        "panel": True,
        "status": "answered" if any_answered else "dry_run" if all_dry_run else "failed",
        "exit_code": 0 if any_answered else exit_codes[0],
        "consultants": consultant_results,
        "result_path": str(panel_result_path),
        "finished_at": runner.utc_now(),
    }
    runner.write_json_atomic(panel_result_path, panel_result)
    print_panel_summary(panel_result, output_format=args.format)
    return panel_result["exit_code"]


def main(argv: list[str] | None = None) -> int:
    runner = _runner()
    args = parse_args(argv)
    if (args.completion_event or args.notify) and not (args.detach or args.request):
        raise _error("--notify is only valid with --detach")
    panel_mode = len(args.models) > 1
    if panel_mode:
        if args.follow_up:
            raise _error("a model panel cannot be combined with --follow-up")
        if args.detach:
            raise _error("a model panel cannot be combined with --detach")
        if args.request:
            raise _error("a model panel cannot be combined with an internal --request")
        requests: list[dict[str, Any]] = []
        shared_inputs = None
        for model in args.models:
            model_args = argparse.Namespace(**vars(args))
            model_args.model = model
            request = build_request(model_args, shared_inputs=shared_inputs)
            requests.append(request)
            shared_inputs = shared_inputs or {key: request[key] for key in SHARED_INPUT_KEYS}
        if any(request["transport"] == "native" for request in requests):
            raise _error("a model panel needs executor transport; pass --transport executor for native models")
        parent_session = next(
            (
                os.environ[key]
                for key in (
                    "AGENT_MAILBOX_SESSION",
                    "CODEX_THREAD_ID",
                    "CLAUDE_CODE_SESSION_ID",
                    "ANTIGRAVITY_CONVERSATION_ID",
                    "OPENCODE_SESSION_ID",
                )
                if os.environ.get(key)
            ),
            None,
        )
        room_id = os.environ.get("ORKEST_SWARM_ROOM") or None
        if not room_id and parent_session:
            with contextlib.suppress(OSError):
                room = runner.bundled_module("agent_statusline_tmux").find_session_swarm_room(
                    runner.default_agent_cache_dir() / "mailbox-v1", parent_session
                )
                if room:
                    room_id = room["id"]
        for request in requests:
            request.setdefault("parent_session", parent_session)
            request.setdefault("room_id", room_id)
        return perform_panel(requests, args)

    request = build_request(args)
    completion_event = runner.normalize_completion_event_path(args.completion_event) if args.completion_event else None
    defer_policy_to_perform = bool(
        args.request and not args.detach and request.get("transport") != "native" and completion_event is not None
    )
    if not defer_policy_to_perform:
        enforce_policy(request, transport_mode=args.transport)
    if "parent_session" not in request:
        request["parent_session"] = next(
            (
                os.environ[key]
                for key in (
                    "AGENT_MAILBOX_SESSION",
                    "CODEX_THREAD_ID",
                    "CLAUDE_CODE_SESSION_ID",
                    "ANTIGRAVITY_CONVERSATION_ID",
                    "OPENCODE_SESSION_ID",
                )
                if os.environ.get(key)
            ),
            None,
        )
    if "room_id" not in request:
        request["room_id"] = os.environ.get("ORKEST_SWARM_ROOM") or None
        if not request["room_id"] and request.get("parent_session"):
            with contextlib.suppress(OSError):
                room = runner.bundled_module("agent_statusline_tmux").find_session_swarm_room(
                    runner.default_agent_cache_dir() / "mailbox-v1", request["parent_session"]
                )
                if room:
                    request["room_id"] = room["id"]
    if args.detach:
        return launch_detached(request, args)
    if request["transport"] == "native":
        return native_handoff(request, out_dir=args.out_dir, output_format=args.format)
    return perform(
        request,
        out_dir=args.out_dir,
        completion_event=completion_event,
        notification_mode=args.notify or "none",
        output_format=args.format,
        dry_run=args.dry_run,
        **({"recheck_policy": True, "transport_mode": args.transport} if defer_policy_to_perform else {}),
    )


if __name__ == "__main__":
    runner_module = _runner()
    try:
        raise SystemExit(main())
    except runner_module.RunnerError as exc:
        print(f"agent-executor: {exc}", file=sys.stderr)
        raise SystemExit(exc.exit_code) from None
