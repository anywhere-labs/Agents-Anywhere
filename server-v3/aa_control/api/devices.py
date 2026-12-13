from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends

from aa_control.api.deps import current_user, get_auth_service, get_device_service
from aa_control.core.models import (
    DeviceEnvelopeResponse,
    DeviceRouterTokenRequest,
    DeviceRouterTokenResponse,
    OkResponse,
    RegisterDeviceRequest,
    RegisterDeviceResponse,
    UpdateDeviceRequest,
    UserView,
)
from aa_control.services.auth_service import AuthService
from aa_control.services.device_service import DeviceService

router = APIRouter(tags=["devices"])


@router.post("/devices/register", response_model=RegisterDeviceResponse)
async def register_device(
    payload: RegisterDeviceRequest,
    user: Annotated[UserView, Depends(current_user)],
    devices: Annotated[DeviceService, Depends(get_device_service)],
) -> RegisterDeviceResponse:
    return await devices.register_device(
        user_id=user.id,
        req=payload,
        actor=f"user:{user.id}",
        entitlements=user.entitlements,
    )


@router.get("/devices/{device_id}", response_model=DeviceEnvelopeResponse)
async def get_device(
    device_id: str,
    user: Annotated[UserView, Depends(current_user)],
    devices: Annotated[DeviceService, Depends(get_device_service)],
) -> DeviceEnvelopeResponse:
    record = await devices.get_device(user_id=user.id, device_id=device_id)
    return DeviceEnvelopeResponse(device=record)


@router.patch("/devices/{device_id}", response_model=DeviceEnvelopeResponse)
async def update_device(
    device_id: str,
    payload: UpdateDeviceRequest,
    user: Annotated[UserView, Depends(current_user)],
    devices: Annotated[DeviceService, Depends(get_device_service)],
) -> DeviceEnvelopeResponse:
    record = await devices.update_device(
        user_id=user.id,
        device_id=device_id,
        req=payload,
        actor=f"user:{user.id}",
    )
    return DeviceEnvelopeResponse(device=record)


@router.delete("/devices/{device_id}", response_model=OkResponse)
async def delete_device(
    device_id: str,
    user: Annotated[UserView, Depends(current_user)],
    devices: Annotated[DeviceService, Depends(get_device_service)],
) -> OkResponse:
    deleted = await devices.delete_device(
        user_id=user.id,
        device_id=device_id,
        actor=f"user:{user.id}",
    )
    return OkResponse(ok=deleted)


@router.post("/devices/router-token", response_model=DeviceRouterTokenResponse)
async def issue_device_router_token(
    payload: DeviceRouterTokenRequest,
    auth: Annotated[AuthService, Depends(get_auth_service)],
) -> DeviceRouterTokenResponse:
    return await auth.issue_device_router_tokens(
        device_id=payload.device_id,
        device_secret=payload.device_secret,
    )
