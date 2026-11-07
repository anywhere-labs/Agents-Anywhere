from __future__ import annotations

import os
import time
from pathlib import Path
from typing import Any, Awaitable, Callable


MAX_DIR_ENTRIES = 500
MAX_OUTPUT_CHARS = 64_000
MAX_READ_TEXT_BYTES = 4 * 1024 * 1024

# Connector credentials must never reach spawned processes: shells and PTYs
# run arbitrary user commands, and `printenv` in a terminal would otherwise
# hand out the long-lived connector token.
PROTECTED_ENV_PREFIXES = ("AGENT_CONNECTOR_", "AGENT_SERVER_")
PROTECTED_ENV_NAMES = {
    "AGENT_CONNECTOR_ID",
    "AGENT_CONNECTOR_TOKEN",
    "AGENT_CONNECTOR_CONFIG",
    "AGENT_CONNECTOR_DATA_DIR",
    "AGENT_CONNECTOR_STATE_FILE",
    "AGENT_SERVER_URL",
}

Notify = Callable[[str, dict[str, Any]], Awaitable[None]]


def child_environment(overrides: Any) -> dict[str, str]:
    """The process environment for a spawned shell/PTY, minus connector secrets.

    Overrides may add or replace any other variable; protected names are
    stripped both from the inherited environment and from the overrides.
    """
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.startswith(PROTECTED_ENV_PREFIXES) and key not in PROTECTED_ENV_NAMES
    }
    if isinstance(overrides, dict):
        for key, value in overrides.items():
            if not isinstance(key, str) or not key or "=" in key or "\x00" in key:
                continue
            if key.startswith(PROTECTED_ENV_PREFIXES) or key in PROTECTED_ENV_NAMES:
                continue
            if value is None:
                env.pop(key, None)
                continue
            if isinstance(value, str) and "\x00" not in value:
                env[key] = value
    return env


class StaleFileError(Exception):
    """Raised when fs.writeFile's ifMatch check fails."""

    code = "stale"


def workspace_root(params: dict[str, Any]) -> Path:
    raw_root = params.get("root") or params.get("cwd")
    if not isinstance(raw_root, str) or not raw_root.strip():
        raise ValueError("root is required")
    return Path(raw_root).expanduser().resolve(strict=False)


def resolve_path(root: Path, raw_path: str) -> Path:
    path = Path(raw_path).expanduser()
    if not path.is_absolute():
        path = root / path
    return path.resolve(strict=False)


def nearest_existing_dir(path: Path, *, fallback: Path | None = None) -> Path:
    """Return `path` if it is a directory, otherwise the closest existing parent.

    Workspace paths can point at projects that were deleted or moved after a
    session was recorded. Runtime panels should still open somewhere useful
    instead of failing on a stale cwd/path.
    """
    current = path
    while True:
        if current.is_dir():
            return current
        parent = current.parent
        if parent == current:
            break
        current = parent
    if fallback is not None:
        fallback_current = fallback
        while True:
            if fallback_current.is_dir():
                return fallback_current
            parent = fallback_current.parent
            if parent == fallback_current:
                break
            fallback_current = parent
    return Path.cwd()


def required_string(params: dict[str, Any], key: str) -> str:
    value = params.get(key)
    if not isinstance(value, str) or not value:
        raise ValueError(f"{key} is required")
    return value


def required_text(params: dict[str, Any], key: str) -> str:
    value = params.get(key)
    if not isinstance(value, str):
        raise ValueError(f"{key} is required")
    return value


def required_int(params: dict[str, Any], key: str) -> int:
    value = params.get(key)
    if not isinstance(value, int):
        raise ValueError(f"{key} is required")
    return value


def encoding(params: dict[str, Any]) -> str:
    value = params.get("encoding", "utf8")
    if value not in {"utf8", "utf-8"}:
        raise ValueError("only utf8 encoding is supported")
    return "utf-8"


def decode_output(output: bytes) -> tuple[str, bool]:
    text = output.decode("utf-8", errors="replace")
    if len(text) <= MAX_OUTPUT_CHARS:
        return text, False
    return text[:MAX_OUTPUT_CHARS], True


def shell_result(
    cwd: Path,
    command: str,
    exit_code: int | None,
    timed_out: bool,
    start: float,
    stdout: bytes,
    stderr: bytes,
) -> dict[str, Any]:
    stdout_text, stdout_truncated = decode_output(stdout)
    stderr_text, stderr_truncated = decode_output(stderr)
    return {
        "cwd": str(cwd),
        "command": command,
        "exitCode": exit_code,
        "timedOut": timed_out,
        "durationMs": int((time.monotonic() - start) * 1000),
        "stdout": stdout_text,
        "stderr": stderr_text,
        "stdoutTruncated": stdout_truncated,
        "stderrTruncated": stderr_truncated,
    }
