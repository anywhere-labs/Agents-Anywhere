from __future__ import annotations

import time
from typing import Annotated

from fastapi import APIRouter, Depends, Header, Query, Request, Response

from aa_control.api.deps import (
    bearer_token,
    current_user,
    get_admin_service,
    get_auth_service,
    get_telemetry_service,
    public_origin,
    require_admin_user,
)
from aa_control.core.models import (
    AcknowledgeAnnouncementRequest,
    AcknowledgeAnnouncementResponse,
    AdminAnalyticsLiveResponse,
    AdminAnalyticsTrendsResponse,
    AdminAuditLogListResponse,
    AdminCreateUserRequest,
    AdminDeviceListResponse,
    AdminDrivePolicyListResponse,
    AdminServiceInfoResponse,
    AdminSystemSettingsView,
    AdminTelemetryInsightsResponse,
    AdminUpdateUserRequest,
    AdminUserDetailResponse,
    AdminUserListResponse,
    AdminUserSearchResponse,
    AdminUserSortField,
    AdminUserSummaryView,
    OkResponse,
    PublicAnnouncementResponse,
    UpdateAdminSystemSettingsRequest,
    UserView,
)
from aa_control.core.telemetry import TelemetryChannel
from aa_control.core.utc import utc_now_iso
from aa_control.infra.db.engine import check_database_health
from aa_control.services.admin_service import APP_VERSION, AdminService
from aa_control.services.auth_service import AuthService
from aa_control.services.telemetry_service import TelemetryService

router = APIRouter(tags=["admin"])


# ---------------------------------------------------------------------------
# Public site-wide announcement endpoint
# ---------------------------------------------------------------------------


@router.get("/announcement", response_model=PublicAnnouncementResponse)
async def get_public_announcement(
    response: Response,
    admin_svc: Annotated[AdminService, Depends(get_admin_service)],
    auth_svc: Annotated[AuthService, Depends(get_auth_service)],
    authorization: str | None = Header(default=None),
) -> PublicAnnouncementResponse:
    response.headers["Cache-Control"] = "no-store"
    user_id: str | None = None
    if authorization:
        try:
            token = bearer_token(authorization)
            if not token.startswith("aamcp_"):
                session = await auth_svc.authenticate_access_token_session(token)
                user_id = session.user.id
        except Exception:
            # Public announcement check must never fail due to an expired or invalid bearer token.
            user_id = None
    return await admin_svc.get_public_announcement(user_id=user_id)


@router.post("/announcement/read", response_model=AcknowledgeAnnouncementResponse)
async def acknowledge_public_announcement(
    req: AcknowledgeAnnouncementRequest,
    user: Annotated[UserView, Depends(current_user)],
    admin_svc: Annotated[AdminService, Depends(get_admin_service)],
) -> AcknowledgeAnnouncementResponse:
    return await admin_svc.acknowledge_announcement(user_id=user.id, published_at=req.published_at)


# ---------------------------------------------------------------------------
# Admin Runtime Info & System Settings
# ---------------------------------------------------------------------------


@router.get("/admin/service", response_model=AdminServiceInfoResponse)
async def get_admin_service_info(
    request: Request,
    _admin: Annotated[UserView, Depends(require_admin_user)],
) -> AdminServiceInfoResponse:
    state = request.app.state
    db_ok = await check_database_health(state.engine)
    redis_ok = await state.redis_store.ping()
    routers_ok = await state.router_pool.health()
    started_mono: float = getattr(state, "started_at_monotonic", time.monotonic())
    started_iso: str = getattr(state, "started_at_iso", utc_now_iso())
    uptime = max(0, int(time.monotonic() - started_mono))

    url = state.engine.url
    dialect = url.get_backend_name()
    if dialect == "sqlite":
        target = str(url.database or ":memory:")
    else:
        host = url.host or "localhost"
        port = f":{url.port}" if url.port else ""
        target = f"{host}{port}/{url.database or ''}"

    return AdminServiceInfoResponse(
        version=APP_VERSION,
        auth_mode=state.settings.auth_mode,
        public_origin=public_origin(request),
        web_origin=state.settings.web_origin,
        database_dialect=dialect,
        database_target=target,
        postgres_ok=db_ok,
        redis_ok=redis_ok,
        meshcall_routers_ok=routers_ok,
        router_ids=list(state.router_pool.router_ids),
        drive_enabled=state.drive_service.enabled,
        previews_enabled=bool(
            state.settings.previews.enabled
            and state.settings.previews.domain
            and state.settings.previews.frp_server_addr
        ),
        push_status=state.push_status,
        started_at=started_iso,
        uptime_seconds=uptime,
        server_time=utc_now_iso(),
    )


@router.get("/admin/settings", response_model=AdminSystemSettingsView)
async def get_admin_settings(
    _admin: Annotated[UserView, Depends(require_admin_user)],
    admin_svc: Annotated[AdminService, Depends(get_admin_service)],
) -> AdminSystemSettingsView:
    return await admin_svc.get_system_settings()


@router.patch("/admin/settings", response_model=AdminSystemSettingsView)
async def update_admin_settings(
    payload: UpdateAdminSystemSettingsRequest,
    admin: Annotated[UserView, Depends(require_admin_user)],
    admin_svc: Annotated[AdminService, Depends(get_admin_service)],
) -> AdminSystemSettingsView:
    return await admin_svc.update_system_settings(req=payload, admin_user_id=admin.id)


# ---------------------------------------------------------------------------
# Admin Users Management
# ---------------------------------------------------------------------------


@router.get("/admin/users/search", response_model=AdminUserSearchResponse)
async def search_admin_users(
    _admin: Annotated[UserView, Depends(require_admin_user)],
    admin_svc: Annotated[AdminService, Depends(get_admin_service)],
    q: Annotated[str | None, Query(max_length=128)] = None,
    limit: Annotated[int, Query(ge=1, le=25)] = 10,
    include_disabled: Annotated[bool, Query()] = True,
) -> AdminUserSearchResponse:
    return await admin_svc.search_users(query=q, limit=limit, include_disabled=include_disabled)


@router.get("/admin/users", response_model=AdminUserListResponse)
async def list_admin_users(
    _admin: Annotated[UserView, Depends(require_admin_user)],
    admin_svc: Annotated[AdminService, Depends(get_admin_service)],
    q: Annotated[str | None, Query(max_length=128)] = None,
    role: Annotated[str | None, Query()] = None,
    disabled: Annotated[bool | None, Query()] = None,
    sort: Annotated[AdminUserSortField, Query()] = "created_desc",
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> AdminUserListResponse:
    return await admin_svc.list_users(
        query=q,
        role=role,
        disabled=disabled,
        sort=sort,
        limit=limit,
        offset=offset,
    )


@router.get("/admin/users/{user_id}", response_model=AdminUserDetailResponse)
async def get_admin_user_detail(
    user_id: str,
    _admin: Annotated[UserView, Depends(require_admin_user)],
    admin_svc: Annotated[AdminService, Depends(get_admin_service)],
) -> AdminUserDetailResponse:
    return await admin_svc.get_user_detail(target_user_id=user_id)


@router.post("/admin/users", response_model=AdminUserSummaryView, status_code=201)
async def create_admin_user(
    payload: AdminCreateUserRequest,
    admin: Annotated[UserView, Depends(require_admin_user)],
    admin_svc: Annotated[AdminService, Depends(get_admin_service)],
) -> AdminUserSummaryView:
    return await admin_svc.create_user(req=payload, admin_user_id=admin.id)


@router.patch("/admin/users/{user_id}", response_model=AdminUserSummaryView)
async def update_admin_user(
    user_id: str,
    payload: AdminUpdateUserRequest,
    admin: Annotated[UserView, Depends(require_admin_user)],
    admin_svc: Annotated[AdminService, Depends(get_admin_service)],
) -> AdminUserSummaryView:
    return await admin_svc.update_user(target_user_id=user_id, req=payload, admin_user_id=admin.id)


@router.delete("/admin/users/{user_id}", response_model=OkResponse)
async def delete_admin_user(
    user_id: str,
    admin: Annotated[UserView, Depends(require_admin_user)],
    admin_svc: Annotated[AdminService, Depends(get_admin_service)],
) -> OkResponse:
    deleted = await admin_svc.delete_user(target_user_id=user_id, admin_user_id=admin.id)
    return OkResponse(ok=deleted)


# ---------------------------------------------------------------------------
# Admin Devices Fleet Governance
# ---------------------------------------------------------------------------


@router.get("/admin/devices", response_model=AdminDeviceListResponse)
async def list_admin_devices(
    _admin: Annotated[UserView, Depends(require_admin_user)],
    admin_svc: Annotated[AdminService, Depends(get_admin_service)],
    q: Annotated[str | None, Query(max_length=128)] = None,
    user_id: Annotated[str | None, Query(max_length=128)] = None,
    mode: Annotated[str | None, Query()] = None,
    presence: Annotated[str | None, Query()] = None,
    platform: Annotated[str | None, Query()] = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> AdminDeviceListResponse:
    return await admin_svc.list_devices(
        query=q,
        user_id=user_id,
        mode=mode,
        presence=presence,
        platform=platform,
        limit=limit,
        offset=offset,
    )


@router.delete("/admin/devices/{device_id}", response_model=OkResponse)
async def delete_admin_device(
    device_id: str,
    admin: Annotated[UserView, Depends(require_admin_user)],
    admin_svc: Annotated[AdminService, Depends(get_admin_service)],
) -> OkResponse:
    deleted = await admin_svc.force_delete_device(device_id=device_id, admin_user_id=admin.id)
    return OkResponse(ok=deleted)


# ---------------------------------------------------------------------------
# Admin Audit Logs & Drive Policies Overview
# ---------------------------------------------------------------------------


@router.get("/admin/audit-logs", response_model=AdminAuditLogListResponse)
async def list_admin_audit_logs(
    _admin: Annotated[UserView, Depends(require_admin_user)],
    admin_svc: Annotated[AdminService, Depends(get_admin_service)],
    user_id: Annotated[str | None, Query(max_length=128)] = None,
    q: Annotated[str | None, Query(max_length=128)] = None,
    action: Annotated[str | None, Query(max_length=128)] = None,
    device_id: Annotated[str | None, Query(max_length=128)] = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> AdminAuditLogListResponse:
    return await admin_svc.list_audit_logs(
        user_id=user_id,
        query=q,
        action=action,
        device_id=device_id,
        limit=limit,
        offset=offset,
    )


@router.get("/admin/drive/policies", response_model=AdminDrivePolicyListResponse)
async def list_admin_drive_policies(
    _admin: Annotated[UserView, Depends(require_admin_user)],
    admin_svc: Annotated[AdminService, Depends(get_admin_service)],
    q: Annotated[str | None, Query(max_length=128)] = None,
    user_id: Annotated[str | None, Query(max_length=128)] = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> AdminDrivePolicyListResponse:
    return await admin_svc.list_drive_policies(query=q, user_id=user_id, limit=limit, offset=offset)


# ---------------------------------------------------------------------------
# Admin Analytics (Live KPIs & Time-Series Trends)
# ---------------------------------------------------------------------------


@router.get("/admin/analytics/live", response_model=AdminAnalyticsLiveResponse)
async def get_admin_analytics_live(
    request: Request,
    _admin: Annotated[UserView, Depends(require_admin_user)],
    admin_svc: Annotated[AdminService, Depends(get_admin_service)],
    fresh: Annotated[bool, Query()] = False,
) -> AdminAnalyticsLiveResponse:
    state = request.app.state
    db_ok = await check_database_health(state.engine)
    redis_ok = await state.redis_store.ping()
    routers_ok = await state.router_pool.health()
    started_mono: float = getattr(state, "started_at_monotonic", time.monotonic())
    uptime = max(0, int(time.monotonic() - started_mono))
    return await admin_svc.analytics_live(
        postgres_ok=db_ok,
        redis_ok=redis_ok,
        routers_ok=routers_ok,
        uptime_seconds=uptime,
        drive_enabled=state.drive_service.enabled,
        fresh=fresh,
    )


@router.get("/admin/analytics/trends", response_model=AdminAnalyticsTrendsResponse)
async def get_admin_analytics_trends(
    _admin: Annotated[UserView, Depends(require_admin_user)],
    admin_svc: Annotated[AdminService, Depends(get_admin_service)],
    days: Annotated[int, Query(ge=1, le=90)] = 30,
    tz: Annotated[str, Query(max_length=64)] = "UTC",
    fresh: Annotated[bool, Query()] = False,
) -> AdminAnalyticsTrendsResponse:
    return await admin_svc.analytics_trends(days=days, timezone_name=tz, fresh=fresh)


@router.get("/admin/analytics/telemetry", response_model=AdminTelemetryInsightsResponse)
async def get_admin_analytics_telemetry(
    _admin: Annotated[UserView, Depends(require_admin_user)],
    telemetry_svc: Annotated[TelemetryService, Depends(get_telemetry_service)],
    days: Annotated[int, Query(ge=1, le=90)] = 30,
    channel: Annotated[TelemetryChannel | None, Query()] = None,
) -> AdminTelemetryInsightsResponse:
    return await telemetry_svc.get_admin_telemetry_insights(days=days, channel=channel)
