from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Request

from aa_control.api.deps import get_share_service, public_origin, require_full_user
from aa_control.core.models import (
    AcceptShareInviteResponse,
    CreateShareInviteRequest,
    CreateShareInviteResponse,
    DeviceSharesListResponse,
    OkResponse,
    RevokeShareResponse,
    ShareInvitePreviewResponse,
    UserView,
)
from aa_control.services.share_service import ShareService

router = APIRouter(tags=["shares"])


@router.get("/devices/{device_id}/shares", response_model=DeviceSharesListResponse)
async def list_device_shares(
    device_id: str,
    user: Annotated[UserView, Depends(require_full_user)],
    shares: Annotated[ShareService, Depends(get_share_service)],
) -> DeviceSharesListResponse:
    return await shares.list_shares(user_id=user.id, device_id=device_id)


@router.post("/devices/{device_id}/shares/invites", response_model=CreateShareInviteResponse, status_code=201)
async def create_device_share_invite(
    device_id: str,
    payload: CreateShareInviteRequest,
    request: Request,
    user: Annotated[UserView, Depends(require_full_user)],
    shares: Annotated[ShareService, Depends(get_share_service)],
) -> CreateShareInviteResponse:
    return await shares.create_invite(
        owner=user,
        device_id=device_id,
        req=payload,
        origin_fallback=public_origin(request),
        actor=f"user:{user.id}",
    )


@router.delete("/devices/{device_id}/shares/invites/{invite_id}", response_model=OkResponse)
async def revoke_device_share_invite(
    device_id: str,
    invite_id: str,
    user: Annotated[UserView, Depends(require_full_user)],
    shares: Annotated[ShareService, Depends(get_share_service)],
) -> OkResponse:
    ok = await shares.revoke_invite(
        user_id=user.id,
        device_id=device_id,
        invite_id=invite_id,
        actor=f"user:{user.id}",
    )
    return OkResponse(ok=ok)


@router.delete("/devices/{device_id}/shares/me", response_model=RevokeShareResponse)
async def leave_shared_device(
    device_id: str,
    user: Annotated[UserView, Depends(require_full_user)],
    shares: Annotated[ShareService, Depends(get_share_service)],
) -> RevokeShareResponse:
    return await shares.leave_shared_device(
        user_id=user.id,
        device_id=device_id,
        actor=f"user:{user.id}",
    )


@router.delete("/devices/{device_id}/shares/{share_id}", response_model=RevokeShareResponse)
async def revoke_device_share(
    device_id: str,
    share_id: str,
    user: Annotated[UserView, Depends(require_full_user)],
    shares: Annotated[ShareService, Depends(get_share_service)],
) -> RevokeShareResponse:
    return await shares.revoke_share_by_owner(
        user_id=user.id,
        device_id=device_id,
        share_id=share_id,
        actor=f"user:{user.id}",
    )


@router.get("/shares/invites/{token}", response_model=ShareInvitePreviewResponse)
async def preview_share_invite(
    token: str,
    user: Annotated[UserView, Depends(require_full_user)],
    shares: Annotated[ShareService, Depends(get_share_service)],
) -> ShareInvitePreviewResponse:
    return await shares.preview_invite(user=user, token=token)


@router.post("/shares/invites/{token}/accept", response_model=AcceptShareInviteResponse)
async def accept_share_invite(
    token: str,
    user: Annotated[UserView, Depends(require_full_user)],
    shares: Annotated[ShareService, Depends(get_share_service)],
) -> AcceptShareInviteResponse:
    return await shares.accept_invite(
        user=user,
        token=token,
        actor=f"user:{user.id}",
    )
