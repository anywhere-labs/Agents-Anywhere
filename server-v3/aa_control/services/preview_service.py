from __future__ import annotations

import asyncio
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Mapping
from typing import Any
from urllib.parse import urlencode

from loguru import logger

from aa_control.core.auth import generate_opaque_token, hash_secret_digest, verify_secret_digest
from aa_control.core.config import ControlSettings
from aa_control.core.entitlements import merge_entitlements
from aa_control.core.errors import (
    ForbiddenError,
    NotFoundError,
    UnauthenticatedError,
    UpstreamUnavailableError,
    ValidationError,
)
from aa_control.core.models import (
    AdminPreviewListResponse,
    AdminPreviewPolicyListResponse,
    AdminPreviewPolicyRecord,
    AdminPreviewRecord,
    CreatePreviewSlotRequest,
    FrpTlsConfigView,
    ListPreviewsResponse,
    PreviewAuthCodeResponse,
    PreviewSlotGrantResponse,
    PreviewSummaryView,
    UpdateAdminPreviewPolicyRequest,
    UpdatedPreviewSlotResponse,
    UpdatePreviewSlotRequest,
    VerifyPreviewAuthCodeResponse,
)
from aa_control.core.previews import (
    PREVIEW_COOKIE_NAME,
    EffectivePreviewPolicy,
    PreviewPolicyDefaults,
    PreviewPolicyOverride,
    build_preview_url,
    extract_preview_subdomain,
    extract_verified_preview_cookie_user,
    generate_preview_subdomain,
    resolve_preview_policy,
    sign_preview_cookie,
)
from aa_control.core.utc import unix_ms_to_iso
from aa_control.infra.db.repositories import ControlRepository, PreviewPolicyRow, PreviewRow
from aa_control.infra.redis_store import PreviewAuthCodeRecord, RedisControlStore

_GATEWAY_CACHE_TTL_SECONDS = 5.0
_GATEWAY_CACHE_MAX_ENTRIES = 2048


class PreviewService:
    """Port preview slot allocation, FRP HTTP Plugin verification, private gateway auth, and admin policies."""

    def __init__(
        self,
        *,
        settings: ControlSettings,
        repo: ControlRepository,
        redis_store: RedisControlStore,
        gateway_cache_ttl_seconds: float = _GATEWAY_CACHE_TTL_SECONDS,
    ) -> None:
        self._settings = settings
        self._repo = repo
        self._redis = redis_store
        self._gateway_cache_ttl = max(0.0, float(gateway_cache_ttl_seconds))
        self._gateway_cache: OrderedDict[str, tuple[float, PreviewRow]] = OrderedDict()

    def _get_cached_gateway_row(self, subdomain: str) -> PreviewRow | None:
        if self._gateway_cache_ttl <= 0.0:
            return None
        key = subdomain.lower()
        entry = self._gateway_cache.get(key)
        if entry is None:
            return None
        expires_mono, row = entry
        if time.monotonic() >= expires_mono:
            self._gateway_cache.pop(key, None)
            return None
        self._gateway_cache.move_to_end(key)
        return row

    def _put_cached_gateway_row(self, row: PreviewRow) -> None:
        if self._gateway_cache_ttl <= 0.0:
            return
        key = row.subdomain.lower()
        self._gateway_cache[key] = (time.monotonic() + self._gateway_cache_ttl, row)
        self._gateway_cache.move_to_end(key)
        while len(self._gateway_cache) > _GATEWAY_CACHE_MAX_ENTRIES:
            self._gateway_cache.popitem(last=False)

    def invalidate_gateway_cache(self, subdomain: str | None = None) -> None:
        if subdomain is None:
            self._gateway_cache.clear()
        else:
            self._gateway_cache.pop(subdomain.lower(), None)

    async def _policy_defaults(self) -> PreviewPolicyDefaults:
        base = self._settings.previews.policy_defaults()
        enabled_override = await self._repo.get_system_setting("preview_enabled")
        public_override = await self._repo.get_system_setting("preview_public_enabled")
        enabled = enabled_override if isinstance(enabled_override, bool) else base.enabled
        public_enabled = public_override if isinstance(public_override, bool) else base.public_enabled
        # Cannot enable previews without a configured domain + frp_server_addr.
        if not self._settings.previews.domain or not self._settings.previews.frp_server_addr:
            enabled = False
        return PreviewPolicyDefaults(
            enabled=enabled,
            public_enabled=public_enabled,
            default_allow_private=base.default_allow_private,
            default_allow_public=base.default_allow_public,
            default_max_active=base.default_max_active,
            default_ttl_minutes=base.default_ttl_minutes,
            default_max_ttl_minutes=base.default_max_ttl_minutes,
        )

    async def _effective_entitlements(
        self,
        user_id: str,
        direct_entitlements: Mapping[str, Any] | None,
    ) -> dict[str, Any]:
        if direct_entitlements is not None:
            return merge_entitlements(self._settings.default_entitlements, direct_entitlements)
        user = await self._repo.get_user_by_id(user_id)
        return merge_entitlements(
            self._settings.default_entitlements,
            user.entitlements if user is not None else None,
        )

    async def effective_policy(
        self,
        *,
        user_id: str,
        entitlements: Mapping[str, Any] | None = None,
    ) -> EffectivePreviewPolicy:
        defaults = await self._policy_defaults()
        row = await self._repo.get_preview_policy(user_id)
        merged_ent = await self._effective_entitlements(user_id, entitlements)
        override = (
            PreviewPolicyOverride(
                allow_private=row.allow_private,
                allow_public=row.allow_public,
                max_active=row.max_active,
                max_ttl_minutes=row.max_ttl_minutes,
            )
            if row is not None
            else None
        )
        return resolve_preview_policy(
            defaults=defaults,
            entitlements=merged_ent,
            override=override,
        )

    def _preview_url(self, subdomain: str) -> str:
        return build_preview_url(
            subdomain=subdomain,
            preview_domain=self._settings.previews.domain,
            scheme=self._settings.previews.scheme,
        )

    def _frp_tls_view(self) -> FrpTlsConfigView:
        tls = self._settings.previews.frp_tls
        return FrpTlsConfigView(
            enable=tls.enable,
            server_name=tls.server_name,
            ca_cert_pem=tls.ca_cert_pem,
            disable_custom_tls_first_byte=tls.disable_custom_tls_first_byte,
        )

    # ------------------------------------------------------------------
    # Connector / User Preview Slot CRUD
    # ------------------------------------------------------------------

    async def create_slot(
        self,
        *,
        user_id: str,
        device_id: str | None,
        req: CreatePreviewSlotRequest,
        entitlements: Mapping[str, Any] | None = None,
    ) -> PreviewSlotGrantResponse:
        policy = await self.effective_policy(user_id=user_id, entitlements=entitlements)
        if not policy.enabled:
            raise ForbiddenError("port previews are not enabled on this server", code="previews_unavailable")

        self._assert_visibility_allowed(policy, req.visibility)

        resolved_device_id = (device_id or req.device_id or "").strip()
        if not resolved_device_id:
            raise ValidationError("X-AA-Device-Id header or device_id is required")
        device = await self._repo.get_device(resolved_device_id)
        if device is None:
            raise NotFoundError(f"device {resolved_device_id} not found")
        if device.user_id != user_id:
            raise ForbiddenError("device belongs to another account")

        now_ts = int(time.time())
        active_count = await self._repo.count_active_previews_for_user(user_id, now_unix=now_ts)
        if active_count >= policy.max_active:
            raise ForbiddenError(
                f"active preview limit reached ({policy.max_active} concurrent previews allowed)",
                code="preview_limit_reached",
            )

        ttl_minutes = req.ttl_minutes if req.ttl_minutes is not None else policy.default_ttl_minutes
        ttl_minutes = min(max(1, ttl_minutes), policy.max_ttl_minutes)
        expires_at_unix = now_ts + ttl_minutes * 60

        subdomain: str | None = None
        for _ in range(8):
            candidate = generate_preview_subdomain()
            if await self._repo.get_preview_by_subdomain(candidate) is None:
                subdomain = candidate
                break
        if subdomain is None:
            raise UpstreamUnavailableError("failed to allocate unique preview subdomain")

        raw_ticket = generate_opaque_token("aaprv_", 32)
        title = req.title.strip() if req.title and req.title.strip() else None
        row = await self._repo.create_preview(
            user_id=user_id,
            device_id=device.id,
            subdomain=subdomain,
            local_host=req.local_host.strip(),
            local_port=req.local_port,
            visibility=req.visibility,
            title=title,
            ticket_hash=hash_secret_digest(raw_ticket),
            expires_at=expires_at_unix,
        )
        await self._repo.record_audit(
            user_id=user_id,
            actor=f"user:{user_id}",
            action="preview.create",
            device_id=device.id,
            metadata={
                "preview_id": row.id,
                "visibility": row.visibility,
                "ttl_minutes": ttl_minutes,
            },
        )
        return PreviewSlotGrantResponse(
            preview_id=row.id,
            url=self._preview_url(row.subdomain),
            subdomain=row.subdomain,
            frp_server_addr=self._settings.previews.frp_server_addr,
            frp_tls_config=self._frp_tls_view(),
            preview_ticket=raw_ticket,
            visibility=row.visibility,  # type: ignore[arg-type]
            expires_at=unix_ms_to_iso(row.expires_at * 1000),
            title=row.title,
        )

    async def list_user_previews(self, *, user_id: str) -> ListPreviewsResponse:
        rows = await self._repo.list_active_previews_for_user(user_id)
        return ListPreviewsResponse(previews=[self._to_summary(r) for r in rows])

    async def update_slot(
        self,
        *,
        user_id: str,
        preview_id: str,
        req: UpdatePreviewSlotRequest,
        entitlements: Mapping[str, Any] | None = None,
    ) -> UpdatedPreviewSlotResponse:
        row = await self._require_owned_active_preview(user_id=user_id, preview_id=preview_id)
        if req.visibility is not None and req.visibility != row.visibility:
            policy = await self.effective_policy(user_id=user_id, entitlements=entitlements)
            if not policy.enabled:
                raise ForbiddenError("port previews are not enabled on this server", code="previews_unavailable")
            self._assert_visibility_allowed(policy, req.visibility)

        update_title = "title" in req.model_fields_set
        cleaned_title = req.title.strip() if (req.title and req.title.strip()) else None
        updated = await self._repo.update_preview(
            preview_id=row.id,
            visibility=req.visibility,
            title=cleaned_title,
            update_title=update_title,
        )
        assert updated is not None
        self.invalidate_gateway_cache(updated.subdomain)
        await self._repo.record_audit(
            user_id=user_id,
            actor=f"user:{user_id}",
            action="preview.update",
            device_id=updated.device_id,
            metadata={"preview_id": updated.id, "visibility": updated.visibility},
        )
        return UpdatedPreviewSlotResponse(
            preview_id=updated.id,
            visibility=updated.visibility,  # type: ignore[arg-type]
            title=updated.title,
            expires_at=unix_ms_to_iso(updated.expires_at * 1000),
            url=self._preview_url(updated.subdomain),
        )

    async def close_slot(self, *, user_id: str, preview_id: str) -> bool:
        row = await self._repo.get_preview(preview_id)
        if row is None:
            raise NotFoundError(f"preview {preview_id} not found", code="preview_not_found")
        if row.user_id != user_id:
            raise ForbiddenError("preview belongs to another account")
        closed = await self._repo.close_preview(row.id)
        self.invalidate_gateway_cache(row.subdomain)
        if closed:
            await self._repo.record_audit(
                user_id=user_id,
                actor=f"user:{user_id}",
                action="preview.close",
                device_id=row.device_id,
                metadata={"preview_id": row.id},
            )
        return closed

    # ------------------------------------------------------------------
    # Private Preview Gateway Auth (`__Host-aa_preview` host-only cookie)
    # ------------------------------------------------------------------

    async def issue_auth_code(
        self,
        *,
        user_id: str,
        preview_id: str,
        next_path: str = "/",
    ) -> PreviewAuthCodeResponse:
        row = await self._require_accessible_active_preview(user_id=user_id, preview_id=preview_id)
        safe_next = next_path if next_path.startswith("/") and not next_path.startswith("//") else "/"
        code = generate_opaque_token("aaprc_", 24)
        ttl = self._settings.previews.auth_code_ttl_seconds
        await self._redis.create_preview_auth_code(
            code=code,
            record=PreviewAuthCodeRecord(
                preview_id=row.id,
                user_id=user_id,
                subdomain=row.subdomain,
                next_path=safe_next,
                expires_at_unix=int(time.time()) + ttl,
            ),
            ttl_seconds=ttl,
        )
        base = self._preview_url(row.subdomain)
        qs = urlencode({"code": code, "next": safe_next})
        return PreviewAuthCodeResponse(
            code=code,
            redirect_url=f"{base}/__aa/auth?{qs}",
            expires_in=ttl,
        )

    async def verify_auth_code(
        self,
        *,
        code: str,
        subdomain: str,
    ) -> VerifyPreviewAuthCodeResponse:
        record = await self._redis.consume_preview_auth_code(code)
        if record is None or record.subdomain.lower() != subdomain.strip().lower():
            raise UnauthenticatedError("invalid or expired preview auth code")
        row = await self._repo.get_preview(record.preview_id)
        if row is None or row.status != "active" or row.expires_at <= int(time.time()):
            raise UnauthenticatedError("preview is closed or expired")
        if row.subdomain.lower() != record.subdomain.lower():
            raise UnauthenticatedError("preview ownership mismatch")
        if not await self._user_can_access_preview(row=row, user_id=record.user_id):
            raise UnauthenticatedError("preview ownership mismatch")
        cookie_val = sign_preview_cookie(
            secret_key=self._settings.secret_key,
            preview_id=row.id,
            user_id=record.user_id,
            subdomain=row.subdomain,
            expires_at_unix=row.expires_at,
        )
        return VerifyPreviewAuthCodeResponse(
            preview_id=row.id,
            user_id=record.user_id,
            subdomain=row.subdomain,
            cookie_name=PREVIEW_COOKIE_NAME,
            cookie_value=cookie_val,
            expires_at=unix_ms_to_iso(row.expires_at * 1000),
            next_path=record.next_path,
        )

    async def exchange_auth_code_for_host(
        self,
        *,
        host: str,
        code: str,
    ) -> tuple[VerifyPreviewAuthCodeResponse, int]:
        """Exchange a one-time preview auth code for a gateway host and return ``(result, max_age_seconds)``."""
        domain = self._settings.previews.domain
        sub = extract_preview_subdomain(host, domain)
        if sub is None:
            raise UnauthenticatedError("invalid preview host")
        verified = await self.verify_auth_code(code=code, subdomain=sub)
        row = await self._repo.get_preview(verified.preview_id)
        remaining = max(1, (row.expires_at - int(time.time())) if row is not None else 3600)
        return verified, remaining

    async def is_active_preview_host(self, *, host: str) -> bool:
        """Check whether ``host`` belongs to an active, unexpired preview (used by Caddy on-demand TLS)."""
        defaults = await self._policy_defaults()
        if not defaults.enabled:
            return False
        sub = extract_preview_subdomain(host, self._settings.previews.domain)
        if sub is None:
            return False
        row = await self._repo.get_preview_by_subdomain(sub)
        return row is not None and row.status == "active" and row.expires_at > int(time.time())

    async def check_gateway_access(
        self,
        *,
        host: str,
        cookie_value: str | None,
    ) -> tuple[bool, PreviewRow | None, str]:
        """Validate reverse-proxy gateway request against preview subdomain + `__Host-aa_preview` cookie."""
        domain = self._settings.previews.domain
        sub = extract_preview_subdomain(host, domain)
        if sub is None:
            return False, None, "invalid_preview_host"
        now_ts = int(time.time())
        row = self._get_cached_gateway_row(sub)
        if row is not None and (row.status != "active" or row.expires_at <= now_ts):
            self.invalidate_gateway_cache(sub)
            row = None
        if row is None:
            row = await self._repo.get_preview_by_subdomain(sub)
            if row is None or row.status != "active" or row.expires_at <= now_ts:
                return False, None, "preview_not_found"
            owner = await self._repo.get_user_by_id(row.user_id)
            if owner is None or owner.disabled:
                return False, None, "preview_not_found"
            self._put_cached_gateway_row(row)
        if row.visibility == "public":
            return True, row, "public"
        if not cookie_value:
            return False, row, "auth_required"
        cookie_uid = extract_verified_preview_cookie_user(
            secret_key=self._settings.secret_key,
            cookie_value=cookie_value,
            expected_preview_id=row.id,
            expected_subdomain=row.subdomain,
        )
        if cookie_uid is None:
            return False, row, "invalid_cookie"
        if await self._user_can_access_preview(row=row, user_id=cookie_uid):
            return True, row, "authenticated"
        return False, row, "invalid_cookie"

    # ------------------------------------------------------------------
    # frps HTTP Plugin Handler (`Login` & `NewProxy`)
    # ------------------------------------------------------------------

    async def handle_frps_plugin(self, *, op: str, content: Mapping[str, Any]) -> dict[str, Any]:
        """Verify frps Login & NewProxy hooks against active, unexpired preview grants."""
        now_ts = int(time.time())

        if op == "Login":
            metas = content.get("metas") if isinstance(content.get("metas"), Mapping) else {}
            preview_id = str(metas.get("preview_id") or "").strip()
            ticket = str(metas.get("preview_ticket") or "").strip()
            if not preview_id or not ticket:
                return {"reject": True, "reject_reason": "missing preview_id or preview_ticket"}
            row = await self._repo.get_preview(preview_id)
            if row is None or row.status != "active" or row.expires_at <= now_ts:
                return {"reject": True, "reject_reason": "preview slot not found or expired"}
            if not verify_secret_digest(ticket, row.ticket_hash):
                return {"reject": True, "reject_reason": "invalid preview_ticket"}
            owner = await self._repo.get_user_by_id(row.user_id)
            if owner is None or owner.disabled:
                return {"reject": True, "reject_reason": "account disabled"}
            await self._repo.mark_preview_ticket_used(row.id)
            return {"reject": False, "unchange": True}

        if op == "NewProxy":
            proxy_type = str(content.get("proxy_type") or "").strip().lower()
            if proxy_type != "http":
                return {"reject": True, "reject_reason": "only http proxies are permitted"}
            user_obj = content.get("user") if isinstance(content.get("user"), Mapping) else {}
            user_metas = user_obj.get("metas") if isinstance(user_obj.get("metas"), Mapping) else {}
            metas = content.get("metas") if isinstance(content.get("metas"), Mapping) else {}
            preview_id = str(user_metas.get("preview_id") or metas.get("preview_id") or "").strip()
            subdomain = str(content.get("subdomain") or "").strip().lower()
            if not preview_id or not subdomain:
                return {"reject": True, "reject_reason": "missing preview_id or subdomain"}
            row = await self._repo.get_preview(preview_id)
            if row is None or row.status != "active" or row.expires_at <= now_ts:
                return {"reject": True, "reject_reason": "preview slot closed or expired"}
            if row.subdomain.lower() != subdomain:
                return {"reject": True, "reject_reason": "subdomain does not match granted preview slot"}
            owner = await self._repo.get_user_by_id(row.user_id)
            if owner is None or owner.disabled:
                return {"reject": True, "reject_reason": "account disabled"}
            return {"reject": False, "unchange": True}

        return {"reject": False, "unchange": True}

    async def close_expired_slots(self, *, now_unix: int | None = None) -> int:
        """Mark expired active preview rows as closed in Postgres."""
        closed = await self._repo.close_expired_previews(now_unix=now_unix)
        if closed > 0:
            self.invalidate_gateway_cache()
        return closed

    # ------------------------------------------------------------------
    # Admin Console: Active Previews & Per-User Policies
    # ------------------------------------------------------------------

    async def admin_list_previews(
        self,
        *,
        user_id: str | None = None,
        query: str | None = None,
        limit: int = 200,
        offset: int = 0,
    ) -> AdminPreviewListResponse:
        rows = await self._repo.list_all_active_previews_with_users(
            user_id=user_id,
            query=query,
            limit=limit,
            offset=offset,
        )
        return AdminPreviewListResponse(
            previews=[
                AdminPreviewRecord(
                    preview_id=row.id,
                    user_id=row.user_id,
                    user_email=email,
                    device_id=row.device_id,
                    url=self._preview_url(row.subdomain) if self._settings.previews.domain else row.subdomain,
                    subdomain=row.subdomain,
                    visibility=row.visibility,  # type: ignore[arg-type]
                    title=row.title,
                    created_at=row.created_at,
                    expires_at=unix_ms_to_iso(row.expires_at * 1000),
                )
                for row, email in rows
            ]
        )

    async def admin_revoke_preview(self, *, preview_id: str, admin_user_id: str) -> bool:
        row = await self._repo.get_preview(preview_id)
        if row is None:
            raise NotFoundError(f"preview {preview_id} not found", code="preview_not_found")
        closed = await self._repo.close_preview(row.id)
        self.invalidate_gateway_cache(row.subdomain)
        if closed:
            await self._repo.record_audit(
                user_id=row.user_id,
                actor=f"admin:{admin_user_id}",
                action="admin.preview.revoke",
                device_id=row.device_id,
                metadata={"preview_id": row.id},
            )
        return closed

    async def admin_list_policies(
        self,
        *,
        user_id: str | None = None,
        query: str | None = None,
        limit: int = 200,
        offset: int = 0,
    ) -> AdminPreviewPolicyListResponse:
        rows = await self._repo.list_preview_policies_with_users(
            user_id=user_id,
            query=query,
            limit=limit,
            offset=offset,
        )
        return AdminPreviewPolicyListResponse(
            policies=[
                self._to_admin_policy(pol, email=email, display_name=display_name)
                for pol, email, display_name in rows
            ]
        )

    async def admin_set_policy(
        self,
        *,
        target_user_id: str,
        req: UpdateAdminPreviewPolicyRequest,
        admin_user_id: str,
    ) -> AdminPreviewPolicyRecord:
        target = await self._repo.get_user_by_id(target_user_id)
        if target is None:
            raise NotFoundError(f"user {target_user_id} not found")
        saved = await self._repo.upsert_preview_policy(
            user_id=target.id,
            allow_private=req.allow_private,
            allow_public=req.allow_public,
            max_active=req.max_active,
            max_ttl_minutes=req.max_ttl_minutes,
            updated_by=admin_user_id,
        )
        await self._repo.record_audit(
            user_id=target.id,
            actor=f"admin:{admin_user_id}",
            action="admin.preview.policy_update",
            metadata={
                "allow_private": saved.allow_private,
                "allow_public": saved.allow_public,
                "max_active": saved.max_active,
                "max_ttl_minutes": saved.max_ttl_minutes,
            },
        )
        return self._to_admin_policy(saved, email=target.email, display_name=target.display_name)

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

    @staticmethod
    def _assert_visibility_allowed(policy: EffectivePreviewPolicy, visibility: str) -> None:
        if visibility == "private" and not policy.allow_private:
            raise ForbiddenError(
                "private port previews are not enabled for this account",
                code="preview_private_forbidden",
            )
        if visibility == "public" and not policy.allow_public:
            raise ForbiddenError(
                "public port previews are not enabled for this account",
                code="preview_public_forbidden",
            )

    async def _require_owned_active_preview(self, *, user_id: str, preview_id: str) -> PreviewRow:
        row = await self._repo.get_preview(preview_id)
        if row is None or row.status != "active" or row.expires_at <= int(time.time()):
            raise NotFoundError(f"preview {preview_id} not found or expired", code="preview_not_found")
        if row.user_id != user_id:
            raise ForbiddenError("preview belongs to another account")
        return row

    async def _user_can_access_preview(self, *, row: PreviewRow, user_id: str) -> bool:
        if row.user_id == user_id:
            return True
        share = await self._repo.get_active_share(device_id=row.device_id, guest_user_id=user_id)
        return share is not None

    async def _require_accessible_active_preview(self, *, user_id: str, preview_id: str) -> PreviewRow:
        row = await self._repo.get_preview(preview_id)
        if row is None or row.status != "active" or row.expires_at <= int(time.time()):
            raise NotFoundError(f"preview {preview_id} not found or expired", code="preview_not_found")
        if not await self._user_can_access_preview(row=row, user_id=user_id):
            raise ForbiddenError("preview belongs to another account")
        return row

    def _to_summary(self, row: PreviewRow) -> PreviewSummaryView:
        return PreviewSummaryView(
            preview_id=row.id,
            device_id=row.device_id,
            url=self._preview_url(row.subdomain) if self._settings.previews.domain else row.subdomain,
            subdomain=row.subdomain,
            local_host=row.local_host,
            local_port=row.local_port,
            visibility=row.visibility,  # type: ignore[arg-type]
            title=row.title,
            created_at=row.created_at,
            expires_at=unix_ms_to_iso(row.expires_at * 1000),
        )

    @staticmethod
    def _to_admin_policy(
        pol: PreviewPolicyRow,
        *,
        email: str | None,
        display_name: str | None,
    ) -> AdminPreviewPolicyRecord:
        return AdminPreviewPolicyRecord(
            user_id=pol.user_id,
            email=email,
            display_name=display_name,
            allow_private=pol.allow_private,
            allow_public=pol.allow_public,
            max_active=pol.max_active,
            max_ttl_minutes=pol.max_ttl_minutes,
        )


class PreviewCleanupWorker:
    """Periodic background sweeper closing expired active preview rows across multi-worker fleets."""

    def __init__(
        self,
        *,
        sweep_fn: Callable[[], Awaitable[int]],
        interval_seconds: float = 60.0,
        redis_store: RedisControlStore | None = None,
    ) -> None:
        self._sweep_fn = sweep_fn
        self._interval = max(1.0, interval_seconds)
        self._redis = redis_store

    async def run_once(self) -> int:
        token: str | None = None
        if self._redis is not None:
            ttl = max(30, min(600, int(self._interval)))
            token = await self._redis.acquire_lock("preview_cleanup", ttl_seconds=ttl)
            if token is None:
                return 0
        try:
            closed = await self._sweep_fn()
            if closed:
                logger.info("preview cleanup worker closed {} expired preview slots", closed)
            return closed
        finally:
            if self._redis is not None and token is not None:
                try:
                    await self._redis.release_lock("preview_cleanup", token)
                except Exception as exc:  # noqa: BLE001
                    logger.warning("preview cleanup lock release failed: {}", exc)

    async def run_forever(self) -> None:
        while True:
            try:
                await self.run_once()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                logger.warning("preview cleanup sweep failed: {}", exc)
            await asyncio.sleep(self._interval)
