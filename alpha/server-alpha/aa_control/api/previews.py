from __future__ import annotations

import hmac
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Header, Query, Request, Response
from fastapi.responses import JSONResponse, RedirectResponse

from aa_control.api.deps import (
    current_user,
    get_preview_service,
    require_admin_user,
    require_full_user,
)
from aa_control.core.errors import ForbiddenError, RateLimitError
from aa_control.core.models import (
    AdminPreviewListResponse,
    AdminPreviewPolicyListResponse,
    AdminPreviewPolicyRecord,
    CreatePreviewSlotRequest,
    ListPreviewsResponse,
    OkResponse,
    PreviewAuthCodeRequest,
    PreviewAuthCodeResponse,
    PreviewSlotGrantResponse,
    UpdateAdminPreviewPolicyRequest,
    UpdatedPreviewSlotResponse,
    UpdatePreviewSlotRequest,
    UserView,
    VerifyPreviewAuthCodeRequest,
    VerifyPreviewAuthCodeResponse,
)
from aa_control.core.previews import PREVIEW_COOKIE_NAME
from aa_control.services.preview_service import PreviewService

router = APIRouter(tags=["previews"])


def _verify_internal_secret(request: Request, provided: str | None) -> None:
    expected = request.app.state.settings.previews.frp_plugin_secret
    if not expected:
        raise ForbiddenError(
            "internal preview gateway secret is not configured",
            code="plugin_secret_unconfigured",
        )
    if not provided or not hmac.compare_digest(provided, expected):
        raise ForbiddenError("invalid internal preview gateway secret", code="invalid_plugin_secret")


# ---------------------------------------------------------------------------
# User / Connector Preview Slot Management (`device` & `full` tokens allowed)
# ---------------------------------------------------------------------------


@router.get("/previews", response_model=ListPreviewsResponse)
async def list_previews(
    user: Annotated[UserView, Depends(current_user)],
    previews: Annotated[PreviewService, Depends(get_preview_service)],
) -> ListPreviewsResponse:
    return await previews.list_user_previews(user_id=user.id)


@router.post("/previews", response_model=PreviewSlotGrantResponse, status_code=201)
async def create_preview(
    payload: CreatePreviewSlotRequest,
    user: Annotated[UserView, Depends(current_user)],
    previews: Annotated[PreviewService, Depends(get_preview_service)],
    x_aa_device_id: Annotated[str | None, Header(alias="X-AA-Device-Id")] = None,
) -> PreviewSlotGrantResponse:
    return await previews.create_slot(
        user_id=user.id,
        device_id=x_aa_device_id,
        req=payload,
        entitlements=user.entitlements,
    )


@router.patch("/previews/{preview_id}", response_model=UpdatedPreviewSlotResponse)
async def update_preview(
    preview_id: str,
    payload: UpdatePreviewSlotRequest,
    user: Annotated[UserView, Depends(current_user)],
    previews: Annotated[PreviewService, Depends(get_preview_service)],
) -> UpdatedPreviewSlotResponse:
    return await previews.update_slot(
        user_id=user.id,
        preview_id=preview_id,
        req=payload,
        entitlements=user.entitlements,
    )


@router.delete("/previews/{preview_id}", response_model=OkResponse)
async def delete_preview(
    preview_id: str,
    user: Annotated[UserView, Depends(current_user)],
    previews: Annotated[PreviewService, Depends(get_preview_service)],
) -> OkResponse:
    closed = await previews.close_slot(user_id=user.id, preview_id=preview_id)
    return OkResponse(ok=closed)


# ---------------------------------------------------------------------------
# Private preview cross-subdomain auth exchange (`__Host-aa_preview`)
# ---------------------------------------------------------------------------


@router.post("/previews/{preview_id}/auth-code", response_model=PreviewAuthCodeResponse)
async def create_preview_auth_code(
    preview_id: str,
    user: Annotated[UserView, Depends(require_full_user)],
    previews: Annotated[PreviewService, Depends(get_preview_service)],
    payload: PreviewAuthCodeRequest | None = None,
) -> PreviewAuthCodeResponse:
    return await previews.issue_auth_code(
        user_id=user.id,
        preview_id=preview_id,
        next_path=(payload.next_path if payload else "/"),
    )


@router.post("/internal/previews/verify-code", response_model=VerifyPreviewAuthCodeResponse)
async def internal_verify_preview_auth_code(
    request: Request,
    payload: VerifyPreviewAuthCodeRequest,
    previews: Annotated[PreviewService, Depends(get_preview_service)],
    x_aa_preview_secret: Annotated[str | None, Header(alias="X-AA-Frps-Secret")] = None,
) -> VerifyPreviewAuthCodeResponse:
    _verify_internal_secret(request, x_aa_preview_secret)
    return await previews.verify_auth_code(code=payload.code, subdomain=payload.subdomain)


@router.get("/__aa/auth", include_in_schema=False)
async def gateway_exchange_preview_auth_code(
    request: Request,
    previews: Annotated[PreviewService, Depends(get_preview_service)],
    code: Annotated[str, Query(min_length=8, max_length=256)],
    x_forwarded_host: Annotated[str | None, Header(alias="X-Forwarded-Host")] = None,
    x_aa_preview_secret: Annotated[str | None, Header(alias="X-AA-Frps-Secret")] = None,
) -> Response:
    """Reverse-proxy callback for ``https://<sub.preview_domain>/__aa/auth?code=...`` (spec §5)."""
    _verify_internal_secret(request, x_aa_preview_secret)
    host = x_forwarded_host or request.headers.get("host") or ""
    verified, max_age = await previews.exchange_auth_code_for_host(host=host, code=code)
    resp = RedirectResponse(
        url=verified.next_path,
        status_code=302,
        headers={"Cache-Control": "no-store", "Pragma": "no-cache"},
    )
    is_https = request.app.state.settings.previews.scheme == "https"
    resp.set_cookie(
        key=verified.cookie_name,
        value=verified.cookie_value,
        max_age=max_age,
        path="/",
        httponly=True,
        secure=is_https,
        # Allow private previews to authenticate seamlessly inside embedded Web iframes over HTTPS.
        samesite="none" if is_https else "lax",
    )
    return resp


@router.get("/internal/previews/tls-ask")
async def internal_preview_tls_ask(
    request: Request,
    previews: Annotated[PreviewService, Depends(get_preview_service)],
    domain: Annotated[str, Query(min_length=1, max_length=255)] = "",
    secret: Annotated[str | None, Query(max_length=256)] = None,
    x_aa_preview_secret: Annotated[str | None, Header(alias="X-AA-Frps-Secret")] = None,
) -> Response:
    """Caddy on-demand TLS check: allow cert issuance strictly for active preview subdomains."""
    expected_tls_secret = request.app.state.settings.previews.tls_ask_secret
    if not expected_tls_secret:
        raise ForbiddenError(
            "internal tls-ask secret is not configured",
            code="tls_ask_secret_unconfigured",
        )
    provided = x_aa_preview_secret or secret
    if not provided or not hmac.compare_digest(provided, expected_tls_secret):
        raise ForbiddenError("invalid internal tls-ask secret", code="invalid_plugin_secret")
    client_host = request.client.host if request.client else "unknown"
    allowed = await request.app.state.redis_store.check_rate_limit(
        bucket=f"preview-tls-ask:{client_host}",
        limit=120,
        window_seconds=60,
    )
    if not allowed:
        raise RateLimitError("preview tls-ask rate limit exceeded")
    if domain and await previews.is_active_preview_host(host=domain):
        return Response(status_code=200)
    return Response(status_code=404)


@router.get("/internal/previews/check")
async def internal_check_preview_access(
    request: Request,
    previews: Annotated[PreviewService, Depends(get_preview_service)],
    x_forwarded_host: Annotated[str | None, Header(alias="X-Forwarded-Host")] = None,
    x_aa_preview_secret: Annotated[str | None, Header(alias="X-AA-Frps-Secret")] = None,
) -> Response:
    _verify_internal_secret(request, x_aa_preview_secret)
    host = x_forwarded_host or request.headers.get("host") or ""
    cookie_value = request.cookies.get(PREVIEW_COOKIE_NAME)
    allowed, row, reason = await previews.check_gateway_access(host=host, cookie_value=cookie_value)
    if allowed and row is not None:
        headers = {"X-AA-Preview-Id": row.id, "X-AA-Preview-Visibility": row.visibility}
        if row.visibility == "public":
            headers["X-Robots-Tag"] = "noindex, nofollow"
        return Response(status_code=200, headers=headers)
    status_code = 404 if reason in ("invalid_preview_host", "preview_not_found") else 401
    return JSONResponse(status_code=status_code, content={"code": reason, "detail": reason})


# ---------------------------------------------------------------------------
# frps HTTP Plugin Verification (`Login` & `NewProxy`)
# ---------------------------------------------------------------------------


@router.post("/internal/frps/handler")
async def internal_frps_handler(
    request: Request,
    previews: Annotated[PreviewService, Depends(get_preview_service)],
    x_aa_frps_secret: Annotated[str | None, Header(alias="X-AA-Frps-Secret")] = None,
) -> JSONResponse:
    _verify_internal_secret(request, x_aa_frps_secret)
    body: dict[str, Any] = await request.json()
    op = str(body.get("op") or request.query_params.get("op") or "")
    content = body.get("content") if isinstance(body.get("content"), dict) else {}
    decision = await previews.handle_frps_plugin(op=op, content=content)
    return JSONResponse(status_code=200, content=decision)


@router.post("/internal/frps/handler/{plugin_secret}", include_in_schema=False)
async def internal_frps_handler_path_secret(
    plugin_secret: str,
    request: Request,
    previews: Annotated[PreviewService, Depends(get_preview_service)],
) -> JSONResponse:
    """Variant for frps ``[[httpPlugins]]`` (frps 0.61 does not support custom HTTP plugin headers)."""
    _verify_internal_secret(request, plugin_secret)
    body: dict[str, Any] = await request.json()
    op = str(body.get("op") or request.query_params.get("op") or "")
    content = body.get("content") if isinstance(body.get("content"), dict) else {}
    decision = await previews.handle_frps_plugin(op=op, content=content)
    return JSONResponse(status_code=200, content=decision)


# ---------------------------------------------------------------------------
# Admin Port Previews & Per-User Policies (`/admin/previews*`)
# ---------------------------------------------------------------------------


@router.get("/admin/previews", response_model=AdminPreviewListResponse)
async def list_admin_previews(
    _admin: Annotated[UserView, Depends(require_admin_user)],
    previews: Annotated[PreviewService, Depends(get_preview_service)],
    user_id: Annotated[str | None, Query(max_length=128)] = None,
    q: Annotated[str | None, Query(max_length=128)] = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 200,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> AdminPreviewListResponse:
    return await previews.admin_list_previews(user_id=user_id, query=q, limit=limit, offset=offset)


@router.delete("/admin/previews/{preview_id}", response_model=OkResponse)
async def revoke_admin_preview(
    preview_id: str,
    admin: Annotated[UserView, Depends(require_admin_user)],
    previews: Annotated[PreviewService, Depends(get_preview_service)],
) -> OkResponse:
    await previews.admin_revoke_preview(preview_id=preview_id, admin_user_id=admin.id)
    return OkResponse(ok=True)


@router.get("/admin/previews/policies", response_model=AdminPreviewPolicyListResponse)
async def list_admin_preview_policies(
    _admin: Annotated[UserView, Depends(require_admin_user)],
    previews: Annotated[PreviewService, Depends(get_preview_service)],
    user_id: Annotated[str | None, Query(max_length=128)] = None,
    q: Annotated[str | None, Query(max_length=128)] = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 200,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> AdminPreviewPolicyListResponse:
    return await previews.admin_list_policies(user_id=user_id, query=q, limit=limit, offset=offset)


@router.put("/admin/previews/policies/{user_id}", response_model=AdminPreviewPolicyRecord)
async def set_admin_preview_policy(
    user_id: str,
    payload: UpdateAdminPreviewPolicyRequest,
    admin: Annotated[UserView, Depends(require_admin_user)],
    previews: Annotated[PreviewService, Depends(get_preview_service)],
) -> AdminPreviewPolicyRecord:
    return await previews.admin_set_policy(
        target_user_id=user_id,
        req=payload,
        admin_user_id=admin.id,
    )
