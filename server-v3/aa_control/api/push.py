from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Query

from aa_control.api.deps import current_user, get_push_service
from aa_control.core.models import (
    DeleteMobilePushTokenResponse,
    DeleteWebPushSubscriptionResponse,
    PutMobilePushTokenRequest,
    PutMobilePushTokenResponse,
    PutWebPushSubscriptionRequest,
    PutWebPushSubscriptionResponse,
    UserView,
    WebPushVapidKeyResponse,
)
from aa_control.services.push_service import PushService

router = APIRouter(prefix="/push", tags=["push"])


@router.get("/vapid-public-key", response_model=WebPushVapidKeyResponse)
async def get_vapid_public_key(
    push: Annotated[PushService, Depends(get_push_service)],
) -> WebPushVapidKeyResponse:
    """Return the server's Web Push VAPID public key (unpadded base64url) when configured."""
    public_key = push.vapid_public_key
    return WebPushVapidKeyResponse(enabled=bool(public_key), public_key=public_key)


@router.put("/subscription", response_model=PutWebPushSubscriptionResponse)
async def put_web_push_subscription(
    body: PutWebPushSubscriptionRequest,
    user: Annotated[UserView, Depends(current_user)],
    push: Annotated[PushService, Depends(get_push_service)],
) -> PutWebPushSubscriptionResponse:
    """Register or update a browser / PWA Web Push subscription for this client."""
    client_id = await push.register_web_push_subscription(user_id=user.id, req=body)
    return PutWebPushSubscriptionResponse(client_id=client_id)


@router.delete("/subscription", response_model=DeleteWebPushSubscriptionResponse)
async def delete_web_push_subscription(
    user: Annotated[UserView, Depends(current_user)],
    push: Annotated[PushService, Depends(get_push_service)],
    client_id: str = Query(..., min_length=1, max_length=128),
) -> DeleteWebPushSubscriptionResponse:
    """Remove a browser / PWA Web Push subscription for this client."""
    removed = await push.unregister_web_push_subscription(user_id=user.id, client_id=client_id)
    return DeleteWebPushSubscriptionResponse(removed=removed)


@router.put("/token", response_model=PutMobilePushTokenResponse)
async def put_mobile_push_token(
    body: PutMobilePushTokenRequest,
    user: Annotated[UserView, Depends(current_user)],
    push: Annotated[PushService, Depends(get_push_service)],
) -> PutMobilePushTokenResponse:
    """Register or update a native Android / iOS push token (JPush registration_id or APNs token)."""
    client_id, platform = await push.register_mobile_push_token(user_id=user.id, req=body)
    return PutMobilePushTokenResponse(client_id=client_id, platform=platform)  # type: ignore[arg-type]


@router.delete("/token", response_model=DeleteMobilePushTokenResponse)
async def delete_mobile_push_token(
    user: Annotated[UserView, Depends(current_user)],
    push: Annotated[PushService, Depends(get_push_service)],
    client_id: str = Query(..., min_length=1, max_length=128),
) -> DeleteMobilePushTokenResponse:
    """Remove a native Android / iOS push token for this client (e.g. on sign-out or opt-out)."""
    removed = await push.unregister_mobile_push_token(user_id=user.id, client_id=client_id)
    return DeleteMobilePushTokenResponse(removed=removed)
