"""Preset empty drawer for domain-scoped database repositories extracted from ``../repositories.py``.

Belongs here:
- Focused SQLAlchemy async repository modules split by domain (e.g. ``devices.py``, ``shares.py``,
  ``drive.py``, ``previews.py``, ``push.py``, ``mcp.py``) sharing the same ``AsyncEngine`` and
  table definitions from ``aa_control.infra.db.schema``.
- Pure SQL persistence helpers that ``ControlRepository`` (or domain services directly) can delegate to.

Does NOT belong here:
- Business validation, entitlement/policy checks, Redis presence/rate-limit orchestration, or HTTP/RPC
  error mapping (belongs in ``aa_control/services/*`` and ``aa_control/api/*``).
- Schema table definitions or Alembic migrations (belongs in ``../schema.py`` and ``migrations/``).
"""
