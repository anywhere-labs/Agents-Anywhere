from __future__ import annotations

from fastapi import Depends, Header, HTTPException
from starlette.requests import HTTPConnection

from agent_server.core.auth import verify_user_access_token
from agent_server.core.models import UserView
from agent_server.infra.connector_gateway import ConnectorGateway
from agent_server.infra.connector_rpc import ConnectorRpcManager
from agent_server.infra.fs_downloads import FsDownloadRelayManager
from agent_server.infra.repositories.facade import Store
from agent_server.infra.timeline_broker import TimelineBroker
from agent_server.services.attachments import AttachmentService
from agent_server.infra.terminal_broker import TerminalBroker
from agent_server.services.catalogs import CatalogService
from agent_server.services.connector_files import ConnectorFileService
from agent_server.services.connector_ingest import ConnectorIngestService
from agent_server.services.connector_notifications import ConnectorNotificationService
from agent_server.services.connector_realtime import ConnectorRealtimeService
from agent_server.services.connector_shell import ConnectorShellService
from agent_server.services.device_runtimes import DeviceRuntimeService
from agent_server.services.event_recovery import EventRecoveryService
from agent_server.services.session_run import SessionRunService
from agent_server.services.session_runtime_state_cache import SessionRuntimeStateCache
from agent_server.services.terminal import TerminalService
from agent_server.services.terminal_relay import TerminalRelayService
from agent_server.services.timeline_write_buffer import TimelineWriteBuffer
from agent_server.services.token_revocation import TokenRevokedError, require_live_epoch
from agent_server.services.usage_events import UsageRecorder


def get_store(conn: HTTPConnection) -> Store:
    return conn.app.state.store


def get_attachment_service(conn: HTTPConnection) -> AttachmentService:
    return conn.app.state.store.attachments


def get_catalog_service(conn: HTTPConnection) -> CatalogService:
    return CatalogService(conn.app.state.store)


def get_event_recovery_service(conn: HTTPConnection) -> EventRecoveryService:
    return EventRecoveryService(
        conn.app.state.store,
        conn.app.state.rpc,
        conn.app.state.timeline_write_buffer,
    )


def get_connector_ingest_service(conn: HTTPConnection) -> ConnectorIngestService:
    realtime = get_connector_realtime_service(conn)
    return ConnectorIngestService(
        conn.app.state.store,
        ConnectorNotificationService(
            conn.app.state.store,
            realtime,
            conn.app.state.timeline_write_buffer,
            usage_recorder=get_usage_recorder(conn),
        ),
        conn.app.state.timeline_broker,
        conn.app.state.device_runtime_service,
        conn.app.state.rpc,
        conn.app.state.session_runtime_state_cache,
        conn.app.state.capability_refresh,
    )


def get_usage_recorder(conn: HTTPConnection) -> UsageRecorder:
    return conn.app.state.usage_recorder


def get_connector_realtime_service(conn: HTTPConnection) -> ConnectorRealtimeService:
    return ConnectorRealtimeService(
        conn.app.state.shell_tasks,
        conn.app.state.terminal_broker,
        conn.app.state.terminal_stream_hub,
    )


def get_connector_shell_service(conn: HTTPConnection) -> ConnectorShellService:
    return ConnectorShellService(
        ConnectorGateway(conn.app.state.rpc),
        conn.app.state.shell_tasks,
    )


def get_connector_file_service(conn: HTTPConnection) -> ConnectorFileService:
    return ConnectorFileService(
        ConnectorGateway(conn.app.state.rpc),
        conn.app.state.fs_downloads,
    )


def get_session_run_service(conn: HTTPConnection) -> SessionRunService:
    return SessionRunService(
        conn.app.state.store,
        conn.app.state.rpc,
        conn.app.state.device_runtime_service,
        usage_recorder=get_usage_recorder(conn),
    )


def get_device_runtime_service(conn: HTTPConnection) -> DeviceRuntimeService:
    return conn.app.state.device_runtime_service


def get_terminal_service(conn: HTTPConnection) -> TerminalService:
    return TerminalService(
        conn.app.state.store,
        conn.app.state.rpc,
        conn.app.state.terminal_broker,
    )


def get_terminal_relay_service(conn: HTTPConnection) -> TerminalRelayService:
    return TerminalRelayService(
        conn.app.state.store,
        conn.app.state.rpc,
        conn.app.state.terminal_broker,
    )


def get_rpc(conn: HTTPConnection) -> ConnectorRpcManager:
    return conn.app.state.rpc


def get_terminal_broker(conn: HTTPConnection) -> TerminalBroker:
    return conn.app.state.terminal_broker


def get_fs_downloads(conn: HTTPConnection) -> FsDownloadRelayManager:
    return conn.app.state.fs_downloads


def get_timeline_broker(conn: HTTPConnection) -> TimelineBroker:
    return conn.app.state.timeline_broker


def get_timeline_write_buffer(conn: HTTPConnection) -> TimelineWriteBuffer:
    return conn.app.state.timeline_write_buffer


def get_session_runtime_state_cache(
    conn: HTTPConnection,
) -> SessionRuntimeStateCache:
    return conn.app.state.session_runtime_state_cache


def user_id_from_authorization(authorization: str | None) -> str:
    """Return the user id carried by a bearer token header, without DB lookup."""
    prefix = "Bearer "
    if authorization is None or not authorization.startswith(prefix):
        raise HTTPException(status_code=401, detail="missing user access token")
    verified = verify_user_access_token(authorization[len(prefix) :])
    if verified is None:
        raise HTTPException(status_code=401, detail="invalid user access token")
    return verified[0]


def epoch_from_authorization(authorization: str | None) -> tuple[str, int]:
    """``(user_id, credential_epoch)`` from a bearer token, without DB lookup."""
    prefix = "Bearer "
    if authorization is None or not authorization.startswith(prefix):
        raise HTTPException(status_code=401, detail="missing user access token")
    verified = verify_user_access_token(authorization[len(prefix) :])
    if verified is None:
        raise HTTPException(status_code=401, detail="invalid user access token")
    return verified[0], verified[2]


async def current_user_id(
    conn: HTTPConnection,
    authorization: str | None = Header(None, alias="Authorization"),
) -> str:
    """Resolve the caller, honoring per-user token revocation.

    The revocation lookup is a cached timestamp read, so the hot path stays a
    memory read; the recorder throttles usage presence per user off the hot
    path. Endpoints that need role / disabled use current_user instead.
    """
    user_id, token_epoch = epoch_from_authorization(authorization)
    try:
        await require_live_epoch(conn.app.state.store, user_id, token_epoch)
    except TokenRevokedError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    recorder = getattr(conn.app.state, "usage_recorder", None)
    if recorder is not None:
        await recorder.touch_user(user_id)
    return user_id


async def current_user(
    user_id: str = Depends(current_user_id),
    db: Store = Depends(get_store),
) -> UserView:
    """Load the full user record. Rejects accounts that were disabled or deleted
    after the token was issued.
    """
    try:
        user = await db.get_user(user_id)
    except KeyError:
        raise HTTPException(status_code=401, detail="user no longer exists") from None
    if user.disabled:
        raise HTTPException(status_code=403, detail="account disabled")
    return user


def require_admin(user: UserView = Depends(current_user)) -> UserView:
    if user.role != "admin":
        raise HTTPException(status_code=403, detail="admin role required")
    return user


def get_runtime_workflow_service(conn: HTTPConnection):
    from agent_server.services.runtime_workflows import RuntimeWorkflowService
    return RuntimeWorkflowService(conn.app.state.store, conn.app.state.rpc, conn.app.state.device_runtime_service)
