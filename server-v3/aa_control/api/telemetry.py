"""Unauthenticated anonymous Product Improvement Program telemetry ingestion routes."""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response

from aa_control.api.deps import get_telemetry_service
from aa_control.core.models import TelemetryBatchRequest, TelemetryBatchResponse
from aa_control.services.telemetry_service import TelemetryService

router = APIRouter(tags=["telemetry"])


@router.post("/telemetry/batch", response_model=TelemetryBatchResponse)
async def ingest_telemetry_batch(
    request: Request,
    response: Response,
    payload: TelemetryBatchRequest,
    telemetry: Annotated[TelemetryService, Depends(get_telemetry_service)],
) -> TelemetryBatchResponse:
    """Ingest an anonymous telemetry batch without reading any auth or user identity.

    Client IP is passed strictly as an ephemeral rate-limit key (hashed in Redis,
    60 req/min) and is never persisted in the database.
    """
    response.headers["Cache-Control"] = "no-store"
    client_host = request.client.host if request.client else "unknown"
    return await telemetry.ingest_batch(payload, rate_key=client_host)
