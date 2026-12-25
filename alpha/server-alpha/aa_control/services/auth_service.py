"""Authentication domain service for `local` and `oidc` modes, JWT/refresh token lifecycle,
RFC 8628 Device Flow, Web-to-Mobile QR login handoff, and MeshCall Router token issuance.

Invariants:
- Refresh token rotation is single-use CAS: `revoke_refresh_token` must succeed before a
  new session is minted, preventing replay across multi-worker deployments.
- In `oidc` mode, `refresh` re-checks upstream ban/profile/entitlements via
  `sync_oidc_user_status`.
- Router device tokens are hard-gated on the device declaring a valid security mode
  (`normal` | `encrypted`).

Gotchas:
- `refresh` and `logout` must work in BOTH `local` and `oidc` modes because Device Flow
  issues server-managed refresh tokens in either mode.
"""

from __future__ import annotations

import asyncio
import contextlib
import hmac
import secrets
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any
from urllib.parse import urlencode, urlsplit

import httpx
from loguru import logger

from aa_control.core.assistant import is_first_party_oidc_session
from aa_control.core.auth import (
    AccessLevel,
    create_access_token,
    format_client_principal,
    format_device_principal,
    generate_device_user_code,
    generate_opaque_token,
    hash_password,
    hash_secret_digest,
    is_self_signed_jwt_header,
    normalize_device_user_code,
    verify_access_token,
    verify_password,
    verify_secret_digest,
)
from aa_control.core.config import ControlSettings
from aa_control.core.entitlements import merge_entitlements, sanitize_entitlements
from aa_control.core.errors import (
    ConflictError,
    ControlError,
    ForbiddenError,
    NotFoundError,
    RateLimitError,
    UnauthenticatedError,
    UpstreamUnavailableError,
    ValidationError,
)
from aa_control.core.models import (
    AuthConfigResponse,
    AuthTokenResponse,
    ClientPlatform,
    ClientRouterTokenResponse,
    DeviceAuthClaimResponse,
    DeviceAuthPreviewResponse,
    DeviceAuthStartRequest,
    DeviceAuthStartResponse,
    DeviceRouterTokenResponse,
    LoginRequest,
    MobileLoginConfirmRequest,
    MobileLoginExchangeRequest,
    MobileLoginQrCreateResponse,
    MobileLoginRequestPayload,
    MobileLoginRequestResponse,
    MobileLoginStatus,
    MobileLoginStatusRequest,
    MobileLoginStatusResponse,
    RegisterRequest,
    UserView,
)
from aa_control.core.oidc import VerifiedOidcIdentity, sanitize_avatar_url
from aa_control.core.utc import unix_ms_to_iso, utc_now_iso
from aa_control.infra.db.repositories import ControlRepository, DeviceRow, UserRow
from aa_control.infra.oidc import OidcVerifierPort
from aa_control.infra.redis_store import DeviceFlowRecord, MobileLoginRecord, RedisControlStore
from aa_control.infra.router_pool import RouterPoolPort


@dataclass(frozen=True)
class AuthenticatedUserSession:
    user: UserView
    access_level: AccessLevel
    is_first_party_session: bool
    client_id: str | None = None
    raw_oidc_token: str | None = None


@dataclass(frozen=True)
class DeviceFlowPollResult:
    status: str  # "approved" | "pending" | "slow_down" | "denied" | "expired"
    tokens: AuthTokenResponse | None = None
    interval: int | None = None


@dataclass(frozen=True)
class _OidcRefreshResult:
    user: UserRow
    active_context: dict[str, Any] | None = None
    has_active_context: bool = False


def _parse_iso_epoch(ts: str | None) -> float | None:
    if not ts:
        return None
    try:
        parsed = datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed.timestamp()


def _user_view(
    row: UserRow,
    *,
    email_override: str | None = None,
    display_name_override: str | None = None,
    avatar_override: str | None = None,
    has_avatar_override: bool = False,
    role_override: str | None = None,
    plan: str | None = None,
    entitlements: Mapping[str, Any] | None = None,
    active_context: dict[str, Any] | None = None,
) -> UserView:
    return UserView(
        id=row.id,
        email=email_override if email_override is not None else row.email,
        display_name=display_name_override if display_name_override is not None else row.display_name,
        avatar=avatar_override if has_avatar_override else row.avatar,
        role=role_override if role_override is not None else row.role,
        created_at=row.created_at,
        plan=plan,
        entitlements=merge_entitlements(None, entitlements),
        active_context=active_context,
    )


def _effective_web_origin(settings: ControlSettings) -> str | None:
    if settings.web_origin:
        return settings.web_origin.rstrip("/")
    parsed = urlsplit(settings.public_origin)
    if parsed.scheme in ("http", "https") and parsed.netloc:
        host = (parsed.hostname or "").lower()
        if host not in ("127.0.0.1", "localhost", "::1", "0.0.0.0"):
            return f"{parsed.scheme}://{parsed.netloc}"
    return None


class AuthService:
    def __init__(
        self,
        *,
        settings: ControlSettings,
        repo: ControlRepository,
        redis_store: RedisControlStore,
        router_pool: RouterPoolPort,
        oidc_verifier: OidcVerifierPort | None = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if settings.auth_mode == "oidc" and oidc_verifier is None:
            raise ValueError("oidc_verifier is required when auth_mode='oidc'")
        self._settings = settings
        self._repo = repo
        self._redis = redis_store
        self._routers = router_pool
        self._oidc = oidc_verifier
        self._clock = clock
        self._profile_synced_at: dict[str, float] = {}
        self._profile_sync_inflight: dict[tuple[str, bool], asyncio.Task[_OidcRefreshResult | None]] = {}

    def _require_local_mode(self) -> None:
        if self._settings.auth_mode != "local":
            raise ForbiddenError(
                "local password authentication is disabled in oidc auth mode",
                code="local_auth_disabled",
            )

    async def _is_registration_open(self) -> bool:
        override = await self._repo.get_system_setting("registration_open")
        if isinstance(override, bool):
            return override
        return self._settings.registration_open

    async def auth_config(self) -> AuthConfigResponse:
        web_origin = _effective_web_origin(self._settings)
        if self._settings.auth_mode == "oidc":
            assert self._settings.oidc_auth is not None
            assert self._oidc is not None
            return AuthConfigResponse(
                auth_mode="oidc",
                channel=self._settings.channel,
                needs_bootstrap=False,
                registration_open=False,
                oauth_enabled=True,
                oauth_provider_label=self._settings.oidc_auth.provider_label,
                oidc=await self._oidc.public_config(),
                web_origin=web_origin,
                terms_url=self._settings.terms_url,
                privacy_url=self._settings.privacy_url,
                server_time=utc_now_iso(),
            )
        needs_bootstrap = (await self._repo.count_users()) == 0
        provider = self._settings.oauth_provider
        return AuthConfigResponse(
            auth_mode="local",
            channel=self._settings.channel,
            needs_bootstrap=needs_bootstrap,
            registration_open=await self._is_registration_open(),
            oauth_enabled=provider is not None,
            oauth_provider_label=provider.label if provider is not None else None,
            oidc=None,
            web_origin=web_origin,
            terms_url=self._settings.terms_url,
            privacy_url=self._settings.privacy_url,
            server_time=utc_now_iso(),
        )

    async def enforce_rate_limit(
        self,
        *,
        bucket: str,
        limit: int,
        window_seconds: int = 60,
        message: str = "rate limit exceeded",
    ) -> None:
        allowed = await self._redis.check_rate_limit(
            bucket=bucket,
            limit=limit,
            window_seconds=window_seconds,
        )
        if not allowed:
            raise RateLimitError(message)

    async def register(self, req: RegisterRequest, *, rate_key: str | None = None) -> AuthTokenResponse:
        self._require_local_mode()
        if rate_key:
            await self.enforce_rate_limit(
                bucket=f"auth-register:{rate_key}",
                limit=30,
                window_seconds=60,
                message="registration rate limit exceeded",
            )
        email = req.email.strip().lower()
        if "@" not in email:
            raise ValidationError("valid email is required")

        user_count = await self._repo.count_users()
        if user_count == 0:
            if self._settings.bootstrap_setup_token:
                if not req.setup_token or not hmac.compare_digest(
                    req.setup_token, self._settings.bootstrap_setup_token
                ):
                    raise UnauthenticatedError("invalid or missing setup token")
            role = "admin"
        else:
            if not await self._is_registration_open():
                raise ForbiddenError("registration is closed", code="registration_closed")
            role = "member"

        existing = await self._repo.get_user_by_email(email)
        if existing is not None:
            raise ConflictError("email is already registered")

        pw_hash = hash_password(req.password, iterations=self._settings.password_iterations)
        user = await self._repo.create_user(
            email=email,
            password_hash=pw_hash,
            display_name=req.display_name.strip(),
            role=role,
        )
        return await self._issue_account_session(
            user=user,
            client_id=req.client_id,
            client_platform=req.client_platform,
            access_level="full",
            entitlements_override=self._effective_entitlements_for_user(user),
            plan_override=user.plan,
        )

    async def login(self, req: LoginRequest, *, rate_key: str | None = None) -> AuthTokenResponse:
        self._require_local_mode()
        email = req.email.strip().lower()
        if rate_key:
            await self.enforce_rate_limit(
                bucket=f"auth-login-ip:{rate_key}",
                limit=30,
                window_seconds=60,
                message="login rate limit exceeded",
            )
        if email:
            await self.enforce_rate_limit(
                bucket=f"auth-login-email:{email}",
                limit=15,
                window_seconds=60,
                message="too many login attempts for this account",
            )
        user = await self._repo.get_user_by_email(email)
        if user is None or not user.password_hash:
            raise UnauthenticatedError("invalid email or password")
        if user.disabled:
            raise ForbiddenError("account is disabled", code="account_disabled")
        if not verify_password(req.password, user.password_hash, iterations=self._settings.password_iterations):
            raise UnauthenticatedError("invalid email or password")
        return await self._issue_account_session(
            user=user,
            client_id=req.client_id,
            client_platform=req.client_platform,
            access_level="full",
            entitlements_override=self._effective_entitlements_for_user(user),
            plan_override=user.plan,
        )

    async def refresh(self, refresh_token: str, *, rate_key: str | None = None) -> AuthTokenResponse:
        """Rotate a server-issued refresh token (supported in BOTH local and oidc modes for Device Flow tokens)."""
        if rate_key:
            await self.enforce_rate_limit(
                bucket=f"auth-refresh:{rate_key}",
                limit=60,
                window_seconds=60,
                message="token refresh rate limit exceeded",
            )
        token_hash = hash_secret_digest(refresh_token)
        stored = await self._repo.get_refresh_token_by_hash(token_hash)
        if stored is None or stored.revoked_at is not None or stored.expires_at < int(time.time()):
            raise UnauthenticatedError("refresh token is invalid or expired")

        # In OIDC mode, re-check upstream ban, profile & entitlements on refresh (spec §3).
        if self._settings.auth_mode == "oidc":
            await self.sync_oidc_user_status(stored.user_id)

        user = await self._repo.get_user_by_id(stored.user_id)
        if user is None or user.disabled:
            raise UnauthenticatedError("account is unavailable")

        # Atomically rotate refresh token (single-use CAS across multi-worker / multi-node fleets).
        revoked = await self._repo.revoke_refresh_token(token_hash)
        if not revoked:
            raise UnauthenticatedError("refresh token is invalid or already used")
        lvl: AccessLevel = "device" if stored.access_level == "device" else "full"
        entitlements = self._effective_entitlements_for_user(user)
        return await self._issue_account_session(
            user=user,
            client_id=stored.client_id,
            client_platform="desktop" if lvl == "full" else "web",
            access_level=lvl,
            entitlements_override=entitlements,
            plan_override=user.plan,
            touch_client=False,
        )

    async def logout(self, refresh_token: str, *, all_sessions: bool = False) -> bool:
        """Revoke a server-issued refresh token (supported in BOTH local and oidc modes) and unbind push state."""
        token_hash = hash_secret_digest(refresh_token)
        stored = await self._repo.get_refresh_token_by_hash(token_hash)
        revoked = await self._repo.revoke_refresh_token(token_hash)
        if stored is None:
            return False
        if all_sessions:
            if revoked:
                await self.logout_all(stored.user_id)
            return revoked
        should_clear = revoked or not (
            await self._repo.has_active_refresh_token_for_client(
                user_id=stored.user_id,
                client_id=stored.client_id,
            )
        )
        if should_clear:
            await self._repo.clear_client_push_token_for_user(
                user_id=stored.user_id,
                client_id=stored.client_id,
            )
            await self._redis.clear_client_push_state(
                user_id=stored.user_id,
                client_id=stored.client_id,
            )
        return revoked

    async def logout_all(self, user_id: str) -> int:
        """Revoke all refresh tokens and clear all DB + Redis push bindings for `user_id`."""
        revoked = await self._repo.revoke_all_refresh_tokens_for_user(user_id)
        client_ids = await self._repo.list_client_ids_for_user(user_id)
        await self._redis.clear_all_user_push_state(user_id=user_id, client_ids=client_ids)
        return revoked

    # ------------------------------------------------------------------
    # Unified RFC 8628 Device Flow (spec §3, works in local & oidc modes)
    # ------------------------------------------------------------------

    async def start_device_flow(
        self,
        *,
        req: DeviceAuthStartRequest,
        origin_fallback: str,
        rate_key: str,
    ) -> DeviceAuthStartResponse:
        allowed = await self._redis.check_rate_limit(
            bucket=f"device-flow-start:{rate_key}",
            limit=30,
            window_seconds=60,
        )
        if not allowed:
            raise RateLimitError("device authorization start rate limit exceeded")

        now_unix = int(time.time())
        ttl = self._settings.device_flow_ttl_seconds
        expires_at_unix = now_unix + ttl
        expires_at_iso = unix_ms_to_iso(expires_at_unix * 1000)
        interval = self._settings.device_flow_poll_interval_seconds
        device_code = generate_opaque_token("aadc_", 32)

        user_code: str | None = None
        for _ in range(8):
            candidate = generate_device_user_code()
            record = DeviceFlowRecord(
                device_code=device_code,
                user_code=candidate,
                access_level=req.access_level,
                client_label=req.effective_label,
                platform=req.platform,
                status="pending",
                expires_at_unix=expires_at_unix,
                expires_at_iso=expires_at_iso,
                interval=interval,
                last_poll_at_unix=0.0,
            )
            if await self._redis.create_device_flow(record, ttl_seconds=ttl):
                user_code = candidate
                break

        if user_code is None:
            raise UpstreamUnavailableError("failed to allocate device verification code")

        claim_base = (self._settings.web_origin or self._settings.public_origin or origin_fallback).rstrip("/")
        verification_uri = f"{claim_base}/claim"
        verification_uri_complete = f"{verification_uri}?{urlencode({'code': user_code})}"

        return DeviceAuthStartResponse(
            device_code=device_code,
            user_code=user_code,
            verification_uri=verification_uri,
            verification_uri_complete=verification_uri_complete,
            access_level=req.access_level,
            expires_at=expires_at_iso,
            expires_in=ttl,
            interval=interval,
        )

    async def preview_device_flow(
        self,
        *,
        raw_user_code: str,
        rate_key: str | None = None,
    ) -> DeviceAuthPreviewResponse:
        if rate_key:
            await self.enforce_rate_limit(
                bucket=f"device-flow-preview:{rate_key}",
                limit=60,
                window_seconds=60,
                message="device code preview rate limit exceeded",
            )
        normalized = normalize_device_user_code(raw_user_code)
        if normalized is None:
            raise ValidationError("invalid user_code format (expected XXXX-XXXX)", code="invalid_user_code")
        record = await self._redis.get_device_flow_by_user_code(normalized)
        if record is None:
            raise NotFoundError("authorization code not found or expired", code="invalid_user_code")

        now_unix = int(time.time())
        status: str = "expired" if record.expires_at_unix <= now_unix else record.status
        if status not in ("pending", "claimed", "expired"):
            status = "expired"

        return DeviceAuthPreviewResponse(
            user_code=record.user_code,
            access_level=record.access_level,
            client_label=record.client_label,
            platform=record.platform,
            expires_at=record.expires_at_iso,
            status=status,  # type: ignore[arg-type]
        )

    async def claim_device_flow(
        self,
        *,
        user: UserView,
        raw_user_code: str,
        raw_oidc_token: str | None = None,
    ) -> DeviceAuthClaimResponse:
        await self.enforce_rate_limit(
            bucket=f"device-flow-claim:{user.id}",
            limit=30,
            window_seconds=60,
            message="device authorization claim rate limit exceeded",
        )
        normalized = normalize_device_user_code(raw_user_code)
        if normalized is None:
            raise ValidationError("invalid user_code format (expected XXXX-XXXX)", code="invalid_user_code")
        record = await self._redis.get_device_flow_by_user_code(normalized)
        if record is None:
            raise NotFoundError("authorization code not found or expired", code="invalid_user_code")
        if record.expires_at_unix <= int(time.time()):
            raise ControlError("authorization code has expired", code="expired_token", http_status=410)
        if record.status == "claimed":
            raise ConflictError("authorization code has already been claimed", code="already_claimed")
        if record.status != "pending":
            raise ControlError("authorization code is no longer valid", code="expired_token", http_status=410)

        # Pull fresh entitlements & profile from OAuth when approving a new Desktop/CLI login.
        if self._settings.auth_mode == "oidc" and self._oidc is not None and self._settings.oidc_auth is not None:
            try:
                await self._run_oidc_profile_refresh(
                    user_id=user.id,
                    oidc_token=raw_oidc_token,
                    force=True,
                )
            except UnauthenticatedError:
                raise
            except Exception as exc:  # noqa: BLE001
                logger.warning("OIDC entitlement refresh during device claim failed for user={}: {}", user.id, exc)

        fresh_row = await self._repo.get_user_by_id(user.id)
        if fresh_row is None or fresh_row.disabled:
            raise UnauthenticatedError("account is unavailable")

        claimed = DeviceFlowRecord(
            device_code=record.device_code,
            user_code=record.user_code,
            access_level=record.access_level,
            client_label=record.client_label,
            platform=record.platform,
            status="claimed",
            expires_at_unix=record.expires_at_unix,
            expires_at_iso=record.expires_at_iso,
            interval=record.interval,
            last_poll_at_unix=record.last_poll_at_unix,
            user_id=fresh_row.id,
            email=fresh_row.email,
            display_name=fresh_row.display_name,
            role=fresh_row.role,
        )
        cas_status = await self._redis.claim_device_flow_cas(claimed)
        if cas_status == "already_claimed":
            raise ConflictError("authorization code has already been claimed", code="already_claimed")
        if cas_status in ("expired", "invalid_status"):
            raise ControlError("authorization code has expired", code="expired_token", http_status=410)
        if cas_status != "ok":
            raise NotFoundError("authorization code not found or expired", code="invalid_user_code")
        await self._repo.record_audit(
            user_id=fresh_row.id,
            actor=f"user:{fresh_row.id}",
            action="auth.device.claim",
            metadata={
                "access_level": record.access_level,
                "client_label": record.client_label,
                "platform": record.platform,
            },
        )
        return DeviceAuthClaimResponse(ok=True, access_level=record.access_level)

    async def poll_device_flow(
        self,
        *,
        device_code: str,
        rate_key: str | None = None,
    ) -> DeviceFlowPollResult:
        if rate_key:
            await self.enforce_rate_limit(
                bucket=f"device-flow-poll:{rate_key}",
                limit=180,
                window_seconds=60,
                message="device authorization poll rate limit exceeded",
            )
        status, record, interval = await self._redis.poll_device_flow_atomic(
            device_code,
            now_unix=time.time(),
            min_gap=max(0.0, self._settings.device_flow_min_poll_interval_seconds),
        )
        if status == "expired":
            return DeviceFlowPollResult(status="expired")
        if status == "denied":
            return DeviceFlowPollResult(status="denied")
        if status == "slow_down":
            return DeviceFlowPollResult(status="slow_down", interval=interval or 3)
        if status == "pending":
            return DeviceFlowPollResult(status="pending", interval=interval or 1)
        if status == "claimed" and record is not None and record.user_id:
            user = await self._repo.get_user_by_id(record.user_id)
            if user is None or user.disabled:
                return DeviceFlowPollResult(status="denied")
            entitlements = self._effective_entitlements_for_user(user)
            tokens = await self._issue_account_session(
                user=user,
                client_id=None,
                client_platform="desktop" if record.access_level == "full" else "web",
                access_level=record.access_level,
                entitlements_override=entitlements,
                plan_override=user.plan,
            )
            return DeviceFlowPollResult(status="approved", tokens=tokens)

        return DeviceFlowPollResult(status="expired")

    # ------------------------------------------------------------------
    # Mobile QR Code Login (OWASP ASVS hardened: hashed single-use token + claimant secret)
    # ------------------------------------------------------------------

    MOBILE_LOGIN_TTL_SECONDS = 300

    async def create_mobile_login_qr(
        self,
        *,
        session: AuthenticatedUserSession,
    ) -> MobileLoginQrCreateResponse:
        user = session.user
        await self.enforce_rate_limit(
            bucket=f"mobile-login-qr:{user.id}",
            limit=20,
            window_seconds=60,
            message="mobile login QR generation rate limit exceeded",
        )
        fresh = await self._repo.get_user_by_id(user.id)
        if fresh is None or fresh.disabled:
            raise UnauthenticatedError("account is unavailable")

        now_unix = int(time.time())
        ttl = self.MOBILE_LOGIN_TTL_SECONDS
        expires_at_unix = now_unix + ttl
        expires_at_iso = unix_ms_to_iso(expires_at_unix * 1000)
        now_iso = utc_now_iso()
        login_token = generate_opaque_token("aaml_", 32)
        token_hash = hash_secret_digest(login_token)

        record = MobileLoginRecord(
            token_hash=token_hash,
            user_id=fresh.id,
            user_email=fresh.email,
            display_name=fresh.display_name,
            status="pending_scan",
            expires_at_unix=expires_at_unix,
            expires_at_iso=expires_at_iso,
        )
        await self._redis.create_mobile_login(record, ttl_seconds=ttl)
        await self._repo.record_audit(
            user_id=fresh.id,
            actor=f"user:{fresh.id}",
            action="auth.mobile_login.qr",
            metadata={
                "token_fingerprint": token_hash[:12],
                "expires_in": ttl,
            },
        )
        return MobileLoginQrCreateResponse(
            user_id=fresh.id,
            user_email=fresh.email,
            display_name=fresh.display_name,
            login_token=login_token,
            expires_at=expires_at_iso,
            expires_in=ttl,
            server_time=now_iso,
        )

    async def request_mobile_login(
        self,
        *,
        req: MobileLoginRequestPayload,
        rate_key: str,
    ) -> MobileLoginRequestResponse:
        await self.enforce_rate_limit(
            bucket=f"mobile-login-request:{rate_key}",
            limit=30,
            window_seconds=60,
            message="mobile login request rate limit exceeded",
        )
        device_name = req.device_name.strip()
        if not device_name:
            raise ValidationError("device_name is required", code="invalid_device_name")

        token_hash = hash_secret_digest(req.login_token.strip())
        request_secret = generate_opaque_token("aamr_", 32)
        request_secret_hash = hash_secret_digest(request_secret)
        now_iso = utc_now_iso()
        cleaned_cid = req.client_id.strip() if req.client_id and req.client_id.strip() else None

        code, record, _detail = await self._redis.claim_mobile_login_request(
            token_hash=token_hash,
            user_id=req.user_id.strip(),
            device_name=device_name,
            client_id=cleaned_cid,
            client_platform=req.client_platform,
            request_secret_hash=request_secret_hash,
            requested_at_iso=now_iso,
        )
        if code in ("not_found", "user_mismatch"):
            raise UnauthenticatedError("invalid or expired mobile login QR token")
        if code == "expired":
            raise ControlError("mobile login QR code has expired", code="expired_token", http_status=410)
        if code == "invalid_status" or record is None:
            raise ConflictError(
                "mobile login QR code has already been scanned",
                code="mobile_login_already_requested",
            )

        return MobileLoginRequestResponse(
            status="pending_web_confirm",
            request_secret=request_secret,
            expires_at=record.expires_at_iso,
            server_time=now_iso,
        )

    async def get_mobile_login_status(
        self,
        *,
        req: MobileLoginStatusRequest,
        session: AuthenticatedUserSession | None,
        rate_key: str,
    ) -> MobileLoginStatusResponse:
        rl_subject = session.user.id if session is not None else rate_key
        await self.enforce_rate_limit(
            bucket=f"mobile-login-status:{rl_subject}",
            limit=120,
            window_seconds=60,
            message="mobile login status poll rate limit exceeded",
        )
        raw_secret = req.request_secret.strip() if req.request_secret else ""
        if session is None and not raw_secret:
            raise UnauthenticatedError("authentication or request_secret is required")

        token_hash = hash_secret_digest(req.login_token.strip())
        record = await self._redis.get_mobile_login(token_hash)
        if record is None:
            raise UnauthenticatedError("invalid or expired mobile login QR token")

        owner_ok = session is not None and hmac.compare_digest(session.user.id, record.user_id)
        claimant_ok = bool(
            raw_secret
            and record.request_secret_hash
            and verify_secret_digest(raw_secret, record.request_secret_hash)
        )
        if not (owner_ok or claimant_ok):
            raise UnauthenticatedError("invalid or expired mobile login QR token")

        now_unix = int(time.time())
        raw_status = "expired" if record.expires_at_unix <= now_unix else record.status
        effective_status: MobileLoginStatus = (
            raw_status  # type: ignore[assignment]
            if raw_status in (
                "pending_scan",
                "pending_web_confirm",
                "approved",
                "rejected",
                "consumed",
                "expired",
            )
            else "expired"
        )
        return MobileLoginStatusResponse(
            status=effective_status,
            user_id=record.user_id,
            device_name=record.device_name,
            client_platform=record.client_platform,
            expires_at=record.expires_at_iso,
            requested_at=record.requested_at_iso,
            approved_at=record.approved_at_iso,
            server_time=utc_now_iso(),
        )

    async def confirm_mobile_login(
        self,
        *,
        session: AuthenticatedUserSession,
        req: MobileLoginConfirmRequest,
    ) -> MobileLoginStatusResponse:
        user = session.user
        await self.enforce_rate_limit(
            bucket=f"mobile-login-confirm:{user.id}",
            limit=30,
            window_seconds=60,
            message="mobile login confirmation rate limit exceeded",
        )
        if (
            req.approved
            and self._settings.auth_mode == "oidc"
            and self._oidc is not None
            and self._settings.oidc_auth is not None
        ):
            try:
                await self._run_oidc_profile_refresh(
                    user_id=user.id,
                    oidc_token=session.raw_oidc_token,
                    force=True,
                )
            except UnauthenticatedError:
                raise
            except Exception as exc:  # noqa: BLE001
                logger.warning("OIDC entitlement refresh during mobile login confirm failed for user={}: {}", user.id, exc)

        fresh_row = await self._repo.get_user_by_id(user.id)
        if fresh_row is None or fresh_row.disabled:
            raise UnauthenticatedError("account is unavailable")

        token_hash = hash_secret_digest(req.login_token.strip())
        now_iso = utc_now_iso()
        code, record, detail = await self._redis.confirm_mobile_login_cas(
            token_hash=token_hash,
            user_id=fresh_row.id,
            approved=req.approved,
            approved_at_iso=now_iso,
        )
        if code in ("not_found", "user_mismatch"):
            raise UnauthenticatedError("invalid or expired mobile login QR token")
        if code == "expired":
            raise ControlError("mobile login QR code has expired", code="expired_token", http_status=410)
        if code == "invalid_status" or record is None:
            raise ConflictError(
                f"mobile login cannot be confirmed in state '{detail or 'unknown'}'",
                code="invalid_mobile_login_state",
            )

        await self._repo.record_audit(
            user_id=fresh_row.id,
            actor=f"user:{fresh_row.id}",
            action="auth.mobile_login.approve" if req.approved else "auth.mobile_login.reject",
            metadata={
                "token_fingerprint": token_hash[:12],
                "device_name": record.device_name,
                "client_platform": record.client_platform,
            },
        )
        return MobileLoginStatusResponse(
            status="approved" if req.approved else "rejected",
            user_id=record.user_id,
            device_name=record.device_name,
            client_platform=record.client_platform,
            expires_at=record.expires_at_iso,
            requested_at=record.requested_at_iso,
            approved_at=record.approved_at_iso,
            server_time=now_iso,
        )

    async def exchange_mobile_login(
        self,
        *,
        req: MobileLoginExchangeRequest,
        rate_key: str,
    ) -> AuthTokenResponse:
        await self.enforce_rate_limit(
            bucket=f"mobile-login-exchange:{rate_key}",
            limit=20,
            window_seconds=60,
            message="mobile login exchange rate limit exceeded",
        )
        token_hash = hash_secret_digest(req.login_token.strip())
        secret_hash = hash_secret_digest(req.request_secret.strip())
        code, record, detail = await self._redis.consume_approved_mobile_login(
            token_hash=token_hash,
            user_id=req.user_id.strip(),
            request_secret_hash=secret_hash,
        )
        if code in ("not_found", "user_mismatch", "invalid_secret"):
            raise UnauthenticatedError("invalid mobile login credentials")
        if code == "expired":
            raise ControlError("mobile login QR code has expired", code="expired_token", http_status=410)
        if code == "invalid_status" or record is None:
            if detail == "consumed":
                raise UnauthenticatedError("mobile login token has already been used")
            if detail == "rejected":
                raise ForbiddenError("mobile login request was rejected", code="mobile_login_rejected")
            raise ConflictError(
                "mobile login request has not been approved yet",
                code="mobile_login_not_approved",
            )

        if self._settings.auth_mode == "oidc":
            await self.sync_oidc_user_status(record.user_id)

        user = await self._repo.get_user_by_id(record.user_id)
        if user is None:
            raise UnauthenticatedError("account is unavailable")
        if user.disabled:
            raise ForbiddenError("account is disabled", code="account_disabled")

        platform: ClientPlatform = record.client_platform or "ios"
        tokens = await self._issue_account_session(
            user=user,
            client_id=record.client_id,
            client_platform=platform,
            client_label=record.device_name or "",
            access_level="full",
            entitlements_override=self._effective_entitlements_for_user(user),
            plan_override=user.plan,
        )
        await self._repo.record_audit(
            user_id=user.id,
            actor=f"user:{user.id}",
            action="auth.mobile_login.exchange",
            metadata={
                "token_fingerprint": token_hash[:12],
                "client_id": tokens.client_id,
                "client_platform": platform,
                "device_name": record.device_name,
            },
        )
        return tokens

    # ------------------------------------------------------------------
    # Access token authentication (local JWT, self-signed Device Flow JWT, & OIDC JWKS)
    # ------------------------------------------------------------------

    async def authenticate_access_token(self, token: str) -> UserView:
        session = await self.authenticate_access_token_session(token)
        return session.user

    async def authenticate_access_token_session(self, token: str) -> AuthenticatedUserSession:
        # 1. Server-issued HS256 JWT (used by local logins AND by Device Flow `device`/`full` tokens in BOTH modes).
        if self._settings.auth_mode == "local" or is_self_signed_jwt_header(token):
            payload = verify_access_token(
                secret_key=self._settings.secret_key,
                token=token,
                expected_type="user",
            )
            if payload is not None:
                user = await self._repo.get_user_by_id(str(payload["sub"]))
                if user is None or user.disabled:
                    raise UnauthenticatedError("account is unavailable")
                raw_lvl = str(payload.get("lvl") or "full").strip().lower()
                access_level: AccessLevel = "device" if raw_lvl == "device" else "full"
                kind = str(payload.get("kind") or "").strip().lower()
                first_party = (
                    access_level == "full"
                    and kind not in {"oauth", "mcp", "third_party"}
                    and not bool(payload.get("oauth_client"))
                )
                raw_cid = payload.get("cid")
                client_id = str(raw_cid).strip() if isinstance(raw_cid, str) and raw_cid.strip() else None
                entitlements = self._effective_entitlements_for_user(user)
                return AuthenticatedUserSession(
                    user=_user_view(user, plan=user.plan, entitlements=entitlements),
                    access_level=access_level,
                    is_first_party_session=first_party,
                    client_id=client_id,
                )
            if self._settings.auth_mode == "local":
                raise UnauthenticatedError("invalid or expired access token")

        # 2. Upstream OIDC asymmetric JWT (auth_mode == "oidc").
        assert self._oidc is not None
        assert self._settings.oidc_auth is not None
        identity = await self._oidc.verify_token(token)
        # Once authoritative /oauth/userinfo or status-sync has updated the profile (on ANY worker),
        # don't let stale JWT claims revert it.
        prefer_synced_profile = await self._has_synced_oidc_profile(identity.subject)
        user = await self._repo.upsert_oidc_user(
            issuer=identity.issuer,
            subject=identity.subject,
            email=identity.email,
            email_verified=identity.email_verified,
            display_name=identity.display_name,
            role=identity.role,
            avatar=identity.avatar,
            sync_avatar=identity.has_avatar_claim,
            sync_display_name=not prefer_synced_profile,
        )
        if user.disabled:
            raise UnauthenticatedError("account is unavailable")

        active_context = identity.active_context
        # Pull authoritative profile & entitlements from OAuth on first seen account or whenever a newer JWT is issued.
        token_newer = self._is_token_newer_than_sync(identity.raw_claims, user.entitlements_synced_at)
        user_synced = prefer_synced_profile or await self._has_synced_oidc_profile(user.id)
        needs_oauth_sync = (
            user.entitlements_synced_at is None and not user_synced
        ) or (user.entitlements_synced_at is not None and token_newer)
        if needs_oauth_sync:
            try:
                refreshed = await self._run_oidc_profile_refresh(
                    user_id=user.id,
                    oidc_token=token,
                    force=True,
                    fallback_identity=identity,
                )
                if refreshed is not None:
                    user = refreshed.user
                    prefer_synced_profile = True
                    if refreshed.has_active_context:
                        active_context = refreshed.active_context
            except UnauthenticatedError:
                raise
            except Exception as exc:  # noqa: BLE001
                logger.warning("OIDC login entitlement refresh failed for user={}: {}", user.id, exc)

        if user.entitlements_synced_at is not None:
            effective_plan = user.plan
            effective_entitlements = self._effective_entitlements_for_user(user)
        else:
            # Upstream userinfo temporarily unavailable on first login: fall back to verified JWT claims (without overwriting DB).
            jwt_raw_ent = (
                identity.raw_entitlements
                if identity.raw_entitlements is not None
                else identity.entitlements
            )
            effective_plan = identity.plan
            effective_entitlements = merge_entitlements(self._settings.default_entitlements, jwt_raw_ent)

        allowed_clients = self._settings.assistant.allowed_tokens_client_ids
        if not allowed_clients and self._settings.oidc_auth.client_id:
            allowed_clients = (self._settings.oidc_auth.client_id,)
        first_party = is_first_party_oidc_session(
            identity.raw_claims,
            allowed_client_ids=allowed_clients,
        )
        raw_cid = identity.raw_claims.get("azp") or identity.raw_claims.get("client_id")
        client_id = str(raw_cid).strip() if isinstance(raw_cid, str) and raw_cid.strip() else None
        return AuthenticatedUserSession(
            user=_user_view(
                user,
                email_override=user.email if prefer_synced_profile else (identity.email or user.email),
                display_name_override=(
                    user.display_name if prefer_synced_profile else (identity.display_name or user.display_name)
                ),
                role_override=user.role if prefer_synced_profile else identity.role,
                plan=effective_plan,
                entitlements=effective_entitlements,
                active_context=active_context,
            ),
            access_level="full",
            is_first_party_session=first_party,
            client_id=client_id,
            raw_oidc_token=token,
        )

    async def get_me(self, session: AuthenticatedUserSession, *, force: bool = False) -> UserView:
        """Return the caller's profile & entitlements, refreshing from upstream OIDC when due or forced."""
        if self._settings.auth_mode != "oidc" or self._oidc is None or self._settings.oidc_auth is None:
            return session.user
        can_userinfo = bool(session.raw_oidc_token)
        can_status_sync = bool(self._settings.oidc_auth.status_sync_endpoint)
        if not can_userinfo and not can_status_sync:
            return session.user

        user_id = session.user.id
        if not force:
            interval = self._settings.oidc_auth.profile_sync_interval_seconds
            if await self._is_oidc_profile_fresh(user_id, interval):
                return session.user

        try:
            refreshed = await self._run_oidc_profile_refresh(
                user_id=user_id,
                oidc_token=session.raw_oidc_token,
                force=force,
            )
        except UnauthenticatedError:
            raise
        except Exception as exc:  # noqa: BLE001
            logger.warning("OIDC profile refresh failed for user={}: {}", user_id, exc)
            return session.user

        if refreshed is None:
            return session.user
        updated = refreshed.user
        return session.user.model_copy(
            update={
                "display_name": updated.display_name or session.user.display_name,
                "email": updated.email if updated.email is not None else session.user.email,
                "avatar": updated.avatar,
                "role": updated.role,
                "plan": updated.plan,
                "entitlements": self._effective_entitlements_for_user(updated),
                "active_context": (
                    refreshed.active_context
                    if refreshed.has_active_context
                    else session.user.active_context
                ),
            }
        )

    async def _record_oidc_profile_synced(self, user_id: str) -> None:
        self._profile_synced_at[user_id] = self._clock()
        with contextlib.suppress(Exception):
            await self._redis.mark_oidc_profile_synced(user_id, synced_at_unix=time.time())

    async def _has_synced_oidc_profile(self, user_id: str) -> bool:
        if user_id in self._profile_synced_at:
            return True
        with contextlib.suppress(Exception):
            return (await self._redis.get_oidc_profile_synced_at(user_id)) is not None
        return False

    async def _is_oidc_profile_fresh(self, user_id: str, interval: int) -> bool:
        if interval <= 0:
            return False
        now = self._clock()
        last_synced = self._profile_synced_at.get(user_id)
        if last_synced is not None and (now - last_synced) < interval:
            return True
        if self._clock is time.monotonic:
            with contextlib.suppress(Exception):
                remote_ts = await self._redis.get_oidc_profile_synced_at(user_id)
                if remote_ts is not None and (time.time() - remote_ts) < interval:
                    return True
        return False

    async def _run_oidc_profile_refresh(
        self,
        *,
        user_id: str,
        oidc_token: str | None,
        force: bool = False,
        fallback_identity: VerifiedOidcIdentity | None = None,
    ) -> _OidcRefreshResult | None:
        assert self._oidc is not None
        assert self._settings.oidc_auth is not None
        if not force:
            interval = self._settings.oidc_auth.profile_sync_interval_seconds
            if await self._is_oidc_profile_fresh(user_id, interval):
                return None

        key = (user_id, bool(oidc_token))
        task = self._profile_sync_inflight.get(key)
        if task is None:
            task = asyncio.create_task(
                self._refresh_oidc_profile(
                    user_id=user_id,
                    oidc_token=oidc_token,
                    fallback_identity=fallback_identity,
                )
            )
            self._profile_sync_inflight[key] = task

            def _on_done(t: asyncio.Task[Any], k: tuple[str, bool] = key) -> None:
                self._profile_sync_inflight.pop(k, None)
                if not t.cancelled():
                    with contextlib.suppress(Exception):
                        t.exception()

            task.add_done_callback(_on_done)

        if len(self._profile_synced_at) > 10_000:
            cutoff = self._clock() - max(60.0, float(self._settings.oidc_auth.profile_sync_interval_seconds))
            stale_keys = [uid for uid, ts in self._profile_synced_at.items() if ts < cutoff]
            for uid in stale_keys:
                self._profile_synced_at.pop(uid, None)
            if len(self._profile_synced_at) > 10_000:
                for uid in list(self._profile_synced_at.keys())[: len(self._profile_synced_at) - 5_000]:
                    self._profile_synced_at.pop(uid, None)

        return await asyncio.shield(task)

    async def close(self) -> None:
        tasks = list(self._profile_sync_inflight.values())
        self._profile_sync_inflight.clear()
        for t in tasks:
            if not t.done():
                t.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    async def _refresh_oidc_profile(
        self,
        *,
        user_id: str,
        oidc_token: str | None,
        fallback_identity: VerifiedOidcIdentity | None = None,
    ) -> _OidcRefreshResult | None:
        assert self._oidc is not None
        assert self._settings.oidc_auth is not None
        if oidc_token:
            profile = await self._oidc.fetch_userinfo(oidc_token)
            if profile is None or profile.subject != user_id:
                return None

            sync_plan = profile.has_plan or (profile.plan is not None)
            plan_val = profile.plan if sync_plan else None
            sync_ent = profile.has_entitlements or (profile.entitlements is not None)
            ent_val: Mapping[str, Any] | None = profile.entitlements if sync_ent else None

            if fallback_identity is not None:
                if not sync_plan and (fallback_identity.has_plan_claim or fallback_identity.plan is not None):
                    sync_plan = True
                    plan_val = fallback_identity.plan
                if not sync_ent and (
                    fallback_identity.has_entitlements_claim or bool(fallback_identity.entitlements)
                ):
                    sync_ent = True
                    ent_val = (
                        fallback_identity.raw_entitlements
                        if fallback_identity.raw_entitlements is not None
                        else fallback_identity.entitlements
                    )

            updated = await self._repo.update_user_oidc_profile(
                user_id,
                display_name=profile.display_name,
                email=profile.email,
                email_verified=profile.email_verified,
                avatar=profile.avatar,
                sync_avatar=profile.has_avatar,
                role=profile.role,
                plan=plan_val,
                sync_plan=sync_plan,
                entitlements=ent_val,
                sync_entitlements=sync_ent,
            )
            await self._record_oidc_profile_synced(user_id)
            if updated is None:
                return None
            return _OidcRefreshResult(
                user=updated,
                active_context=profile.active_context,
                has_active_context=profile.has_active_context,
            )

        if self._settings.oidc_auth.status_sync_endpoint:
            status = await self._oidc.fetch_user_status(user_id)
            if status is None:
                return None
            await self._record_oidc_profile_synced(user_id)
            if status.disabled:
                await self._repo.set_user_disabled(user_id, True)
                await self.logout_all(user_id)
                await self._repo.close_all_previews_for_user(user_id)
                raise UnauthenticatedError("account is unavailable")
            sync_plan = status.has_plan or (status.plan is not None)
            sync_ent = status.has_entitlements or (status.entitlements is not None)
            updated = await self._repo.update_user_oidc_profile(
                user_id,
                display_name=status.display_name,
                email=status.email,
                email_verified=status.email_verified,
                avatar=status.avatar,
                sync_avatar=status.has_avatar,
                role=status.role,
                plan=status.plan if sync_plan else None,
                sync_plan=sync_plan,
                entitlements=status.entitlements if sync_ent else None,
                sync_entitlements=sync_ent,
            )
            if updated is None:
                return None
            return _OidcRefreshResult(user=updated)
        return None

    async def sync_oidc_user_status(self, user_id: str) -> None:
        """Re-check one user's ban state, profile (avatar/name/email), role, plan, and entitlements from upstream OIDC."""
        if self._settings.auth_mode != "oidc" or self._oidc is None:
            return
        status = await self._oidc.fetch_user_status(user_id)
        if status is None:
            return
        sync_plan = status.has_plan or (status.plan is not None)
        sync_ent = status.has_entitlements or (status.entitlements is not None)
        if status.disabled:
            await self._repo.set_user_disabled(user_id, True)
            await self.logout_all(user_id)
            await self._repo.close_all_previews_for_user(user_id)
            if sync_plan or sync_ent:
                await self._repo.update_user_oidc_profile(
                    user_id,
                    plan=status.plan if sync_plan else None,
                    sync_plan=sync_plan,
                    entitlements=status.entitlements if sync_ent else None,
                    sync_entitlements=sync_ent,
                )
        else:
            existing = await self._repo.get_user_by_id(user_id)
            if existing is not None and existing.disabled:
                await self._repo.set_user_disabled(user_id, False)
            await self._repo.update_user_oidc_profile(
                user_id,
                display_name=status.display_name,
                email=status.email,
                email_verified=status.email_verified,
                avatar=status.avatar,
                sync_avatar=status.has_avatar,
                role=status.role,
                plan=status.plan if sync_plan else None,
                sync_plan=sync_plan,
                entitlements=status.entitlements if sync_ent else None,
                sync_entitlements=sync_ent,
            )
        await self._record_oidc_profile_synced(user_id)

    async def run_oidc_status_sync_loop(self) -> None:
        """Periodic background loop syncing upstream OIDC ban state & entitlements snapshots (spec §3)."""
        if (
            self._settings.auth_mode != "oidc"
            or self._settings.oidc_auth is None
            or not self._settings.oidc_auth.status_sync_endpoint
        ):
            return
        interval = self._settings.oidc_auth.status_sync_interval_seconds
        issuer = self._settings.oidc_auth.issuer
        while True:
            await asyncio.sleep(interval)
            lock_token: str | None = None
            try:
                lock_ttl = max(30, min(600, int(interval)))
                lock_token = await self._redis.acquire_lock("oidc_status_sync", ttl_seconds=lock_ttl)
                if lock_token is None:
                    continue
                subjects = await self._repo.list_oidc_subjects(issuer=issuer)
                for idx, (user_id, _subject) in enumerate(subjects):
                    if idx > 0 and idx % 10 == 0:
                        with contextlib.suppress(Exception):
                            await self._redis.extend_lock("oidc_status_sync", lock_token, ttl_seconds=lock_ttl)
                    await self.sync_oidc_user_status(user_id)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                logger.warning("OIDC periodic status sync pass failed: {}", exc)
            finally:
                if lock_token is not None:
                    with contextlib.suppress(Exception):
                        await self._redis.release_lock("oidc_status_sync", lock_token)

    def _effective_entitlements_for_user(self, user: UserRow | None) -> dict[str, Any]:
        return merge_entitlements(
            self._settings.default_entitlements,
            user.entitlements if user is not None else None,
        )

    @staticmethod
    def _is_token_newer_than_sync(raw_claims: Mapping[str, Any], synced_at_iso: str | None) -> bool:
        if synced_at_iso is None:
            return True
        raw_iat = raw_claims.get("iat")
        if isinstance(raw_iat, bool) or not isinstance(raw_iat, (int, float)):
            return False
        synced_epoch = _parse_iso_epoch(synced_at_iso)
        if synced_epoch is None:
            return True
        return float(raw_iat) > synced_epoch

    # ------------------------------------------------------------------
    # MeshCall Router tokens (clients & devices)
    # ------------------------------------------------------------------

    async def issue_client_router_tokens(
        self,
        *,
        user_id: str,
        client_id: str,
        platform: ClientPlatform,
    ) -> ClientRouterTokenResponse:
        allowed = await self._redis.check_rate_limit(
            bucket=f"client-token:{user_id}",
            limit=self._settings.token_issue_rate_limit_per_min,
            window_seconds=60,
        )
        if not allowed:
            raise RateLimitError("router token issuance rate limit exceeded")

        await self._repo.upsert_client(
            client_id=client_id,
            user_id=user_id,
            platform=platform,
            update_push_token=False,
        )
        principal = format_client_principal(user_id, client_id)
        tokens = await self._routers.issue_client_tokens(
            principal=principal,
            ttl_seconds=self._settings.client_router_token_ttl_seconds,
        )
        return ClientRouterTokenResponse(principal=principal, tokens=tokens)

    async def authenticate_device_credentials(
        self,
        *,
        device_id: str,
        device_secret: str,
    ) -> DeviceRow:
        device = await self._repo.get_device(device_id)
        secret_hash = await self._repo.get_device_secret_hash(device_id)
        if device is None or secret_hash is None:
            raise UnauthenticatedError("unknown or revoked device credentials")
        if not verify_secret_digest(device_secret, secret_hash):
            raise UnauthenticatedError("invalid device credentials")
        owner = await self._repo.get_user_by_id(device.user_id)
        if owner is None or owner.disabled:
            raise UnauthenticatedError("account is unavailable")
        return device

    async def issue_device_router_tokens(
        self,
        *,
        device_id: str,
        device_secret: str,
    ) -> DeviceRouterTokenResponse:
        allowed = await self._redis.check_rate_limit(
            bucket=f"device-token:{device_id}",
            limit=self._settings.token_issue_rate_limit_per_min,
            window_seconds=60,
        )
        if not allowed:
            raise RateLimitError("device router token rate limit exceeded")

        device = await self.authenticate_device_credentials(device_id=device_id, device_secret=device_secret)
        # Spec §3 hard gate: refuse to issue Router tokens if device has not declared a valid security mode.
        if device.mode_hint not in ("normal", "encrypted"):
            raise ForbiddenError(
                "device must declare a valid mode_hint ('normal' or 'encrypted') before going online",
                code="invalid_device_mode",
            )
        if device.mode_hint == "encrypted" and not device.e2e_public_key_hint:
            raise ForbiddenError(
                "encrypted device must register e2e_public_key_hint before going online",
                code="missing_e2e_public_key",
            )

        principal = format_device_principal(device_id)
        tokens = await self._routers.issue_device_tokens(
            device_id=device_id,
            principal=principal,
            ttl_seconds=self._settings.device_router_token_ttl_seconds,
        )
        return DeviceRouterTokenResponse(
            device_id=device_id,
            principal=principal,
            tokens=tokens,
            device_name=device.name,
            device_color=device.color,
        )

    # ------------------------------------------------------------------
    # Optional OAuth login provider (local mode)
    # ------------------------------------------------------------------

    def oauth_authorize_url(self, *, state: str, redirect_uri: str) -> str:
        self._require_local_mode()
        provider = self._settings.oauth_provider
        if provider is None:
            raise NotFoundError("OAuth login provider is not configured")
        params = urlencode(
            {
                "response_type": "code",
                "client_id": provider.client_id,
                "redirect_uri": redirect_uri,
                "scope": provider.scopes,
                "state": state,
            }
        )
        sep = "&" if "?" in provider.authorize_url else "?"
        return f"{provider.authorize_url}{sep}{params}"

    async def start_oauth_login(
        self,
        *,
        redirect_uri: str,
        rate_key: str | None = None,
    ) -> tuple[str, str]:
        if rate_key:
            await self.enforce_rate_limit(
                bucket=f"auth-oauth-start:{rate_key}",
                limit=30,
                window_seconds=60,
                message="OAuth start rate limit exceeded",
            )
        state = secrets.token_urlsafe(24)
        url = self.oauth_authorize_url(state=state, redirect_uri=redirect_uri)
        await self._redis.save_oauth_state(state, redirect_uri=redirect_uri, ttl_seconds=600)
        return url, state

    async def oauth_complete_login(
        self,
        *,
        code: str,
        redirect_uri: str,
        state: str | None = None,
        require_state: bool = False,
        rate_key: str | None = None,
        client_id: str | None = None,
        client_platform: ClientPlatform = "web",
        http_client: httpx.AsyncClient | None = None,
    ) -> AuthTokenResponse:
        self._require_local_mode()
        if rate_key:
            await self.enforce_rate_limit(
                bucket=f"auth-oauth-callback:{rate_key}",
                limit=30,
                window_seconds=60,
                message="OAuth callback rate limit exceeded",
            )
        provider = self._settings.oauth_provider
        if provider is None:
            raise NotFoundError("OAuth login provider is not configured")
        if require_state or state is not None:
            cleaned_state = (state or "").strip()
            if not cleaned_state:
                raise UnauthenticatedError("invalid or missing OAuth state")
            expected_redirect = await self._redis.consume_oauth_state(cleaned_state)
            if expected_redirect is None or not hmac.compare_digest(expected_redirect, redirect_uri):
                raise UnauthenticatedError("invalid or expired OAuth state")
        own_client = http_client is None
        client = http_client or httpx.AsyncClient(timeout=10.0)
        try:
            token_resp = await client.post(
                provider.token_url,
                data={
                    "grant_type": "authorization_code",
                    "code": code,
                    "redirect_uri": redirect_uri,
                    "client_id": provider.client_id,
                    "client_secret": provider.client_secret,
                },
                headers={"Accept": "application/json"},
            )
            if token_resp.status_code >= 400:
                raise UpstreamUnavailableError("OAuth token exchange failed")
            access_token = token_resp.json().get("access_token")
            if not access_token:
                raise UpstreamUnavailableError("OAuth provider did not return an access_token")
            user_resp = await client.get(
                provider.userinfo_url,
                headers={"Authorization": f"Bearer {access_token}", "Accept": "application/json"},
            )
            if user_resp.status_code >= 400:
                raise UpstreamUnavailableError("OAuth userinfo fetch failed")
            info = user_resp.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise UpstreamUnavailableError(f"OAuth upstream request failed: {exc}") from exc
        finally:
            if own_client:
                await client.aclose()

        subject = str(info.get("sub") or info.get("id") or "").strip()
        if not subject:
            raise UpstreamUnavailableError("OAuth userinfo missing subject")
        email = info.get("email")
        display_name = str(info.get("name") or info.get("preferred_username") or "")
        has_avatar = "picture" in info or "avatar_url" in info
        avatar_raw = info.get("picture") if "picture" in info else info.get("avatar_url")
        avatar = sanitize_avatar_url(avatar_raw) if has_avatar else None
        has_plan = "plan" in info
        raw_plan = info.get("plan")
        plan = raw_plan.strip() if isinstance(raw_plan, str) and raw_plan.strip() else None
        raw_ent = info.get("entitlements")
        has_entitlements = "entitlements" in info and (raw_ent is None or isinstance(raw_ent, Mapping))
        entitlements = sanitize_entitlements(raw_ent if isinstance(raw_ent, Mapping) else None) if has_entitlements else None
        user = await self._repo.get_or_create_oauth_user(
            provider=provider.name,
            subject=subject,
            email=str(email) if email else None,
            display_name=display_name,
            allow_create=await self._is_registration_open(),
            avatar=avatar,
            sync_avatar=has_avatar,
            plan=plan,
            sync_plan=has_plan,
            entitlements=entitlements,
            sync_entitlements=has_entitlements,
        )
        if user is None:
            raise ForbiddenError("OAuth registration is closed", code="registration_closed")
        if user.disabled:
            raise ForbiddenError("account is disabled", code="account_disabled")
        return await self._issue_account_session(
            user=user,
            client_id=client_id,
            client_platform=client_platform,
            access_level="full",
            entitlements_override=self._effective_entitlements_for_user(user),
            plan_override=user.plan,
        )

    async def _issue_account_session(
        self,
        *,
        user: UserRow,
        client_id: str | None,
        client_platform: ClientPlatform,
        client_label: str = "",
        access_level: AccessLevel = "full",
        entitlements_override: Mapping[str, Any] | None = None,
        plan_override: str | None = None,
        touch_client: bool = True,
    ) -> AuthTokenResponse:
        resolved_client_id = client_id or f"cli_{secrets.token_hex(12)}"
        if touch_client:
            await self._repo.upsert_client(
                client_id=resolved_client_id,
                user_id=user.id,
                platform=client_platform,
                label=client_label,
                update_push_token=False,
            )
        raw_refresh = generate_opaque_token("aart_")
        expires_at = int(time.time()) + self._settings.refresh_token_ttl_seconds
        await self._repo.create_refresh_token(
            user_id=user.id,
            client_id=resolved_client_id,
            token_hash=hash_secret_digest(raw_refresh),
            expires_at=expires_at,
            access_level=access_level,
        )
        access_token = create_access_token(
            secret_key=self._settings.secret_key,
            user_id=user.id,
            expires_in=self._settings.access_token_ttl_seconds,
            access_level=access_level,
            extra={"cid": resolved_client_id},
        )
        entitlements = (
            entitlements_override
            if entitlements_override is not None
            else self._settings.default_entitlements
        )
        return AuthTokenResponse(
            user=_user_view(user, plan=plan_override, entitlements=entitlements),
            access_token=access_token,
            refresh_token=raw_refresh,
            expires_in=self._settings.access_token_ttl_seconds,
            client_id=resolved_client_id,
            access_level=access_level,
        )
