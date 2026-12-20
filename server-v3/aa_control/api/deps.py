from __future__ import annotations

from typing import Annotated

from fastapi import Depends, Header, Request

from aa_control.core.errors import ForbiddenError, UnauthenticatedError
from aa_control.core.models import UserView
from aa_control.services.admin_service import AdminService
from aa_control.services.assistant_service import AssistantService
from aa_control.services.auth_service import AuthenticatedUserSession, AuthService
from aa_control.services.device_service import DeviceService
from aa_control.services.drive_service import DriveCaller, DriveService
from aa_control.services.mcp_service import McpService
from aa_control.services.preview_service import PreviewService
from aa_control.services.push_service import PushService
from aa_control.services.share_service import ShareService
from aa_control.services.telemetry_service import TelemetryService


def get_auth_service(request: Request) -> AuthService:
    return request.app.state.auth_service


def get_device_service(request: Request) -> DeviceService:
    return request.app.state.device_service


def get_mcp_service(request: Request) -> McpService:
    return request.app.state.mcp_service


def get_drive_service(request: Request) -> DriveService:
    return request.app.state.drive_service


def get_assistant_service(request: Request) -> AssistantService:
    return request.app.state.assistant_service


def get_preview_service(request: Request) -> PreviewService:
    return request.app.state.preview_service


def get_admin_service(request: Request) -> AdminService:
    return request.app.state.admin_service


def get_push_service(request: Request) -> PushService:
    return request.app.state.push_service


def get_share_service(request: Request) -> ShareService:
    return request.app.state.share_service


def get_telemetry_service(request: Request) -> TelemetryService:
    return request.app.state.telemetry_service


def bearer_token(authorization: str | None) -> str:
    if not authorization or not authorization.lower().startswith("bearer "):
        raise UnauthenticatedError("missing Bearer authorization header")
    token = authorization[7:].strip()
    if not token:
        raise UnauthenticatedError("empty Bearer token")
    return token


async def current_user_session(
    auth: Annotated[AuthService, Depends(get_auth_service)],
    authorization: str | None = Header(default=None),
) -> AuthenticatedUserSession:
    """Authenticate any user access token (`device` or `full` tier); rejects MCP tokens."""
    token = bearer_token(authorization)
    if token.startswith("aamcp_"):
        raise ForbiddenError(
            "MCP tokens are not valid for user control-plane APIs",
            code="oauth_app_forbidden",
        )
    return await auth.authenticate_access_token_session(token)


async def current_user(
    session: Annotated[AuthenticatedUserSession, Depends(current_user_session)],
) -> UserView:
    """User dependency allowing BOTH `device` and `full` token tiers (business endpoints per spec §3)."""
    return session.user


async def require_full_user_session(
    session: Annotated[AuthenticatedUserSession, Depends(current_user_session)],
) -> AuthenticatedUserSession:
    """Session dependency requiring a `full`-tier session (forbids `device`-tier tokens per spec §3)."""
    if session.access_level != "full":
        raise ForbiddenError(
            "this operation requires a full user session (device-tier tokens are not permitted)",
            code="full_access_required",
        )
    return session


async def optional_full_user_session(
    auth: Annotated[AuthService, Depends(get_auth_service)],
    authorization: str | None = Header(default=None),
) -> AuthenticatedUserSession | None:
    """Authenticate an optional `full`-tier Bearer session; returns None only when no Authorization header is sent."""
    if authorization is None or not authorization.strip():
        return None
    token = bearer_token(authorization)
    if token.startswith("aamcp_"):
        raise ForbiddenError(
            "MCP tokens are not valid for user control-plane APIs",
            code="oauth_app_forbidden",
        )
    session = await auth.authenticate_access_token_session(token)
    if session.access_level != "full":
        raise ForbiddenError(
            "this operation requires a full user session (device-tier tokens are not permitted)",
            code="full_access_required",
        )
    return session


async def require_full_user(
    session: Annotated[AuthenticatedUserSession, Depends(require_full_user_session)],
) -> UserView:
    """User dependency requiring a `full`-tier session (explicitly forbids `device`-tier tokens per spec §3)."""
    return session.user


async def current_own_session_user(
    session: Annotated[AuthenticatedUserSession, Depends(current_user_session)],
) -> UserView:
    """Require a first-party `full` user session (rejects `device`-tier tokens and third-party OAuth/MCP apps)."""
    if session.access_level != "full":
        raise ForbiddenError(
            "Tokens Anywhere managed key requires a full user session",
            code="full_access_required",
        )
    if not session.is_first_party_session:
        raise ForbiddenError(
            "Tokens Anywhere managed key is only available to first-party user sessions",
            code="own_session_required",
        )
    return session.user


async def require_admin_user(
    user: Annotated[UserView, Depends(require_full_user)],
) -> UserView:
    """Require a `full`-tier administrator session."""
    if user.role != "admin":
        raise ForbiddenError("administrator role is required", code="admin_required")
    return user


async def current_drive_caller(
    auth: Annotated[AuthService, Depends(get_auth_service)],
    authorization: str | None = Header(default=None),
    device_id: str | None = Header(default=None, alias="X-AA-Device-Id"),
    device_secret: str | None = Header(default=None, alias="X-AA-Device-Secret"),
) -> DriveCaller:
    if authorization:
        token = bearer_token(authorization)
        if token.startswith("aamcp_"):
            raise ForbiddenError("MCP tokens cannot access Cloud Drive", code="oauth_app_forbidden")
        session = await auth.authenticate_access_token_session(token)
        user = session.user
        return DriveCaller(
            user_id=user.id,
            actor=f"user:{user.id}",
            is_admin=user.role == "admin" and session.access_level == "full",
            entitlements=user.entitlements,
        )
    if device_id and device_secret:
        device = await auth.authenticate_device_credentials(
            device_id=device_id.strip(),
            device_secret=device_secret.strip(),
        )
        return DriveCaller(
            user_id=device.user_id,
            actor=f"device:{device.id}",
            device_id=device.id,
            is_admin=False,
            entitlements=None,
        )
    raise UnauthenticatedError("missing Bearer authorization header or device credentials")


def public_origin(request: Request) -> str:
    configured = request.app.state.settings.public_origin
    if configured:
        return configured.rstrip("/")
    return str(request.base_url).rstrip("/")
