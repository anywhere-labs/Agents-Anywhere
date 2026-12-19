"""Thin composition facade for the AA v3 control-plane SQLAlchemy repositories.

All domain SQL persistence lives under ``aa_control/infra/db/repos/<domain>.py``; this module
composes those mixins into ``ControlRepository`` and re-exports row dataclasses and shared
row mappers so existing callers remain backwards-compatible.
"""

from __future__ import annotations

from sqlalchemy.ext.asyncio import AsyncEngine

from aa_control.infra.db.repos import (
    AssistantRepoMixin,
    DevicesRepoMixin,
    DriveRepoMixin,
    McpRepoMixin,
    PreviewsRepoMixin,
    ProvidersRepoMixin,
    SharesRepoMixin,
    SystemRepoMixin,
    TelemetryMetricDelta,
    TelemetryRepoMixin,
    TelemetryRollupSnapshot,
    UsersRepoMixin,
)
from aa_control.infra.db.repos.drive import _to_drive_policy as _to_drive_policy
from aa_control.infra.db.repos.drive_fs import (
    _DRIVE_ACTIVE_STATUSES as _DRIVE_ACTIVE_STATUSES,
)
from aa_control.infra.db.repos.drive_fs import (
    _drive_conflict as _drive_conflict,
)
from aa_control.infra.db.repos.drive_fs import (
    _drive_lock_key as _drive_lock_key,
)
from aa_control.infra.db.repos.drive_fs import (
    _DriveNamespace as _DriveNamespace,
)
from aa_control.infra.db.repos.drive_fs import (
    _path_below as _path_below,
)
from aa_control.infra.db.repos.drive_fs import (
    _path_within as _path_within,
)
from aa_control.infra.db.repos.previews import _to_preview_policy as _to_preview_policy
from aa_control.infra.db.repos.rows import (
    AssistantConversationMetaRow,
    AssistantConversationRow,
    AssistantConversationTombstoneRow,
    AssistantKeyEnvelopeRow,
    AssistantTokensConnectionRow,
    ClientRow,
    DeviceRow,
    DeviceShareInviteRow,
    DeviceShareMemberRow,
    DeviceShareRow,
    DriveFileRow,
    DriveFolderDeletion,
    DriveFolderMove,
    DriveFolderRow,
    DrivePathProbe,
    DrivePlacement,
    DrivePolicyRow,
    DriveShareLinkRow,
    DriveUsageSnapshot,
    McpAuthCodeRow,
    McpClientRow,
    McpGrantRow,
    PreviewPolicyRow,
    PreviewRow,
    RefreshTokenRow,
    SharedDeviceRow,
    UserModelProviderRow,
    UserPushPreferencesRow,
    UserRow,
)
from aa_control.infra.db.repos.rows import (
    _insert_ignoring_conflicts as _insert_ignoring_conflicts,
)
from aa_control.infra.db.repos.users import _to_user as _to_user


class ControlRepository(
    UsersRepoMixin,
    DevicesRepoMixin,
    SharesRepoMixin,
    McpRepoMixin,
    DriveRepoMixin,
    AssistantRepoMixin,
    ProvidersRepoMixin,
    PreviewsRepoMixin,
    SystemRepoMixin,
    TelemetryRepoMixin,
):
    """Async PostgreSQL repository for the AA v3 lightweight control plane."""

    def __init__(self, engine: AsyncEngine) -> None:
        super().__init__(engine)


__all__ = [
    "AssistantConversationMetaRow",
    "AssistantConversationRow",
    "AssistantConversationTombstoneRow",
    "AssistantKeyEnvelopeRow",
    "AssistantTokensConnectionRow",
    "ClientRow",
    "ControlRepository",
    "DeviceRow",
    "DeviceShareInviteRow",
    "DeviceShareMemberRow",
    "DeviceShareRow",
    "DriveFileRow",
    "DriveFolderDeletion",
    "DriveFolderMove",
    "DriveFolderRow",
    "DrivePathProbe",
    "DrivePlacement",
    "DrivePolicyRow",
    "DriveShareLinkRow",
    "DriveUsageSnapshot",
    "McpAuthCodeRow",
    "McpClientRow",
    "McpGrantRow",
    "PreviewPolicyRow",
    "PreviewRow",
    "RefreshTokenRow",
    "SharedDeviceRow",
    "TelemetryMetricDelta",
    "TelemetryRollupSnapshot",
    "UserModelProviderRow",
    "UserPushPreferencesRow",
    "UserRow",
]
