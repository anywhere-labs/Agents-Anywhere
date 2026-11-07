from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request

from agent_server.deps import current_user_id, get_store
from agent_server.core.models import (
    PairingClaimRequest,
    PairingClaimResponse,
    PairingPollRequest,
    PairingPollResponse,
    PairingStartRequest,
    PairingStartResponse,
)
from agent_server.infra.repositories.facade import Store
from agent_server.core.utc import utc_now
from agent_server.services.rate_limit import (
    PAIRING_LIMIT,
    PAIRING_WINDOW_SECONDS,
    client_identity,
)


router = APIRouter(prefix="/pairing", tags=["pairing"])


@router.post("/start", response_model=PairingStartResponse)
async def pairing_start(
    payload: PairingStartRequest, request: Request, db: Store = Depends(get_store)
) -> PairingStartResponse:
    # Unauthenticated by design (the CLI has no account yet), so the flood
    # guard is the only thing keeping pairing_codes bounded.
    limits = getattr(request.app.state, "rate_limit", None)
    if limits is not None:
        identity = client_identity(request.client.host if request.client else None, request.headers.get("x-forwarded-for"))
        if not await limits.hit("pairing", identity, limit=PAIRING_LIMIT, window_seconds=PAIRING_WINDOW_SECONDS):
            raise HTTPException(status_code=429, detail="too many pairing requests; try again later")
    try:
        pairing = await db.create_pairing(server_url=payload.serverUrl, ttl_seconds=payload.ttlSeconds)
    except ValueError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    return PairingStartResponse(
        pairingId=pairing["pairingId"],
        code=pairing["code"],
        expiresAt=pairing["expiresAt"],
        serverTime=utc_now(),
    )


@router.post("/claim", response_model=PairingClaimResponse)
async def pairing_claim(
    payload: PairingClaimRequest,
    request: Request,
    user_id: str = Depends(current_user_id),
    db: Store = Depends(get_store),
) -> PairingClaimResponse:
    # The 6-digit code is a small space: without a limit a signed-in account
    # could sweep it and hijack a pending pairing.
    limits = getattr(request.app.state, "rate_limit", None)
    if limits is not None:
        identity = client_identity(request.client.host if request.client else None, request.headers.get("x-forwarded-for"))
        if not await limits.hit("claim", f"{user_id}:{identity}", limit=30, window_seconds=300):
            raise HTTPException(status_code=429, detail="too many pairing attempts; try again later")
    try:
        connector = await db.claim_pairing(
            code=payload.code,
            name=payload.name,
            user_id=user_id,
            server_url=payload.serverUrl,
            connector_id=payload.connectorId,
            connector_token=payload.connectorToken,
            owner_user_id=user_id,
        )
    except KeyError:
        raise HTTPException(status_code=404, detail="pairing code not found") from None
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return PairingClaimResponse(status="claimed", connector=connector)


@router.post("/poll", response_model=PairingPollResponse)
async def pairing_poll(payload: PairingPollRequest, db: Store = Depends(get_store)) -> PairingPollResponse:
    try:
        return await db.poll_pairing(pairing_id=payload.pairingId)
    except KeyError:
        raise HTTPException(status_code=404, detail="pairing id not found") from None
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
