"""Herdr Core (`hc`) and Herdr Desktop (`herdr-app`) terminal identity, CLI wrappers, and view state."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import uuid
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import Any

import runtime_paths

VIEW_SCHEMA = "orkest.herdr-core-view.v1"
VIEW_TITLE_PREFIX = "Orkest Swarm"
# Addresses are `t7`, `t1b`, a named terminal, or `machine/t7`.
_TERMINAL_ID = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.:/-]{0,127}")
_PANE_ID = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.:/-]{0,127}")
_LABEL_KEY = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}")


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def terminal_id(value: Any) -> str:
    """A `herdr-core` terminal address safe to pass as a CLI argument, or empty string."""
    raw = _text(value)
    if not raw or ".." in raw or raw.startswith("-"):
        return ""
    return raw if _TERMINAL_ID.fullmatch(raw) else ""


def pane_id(value: Any) -> str:
    """A `herdr-app` pane identifier safe to pass as a CLI argument, or empty string."""
    raw = _text(value)
    if not raw or ".." in raw or raw.startswith("-"):
        return ""
    return raw if _PANE_ID.fullmatch(raw) else ""


def canonical_socket(value: Any) -> str:
    """Resolve symlinks on a socket path so two spellings of the same core match."""
    raw = _text(value)
    if not raw:
        return ""
    try:
        return str(Path(raw).expanduser().resolve())
    except OSError:
        return raw


def default_socket(env: Mapping[str, str] | None = None) -> str:
    """The default `herdr-core` Unix socket path for `env`."""
    source = os.environ if env is None else env
    explicit = _text(source.get("HC_TERMINAL_SOCKET")) or _text(source.get("HC_SOCKET"))
    if explicit:
        return explicit
    session = _text(source.get("HC_SESSION")) or "default"
    runtime_dir = _text(source.get("XDG_RUNTIME_DIR"))
    if runtime_dir:
        return str(Path(runtime_dir) / "herdr-core" / f"{session}.sock")
    state_dir = _text(source.get("XDG_STATE_HOME")) or str(Path.home() / ".local" / "state")
    return str(Path(state_dir) / "herdr-core" / f"{session}.sock")


def resolve_hc_cli(
    env: Mapping[str, str] | None = None,
    *,
    which: Callable[..., str | None] = shutil.which,
) -> str | None:
    """Resolve `herdr-core` (or `hc`) executable path without falling through an explicit override."""
    source = os.environ if env is None else env
    search = source.get("PATH")
    explicit = _text(source.get("HERDR_CORE_BIN")) or _text(source.get("HC_BIN_PATH"))
    if explicit:
        return which(explicit, path=search)
    return which("herdr-core", path=search) or which("hc", path=search)


def resolve_app_cli(
    env: Mapping[str, str] | None = None,
    *,
    which: Callable[..., str | None] = shutil.which,
) -> str | None:
    """Resolve `herdr-app` executable path without falling through an explicit override."""
    source = os.environ if env is None else env
    search = source.get("PATH")
    explicit = _text(source.get("HERDR_APP_BIN"))
    if explicit:
        return which(explicit, path=search)
    return which("herdr-app", path=search)


def app_home(env: Mapping[str, str] | None = None) -> Path:
    """The Herdr Desktop home directory (`~/.config/herdr-app` or `$HERDR_APP_HOME`)."""
    source = os.environ if env is None else env
    explicit = _text(source.get("HERDR_APP_HOME"))
    if explicit:
        return Path(explicit).expanduser()
    xdg = _text(source.get("XDG_CONFIG_HOME"))
    base = Path(xdg).expanduser() if xdg else Path.home() / ".config"
    return base / "herdr-app"


def app_socket_path(env: Mapping[str, str] | None = None) -> Path:
    return app_home(env) / "herdr-app.sock"


def is_app_running(env: Mapping[str, str] | None = None) -> bool:
    """Fast local check for whether the Herdr Desktop window socket is present."""
    try:
        return app_socket_path(env).exists()
    except OSError:
        return False


def is_active(env: Mapping[str, str] | None = None) -> bool:
    """True when running inside a `herdr-core` terminal and not inside legacy Herdr TUI."""
    source = os.environ if env is None else env
    if _text(source.get("HERDR_ENV")) == "1":
        return False
    return bool(terminal_id(source.get("HC_TERMINAL_ID")))


def context(env: Mapping[str, str] | None = None) -> dict[str, str] | None:
    """Current `herdr-core` terminal context from the PTY environment, or None."""
    source = os.environ if env is None else env
    if not is_active(source):
        return None
    tid = terminal_id(source.get("HC_TERMINAL_ID"))
    socket = canonical_socket(default_socket(source))
    return {
        "terminalId": tid,
        "socket": socket,
        "session": _text(source.get("HC_SESSION")) or "default",
        "scope": _text(source.get("HC_SCOPE")),
        "binary": resolve_hc_cli(source) or "herdr-core",
        "appBinary": resolve_app_cli(source) or "",
        "harness": _text(source.get("ORKEST_TERMINAL_HARNESS")),
    }


def _hc_env(
    env: Mapping[str, str] | None = None,
    *,
    socket: str | None = None,
    session: str | None = None,
) -> dict[str, str]:
    merged = dict(os.environ if env is None else env)
    if socket:
        merged["HC_TERMINAL_SOCKET"] = socket
        merged["HC_SOCKET"] = socket
    if session:
        merged["HC_SESSION"] = session
    return merged


def run_hc(
    args: Sequence[str],
    *,
    binary: str | None = None,
    env: Mapping[str, str] | None = None,
    socket: str | None = None,
    session: str | None = None,
    timeout: float = 5.0,
    expect_json: bool = True,
) -> tuple[bool, Any, str]:
    """Invoke `herdr-core` (`hc`) with bounded timeout. Returns `(ok, payload_or_text, error)`."""
    exe = binary or resolve_hc_cli(env)
    if not exe:
        return False, None, "herdr-core CLI not found"
    arg_list = list(args)
    if expect_json and "--json" not in arg_list:
        if "--" in arg_list:
            arg_list.insert(arg_list.index("--"), "--json")
        else:
            arg_list.append("--json")
    command = [exe, *arg_list]
    try:
        completed = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=timeout,
            env=_hc_env(env, socket=socket, session=session),
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        return False, None, str(error)
    stdout = (completed.stdout or "").strip()
    stderr = (completed.stderr or "").strip()
    if completed.returncode != 0:
        return False, None, stderr or stdout or f"hc exited with status {completed.returncode}"
    if not expect_json:
        return True, completed.stdout or "", ""
    if not stdout:
        return True, {}, ""
    try:
        return True, json.loads(stdout), ""
    except ValueError as error:
        return False, None, f"invalid hc JSON: {error}"


def hc_get(
    target: str,
    *,
    binary: str | None = None,
    env: Mapping[str, str] | None = None,
    socket: str | None = None,
    session: str | None = None,
    timeout: float = 3.0,
) -> dict[str, Any] | None:
    tid = terminal_id(target)
    if not tid:
        return None
    ok, payload, _ = run_hc(
        ["get", tid],
        binary=binary,
        env=env,
        socket=socket,
        session=session,
        timeout=timeout,
        expect_json=True,
    )
    return payload if ok and isinstance(payload, dict) else None


def hc_list(
    *,
    all_terminals: bool = False,
    binary: str | None = None,
    env: Mapping[str, str] | None = None,
    socket: str | None = None,
    session: str | None = None,
    timeout: float = 3.0,
) -> list[dict[str, Any]]:
    args = ["ls", "--all"] if all_terminals else ["ls"]
    ok, payload, _ = run_hc(
        args,
        binary=binary,
        env=env,
        socket=socket,
        session=session,
        timeout=timeout,
        expect_json=True,
    )
    if not ok:
        return []
    if isinstance(payload, list):
        return [item for item in payload if isinstance(item, dict)]
    if isinstance(payload, dict) and isinstance(payload.get("terminals"), list):
        return [item for item in payload["terminals"] if isinstance(item, dict)]
    return []


def hc_read(
    target: str,
    *,
    lines: int = 80,
    binary: str | None = None,
    env: Mapping[str, str] | None = None,
    socket: str | None = None,
    session: str | None = None,
    timeout: float = 3.0,
) -> str | None:
    tid = terminal_id(target)
    if not tid:
        return None
    ok, payload, _ = run_hc(
        ["read", "--lines", str(max(0, int(lines))), tid],
        binary=binary,
        env=env,
        socket=socket,
        session=session,
        timeout=timeout,
        expect_json=False,
    )
    return str(payload) if ok else None


def hc_label(
    target: str,
    labels: Mapping[str, str],
    *,
    binary: str | None = None,
    env: Mapping[str, str] | None = None,
    socket: str | None = None,
    session: str | None = None,
    timeout: float = 2.0,
) -> bool:
    """Set or clear (`""`) free-form `key=value` labels on a `herdr-core` terminal."""
    tid = terminal_id(target)
    if not tid or not labels:
        return False
    pairs: list[str] = []
    for key, value in labels.items():
        if not isinstance(key, str) or not _LABEL_KEY.fullmatch(key):
            continue
        clean = " ".join(str(value).split()) if value is not None else ""
        pairs.append(f"{key}={clean}")
    if not pairs:
        return False
    ok, _, _ = run_hc(
        ["label", tid, *pairs],
        binary=binary,
        env=env,
        socket=socket,
        session=session,
        timeout=timeout,
        expect_json=True,
    )
    return ok


def hc_send(
    target: str,
    text: str,
    *,
    if_status: str | None = "idle",
    force: bool = False,
    binary: str | None = None,
    env: Mapping[str, str] | None = None,
    socket: str | None = None,
    session: str | None = None,
    timeout: float = 10.0,
) -> tuple[bool, Any, str]:
    """Send prompt text to a `herdr-core` terminal (draft-aware, optional `--if idle` guard)."""
    tid = terminal_id(target)
    if not tid or not text:
        return False, None, "invalid terminal or empty text"
    args = ["send"]
    if if_status in {"idle", "working"}:
        args.extend(["--if", if_status])
    if force:
        args.append("--force")
    args.extend([tid, text])
    return run_hc(
        args,
        binary=binary,
        env=env,
        socket=socket,
        session=session,
        timeout=timeout,
        expect_json=True,
    )


def run_app(
    args: Sequence[str],
    *,
    binary: str | None = None,
    env: Mapping[str, str] | None = None,
    timeout: float = 5.0,
    expect_json: bool = True,
) -> tuple[bool, Any, str]:
    """Invoke `herdr-app` CLI safely (never bare `herdr-app`, which launches a GUI window)."""
    if not args:
        return False, None, "refusing to invoke bare herdr-app"
    exe = binary or resolve_app_cli(env)
    if not exe:
        return False, None, "herdr-app CLI not found"
    try:
        completed = subprocess.run(
            [exe, *args],
            capture_output=True,
            text=True,
            timeout=timeout,
            env=dict(os.environ if env is None else env),
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        return False, None, str(error)
    stdout = (completed.stdout or "").strip()
    stderr = (completed.stderr or "").strip()
    if completed.returncode != 0:
        return False, None, stderr or stdout or f"herdr-app exited with status {completed.returncode}"
    if not expect_json:
        return True, completed.stdout or "", ""
    if not stdout:
        return True, {}, ""
    try:
        return True, json.loads(stdout), ""
    except ValueError:
        return True, stdout, ""


def app_ls(
    *,
    binary: str | None = None,
    env: Mapping[str, str] | None = None,
    timeout: float = 3.0,
) -> Any:
    ok, payload, _ = run_app(["ls"], binary=binary, env=env, timeout=timeout, expect_json=True)
    return payload if ok else None


def app_status(
    *,
    binary: str | None = None,
    env: Mapping[str, str] | None = None,
    timeout: float = 3.0,
) -> dict[str, Any] | None:
    ok, payload, _ = run_app(["status"], binary=binary, env=env, timeout=timeout, expect_json=True)
    return payload if ok and isinstance(payload, dict) else None


def app_do(
    command: str,
    params: Mapping[str, Any] | None = None,
    *,
    binary: str | None = None,
    env: Mapping[str, str] | None = None,
    timeout: float = 5.0,
) -> tuple[bool, Any, str]:
    args = ["do", command]
    if params is not None:
        args.append(json.dumps(dict(params), separators=(",", ":")))
    return run_app(args, binary=binary, env=env, timeout=timeout, expect_json=True)


def view_key(room: str) -> str:
    return hashlib.sha256(room.encode()).hexdigest()


def views_directory(socket: str | None = None, cache: Path | None = None) -> Path:
    bucket = hashlib.sha256(canonical_socket(socket or default_socket()).encode()).hexdigest()[:24]
    return (cache or runtime_paths.cache_home()) / "herdr-core-views-v1" / bucket


def view_path(room: str, socket: str | None = None, cache: Path | None = None) -> Path:
    return views_directory(socket, cache) / f"{view_key(room)}.json"


def load_json(path: Path) -> dict[str, Any] | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def save_json(path: Path, data: dict[str, Any]) -> None:
    """Replace `path` atomically with user-only permissions."""
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temporary = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        temporary.write_text(json.dumps(data) + "\n", encoding="utf-8")
        temporary.chmod(0o600)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)
