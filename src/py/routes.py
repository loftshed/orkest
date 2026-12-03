"""Role-based routes: which engine, model and effort a role (implementation, consultation, ...) uses.

Defaults live in references/routes.default.json; the user's ~/.config/orchestrate/config.json (or
$ORCHESTRATE_CONFIG, with legacy ~/.config/agent-executor/config.json / $AGENT_EXECUTOR_CONFIG fallback)
overrides any route. The code holds no model IDs of its own.
"""

from __future__ import annotations

import functools
import importlib.util
import json
from pathlib import Path
from typing import Any

ENGINE_DEFAULT_ORDER = ("implementation", "gemini", "claude", "opencode", "consultation")


@functools.cache
def _runtime_paths() -> Any:
    path = Path(__file__).with_name("runtime_paths.py")
    spec = importlib.util.spec_from_file_location("orchestrate_runtime_paths", path)
    if spec is None or spec.loader is None:
        raise RuntimeError("cannot load runtime_paths")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


DEFAULTS_PATH = _runtime_paths().runtime_root(__file__) / "references" / "routes.default.json"


def config_path() -> Path:
    return _runtime_paths().config_path()


def load_config() -> dict[str, Any]:
    path = config_path()
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except ValueError as error:
        raise ValueError(f"{path}: invalid JSON: {error}") from error


def load_routes() -> dict[str, dict[str, Any]]:
    routes = json.loads(DEFAULTS_PATH.read_text(encoding="utf-8"))["routes"]
    for role, route in (load_config().get("routes") or {}).items():
        if not isinstance(route, dict) or not route.get("engine"):
            raise ValueError(f"{config_path()}: route {role!r} needs at least an engine")
        routes[role] = dict(route)
    return routes


def route_candidates(role: str, routes: dict[str, dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    """Return a route's primary choice followed by its ranked alternates."""
    effective_routes = routes if routes is not None else load_routes()
    try:
        route = effective_routes[role]
    except KeyError as error:
        raise ValueError(f"unknown route {role!r}") from error
    if not isinstance(route, dict) or not route.get("engine") or (not route.get("model") and route["engine"] != "kiro"):
        raise ValueError(f"route {role!r} needs an engine and model")
    alternates = route.get("alternates", [])
    if not isinstance(alternates, list) or any(
        not isinstance(candidate, dict) or not candidate.get("engine") or not candidate.get("model")
        for candidate in alternates
    ):
        raise ValueError(f"route {role!r} alternates must be an array of engine/model objects")
    primary = {key: value for key, value in route.items() if key != "alternates"}
    return [primary, *(dict(candidate) for candidate in alternates)]


def engine_default(engine: str, routes: dict[str, dict[str, Any]] | None = None) -> dict[str, Any] | None:
    """The route an engine uses when only --engine is given: the first role, in a fixed order, on it."""
    routes = routes if routes is not None else load_routes()
    ordered = [*ENGINE_DEFAULT_ORDER, *sorted(set(routes) - set(ENGINE_DEFAULT_ORDER))]
    return next((routes[role] for role in ordered if role in routes and routes[role].get("engine") == engine), None)


def starter_config() -> dict[str, Any]:
    defaults = json.loads(DEFAULTS_PATH.read_text(encoding="utf-8"))
    return {"schema": "agent-executor.config.v1", "routes": defaults["routes"]}
