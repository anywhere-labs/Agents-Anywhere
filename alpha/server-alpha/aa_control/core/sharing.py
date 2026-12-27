from __future__ import annotations

from typing import Literal

ShareRole = Literal["collaborator"]
ShareStatus = Literal["active", "revoked"]
DeviceOwnership = Literal["owned", "shared"]

# Collaborator method-level allowlist enforced directly by MeshCall Router `TunnelScope`
# (first line of defense, even on older Connectors) and mirrored by Connector `DeviceGate` ACL.
COLLABORATOR_TUNNEL_SERVICE_METHODS: dict[str, tuple[str, ...]] = {
    # Denies `authenticate` (cannot trigger remote agent OAuth / login on host).
    "aap.v1.Agents": (
        "get_agents",
        "watch_agents",
        "inspect_context",
    ),
    # Denies `delete` (hard delete is owner-only; collaborator may hide/archive via `aa.v3.Device/set_session_archived`).
    "aap.v1.Sessions": (
        "get_sessions",
        "watch_sessions",
        "get_session",
        "create",
        "rename",
        "fork",
        "rewind",
        "run_action",
        "get_snapshot",
        "get_timeline",
        "watch",
        "send",
        "cancel_queued",
        "promote_queued",
        "interrupt",
        "set_selections",
        "run_command",
        "interact",
        "get_commands",
        "get_slots",
        "watch_slots",
        "get_slot",
        "watch_slot",
    ),
    # Denies `update_settings`, `list_paired_clients`, `revoke_paired_client`,
    # `delete_project`, `reorder_project`, `reorder_session`.
    "aa.v3.Device": (
        "info",
        "list_projects",
        "fs_list",
        "fs_search",
        "fs_stat",
        "fs_read",
        "fs_write",
        "fs_mkdir",
        "git_status",
        "git_diff",
        "save_attachment",
        "fetch_drive_file",
        "push_drive_file",
        "ensure_project",
        "update_project",
        "set_session_pinned",
        "mark_session_read",
        "set_session_layout",
        "open_session_tab",
        "update_session_tab",
        "close_session_tabs",
        "reorder_session_tabs",
        "rename_session",
        "set_session_archived",
        "export_session_context",
        "watch",
    ),
    # Read-only agent catalog, icon marks & session refresh; denies all config, install, auth, provider, usage & plugin management RPCs.
    "aa.v3.Agents": (
        "list",
        "watch",
        "refresh_sessions",
        "get_agent_icons",
    ),
    # Full interactive terminal collaboration.
    "aa.v3.Terminals": ("*",),
    # Private port previews only (Connector enforces visibility == "private").
    "aa.v3.Previews": (
        "list",
        "list_ports",
        "open",
        "update",
        "close",
        "watch",
    ),
    # `aa.v3.Logs` is intentionally omitted (owner-only).
}


def format_share_principal(share_id: str, guest_user_id: str, client_id: str) -> str:
    """Format a collaborator tunnel principal recognized by Connector `DeviceGate`."""
    return f"share:{share_id}/user:{guest_user_id}/client:{client_id}"


def parse_share_principal(principal: str) -> tuple[str, str, str] | None:
    """Parse ``share:<share_id>/user:<guest_user_id>/client:<client_id>`` back into its 3 parts."""
    parts = principal.strip().split("/")
    if len(parts) != 3:
        return None
    if not (
        parts[0].startswith("share:")
        and parts[1].startswith("user:")
        and parts[2].startswith("client:")
    ):
        return None
    share_id = parts[0][len("share:") :].strip()
    guest_user_id = parts[1][len("user:") :].strip()
    client_id = parts[2][len("client:") :].strip()
    if not share_id or not guest_user_id or not client_id:
        return None
    return share_id, guest_user_id, client_id
