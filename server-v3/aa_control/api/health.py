from __future__ import annotations

import asyncio

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, RedirectResponse

from aa_control.core.utc import utc_now_iso
from aa_control.infra.db.engine import check_database_health
from aa_control.services.admin_service import APP_VERSION

router = APIRouter(tags=["health"])


@router.get("/", include_in_schema=False)
async def root(request: Request):
    """The control plane can live on the main domain (Desktop's default server), so a browser that opens it
    lands on the Web workbench instead of a bare 404."""
    web_origin = request.app.state.settings.web_origin
    if web_origin:
        return RedirectResponse(f"{web_origin}/", status_code=307)
    return {"ok": True, "service": "aa-control-plane", "version": APP_VERSION}


@router.get("/help", include_in_schema=False)
@router.get("/help/{rest:path}", include_in_schema=False)
async def help_redirect(request: Request, rest: str = ""):
    """Forward direct control-origin `/help` visits (e.g. mobile clients) to the Web Help Center when configured."""
    web_origin = request.app.state.settings.web_origin
    if web_origin:
        suffix = f"/{rest.lstrip('/')}" if rest else ""
        return RedirectResponse(f"{web_origin}/help{suffix}", status_code=307)
    return JSONResponse(status_code=404, content={"detail": "Not Found"})


@router.get("/healthz")
async def healthz(request: Request) -> dict:
    payload: dict = {
        "ok": True,
        "status": "ok",
        "service": "aa-control-plane",
        "version": APP_VERSION,
        "previews_enabled": bool(
            request.app.state.settings.previews.enabled
            and request.app.state.settings.previews.domain
            and request.app.state.settings.previews.frp_server_addr
        ),
        "server_time": utc_now_iso(),
    }
    # Desktop falls back to the connected server when its own update feed is unreachable.
    desktop_update = request.app.state.settings.desktop_update
    if desktop_update.latest_version:
        payload["desktop_latest_version"] = desktop_update.latest_version
    if desktop_update.release_notes:
        payload["desktop_release_notes"] = desktop_update.release_notes
    if desktop_update.download_urls:
        payload["desktop_download_urls"] = desktop_update.download_urls
    return payload


@router.get("/readyz")
async def readyz(request: Request) -> JSONResponse:
    db_ok = await check_database_health(request.app.state.engine, timeout=2.0)
    try:
        redis_ok = bool(await asyncio.wait_for(request.app.state.redis_store.ping(), timeout=2.0))
    except Exception:  # noqa: BLE001
        redis_ok = False
    try:
        routers_ok = bool(await asyncio.wait_for(request.app.state.router_pool.health(), timeout=3.0))
    except Exception:  # noqa: BLE001
        routers_ok = False
    ready = db_ok and redis_ok and routers_ok
    payload = {
        "ok": ready,
        "checks": {
            "postgres": db_ok,
            "redis": redis_ok,
            "meshcall_routers": routers_ok,
        },
        # Informational only: an unconfigured push platform is skipped, not a readiness failure.
        "push": request.app.state.push_status,
        "server_time": utc_now_iso(),
    }
    return JSONResponse(status_code=200 if ready else 503, content=payload)
