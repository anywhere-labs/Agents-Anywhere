"""Domain-scoped SQLAlchemy async repository mixins for the AA v3 control plane.

Belongs here:
- ``rows.py``: immutable ``@dataclass`` row/value objects, ``RepositoryBase``, and shared low-level SQL helpers.
- Focused domain repository mixins sharing ``RepositoryBase._engine`` and table definitions from
  ``aa_control.infra.db.schema``:
  - ``users.py``: users, OAuth/OIDC shadow accounts, refresh tokens, per-user preferences
  - ``devices.py``: Connector devices, credentials, client installations, and push tokens
  - ``shares.py``: device sharing invites, active shares, and pending device revocations
  - ``mcp.py``: MCP OAuth 2.1 clients, PKCE auth codes, and access grants
  - ``drive.py`` & ``drive_fs.py``: Cloud Drive policies, files, share links, and transactional path namespace
  - ``assistant.py``: portable assistant conversations, KEK/DEK key envelopes, and Tokens Anywhere connections
  - ``providers.py``: account-level synced user model providers
  - ``previews.py``: port previews and per-user preview policy overrides
  - ``system.py``: metadata-only audit log and runtime instance key-value settings
  - ``telemetry.py``: anonymous aggregated telemetry daily metrics and per-day dedup hashes

Does NOT belong here:
- Business validation, entitlement/policy checks, Redis presence/rate-limit orchestration, or HTTP/RPC
  error mapping (belongs in ``aa_control/services/*`` and ``aa_control/api/*``).
- Schema table definitions or Alembic migrations (belongs in ``../schema.py`` and ``migrations/``).
"""

from __future__ import annotations

from aa_control.infra.db.repos import rows
from aa_control.infra.db.repos.assistant import AssistantRepoMixin
from aa_control.infra.db.repos.devices import DevicesRepoMixin
from aa_control.infra.db.repos.drive import DriveRepoMixin
from aa_control.infra.db.repos.drive_fs import DriveFilesystemRepoMixin
from aa_control.infra.db.repos.mcp import McpRepoMixin
from aa_control.infra.db.repos.previews import PreviewsRepoMixin
from aa_control.infra.db.repos.providers import ProvidersRepoMixin
from aa_control.infra.db.repos.rows import RepositoryBase
from aa_control.infra.db.repos.shares import SharesRepoMixin
from aa_control.infra.db.repos.system import SystemRepoMixin
from aa_control.infra.db.repos.telemetry import (
    TelemetryMetricDelta,
    TelemetryRepoMixin,
    TelemetryRollupSnapshot,
)
from aa_control.infra.db.repos.users import UsersRepoMixin

__all__ = [
    "AssistantRepoMixin",
    "DevicesRepoMixin",
    "DriveFilesystemRepoMixin",
    "DriveRepoMixin",
    "McpRepoMixin",
    "PreviewsRepoMixin",
    "ProvidersRepoMixin",
    "RepositoryBase",
    "SharesRepoMixin",
    "SystemRepoMixin",
    "TelemetryMetricDelta",
    "TelemetryRepoMixin",
    "TelemetryRollupSnapshot",
    "UsersRepoMixin",
    "rows",
]
