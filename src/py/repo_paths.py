"""Lexical repository-relative path rules shared by Orchestrate scripts.

Paths are trimmed and normalized with :class:`pathlib.Path`, duplicate normalized
paths are removed, and repository-root spellings are accepted only when
``allow_root`` is true. Absolute paths, parent segments, blank values, and paths
whose first component is ``.git`` are rejected. Prefix coverage is lexical:
``.`` covers all paths, otherwise a prefix covers itself and descendants; callers
can exclude ``.git`` and its descendants.
"""

from __future__ import annotations

from pathlib import Path


def normalize_repo_paths(values: list[str], *, allow_root: bool = False) -> list[str]:
    """Normalize repository-relative paths or raise ``ValueError(raw_value)``."""
    normalized: list[str] = []
    for value in values:
        stripped = value.strip()
        candidate = Path(stripped)
        # pathlib reduces `./`, `.//` and an empty string to `.`, so an empty value is refused first.
        clean = candidate.as_posix().rstrip("/")
        if stripped and allow_root and clean == ".":
            if "." not in normalized:
                normalized.append(".")
            continue
        if (
            not stripped
            or candidate.is_absolute()
            or clean == "."
            or ".." in candidate.parts
            or (candidate.parts and candidate.parts[0] == ".git")
        ):
            raise ValueError(value)
        if clean not in normalized:
            normalized.append(clean)
    return normalized


def path_covered_by_prefixes(path: str, prefixes: list[str], *, exclude_git: bool = True) -> bool:
    """Return whether a lexical prefix covers ``path``, optionally excluding ``.git``."""
    if exclude_git and (path == ".git" or path.startswith(".git/")):
        return False
    return any(prefix == "." or path == prefix or path.startswith(f"{prefix}/") for prefix in prefixes)


def check_scoped_paths(repository: Path, paths: list[str]) -> None:
    """Reject declared aliases. A lexical Git audit cannot follow writes through symlinks."""
    root = repository.expanduser().resolve()
    for path in dict.fromkeys(paths):
        candidate = root / path
        if candidate.resolve() != candidate:
            raise ValueError(f"scope path {path!r} traverses a symlink, use its repository-relative target")


def intersect_repo_path_prefixes(paths: list[str], ceiling: list[str]) -> list[str]:
    """Return the lexical intersections of ``paths`` with ``ceiling``, preserving order."""
    if not paths or not ceiling:
        return []
    intersections: list[str] = []
    for path in paths:
        for limit in ceiling:
            if path == ".":
                candidate = limit
            elif limit == ".":
                candidate = path
            elif path == limit or limit.startswith(f"{path}/"):
                candidate = limit
            elif path.startswith(f"{limit}/"):
                candidate = path
            else:
                continue
            if candidate not in intersections:
                intersections.append(candidate)
    if "." in intersections:
        return ["."]
    return intersections


def check_audit_boundaries(paths: list[str], ceiling: list[str]) -> None:
    """A directory hash cannot attribute a change to one of its children."""
    for path in paths:
        if not path_covered_by_prefixes(path, ceiling) and any(limit.startswith(path + "/") for limit in ceiling):
            raise ValueError(f"tracked directory {path!r} spans the write boundary. Track individual outputs instead")


def recorded_ceiling(*records: object) -> list[str] | None:
    """Combine every recorded limit, including older manifests when resuming a job."""
    result = None
    for value in records:
        if value is None:
            continue
        if not isinstance(value, list) or not value or not all(isinstance(p, str) for p in value):
            raise ValueError("invalid recorded user_scope")
        paths = normalize_repo_paths(value, allow_root=True)
        result = paths if result is None else intersect_repo_path_prefixes(result, paths)
        if not result:
            raise ValueError("recorded user_scope boundaries conflict")
    return result
