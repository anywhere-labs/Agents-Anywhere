from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Query

from aa_control.api.deps import current_user, get_push_service
from aa_control.core.models import (
    DeleteLiveActivityTokenResponse,
    DeleteMobilePushTokenResponse,
    DeleteWebPushSubscriptionResponse,
    PushConfigResponse,
    PushPreferencesResponse,
    PutLiveActivityTokenRequest,
    PutLiveActivityTokenResponse,
    PutMobilePushTokenRequest,
    PutMobilePushTokenResponse,
    PutPushPreferencesRequest,
    PutWebPushSubscriptionRequest,
    PutWebPushSubscriptionResponse,
    UserView,
    WebPushVapidKeyResponse,
)
from aa_control.services.push_service import PushService

router = APIRouter(prefix="/push", tags=["push"])


@router.get("/config", response_model=PushConfigResponse)
async def get_push_config(
    push: Annotated[PushService, Depends(get_push_service)],
) -> PushConfigResponse:
    """Return active push delivery routes (iOS APNs/JPush, Android JPush, Web Push) so clients register the matching token."""
    return PushConfigResponse(
        ios_route=push.ios_route,
        android_route=push.android_route,
        web_push_enabled=bool(push.vapid_public_key),
        vapid_public_key=push.vapid_public_key,
        apns_live_activity_enabled=push.apns_live_activity_enabled,
    )


@router.get("/preferences", response_model=PushPreferencesResponse)
async def get_push_preferences(
    user: Annotated[UserView, Depends(current_user)],
    push: Annotated[PushService, Depends(get_push_service)],
) -> PushPreferencesResponse:
    """Return synced notification preferences for this user (e.g., whether collaborator/shared activity notifies)."""
    enabled = await push.get_preferences(user_id=user.id)
    return PushPreferencesResponse(notify_shared_activity=enabled)


@router.put("/preferences", response_model=PushPreferencesResponse)
async def put_push_preferences(
    body: PutPushPreferencesRequest,
    user: Annotated[UserView, Depends(current_user)],
    push: Annotated[PushService, Depends(get_push_service)],
) -> PushPreferencesResponse:
    """Update synced notification preferences for this user."""
    enabled = await push.set_preferences(
        user_id=user.id,
        notify_shared_activity=bool(body.notify_shared_activity),
    )
    return PushPreferencesResponse(notify_shared_activity=enabled)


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


@router.put("/live-activity", response_model=PutLiveActivityTokenResponse)
async def put_live_activity_token(
    body: PutLiveActivityTokenRequest,
    user: Annotated[UserView, Depends(current_user)],
    push: Annotated[PushService, Depends(get_push_service)],
) -> PutLiveActivityTokenResponse:
    """Register or refresh an ephemeral iOS Live Activity APNs update token (Redis 8h TTL, zero DB migration)."""
    ttl_seconds = await push.register_live_activity_token(user_id=user.id, req=body)
    return PutLiveActivityTokenResponse(ttl_seconds=ttl_seconds)


@router.delete("/live-activity", response_model=DeleteLiveActivityTokenResponse)
async def delete_live_activity_token(
    user: Annotated[UserView, Depends(current_user)],
    push: Annotated[PushService, Depends(get_push_service)],
    activity_id: str = Query(..., min_length=1, max_length=128),
) -> DeleteLiveActivityTokenResponse:
    """Remove an ephemeral iOS Live Activity APNs update token when the activity ends."""
    removed = await push.unregister_live_activity_token(user_id=user.id, activity_id=activity_id)
    return DeleteLiveActivityTokenResponse(removed=removed)
