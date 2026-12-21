from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Query, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from aa_control.api.deps import (
    current_user,
    current_user_session,
    get_auth_service,
    optional_full_user_session,
    public_origin,
    require_full_user,
    require_full_user_session,
)
from aa_control.core.models import (
    AuthConfigResponse,
    AuthTokenResponse,
    ClientPlatform,
    ClientRouterTokenRequest,
    ClientRouterTokenResponse,
    DeviceAuthClaimRequest,
    DeviceAuthClaimResponse,
    DeviceAuthPollRequest,
    DeviceAuthPreviewResponse,
    DeviceAuthStartRequest,
    DeviceAuthStartResponse,
    LoginRequest,
    LogoutRequest,
    MobileLoginConfirmRequest,
    MobileLoginExchangeRequest,
    MobileLoginQrCreateResponse,
    MobileLoginRequestPayload,
    MobileLoginRequestResponse,
    MobileLoginStatusRequest,
    MobileLoginStatusResponse,
    OkResponse,
    RefreshRequest,
    RegisterRequest,
    UserView,
)
from aa_control.services.auth_service import AuthenticatedUserSession, AuthService

router = APIRouter(tags=["auth"])

_NO_STORE_HEADERS = {"Cache-Control": "no-store", "Pragma": "no-cache"}


class OAuthStartResponse(BaseModel):
    authorize_url: str
    state: str


class OAuthCallbackRequest(BaseModel):
    code: str
    redirect_uri: str
    state: str
    client_id: str | None = None
    client_platform: ClientPlatform = "web"


def _client_host(request: Request) -> str:
    return request.client.host if request.client else "unknown"


@router.get("/auth/config", response_model=AuthConfigResponse)
async def auth_config(auth: Annotated[AuthService, Depends(get_auth_service)]) -> AuthConfigResponse:
    return await auth.auth_config()


@router.post("/auth/register", response_model=AuthTokenResponse)
async def register(
    request: Request,
    payload: RegisterRequest,
    auth: Annotated[AuthService, Depends(get_auth_service)],
) -> AuthTokenResponse:
    return await auth.register(payload, rate_key=_client_host(request))


@router.post("/auth/login", response_model=AuthTokenResponse)
async def login(
    request: Request,
    payload: LoginRequest,
    auth: Annotated[AuthService, Depends(get_auth_service)],
) -> AuthTokenResponse:
    return await auth.login(payload, rate_key=_client_host(request))


@router.post("/auth/refresh", response_model=AuthTokenResponse)
async def refresh(
    request: Request,
    payload: RefreshRequest,
    auth: Annotated[AuthService, Depends(get_auth_service)],
) -> AuthTokenResponse:
    return await auth.refresh(payload.refresh_token, rate_key=_client_host(request))


@router.post("/auth/logout", response_model=OkResponse)
async def logout(
    payload: LogoutRequest,
    auth: Annotated[AuthService, Depends(get_auth_service)],
) -> OkResponse:
    await auth.logout(payload.refresh_token, all_sessions=payload.all_sessions)
    return OkResponse(ok=True)


@router.post("/auth/logout-all", response_model=OkResponse)
async def logout_all(
    user: Annotated[UserView, Depends(current_user)],
    auth: Annotated[AuthService, Depends(get_auth_service)],
) -> OkResponse:
    await auth.logout_all(user.id)
    return OkResponse(ok=True)


@router.get("/auth/me", response_model=UserView)
async def me(
    response: Response,
    session: Annotated[AuthenticatedUserSession, Depends(current_user_session)],
    auth: Annotated[AuthService, Depends(get_auth_service)],
    force: Annotated[bool, Query()] = False,
) -> UserView:
    response.headers.update(_NO_STORE_HEADERS)
    return await auth.get_me(session, force=force)


# ---------------------------------------------------------------------------
# Unified RFC 8628 Device Flow (spec §3, works in local & oidc modes)
# ---------------------------------------------------------------------------


@router.post("/auth/device/start", response_model=DeviceAuthStartResponse)
async def device_auth_start(
    request: Request,
    auth: Annotated[AuthService, Depends(get_auth_service)],
    payload: DeviceAuthStartRequest | None = None,
) -> DeviceAuthStartResponse:
    client_host = request.client.host if request.client else "unknown"
    return await auth.start_device_flow(
        req=payload or DeviceAuthStartRequest(),
        origin_fallback=public_origin(request),
        rate_key=client_host,
    )


@router.get("/auth/device/preview", response_model=DeviceAuthPreviewResponse)
async def device_auth_preview(
    user_code: Annotated[str, Query(min_length=4, max_length=32)],
    user: Annotated[UserView, Depends(require_full_user)],
    auth: Annotated[AuthService, Depends(get_auth_service)],
) -> DeviceAuthPreviewResponse:
    return await auth.preview_device_flow(raw_user_code=user_code, rate_key=user.id)


@router.post("/auth/device/claim", response_model=DeviceAuthClaimResponse)
async def device_auth_claim(
    payload: DeviceAuthClaimRequest,
    session: Annotated[AuthenticatedUserSession, Depends(require_full_user_session)],
    auth: Annotated[AuthService, Depends(get_auth_service)],
) -> DeviceAuthClaimResponse:
    return await auth.claim_device_flow(
        user=session.user,
        raw_user_code=payload.user_code,
        raw_oidc_token=session.raw_oidc_token,
    )


@router.post("/auth/device/poll", response_model=None)
async def device_auth_poll(
    request: Request,
    payload: DeviceAuthPollRequest,
    auth: Annotated[AuthService, Depends(get_auth_service)],
) -> JSONResponse:
    result = await auth.poll_device_flow(device_code=payload.device_code, rate_key=_client_host(request))
    if result.status == "approved" and result.tokens is not None:
        return JSONResponse(
            status_code=200,
            content=result.tokens.model_dump(),
            headers=_NO_STORE_HEADERS,
        )
    if result.status == "pending":
        return JSONResponse(
            status_code=202,
            content={
                "status": "pending",
                "error": "authorization_pending",
                "code": "authorization_pending",
                "interval": result.interval or 1,
            },
            headers=_NO_STORE_HEADERS,
        )
    if result.status == "slow_down":
        return JSONResponse(
            status_code=400,
            content={
                "status": "slow_down",
                "error": "slow_down",
                "code": "slow_down",
                "interval": result.interval or 3,
            },
            headers=_NO_STORE_HEADERS,
        )
    if result.status == "denied":
        return JSONResponse(
            status_code=403,
            content={
                "status": "denied",
                "error": "access_denied",
                "code": "access_denied",
                "detail": "device authorization was denied",
            },
            headers=_NO_STORE_HEADERS,
        )
    return JSONResponse(
        status_code=410,
        content={
            "status": "expired",
            "error": "expired_token",
            "code": "expired_token",
            "detail": "device authorization code expired or already consumed",
        },
        headers=_NO_STORE_HEADERS,
    )


# ---------------------------------------------------------------------------
# Mobile QR Code Login (Web displays QR -> Mobile scans -> Web confirms -> Mobile exchanges)
# ---------------------------------------------------------------------------


@router.post("/auth/mobile-login/qr", response_model=MobileLoginQrCreateResponse)
async def mobile_login_create_qr(
    response: Response,
    session: Annotated[AuthenticatedUserSession, Depends(require_full_user_session)],
    auth: Annotated[AuthService, Depends(get_auth_service)],
) -> MobileLoginQrCreateResponse:
    response.headers.update(_NO_STORE_HEADERS)
    return await auth.create_mobile_login_qr(session=session)


@router.post("/auth/mobile-login/request", response_model=MobileLoginRequestResponse)
async def mobile_login_request(
    request: Request,
    response: Response,
    payload: MobileLoginRequestPayload,
    auth: Annotated[AuthService, Depends(get_auth_service)],
) -> MobileLoginRequestResponse:
    response.headers.update(_NO_STORE_HEADERS)
    return await auth.request_mobile_login(req=payload, rate_key=_client_host(request))


@router.post("/auth/mobile-login/status", response_model=MobileLoginStatusResponse)
async def mobile_login_status(
    request: Request,
    response: Response,
    payload: MobileLoginStatusRequest,
    session: Annotated[AuthenticatedUserSession | None, Depends(optional_full_user_session)],
    auth: Annotated[AuthService, Depends(get_auth_service)],
) -> MobileLoginStatusResponse:
    response.headers.update(_NO_STORE_HEADERS)
    return await auth.get_mobile_login_status(
        req=payload,
        session=session,
        rate_key=_client_host(request),
    )


@router.post("/auth/mobile-login/confirm", response_model=MobileLoginStatusResponse)
async def mobile_login_confirm(
    response: Response,
    payload: MobileLoginConfirmRequest,
    session: Annotated[AuthenticatedUserSession, Depends(require_full_user_session)],
    auth: Annotated[AuthService, Depends(get_auth_service)],
) -> MobileLoginStatusResponse:
    response.headers.update(_NO_STORE_HEADERS)
    return await auth.confirm_mobile_login(session=session, req=payload)


@router.post("/auth/mobile-login/exchange", response_model=AuthTokenResponse)
async def mobile_login_exchange(
    request: Request,
    response: Response,
    payload: MobileLoginExchangeRequest,
    auth: Annotated[AuthService, Depends(get_auth_service)],
) -> AuthTokenResponse:
    response.headers.update(_NO_STORE_HEADERS)
    return await auth.exchange_mobile_login(req=payload, rate_key=_client_host(request))


# ---------------------------------------------------------------------------
# Optional OAuth & MeshCall Router token issuance
# ---------------------------------------------------------------------------


@router.get("/auth/oauth/start", response_model=OAuthStartResponse)
async def oauth_start(
    request: Request,
    redirect_uri: str,
    auth: Annotated[AuthService, Depends(get_auth_service)],
) -> OAuthStartResponse:
    url, state = await auth.start_oauth_login(redirect_uri=redirect_uri, rate_key=_client_host(request))
    return OAuthStartResponse(authorize_url=url, state=state)


@router.post("/auth/oauth/callback", response_model=AuthTokenResponse)
async def oauth_callback(
    request: Request,
    payload: OAuthCallbackRequest,
    auth: Annotated[AuthService, Depends(get_auth_service)],
) -> AuthTokenResponse:
    return await auth.oauth_complete_login(
        code=payload.code,
        redirect_uri=payload.redirect_uri,
        state=payload.state,
        require_state=True,
        rate_key=_client_host(request),
        client_id=payload.client_id,
        client_platform=payload.client_platform,
    )


@router.post("/auth/router-token", response_model=ClientRouterTokenResponse)
async def issue_client_router_token(
    payload: ClientRouterTokenRequest,
    user: Annotated[UserView, Depends(current_user)],
    auth: Annotated[AuthService, Depends(get_auth_service)],
) -> ClientRouterTokenResponse:
    return await auth.issue_client_router_tokens(
        user_id=user.id,
        client_id=payload.client_id,
        platform=payload.platform,
    )
