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
    # Denies `delete_session` (hard delete is owner-only; collaborator may hide/archive).
    "aap.v1.Sessions": (
        "get_sessions",
        "watch_sessions",
        "get_session",
        "create_session",
        "rename_session",
        "archive_session",
        "fork_session",
        "rewind_session",
        "run_session_action",
        "get_snapshot",
        "get_timeline",
        "watch_session",
        "send",
        "cancel_queued",
        "promote_queued",
        "interrupt",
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
        "watch",
    ),
    # Read-only agent catalog & session refresh; denies all config, install, auth, provider & usage RPCs.
    "aa.v3.Agents": (
        "list",
        "watch",
        "refresh_sessions",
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
