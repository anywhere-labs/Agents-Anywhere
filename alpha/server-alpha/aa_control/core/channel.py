"""Release channel identity for ``aa_control``.

In ``alpha/server-alpha/``, only ``DEFAULT_SERVER_CHANNEL`` changes to ``"alpha"``;
every other module reads the resolved channel from ``ControlSettings.channel``.
"""

from __future__ import annotations

from typing import Literal

ServerChannel = Literal["release", "alpha"]

DEFAULT_SERVER_CHANNEL: Literal["release", "alpha"] = "alpha"


def orches_command(channel: ServerChannel) -> str:
    return "orches-alpha" if channel == "alpha" else "orches"


def resolve_server_channel(env_value: str | None) -> Literal["release", "alpha"]:
    """Resolve ``AA_CONTROL_CHANNEL`` into a canonical channel literal.

    Unset or blank values fall back to ``DEFAULT_SERVER_CHANNEL``.
    """
    if env_value is None:
        return DEFAULT_SERVER_CHANNEL
    cleaned = env_value.strip().lower()
    if not cleaned:
        return DEFAULT_SERVER_CHANNEL
    if cleaned == "alpha":
        return "alpha"
    if cleaned == "release":
        return "release"
    raise ValueError(f"AA_CONTROL_CHANNEL must be 'release' or 'alpha', got {env_value!r}")
