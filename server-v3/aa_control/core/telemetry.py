"""Product Improvement Program (anonymous telemetry & diagnostics) SSOT allowlists and normalizers.

Aligned 1:1 with ``contracts/aa-v3/telemetry.json`` so ``server-v3`` remains self-contained
for standalone Docker packaging while deterministically matching every client SDK.

Privacy invariants:
- Never accept or retain free-text fields, user/device identifiers, prompts, paths, or client IPs.
- Unknown ``agent_id`` values collapse to ``"custom"``; unknown ``error_code`` values collapse to ``"unknown"``.
- ``app_version`` and ``os_version`` are sanitized to short safe strings (<= 32 chars,
  ``^[A-Za-z0-9._+\\- ]+$``) or fall back to ``"unknown"``.
- ``anon_id`` is never persisted raw; only daily salted ``sha256(f"{bucket_date}:{anon_id}")[:16]``
  is stored for per-day unique-device deduplication.
"""

from __future__ import annotations

import hashlib
import re
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Literal

TELEMETRY_CONTRACT_VERSION = 1
TELEMETRY_ENDPOINT_PATH = "/telemetry/batch"
MAX_EVENTS_PER_BATCH = 50
MAX_COUNT_PER_EVENT = 10_000
MAX_DIMS_PER_EVENT = 32
TELEMETRY_RATE_LIMIT_PER_MIN = 60
ANON_SEEN_RETENTION_DAYS = 90
ANON_ID_PATTERN = r"^[0-9a-f]{32}$"

_ANON_ID_RE = re.compile(r"^[0-9a-f]{32}\Z")
_SAFE_SHORT_VERSION_RE = re.compile(r"^[A-Za-z0-9._+\- ]{1,32}\Z")
_WEBVIEW_MAJOR_RE = re.compile(r"^[Mm]?(\d{1,4})\Z")

TelemetryChannel = Literal["release", "beta", "alpha"]
TelemetryPlatform = Literal["macos", "linux", "windows", "web", "desktop", "ios", "android"]
TelemetryFormFactor = Literal["desktop", "phone", "tablet", "foldable", "server", "unknown"]

TELEMETRY_CHANNELS: tuple[str, ...] = ("release", "beta", "alpha")
TELEMETRY_CHANNELS_SET: frozenset[str] = frozenset(TELEMETRY_CHANNELS)

TELEMETRY_PLATFORMS: tuple[str, ...] = (
    "macos",
    "linux",
    "windows",
    "web",
    "desktop",
    "ios",
    "android",
)
TELEMETRY_PLATFORMS_SET: frozenset[str] = frozenset(TELEMETRY_PLATFORMS)

TELEMETRY_FORM_FACTORS: tuple[str, ...] = (
    "desktop",
    "phone",
    "tablet",
    "foldable",
    "server",
    "unknown",
)
TELEMETRY_FORM_FACTORS_SET: frozenset[str] = frozenset(TELEMETRY_FORM_FACTORS)

BUILTIN_AGENT_IDS: tuple[str, ...] = (
    "claude",
    "codex",
    "codex-native",
    "antigravity",
    "antigravity-acp",
    "pi",
    "dsh",
    "workbuddy",
    "opencode",
    "gemini",
    "aider",
    "cline",
    "goose",
    "qwen",
    "kiro",
    "cursor",
    "amp",
    "factory",
    "junie",
)
BUILTIN_AGENT_IDS_SET: frozenset[str] = frozenset(BUILTIN_AGENT_IDS)
FALLBACK_AGENT_ID = "custom"

TELEMETRY_ERROR_CODES: tuple[str, ...] = (
    "timeout",
    "offline",
    "network",
    "auth_expired",
    "permission_denied",
    "not_found",
    "already_running",
    "brew_conflict",
    "npm_failed",
    "rate_limited",
    "steer_no_active_turn",
    "e2e_handshake_failed",
    "webview_crash",
    "unhandled_exception",
    "cancelled",
    "unknown",
)
TELEMETRY_ERROR_CODES_SET: frozenset[str] = frozenset(TELEMETRY_ERROR_CODES)
FALLBACK_ERROR_CODE = "unknown"

LATENCY_BUCKETS: tuple[str, ...] = ("<300ms", "300ms-1s", "1-3s", ">3s")
LATENCY_BUCKETS_SET: frozenset[str] = frozenset(LATENCY_BUCKETS)

TURN_BUCKETS: tuple[str, ...] = ("1", "2-5", "6-20", "21+")
TURN_BUCKETS_SET: frozenset[str] = frozenset(TURN_BUCKETS)

CONNECTOR_MODES: frozenset[str] = frozenset(("standard", "encrypted", "local_only"))
BOOL_STRINGS: frozenset[str] = frozenset(("true", "false"))
AGENT_TRANSPORTS: frozenset[str] = frozenset(("native", "acp", "unknown"))
CONNECTION_TYPES: frozenset[str] = frozenset(("cloud", "lan", "lan_relay", "local"))
OUTCOME_VALUES: frozenset[str] = frozenset(("ok", "error"))
LIFECYCLE_OPS: frozenset[str] = frozenset(("install", "update", "launch", "turn"))
CLIENT_ERROR_MODULES: frozenset[str] = frozenset(
    ("webview", "ui", "mesh", "terminal", "storage", "push", "updater", "other")
)
TELEMETRY_FEATURES: tuple[str, ...] = (
    "terminal",
    "files",
    "git_diff",
    "side_browser",
    "port_preview",
    "rewind",
    "fork",
    "steer",
    "export_context",
    "mentions",
    "voice_input",
    "attachments",
    "orches_local",
    "orches_cloud",
    "push_notifications",
    "live_activity",
    "lan_pairing",
    "device_share",
)
TELEMETRY_FEATURES_SET: frozenset[str] = frozenset(TELEMETRY_FEATURES)

REAL_EVENT_NAMES: tuple[str, ...] = (
    "client.active",
    "connector.active",
    "agent.installed",
    "agent.session_created",
    "agent.turn_sent",
    "feature.used",
    "connection.result",
    "agent.lifecycle",
    "client.error",
)
REAL_EVENT_NAMES_SET: frozenset[str] = frozenset(REAL_EVENT_NAMES)

# Internal synthetic rollup event names (never accepted from external clients; excluded from real event counts).
SYNTHETIC_EVENT_PREFIX = "env."
ENV_ACTIVE_ALL_EVENT = "env.active_all"
ENV_ACTIVE_CHANNEL_EVENT = "env.active"
ENV_DEVICE_EVENT = "env.device"
ENV_OS_EVENT = "env.os"
ENV_WEBVIEW_EVENT = "env.webview"
ENV_FORM_FACTOR_EVENT = "env.form_factor"
ENV_AGENT_ACTIVE_EVENT = "env.agent_active"
ENV_CONNECTION_EVENT = "env.connection"
ROLLUP_WILDCARD = "_all"

FORBIDDEN_FIELDS: frozenset[str] = frozenset(
    (
        "user_id",
        "email",
        "device_id",
        "device_name",
        "hostname",
        "session_id",
        "prompt",
        "message",
        "content",
        "title",
        "cwd",
        "path",
        "repo",
        "command",
        "api_key",
        "token",
        "ip",
    )
)

ENV_OPT_OUT_AA_TELEMETRY: frozenset[str] = frozenset(("0", "false", "off", "no"))
ENV_OPT_OUT_DO_NOT_TRACK: frozenset[str] = frozenset(("1", "true"))


@dataclass(frozen=True)
class NormalizedTelemetryEvent:
    name: str
    dims: dict[str, str]
    dim_key: str
    count: int


def is_valid_anon_id(value: str | None) -> bool:
    return isinstance(value, str) and bool(_ANON_ID_RE.fullmatch(value))


def normalize_agent_id(raw: Any) -> str:
    if not isinstance(raw, str):
        return FALLBACK_AGENT_ID
    cleaned = raw.strip().lower()
    if cleaned in BUILTIN_AGENT_IDS_SET:
        return cleaned
    return FALLBACK_AGENT_ID


def normalize_error_code(raw: Any) -> str:
    if not isinstance(raw, str):
        return FALLBACK_ERROR_CODE
    cleaned = raw.strip().lower()
    if cleaned in TELEMETRY_ERROR_CODES_SET:
        return cleaned
    return FALLBACK_ERROR_CODE


def bucket_latency_ms(ms: int | float) -> str:
    if ms < 300:
        return "<300ms"
    if ms < 1000:
        return "300ms-1s"
    if ms < 3000:
        return "1-3s"
    return ">3s"


def bucket_turns(turns: int) -> str:
    if turns <= 1:
        return "1"
    if turns <= 5:
        return "2-5"
    if turns <= 20:
        return "6-20"
    return "21+"


def is_telemetry_disabled_by_env(env: Mapping[str, str]) -> bool:
    aa_val = env.get("AA_TELEMETRY")
    if aa_val is not None and aa_val.strip().lower() in ENV_OPT_OUT_AA_TELEMETRY:
        return True
    dnt_val = env.get("DO_NOT_TRACK")
    if dnt_val is not None and dnt_val.strip().lower() in ENV_OPT_OUT_DO_NOT_TRACK:
        return True
    return False


def sanitize_short_version(raw: Any) -> str:
    if not isinstance(raw, str):
        return "unknown"
    cleaned = raw.strip()
    if not cleaned or len(cleaned) > 32:
        return "unknown"
    if not _SAFE_SHORT_VERSION_RE.fullmatch(cleaned):
        return "unknown"
    return cleaned


def sanitize_form_factor(raw: Any) -> str:
    if not isinstance(raw, str):
        return "unknown"
    cleaned = raw.strip().lower()
    if cleaned in TELEMETRY_FORM_FACTORS_SET:
        return cleaned
    return "unknown"


def sanitize_webview_major(raw: Any) -> int | None:
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, int):
        return raw if 1 <= raw <= 9999 else None
    if isinstance(raw, str):
        match = _WEBVIEW_MAJOR_RE.fullmatch(raw.strip())
        if match:
            val = int(match.group(1))
            return val if 1 <= val <= 9999 else None
    return None


def canonicalize_dim_key(dims: Mapping[str, str]) -> str:
    if not dims:
        return ""
    return "&".join(f"{k}={dims[k]}" for k in sorted(dims))


def parse_dim_key(dim_key: str) -> dict[str, str]:
    if not dim_key:
        return {}
    result: dict[str, str] = {}
    for pair in dim_key.split("&"):
        if "=" not in pair:
            continue
        k, v = pair.split("=", 1)
        if k:
            result[k] = v
    return result


def compute_metric_hash(
    *,
    channel: str,
    platform: str,
    app_version: str,
    event_name: str,
    dim_key: str,
) -> str:
    raw = f"{channel}\x00{platform}\x00{app_version}\x00{event_name}\x00{dim_key}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:32]


def compute_anon_hash(*, bucket_date: str, anon_id: str) -> str:
    raw = f"{bucket_date}:{anon_id}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def _normalize_bool_str(raw: Any) -> str | None:
    if isinstance(raw, bool):
        return "true" if raw else "false"
    if isinstance(raw, str):
        cleaned = raw.strip().lower()
        if cleaned in BOOL_STRINGS:
            return cleaned
    return None


def _normalize_enum(raw: Any, allowed: frozenset[str]) -> str | None:
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip().lower()
    if cleaned in allowed:
        return cleaned
    return None


def _normalize_latency_bucket(raw: Any) -> str | None:
    if isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)) and raw >= 0:
        return bucket_latency_ms(raw)
    if isinstance(raw, str):
        cleaned = raw.strip()
        if cleaned in LATENCY_BUCKETS_SET:
            return cleaned
    return None


def _normalize_turn_bucket(raw: Any) -> str | None:
    if isinstance(raw, bool):
        return None
    if isinstance(raw, int) and raw >= 1:
        return bucket_turns(raw)
    if isinstance(raw, str):
        cleaned = raw.strip()
        if cleaned in TURN_BUCKETS_SET:
            return cleaned
    return None


def normalize_telemetry_event(
    *,
    name: str,
    dims: Mapping[str, Any] | None,
    count: int = 1,
) -> NormalizedTelemetryEvent | None:
    """Validate and normalize a single telemetry event against the SSOT allowlist.

    Returns ``None`` when the event name is unrecognized, ``count`` is out of bounds,
    or a required categorical dimension (e.g. ``feature`` on ``feature.used``,
    ``connection``/``outcome`` on ``connection.result``, ``op``/``outcome`` on
    ``agent.lifecycle``) is missing or invalid. Unknown and forbidden dim keys are
    always dropped.
    """
    event_name = name.strip() if isinstance(name, str) else ""
    if event_name not in REAL_EVENT_NAMES_SET:
        return None
    if isinstance(count, bool) or not isinstance(count, int):
        return None
    if count < 1 or count > MAX_COUNT_PER_EVENT:
        return None

    raw_dims: Mapping[str, Any] = dims if isinstance(dims, Mapping) else {}
    # Strip any forbidden PII keys immediately before per-event allowlist extraction.
    safe_dims = {k: v for k, v in raw_dims.items() if isinstance(k, str) and k not in FORBIDDEN_FIELDS}

    clean: dict[str, str] = {}

    if event_name == "client.active":
        pass

    elif event_name == "connector.active":
        mode = _normalize_enum(safe_dims.get("mode"), CONNECTOR_MODES)
        if mode is not None:
            clean["mode"] = mode
        lan_enabled = _normalize_bool_str(safe_dims.get("lan_enabled"))
        if lan_enabled is not None:
            clean["lan_enabled"] = lan_enabled

    elif event_name == "agent.installed":
        clean["agent_id"] = normalize_agent_id(safe_dims.get("agent_id"))

    elif event_name == "agent.session_created":
        clean["agent_id"] = normalize_agent_id(safe_dims.get("agent_id"))
        if "transport" in safe_dims and safe_dims["transport"] is not None:
            clean["transport"] = _normalize_enum(safe_dims.get("transport"), AGENT_TRANSPORTS) or "unknown"
        conn = _normalize_enum(safe_dims.get("connection"), CONNECTION_TYPES)
        if conn is not None:
            clean["connection"] = conn

    elif event_name == "agent.turn_sent":
        clean["agent_id"] = normalize_agent_id(safe_dims.get("agent_id"))
        conn = _normalize_enum(safe_dims.get("connection"), CONNECTION_TYPES)
        if conn is not None:
            clean["connection"] = conn
        tb = _normalize_turn_bucket(safe_dims.get("turn_bucket"))
        if tb is not None:
            clean["turn_bucket"] = tb

    elif event_name == "feature.used":
        feat = _normalize_enum(safe_dims.get("feature"), TELEMETRY_FEATURES_SET)
        if feat is None:
            return None
        clean["feature"] = feat

    elif event_name == "connection.result":
        conn = _normalize_enum(safe_dims.get("connection"), CONNECTION_TYPES)
        outcome = _normalize_enum(safe_dims.get("outcome"), OUTCOME_VALUES)
        if conn is None or outcome is None:
            return None
        clean["connection"] = conn
        clean["outcome"] = outcome
        lb = _normalize_latency_bucket(safe_dims.get("latency_bucket"))
        if lb is not None:
            clean["latency_bucket"] = lb
        if outcome == "error":
            clean["error_code"] = normalize_error_code(safe_dims.get("error_code"))

    elif event_name == "agent.lifecycle":
        op = _normalize_enum(safe_dims.get("op"), LIFECYCLE_OPS)
        outcome = _normalize_enum(safe_dims.get("outcome"), OUTCOME_VALUES)
        if op is None or outcome is None:
            return None
        clean["agent_id"] = normalize_agent_id(safe_dims.get("agent_id"))
        clean["op"] = op
        clean["outcome"] = outcome
        if outcome == "error":
            clean["error_code"] = normalize_error_code(safe_dims.get("error_code"))

    elif event_name == "client.error":
        mod = _normalize_enum(safe_dims.get("module"), CLIENT_ERROR_MODULES) or "other"
        clean["module"] = mod
        clean["error_code"] = normalize_error_code(safe_dims.get("error_code"))

    return NormalizedTelemetryEvent(
        name=event_name,
        dims=clean,
        dim_key=canonicalize_dim_key(clean),
        count=count,
    )
