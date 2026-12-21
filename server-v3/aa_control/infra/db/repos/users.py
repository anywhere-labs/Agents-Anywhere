"""Users, OAuth/OIDC accounts, refresh tokens, and per-user preferences repository."""

from __future__ import annotations

import json
import secrets
import time
from collections.abc import Mapping
from datetime import datetime
from typing import Any

from sqlalchemy import func, insert, select, update
from sqlalchemy.exc import IntegrityError

from aa_control.core.entitlements import EntitlementMap, sanitize_entitlements
from aa_control.core.utc import utc_now_iso
from aa_control.infra.db import schema
from aa_control.infra.db.repos.rows import (
    RefreshTokenRow,
    RepositoryBase,
    UserPushPreferencesRow,
    UserRow,
)


def _to_user(row: Any) -> UserRow:
    raw_ent_json = row["entitlements_json"] if "entitlements_json" in row else None
    entitlements: EntitlementMap | None = None
    if raw_ent_json is not None:
        try:
            parsed = json.loads(str(raw_ent_json))
            entitlements = sanitize_entitlements(parsed) if isinstance(parsed, Mapping) else {}
        except (ValueError, TypeError):
            entitlements = {}
    return UserRow(
        id=str(row["id"]),
        password_hash=str(row["password_hash"]),
        role=str(row["role"]),
        disabled=bool(row["disabled"]),
        email=row["email"],
        display_name=str(row["display_name"]),
        created_at=str(row["created_at"]),
        updated_at=str(row["updated_at"]),
        avatar=row["avatar"],
        plan=row["plan"] if "plan" in row else None,
        entitlements=entitlements,
        entitlements_synced_at=row["entitlements_synced_at"] if "entitlements_synced_at" in row else None,
    )


def _to_refresh(row: Any) -> RefreshTokenRow:
    return RefreshTokenRow(
        id=str(row["id"]),
        user_id=str(row["user_id"]),
        client_id=str(row["client_id"]),
        access_level=str(row.get("access_level") or "full") if hasattr(row, "get") else str(row["access_level"]),
        token_hash=str(row["token_hash"]),
        expires_at=int(row["expires_at"]),
        revoked_at=row["revoked_at"],
        created_at=str(row["created_at"]),
    )


class UsersRepoMixin(RepositoryBase):
    """Persistence methods for users, OAuth/OIDC identities, and refresh tokens."""

    # ------------------------------------------------------------------
    # Users & OAuth accounts
    # ------------------------------------------------------------------

    async def count_users(self) -> int:
        async with self._engine.connect() as conn:
            res = await conn.execute(select(func.count()).select_from(schema.users))
            return int(res.scalar_one())

    async def get_user_by_id(self, user_id: str) -> UserRow | None:
        async with self._engine.connect() as conn:
            row = (await conn.execute(select(schema.users).where(schema.users.c.id == user_id))).mappings().first()
            return _to_user(row) if row else None

    async def get_user_by_email(self, email: str) -> UserRow | None:
        normalized = email.strip().lower()
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(select(schema.users).where(func.lower(schema.users.c.email) == normalized))
            ).mappings().first()
            return _to_user(row) if row else None

    async def create_user(
        self,
        *,
        email: str | None,
        password_hash: str,
        display_name: str,
        role: str = "member",
    ) -> UserRow:
        now = utc_now_iso()
        user_id = f"usr_{secrets.token_hex(12)}"
        normalized_email = email.strip().lower() if email else None
        async with self._engine.begin() as conn:
            await conn.execute(
                insert(schema.users).values(
                    id=user_id,
                    password_hash=password_hash,
                    role=role,
                    disabled=0,
                    email=normalized_email,
                    email_verified_at=None,
                    display_name=display_name or (normalized_email.split("@")[0] if normalized_email else user_id),
                    avatar=None,
                    created_at=now,
                    updated_at=now,
                )
            )
        return UserRow(
            id=user_id,
            password_hash=password_hash,
            role=role,
            disabled=False,
            email=normalized_email,
            display_name=display_name or (normalized_email.split("@")[0] if normalized_email else user_id),
            created_at=now,
            updated_at=now,
        )

    async def get_or_create_oauth_user(
        self,
        *,
        provider: str,
        subject: str,
        email: str | None,
        display_name: str,
        allow_create: bool,
        avatar: str | None = None,
        sync_avatar: bool = False,
        plan: str | None = None,
        sync_plan: bool = False,
        entitlements: Mapping[str, Any] | None = None,
        sync_entitlements: bool = False,
    ) -> UserRow | None:
        now = utc_now_iso()
        normalized_email = email.strip().lower() if email else None
        cleaned_plan = plan.strip() if isinstance(plan, str) and plan.strip() else None
        encoded_ent = (
            json.dumps(sanitize_entitlements(entitlements), sort_keys=True)
            if sync_entitlements
            else None
        )

        def _sync_updates(current: Any) -> dict[str, Any]:
            values: dict[str, Any] = {}
            if sync_avatar and current["avatar"] != avatar:
                values["avatar"] = avatar
            if sync_plan and current["plan"] != cleaned_plan:
                values["plan"] = cleaned_plan
            if sync_entitlements:
                values["entitlements_json"] = encoded_ent
                values["entitlements_synced_at"] = now
            if values:
                values["updated_at"] = now
            return values

        async with self._engine.begin() as conn:
            acct = (
                await conn.execute(
                    select(schema.oauth_accounts).where(
                        schema.oauth_accounts.c.provider == provider,
                        schema.oauth_accounts.c.subject == subject,
                    )
                )
            ).mappings().first()
            if acct is not None:
                user_row = (
                    await conn.execute(select(schema.users).where(schema.users.c.id == acct["user_id"]))
                ).mappings().first()
                if user_row is None:
                    return None
                updates = _sync_updates(user_row)
                if updates:
                    await conn.execute(
                        update(schema.users)
                        .where(schema.users.c.id == user_row["id"])
                        .values(**updates)
                    )
                    user_row = (
                        await conn.execute(select(schema.users).where(schema.users.c.id == user_row["id"]))
                    ).mappings().one()
                return _to_user(user_row)

            user_row = None
            if normalized_email:
                user_row = (
                    await conn.execute(select(schema.users).where(func.lower(schema.users.c.email) == normalized_email))
                ).mappings().first()

            if user_row is None:
                if not allow_create:
                    return None
                count = int((await conn.execute(select(func.count()).select_from(schema.users))).scalar_one())
                role = "admin" if count == 0 else "member"
                user_id = f"usr_{secrets.token_hex(12)}"
                await conn.execute(
                    insert(schema.users).values(
                        id=user_id,
                        password_hash="",
                        role=role,
                        disabled=0,
                        email=normalized_email,
                        email_verified_at=now if normalized_email else None,
                        display_name=display_name or (normalized_email.split("@")[0] if normalized_email else subject),
                        avatar=avatar if sync_avatar else None,
                        plan=cleaned_plan if sync_plan else None,
                        entitlements_json=encoded_ent if sync_entitlements else None,
                        entitlements_synced_at=now if sync_entitlements else None,
                        created_at=now,
                        updated_at=now,
                    )
                )
                user_row = (
                    await conn.execute(select(schema.users).where(schema.users.c.id == user_id))
                ).mappings().one()
            else:
                updates = _sync_updates(user_row)
                if updates:
                    await conn.execute(
                        update(schema.users)
                        .where(schema.users.c.id == user_row["id"])
                        .values(**updates)
                    )
                    user_row = (
                        await conn.execute(select(schema.users).where(schema.users.c.id == user_row["id"]))
                    ).mappings().one()

            await conn.execute(
                insert(schema.oauth_accounts).values(
                    provider=provider,
                    subject=subject,
                    user_id=user_row["id"],
                    email=normalized_email,
                    display_name=display_name,
                    created_at=now,
                    updated_at=now,
                )
            )
            return _to_user(user_row)

    async def upsert_oidc_user(
        self,
        *,
        issuer: str,
        subject: str,
        email: str | None,
        email_verified: bool,
        display_name: str,
        role: str,
        avatar: str | None = None,
        sync_avatar: bool = False,
        sync_display_name: bool = True,
        plan: str | None = None,
        sync_plan: bool = False,
        entitlements: Mapping[str, Any] | None = None,
        sync_entitlements: bool = False,
    ) -> UserRow:
        """Resolve or JIT-provision the local shadow user for a verified OIDC subject.

        Uses the verified global ``sub`` as ``users.id`` so migrated AA 2.x accounts
        and ``anywhere-auth`` accounts share the exact same primary key, while keeping
        steady-state authenticated requests read-only (zero DB writes when unchanged).
        """
        normalized_email = email.strip().lower() if email and email.strip() else None
        cleaned_name = display_name.strip() or (
            normalized_email.split("@", 1)[0] if normalized_email and "@" in normalized_email else subject
        )
        cleaned_role = "admin" if role == "admin" else "member"
        cleaned_plan = plan.strip() if isinstance(plan, str) and plan.strip() else None
        sanitized_ent = sanitize_entitlements(entitlements) if sync_entitlements else None

        # Fast read-only lookup (hot path).
        existing = await self._find_oidc_user(issuer=issuer, subject=subject)
        if existing is not None:
            if existing.disabled:
                return existing
            needs_name = sync_display_name and existing.display_name != cleaned_name
            needs_role = existing.role != cleaned_role
            needs_email = normalized_email is not None and existing.email != normalized_email
            needs_avatar = sync_avatar and existing.avatar != avatar
            # Never overwrite already-synced OAuth plan/entitlements from a stateless JWT.
            needs_plan = sync_plan and existing.entitlements_synced_at is None and existing.plan != cleaned_plan
            needs_ent = sync_entitlements and existing.entitlements_synced_at is None
            if not (needs_name or needs_role or needs_email or needs_avatar or needs_plan or needs_ent):
                return existing

            now = utc_now_iso()
            async with self._engine.begin() as conn:
                values: dict[str, Any] = {
                    "role": cleaned_role,
                    "updated_at": now,
                }
                if needs_name:
                    values["display_name"] = cleaned_name
                if needs_avatar:
                    values["avatar"] = avatar
                if needs_plan:
                    values["plan"] = cleaned_plan
                if needs_ent and sanitized_ent is not None:
                    values["entitlements_json"] = json.dumps(sanitized_ent, sort_keys=True)
                    values["entitlements_synced_at"] = now
                if needs_email and normalized_email is not None:
                    owner = (
                        await conn.execute(
                            select(schema.users.c.id).where(func.lower(schema.users.c.email) == normalized_email)
                        )
                    ).scalar_one_or_none()
                    if owner is None or str(owner) == existing.id:
                        values["email"] = normalized_email
                        if email_verified:
                            values["email_verified_at"] = now
                await conn.execute(update(schema.users).where(schema.users.c.id == existing.id).values(**values))
                row = (await conn.execute(select(schema.users).where(schema.users.c.id == existing.id))).mappings().one()
                return _to_user(row)

        now = utc_now_iso()
        try:
            async with self._engine.begin() as conn:
                stored_email = normalized_email
                if stored_email is not None:
                    owner = (
                        await conn.execute(
                            select(schema.users.c.id).where(func.lower(schema.users.c.email) == stored_email)
                        )
                    ).scalar_one_or_none()
                    if owner is not None:
                        # Never crash on unique email index or silently hijack an existing local account.
                        stored_email = None
                await conn.execute(
                    insert(schema.users).values(
                        id=subject,
                        password_hash="",
                        role=cleaned_role,
                        disabled=0,
                        email=stored_email,
                        email_verified_at=now if (stored_email and email_verified) else None,
                        display_name=cleaned_name,
                        avatar=avatar if sync_avatar else None,
                        plan=cleaned_plan if sync_plan else None,
                        entitlements_json=(
                            json.dumps(sanitized_ent, sort_keys=True)
                            if (sync_entitlements and sanitized_ent is not None)
                            else None
                        ),
                        entitlements_synced_at=now if sync_entitlements else None,
                        created_at=now,
                        updated_at=now,
                    )
                )
                await conn.execute(
                    insert(schema.oauth_accounts).values(
                        provider=issuer,
                        subject=subject,
                        user_id=subject,
                        email=normalized_email,
                        display_name=cleaned_name,
                        created_at=now,
                        updated_at=now,
                    )
                )
                row = (await conn.execute(select(schema.users).where(schema.users.c.id == subject))).mappings().one()
                return _to_user(row)
        except IntegrityError:
            # Concurrent first-login race for the same subject: re-read winning row.
            raced = await self._find_oidc_user(issuer=issuer, subject=subject)
            if raced is not None:
                return raced
            raise

    async def update_user_oidc_profile(
        self,
        user_id: str,
        *,
        display_name: str | None = None,
        email: str | None = None,
        email_verified: bool = False,
        avatar: str | None = None,
        sync_avatar: bool = False,
        role: str | None = None,
        plan: str | None = None,
        sync_plan: bool = False,
        entitlements: Mapping[str, Any] | None = None,
        sync_entitlements: bool = False,
    ) -> UserRow | None:
        """Persist fresh upstream OIDC profile, role, plan, and entitlements atomically."""
        existing = await self.get_user_by_id(user_id)
        if existing is None:
            return None
        cleaned_name = display_name.strip() if display_name and display_name.strip() else None
        normalized_email = email.strip().lower() if (email and email.strip() and email_verified) else None
        cleaned_role = "admin" if role == "admin" else ("member" if role == "member" else None)
        cleaned_plan = plan.strip() if isinstance(plan, str) and plan.strip() else None
        sanitized_ent = sanitize_entitlements(entitlements) if sync_entitlements else None

        needs_name = cleaned_name is not None and existing.display_name != cleaned_name
        needs_email = normalized_email is not None and existing.email != normalized_email
        needs_avatar = sync_avatar and existing.avatar != avatar
        needs_role = cleaned_role is not None and existing.role != cleaned_role
        needs_plan = sync_plan and existing.plan != cleaned_plan
        needs_ent = sync_entitlements
        if not (needs_name or needs_email or needs_avatar or needs_role or needs_plan or needs_ent):
            return existing

        now = utc_now_iso()
        async with self._engine.begin() as conn:
            values: dict[str, Any] = {"updated_at": now}
            if needs_name and cleaned_name is not None:
                values["display_name"] = cleaned_name
            if needs_avatar:
                values["avatar"] = avatar
            if needs_role and cleaned_role is not None:
                values["role"] = cleaned_role
            if needs_plan:
                values["plan"] = cleaned_plan
            if needs_ent and sanitized_ent is not None:
                values["entitlements_json"] = json.dumps(sanitized_ent, sort_keys=True)
                values["entitlements_synced_at"] = now
            if needs_email and normalized_email is not None:
                owner = (
                    await conn.execute(
                        select(schema.users.c.id).where(func.lower(schema.users.c.email) == normalized_email)
                    )
                ).scalar_one_or_none()
                if owner is None or str(owner) == existing.id:
                    values["email"] = normalized_email
                    values["email_verified_at"] = now
            if len(values) == 1:
                return existing
            await conn.execute(update(schema.users).where(schema.users.c.id == existing.id).values(**values))
            row = (await conn.execute(select(schema.users).where(schema.users.c.id == existing.id))).mappings().one()
            return _to_user(row)

    async def _find_oidc_user(self, *, issuer: str, subject: str) -> UserRow | None:
        async with self._engine.connect() as conn:
            row = (await conn.execute(select(schema.users).where(schema.users.c.id == subject))).mappings().first()
            if row is not None:
                return _to_user(row)
            acct = (
                await conn.execute(
                    select(schema.oauth_accounts).where(
                        schema.oauth_accounts.c.provider == issuer,
                        schema.oauth_accounts.c.subject == subject,
                    )
                )
            ).mappings().first()
            if acct is None:
                return None
            linked = (
                await conn.execute(select(schema.users).where(schema.users.c.id == acct["user_id"]))
            ).mappings().first()
            return _to_user(linked) if linked is not None else None

    # ------------------------------------------------------------------
    # Refresh tokens (account sessions)
    # ------------------------------------------------------------------

    async def create_refresh_token(
        self,
        *,
        user_id: str,
        client_id: str,
        token_hash: str,
        expires_at: int,
        access_level: str = "full",
    ) -> RefreshTokenRow:
        now = utc_now_iso()
        token_id = f"rt_{secrets.token_hex(12)}"
        async with self._engine.begin() as conn:
            await conn.execute(
                insert(schema.refresh_tokens).values(
                    id=token_id,
                    user_id=user_id,
                    client_id=client_id,
                    access_level=access_level,
                    token_hash=token_hash,
                    expires_at=expires_at,
                    revoked_at=None,
                    created_at=now,
                )
            )
        return RefreshTokenRow(
            id=token_id,
            user_id=user_id,
            client_id=client_id,
            access_level=access_level,
            token_hash=token_hash,
            expires_at=expires_at,
            revoked_at=None,
            created_at=now,
        )

    async def get_refresh_token_by_hash(self, token_hash: str) -> RefreshTokenRow | None:
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(
                    select(schema.refresh_tokens).where(schema.refresh_tokens.c.token_hash == token_hash)
                )
            ).mappings().first()
            return _to_refresh(row) if row else None

    async def revoke_refresh_token(self, token_hash: str) -> bool:
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(schema.refresh_tokens)
                .where(
                    schema.refresh_tokens.c.token_hash == token_hash,
                    schema.refresh_tokens.c.revoked_at.is_(None),
                )
                .values(revoked_at=now)
            )
            return res.rowcount > 0

    async def revoke_all_refresh_tokens_for_user(self, user_id: str) -> int:
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(schema.refresh_tokens)
                .where(
                    schema.refresh_tokens.c.user_id == user_id,
                    schema.refresh_tokens.c.revoked_at.is_(None),
                )
                .values(revoked_at=now)
            )
            await conn.execute(
                update(schema.clients)
                .where(
                    schema.clients.c.user_id == user_id,
                    schema.clients.c.push_token.is_not(None),
                )
                .values(push_token=None, push_token_version=None)
            )
            return int(res.rowcount or 0)

    async def has_active_refresh_token_for_client(
        self,
        *,
        user_id: str,
        client_id: str,
        now_unix: int | None = None,
    ) -> bool:
        cutoff = int(time.time()) if now_unix is None else int(now_unix)
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(
                    select(schema.refresh_tokens.c.id)
                    .where(
                        schema.refresh_tokens.c.user_id == user_id,
                        schema.refresh_tokens.c.client_id == client_id,
                        schema.refresh_tokens.c.revoked_at.is_(None),
                        schema.refresh_tokens.c.expires_at >= cutoff,
                    )
                    .limit(1)
                )
            ).first()
            return row is not None

    async def set_user_disabled(self, user_id: str, disabled: bool) -> UserRow | None:
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            await conn.execute(
                update(schema.users)
                .where(schema.users.c.id == user_id)
                .values(disabled=1 if disabled else 0, updated_at=now)
            )
            row = (await conn.execute(select(schema.users).where(schema.users.c.id == user_id))).mappings().first()
            return _to_user(row) if row else None

    async def get_user_announcement_read_at(self, user_id: str) -> str | None:
        async with self._engine.connect() as conn:
            val = (
                await conn.execute(
                    select(schema.users.c.announcement_read_at).where(schema.users.c.id == user_id)
                )
            ).scalar_one_or_none()
            return str(val) if isinstance(val, str) and val.strip() else None

    async def set_user_announcement_read_at(self, user_id: str, read_at: str) -> str:
        async with self._engine.begin() as conn:
            current = (
                await conn.execute(
                    select(schema.users.c.announcement_read_at).where(schema.users.c.id == user_id)
                )
            ).scalar_one_or_none()
            effective = read_at
            if isinstance(current, str) and current.strip():
                try:
                    cur_dt = datetime.fromisoformat(current.replace("Z", "+00:00"))
                    next_dt = datetime.fromisoformat(read_at.replace("Z", "+00:00"))
                    if cur_dt >= next_dt:
                        effective = current
                except ValueError:
                    pass
            if effective != current:
                await conn.execute(
                    update(schema.users)
                    .where(schema.users.c.id == user_id)
                    .values(announcement_read_at=effective)
                )
            return effective

    async def get_user_notify_shared_activity(self, user_id: str) -> bool:
        async with self._engine.connect() as conn:
            val = (
                await conn.execute(
                    select(schema.users.c.notify_shared_activity).where(schema.users.c.id == user_id)
                )
            ).scalar_one_or_none()
            return bool(val)

    async def set_user_notify_shared_activity(self, user_id: str, enabled: bool) -> bool:
        flag = 1 if enabled else 0
        async with self._engine.begin() as conn:
            await conn.execute(
                update(schema.users)
                .where(schema.users.c.id == user_id)
                .values(notify_shared_activity=flag, updated_at=utc_now_iso())
            )
        return bool(flag)

    async def get_user_push_preferences(self, user_id: str) -> UserPushPreferencesRow:
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(
                    select(
                        schema.users.c.notify_shared_activity,
                        schema.users.c.notify_on_approval,
                        schema.users.c.notify_on_question,
                        schema.users.c.notify_on_complete,
                        schema.users.c.notify_on_error,
                        schema.users.c.notify_sound,
                    ).where(schema.users.c.id == user_id)
                )
            ).mappings().first()
            if row is None:
                return UserPushPreferencesRow()
            return UserPushPreferencesRow(
                notify_shared_activity=bool(row["notify_shared_activity"]),
                notify_on_approval=bool(row["notify_on_approval"]),
                notify_on_question=bool(row["notify_on_question"]),
                notify_on_complete=bool(row["notify_on_complete"]),
                notify_on_error=bool(row["notify_on_error"]),
                notify_sound=bool(row["notify_sound"]),
            )

    async def set_user_push_preferences(
        self,
        user_id: str,
        *,
        notify_shared_activity: bool | None = None,
        notify_on_approval: bool | None = None,
        notify_on_question: bool | None = None,
        notify_on_complete: bool | None = None,
        notify_on_error: bool | None = None,
        notify_sound: bool | None = None,
    ) -> UserPushPreferencesRow:
        values: dict[str, Any] = {}
        if notify_shared_activity is not None:
            values["notify_shared_activity"] = 1 if notify_shared_activity else 0
        if notify_on_approval is not None:
            values["notify_on_approval"] = 1 if notify_on_approval else 0
        if notify_on_question is not None:
            values["notify_on_question"] = 1 if notify_on_question else 0
        if notify_on_complete is not None:
            values["notify_on_complete"] = 1 if notify_on_complete else 0
        if notify_on_error is not None:
            values["notify_on_error"] = 1 if notify_on_error else 0
        if notify_sound is not None:
            values["notify_sound"] = 1 if notify_sound else 0
        if values:
            values["updated_at"] = utc_now_iso()
            async with self._engine.begin() as conn:
                await conn.execute(
                    update(schema.users).where(schema.users.c.id == user_id).values(**values)
                )
        return await self.get_user_push_preferences(user_id)

    async def list_oidc_subjects(self, *, issuer: str) -> list[tuple[str, str]]:
        """Return ``[(user_id, subject)]`` pairs linked to the given OIDC issuer."""
        tbl = schema.oauth_accounts
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(tbl.c.user_id, tbl.c.subject).where(tbl.c.provider == issuer)
                )
            ).all()
            return [(str(r[0]), str(r[1])) for r in rows]
