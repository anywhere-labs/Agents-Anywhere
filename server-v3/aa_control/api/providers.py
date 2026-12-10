from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Query, Response

from aa_control.api.deps import current_own_session_user, get_assistant_service
from aa_control.core.models import (
    ListUserProvidersResponse,
    OkResponse,
    PutUserProviderRequest,
    UserProviderRecordView,
    UserView,
)
from aa_control.services.assistant_service import AssistantService

router = APIRouter(prefix="/providers", tags=["providers"])

_NO_STORE_HEADERS = {"Cache-Control": "no-store", "Pragma": "no-cache"}


def _set_no_store(response: Response) -> None:
    for k, v in _NO_STORE_HEADERS.items():
        response.headers[k] = v


@router.get("", response_model=ListUserProvidersResponse)
async def list_user_providers(
    response: Response,
    user: Annotated[UserView, Depends(current_own_session_user)],
    assistant: Annotated[AssistantService, Depends(get_assistant_service)],
) -> ListUserProvidersResponse:
    _set_no_store(response)
    return await assistant.list_providers(user.id)


@router.put("/{provider_id}", response_model=UserProviderRecordView)
async def put_user_provider(
    provider_id: str,
    payload: PutUserProviderRequest,
    response: Response,
    user: Annotated[UserView, Depends(current_own_session_user)],
    assistant: Annotated[AssistantService, Depends(get_assistant_service)],
) -> UserProviderRecordView:
    _set_no_store(response)
    return await assistant.put_provider(
        user_id=user.id,
        provider_id=provider_id,
        req=payload,
    )


@router.delete("/{provider_id}", response_model=OkResponse)
async def delete_user_provider(
    provider_id: str,
    response: Response,
    user: Annotated[UserView, Depends(current_own_session_user)],
    assistant: Annotated[AssistantService, Depends(get_assistant_service)],
    device: Annotated[str, Query(max_length=64)] = "",
    updated_at: Annotated[int | None, Query(ge=0)] = None,
) -> OkResponse:
    _set_no_store(response)
    await assistant.delete_provider(
        user_id=user.id,
        provider_id=provider_id,
        device=device,
        updated_at=updated_at,
    )
    return OkResponse(ok=True)
