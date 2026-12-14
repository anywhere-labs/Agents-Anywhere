from __future__ import annotations

import json
import time
from collections.abc import AsyncIterator
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Query, Request, Response
from fastapi.responses import HTMLResponse, RedirectResponse, StreamingResponse

from aa_control.api.deps import (
    current_drive_caller,
    current_user,
    get_drive_service,
    public_origin,
    require_admin_user,
)
from aa_control.core.errors import NotFoundError
from aa_control.core.models import (
    AdminDrivePolicyResponse,
    CompleteDriveUploadRequest,
    CreateDriveFolderRequest,
    CreateDriveShareLinkRequest,
    CreateDriveUploadRequest,
    CreateDriveUploadResponse,
    DriveDownloadUrlResponse,
    DriveEntriesResponse,
    DriveFileView,
    DriveFolderDeleteResponse,
    DriveFolderMoveResponse,
    DriveFolderView,
    DrivePurpose,
    DriveQuotaView,
    DriveResolveResponse,
    DriveShareLinkView,
    DriveTransferTaskView,
    ListDriveFilesResponse,
    ListDriveShareLinksResponse,
    ListDriveTransfersResponse,
    MoveDriveEntryRequest,
    OkResponse,
    ReportDriveTransferProgressRequest,
    UpdateDrivePolicyRequest,
    UserView,
)
from aa_control.services.drive_service import DriveCaller, DriveService

router = APIRouter(tags=["drive"])


@router.get("/drive/quota", response_model=DriveQuotaView)
async def get_drive_quota(
    response: Response,
    caller: Annotated[DriveCaller, Depends(current_drive_caller)],
    drive: Annotated[DriveService, Depends(get_drive_service)],
) -> DriveQuotaView:
    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"
    return await drive.get_quota(user_id=caller.user_id, entitlements=caller.entitlements)


@router.post("/drive/uploads", response_model=CreateDriveUploadResponse, status_code=201)
async def create_drive_upload(
    payload: CreateDriveUploadRequest,
    caller: Annotated[DriveCaller, Depends(current_drive_caller)],
    drive: Annotated[DriveService, Depends(get_drive_service)],
) -> CreateDriveUploadResponse:
    return await drive.create_upload(caller=caller, req=payload)


@router.post("/drive/uploads/{file_id}/progress", response_model=DriveTransferTaskView)
async def report_drive_upload_progress(
    file_id: str,
    payload: ReportDriveTransferProgressRequest,
    caller: Annotated[DriveCaller, Depends(current_drive_caller)],
    drive: Annotated[DriveService, Depends(get_drive_service)],
) -> DriveTransferTaskView:
    return await drive.report_upload_progress(caller=caller, file_id=file_id, req=payload)


@router.get("/drive/transfers", response_model=ListDriveTransfersResponse)
async def list_drive_transfers(
    response: Response,
    caller: Annotated[DriveCaller, Depends(current_drive_caller)],
    drive: Annotated[DriveService, Depends(get_drive_service)],
) -> ListDriveTransfersResponse:
    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"
    return await drive.list_transfers(caller=caller)


@router.get("/drive/transfers/events")
async def stream_drive_transfer_events(
    request: Request,
    user: Annotated[UserView, Depends(current_user)],
    drive: Annotated[DriveService, Depends(get_drive_service)],
) -> StreamingResponse:
    heartbeat = drive.sse_heartbeat_seconds
    poll_timeout = min(1.0, max(0.05, heartbeat))

    async def event_stream() -> AsyncIterator[str]:
        async with drive.open_transfer_events(user.id) as sub:
            yield ": connected\n\n"
            last_activity = time.monotonic()
            while not sub.closed:
                if await request.is_disconnected():
                    break
                ev = await sub.next_event(timeout=poll_timeout)
                if sub.closed:
                    break
                if ev is not None:
                    data = json.dumps(ev.payload, ensure_ascii=False, separators=(",", ":"))
                    yield f"event: {ev.event}\ndata: {data}\n\n"
                    last_activity = time.monotonic()
                elif time.monotonic() - last_activity >= heartbeat:
                    yield ": heartbeat\n\n"
                    last_activity = time.monotonic()

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.delete("/drive/transfers/{file_id}", response_model=OkResponse)
async def dismiss_drive_transfer(
    file_id: str,
    caller: Annotated[DriveCaller, Depends(current_drive_caller)],
    drive: Annotated[DriveService, Depends(get_drive_service)],
) -> OkResponse:
    removed = await drive.dismiss_transfer(caller=caller, file_id=file_id)
    return OkResponse(ok=removed)


@router.delete("/drive/transfers", response_model=OkResponse)
async def clear_finished_drive_transfers(
    caller: Annotated[DriveCaller, Depends(current_drive_caller)],
    drive: Annotated[DriveService, Depends(get_drive_service)],
) -> OkResponse:
    await drive.clear_finished_transfers(caller=caller)
    return OkResponse(ok=True)


@router.post("/drive/files/{file_id}/complete", response_model=DriveFileView)
async def complete_drive_upload(
    file_id: str,
    caller: Annotated[DriveCaller, Depends(current_drive_caller)],
    drive: Annotated[DriveService, Depends(get_drive_service)],
    payload: CompleteDriveUploadRequest | None = None,
) -> DriveFileView:
    return await drive.complete_upload(
        caller=caller,
        file_id=file_id,
        req=payload or CompleteDriveUploadRequest(),
    )


@router.get("/drive/files", response_model=ListDriveFilesResponse)
async def list_drive_files(
    caller: Annotated[DriveCaller, Depends(current_drive_caller)],
    drive: Annotated[DriveService, Depends(get_drive_service)],
    purpose: Annotated[DrivePurpose | None, Query()] = None,
    vfs_prefix: Annotated[str | None, Query()] = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> ListDriveFilesResponse:
    return await drive.list_files(
        caller=caller,
        purpose=purpose,
        vfs_prefix=vfs_prefix,
        limit=limit,
        offset=offset,
    )


@router.get("/drive/files/{file_id}", response_model=DriveFileView)
async def get_drive_file(
    file_id: str,
    caller: Annotated[DriveCaller, Depends(current_drive_caller)],
    drive: Annotated[DriveService, Depends(get_drive_service)],
) -> DriveFileView:
    return await drive.get_file(caller=caller, file_id=file_id)


@router.get("/drive/files/{file_id}/download-url", response_model=DriveDownloadUrlResponse)
async def get_drive_download_url(
    file_id: str,
    caller: Annotated[DriveCaller, Depends(current_drive_caller)],
    drive: Annotated[DriveService, Depends(get_drive_service)],
) -> DriveDownloadUrlResponse:
    return await drive.create_download_url(caller=caller, file_id=file_id)


@router.get("/drive/files/{file_id}/share-links", response_model=ListDriveShareLinksResponse)
async def list_drive_share_links(
    file_id: str,
    request: Request,
    caller: Annotated[DriveCaller, Depends(current_drive_caller)],
    drive: Annotated[DriveService, Depends(get_drive_service)],
) -> ListDriveShareLinksResponse:
    return await drive.list_share_links(
        caller=caller,
        file_id=file_id,
        origin_fallback=public_origin(request),
    )


@router.post("/drive/files/{file_id}/share-links", response_model=DriveShareLinkView, status_code=201)
async def create_drive_share_link(
    file_id: str,
    request: Request,
    caller: Annotated[DriveCaller, Depends(current_drive_caller)],
    drive: Annotated[DriveService, Depends(get_drive_service)],
    payload: CreateDriveShareLinkRequest | None = None,
) -> DriveShareLinkView:
    return await drive.create_share_link(
        caller=caller,
        file_id=file_id,
        req=payload or CreateDriveShareLinkRequest(),
        origin_fallback=public_origin(request),
    )


@router.delete("/drive/files/{file_id}/share-links/{link_id}", response_model=OkResponse)
async def revoke_drive_share_link(
    file_id: str,
    link_id: str,
    caller: Annotated[DriveCaller, Depends(current_drive_caller)],
    drive: Annotated[DriveService, Depends(get_drive_service)],
) -> OkResponse:
    ok = await drive.revoke_share_link(caller=caller, file_id=file_id, link_id=link_id)
    return OkResponse(ok=ok)


_SHORT_LINK_NOT_FOUND_HTML = """<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="robots" content="noindex,nofollow" />
<title>链接已失效 · Agents Anywhere</title>
<style>
  :root { color-scheme: light dark; }
  body { margin:0; min-height:100dvh; display:grid; place-items:center; padding:24px;
    font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
    background:#fafafa; color:#111; }
  @media (prefers-color-scheme:dark) { body { background:#0a0a0a; color:#f5f5f5; } p { color:#a3a3a3; } }
  main { max-width:420px; text-align:center; }
  h1 { margin:0 0 10px; font-size:20px; font-weight:600; letter-spacing:-0.01em; }
  p { margin:0; font-size:14px; line-height:1.6; color:#666; }
</style>
</head>
<body>
  <main>
    <h1>此下载链接已失效</h1>
    <p>链接可能已过期、被文件所有者撤销，或原文件已被删除。<br/>This download link has expired, been revoked, or the file is no longer available.</p>
  </main>
</body>
</html>"""


def _wants_html(request: Request) -> bool:
    accept = (request.headers.get("accept") or "").lower()
    return "text/html" in accept and "application/json" not in accept


@router.api_route("/d/{code}", methods=["GET", "HEAD"], include_in_schema=False)
async def redirect_drive_short_link(
    code: str,
    request: Request,
    drive: Annotated[DriveService, Depends(get_drive_service)],
) -> Response:
    client_ip = request.client.host if request.client else "unknown"
    is_head = request.method.upper() == "HEAD"
    try:
        target_url = await drive.resolve_public_download_link(
            code=code,
            client_ip=client_ip,
            increment_count=not is_head,
        )
    except NotFoundError:
        if _wants_html(request):
            return HTMLResponse(
                content="" if is_head else _SHORT_LINK_NOT_FOUND_HTML,
                status_code=404,
                headers={
                    "Cache-Control": "no-store",
                    "X-Robots-Tag": "noindex, nofollow",
                },
            )
        raise
    return RedirectResponse(
        url=target_url,
        status_code=302,
        headers={
            "Cache-Control": "no-store",
            "Pragma": "no-cache",
            "Referrer-Policy": "no-referrer",
            "X-Robots-Tag": "noindex, nofollow",
        },
    )


@router.patch("/drive/files/{file_id}", response_model=DriveFileView)
async def move_drive_file(
    file_id: str,
    payload: MoveDriveEntryRequest,
    caller: Annotated[DriveCaller, Depends(current_drive_caller)],
    drive: Annotated[DriveService, Depends(get_drive_service)],
) -> DriveFileView:
    return await drive.move_file(caller=caller, file_id=file_id, req=payload)


@router.delete("/drive/files/{file_id}", response_model=OkResponse)
async def delete_drive_file(
    file_id: str,
    caller: Annotated[DriveCaller, Depends(current_drive_caller)],
    drive: Annotated[DriveService, Depends(get_drive_service)],
    reason: Annotated[Literal["cancelled", "failed"] | None, Query()] = None,
    error: Annotated[str | None, Query(max_length=500)] = None,
) -> OkResponse:
    deleted = await drive.delete_file(caller=caller, file_id=file_id, reason=reason, error=error)
    return OkResponse(ok=deleted)


# ---------------------------------------------------------------------------
# Drive filesystem: folder listing, folders, moves and `drive:` references
# ---------------------------------------------------------------------------


@router.get("/drive/entries", response_model=DriveEntriesResponse)
async def list_drive_entries(
    caller: Annotated[DriveCaller, Depends(current_drive_caller)],
    drive: Annotated[DriveService, Depends(get_drive_service)],
    path: Annotated[str, Query(max_length=2048)] = "/",
    limit: Annotated[int, Query(ge=1, le=1000)] = 200,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> DriveEntriesResponse:
    return await drive.list_entries(caller=caller, path=path, limit=limit, offset=offset)


@router.post("/drive/folders", response_model=DriveFolderView, status_code=201)
async def create_drive_folder(
    payload: CreateDriveFolderRequest,
    response: Response,
    caller: Annotated[DriveCaller, Depends(current_drive_caller)],
    drive: Annotated[DriveService, Depends(get_drive_service)],
) -> DriveFolderView:
    folder, created = await drive.create_folder(caller=caller, req=payload)
    if not created:
        response.status_code = 200
    return folder


@router.patch("/drive/folders/{folder_id}", response_model=DriveFolderMoveResponse)
async def move_drive_folder(
    folder_id: str,
    payload: MoveDriveEntryRequest,
    caller: Annotated[DriveCaller, Depends(current_drive_caller)],
    drive: Annotated[DriveService, Depends(get_drive_service)],
) -> DriveFolderMoveResponse:
    return await drive.move_folder(caller=caller, folder_id=folder_id, req=payload)


@router.delete("/drive/folders/{folder_id}", response_model=DriveFolderDeleteResponse)
async def delete_drive_folder(
    folder_id: str,
    caller: Annotated[DriveCaller, Depends(current_drive_caller)],
    drive: Annotated[DriveService, Depends(get_drive_service)],
) -> DriveFolderDeleteResponse:
    return await drive.delete_folder(caller=caller, folder_id=folder_id)


@router.get("/drive/resolve", response_model=DriveResolveResponse)
async def resolve_drive_path(
    caller: Annotated[DriveCaller, Depends(current_drive_caller)],
    drive: Annotated[DriveService, Depends(get_drive_service)],
    path: Annotated[str | None, Query(max_length=2048)] = None,
    ref: Annotated[str | None, Query(max_length=8192)] = None,
) -> DriveResolveResponse:
    return await drive.resolve(caller=caller, path=path, ref=ref)


# ---------------------------------------------------------------------------
# Admin per-account drive policy management (quota / max file / TTL)
# ---------------------------------------------------------------------------


@router.get("/admin/drive/policies/{user_id}", response_model=AdminDrivePolicyResponse)
async def get_admin_drive_policy(
    user_id: str,
    _admin: Annotated[UserView, Depends(require_admin_user)],
    drive: Annotated[DriveService, Depends(get_drive_service)],
) -> AdminDrivePolicyResponse:
    return await drive.get_admin_policy(target_user_id=user_id)


@router.put("/admin/drive/policies/{user_id}", response_model=AdminDrivePolicyResponse)
async def update_admin_drive_policy(
    user_id: str,
    payload: UpdateDrivePolicyRequest,
    admin: Annotated[UserView, Depends(require_admin_user)],
    drive: Annotated[DriveService, Depends(get_drive_service)],
) -> AdminDrivePolicyResponse:
    return await drive.update_admin_policy(
        target_user_id=user_id,
        req=payload,
        admin_user_id=admin.id,
    )


@router.delete("/admin/drive/policies/{user_id}", response_model=AdminDrivePolicyResponse)
async def delete_admin_drive_policy(
    user_id: str,
    admin: Annotated[UserView, Depends(require_admin_user)],
    drive: Annotated[DriveService, Depends(get_drive_service)],
) -> AdminDrivePolicyResponse:
    return await drive.delete_admin_policy(target_user_id=user_id, admin_user_id=admin.id)
