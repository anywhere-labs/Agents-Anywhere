from __future__ import annotations

import asyncio
import contextlib
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from loguru import logger
from redis.asyncio import Redis
from sqlalchemy.ext.asyncio import AsyncEngine

from aa_control.api import admin as admin_api
from aa_control.api import assistant as assistant_api
from aa_control.api import auth as auth_api
from aa_control.api import devices as devices_api
from aa_control.api import drive as drive_api
from aa_control.api import health as health_api
from aa_control.api import mcp as mcp_api
from aa_control.api import previews as previews_api
from aa_control.api import providers as providers_api
from aa_control.api import push as push_api
from aa_control.api import shares as shares_api
from aa_control.api import telemetry as telemetry_api
from aa_control.core.config import ControlSettings
from aa_control.core.errors import ControlError
from aa_control.core.utc import utc_now_iso
from aa_control.infra.db.admin_repository import AdminRepository
from aa_control.infra.db.engine import create_engine
from aa_control.infra.db.repos.chat_repository import ChatRepository
from aa_control.infra.db.repositories import ControlRepository
from aa_control.infra.object_store import DriveCleanupWorker, ObjectStorePort, S3ObjectStore
from aa_control.infra.oidc import OidcJwksVerifier, OidcVerifierPort
from aa_control.infra.push import (
    PlatformPushProvider,
    PushProvider,
    PushRetryWorker,
    build_push_provider,
)
from aa_control.infra.redis_store import RedisControlStore
from aa_control.infra.router_jwt import RouterJwtSigner
from aa_control.infra.router_pool import MeshCallRouterPool, RouterPoolPort
from aa_control.infra.router_token_cache import RouterTokenCache
from aa_control.infra.tokens_client import HttpTokensAnywhereClient, TokensAnywhereClientPort
from aa_control.rpc.chat_service import ChatRpcService
from aa_control.rpc.control_service import ControlRpcService
from aa_control.services.admin_service import APP_VERSION, AdminService
from aa_control.services.analytics_prewarmer import AnalyticsPrewarmWorker
from aa_control.services.assistant_service import AssistantService
from aa_control.services.auth_service import AuthService
from aa_control.services.chat_lifecycle import ChatLifecycleHook
from aa_control.services.chat_router import GroupRouter
from aa_control.services.chat_service import ChatService
from aa_control.services.device_service import DeviceService
from aa_control.services.drive_service import DriveService
from aa_control.services.fanout_service import FanoutService
from aa_control.services.mcp_service import McpService
from aa_control.services.preview_service import PreviewCleanupWorker, PreviewService
from aa_control.services.push_service import PushService
from aa_control.services.share_service import ShareService
from aa_control.services.telemetry_service import TelemetryService
from aa_control.services.tunnel_service import TunnelService


def create_app(
    *,
    settings: ControlSettings | None = None,
    engine: AsyncEngine | None = None,
    redis_client: Redis | None = None,
    router_pool: RouterPoolPort | None = None,
    push_provider: PushProvider | None = None,
    oidc_verifier: OidcVerifierPort | None = None,
    object_store: ObjectStorePort | None = None,
    tokens_client: TokensAnywhereClientPort | None = None,
    start_push_worker: bool = True,
    start_drive_cleanup_worker: bool | None = None,
    start_preview_cleanup_worker: bool | None = None,
    start_oidc_sync_worker: bool = True,
    start_analytics_prewarm_worker: bool | None = None,
) -> FastAPI:
    cfg = settings or ControlSettings.from_env()
    owns_engine = engine is None
    owns_redis = redis_client is None
    owns_router_pool = router_pool is None
    owns_oidc_verifier = False
    owns_object_store = False
    owns_tokens_client = tokens_client is None

    verifier: OidcVerifierPort | None = oidc_verifier
    if cfg.auth_mode == "oidc" and verifier is None:
        assert cfg.oidc_auth is not None
        verifier = OidcJwksVerifier(
            config=cfg.oidc_auth,
            default_entitlements=cfg.default_entitlements,
        )
        owns_oidc_verifier = True

    store: ObjectStorePort | None = object_store
    if store is None and cfg.drive.s3 is not None:
        store = S3ObjectStore(cfg.drive.s3)
        owns_object_store = True

    tc: TokensAnywhereClientPort = tokens_client or HttpTokensAnywhereClient(cfg.assistant.tokens)

    db_engine = engine or create_engine(
        cfg.database_url,
        pool_size=cfg.db_pool_size,
        max_overflow=cfg.db_max_overflow,
        pool_timeout=cfg.db_pool_timeout_seconds,
        pool_recycle=cfg.db_pool_recycle_seconds,
    )
    if redis_client is not None:
        redis_conn = redis_client
        pubsub_conn: Redis | None = None
    else:
        redis_conn = Redis.from_url(
            cfg.redis_url,
            decode_responses=False,
            max_connections=cfg.redis_max_connections,
            socket_connect_timeout=5.0,
            socket_timeout=5.0,
            socket_keepalive=True,
            health_check_interval=30,
        )
        # Dedicated Pub/Sub connection pool isolated from command traffic so SSE / watch_devices
        # can never exhaust the command pool regardless of active subscriber count.
        pubsub_conn = Redis.from_url(
            cfg.redis_url,
            decode_responses=False,
            max_connections=4,
            socket_connect_timeout=5.0,
            socket_keepalive=True,
            health_check_interval=30,
        )
    redis_store = RedisControlStore(
        redis_conn,
        pubsub_client=pubsub_conn,
        owns_pubsub_client=pubsub_conn is not None,
        presence_ttl_seconds=cfg.presence_ttl_seconds,
        normal_digest_cache_ttl_seconds=cfg.normal_digest_cache_ttl_seconds,
        max_watch_streams_per_user=cfg.max_watch_streams_per_user,
        max_assistant_sse_per_user=cfg.assistant.max_sse_connections_per_user,
    )
    token_cache = RouterTokenCache(redis_conn, secret_key=cfg.secret_key)
    jwt_signer = (
        RouterJwtSigner(
            private_key=cfg.router_jwt.private_key,
            issuer=cfg.router_jwt.issuer,
            kid=cfg.router_jwt.kid,
            audience=cfg.router_jwt.audience,
        )
        if cfg.router_jwt is not None
        else None
    )
    pool: RouterPoolPort = (
        router_pool
        if router_pool is not None
        else MeshCallRouterPool(
            cfg.routers,
            token_cache=token_cache,
            jwt_signer=jwt_signer,
            jwt_revoke_ttl_seconds=max(
                cfg.client_router_token_ttl_seconds,
                cfg.device_router_token_ttl_seconds,
            ),
        )
    )
    owns_push_provider = push_provider is None
    provider: PushProvider = push_provider if push_provider is not None else build_push_provider(cfg.push)

    repo = ControlRepository(db_engine)
    admin_repo = AdminRepository(db_engine)
    chat_repo = ChatRepository(db_engine)
    auth_service = AuthService(
        settings=cfg,
        repo=repo,
        redis_store=redis_store,
        router_pool=pool,
        oidc_verifier=verifier,
    )
    device_service = DeviceService(repo=repo, redis_store=redis_store, router_pool=pool)
    share_service = ShareService(settings=cfg, repo=repo, redis_store=redis_store, router_pool=pool)
    drive_service = DriveService(
        settings=cfg,
        repo=repo,
        redis_store=redis_store,
        object_store=store,
    )
    assistant_service = AssistantService(
        settings=cfg,
        repo=repo,
        redis_store=redis_store,
        tokens_client=tc,
        drive_service=drive_service,
    )
    tunnel_service = TunnelService(settings=cfg, repo=repo, redis_store=redis_store, router_pool=pool)
    fanout_service = FanoutService(settings=cfg, repo=repo, redis_store=redis_store, router_pool=pool)
    vapid_public_key = (
        provider.web_push_public_key if isinstance(provider, PlatformPushProvider) else None
    )
    ios_push_route = (
        provider.ios_route if isinstance(provider, PlatformPushProvider) else "disabled"
    )
    android_push_route = (
        ("jpush" if provider.jpush_enabled else "disabled")
        if isinstance(provider, PlatformPushProvider)
        else "disabled"
    )
    apns_live_activity_enabled = (
        bool(provider.apns_enabled) if isinstance(provider, PlatformPushProvider) else False
    )
    push_service = PushService(
        repo=repo,
        redis_store=redis_store,
        vapid_public_key=vapid_public_key,
        ios_route=ios_push_route,  # type: ignore[arg-type]
        android_route=android_push_route,  # type: ignore[arg-type]
        apns_live_activity_enabled=apns_live_activity_enabled,
        dedup_window_seconds=cfg.push_dedup_window_seconds,
    )
    group_router = GroupRouter(
        chat_repo=chat_repo,
        control_repo=repo,
        redis_store=redis_store,
        router_pool=pool,
        push_service=push_service,
    )
    chat_lifecycle_hook = ChatLifecycleHook(
        chat_repo=chat_repo,
        redis_store=redis_store,
        router_pool=pool,
        group_router=group_router,
    )
    chat_service = ChatService(
        settings=cfg,
        chat_repo=chat_repo,
        control_repo=repo,
        redis_store=redis_store,
        router_pool=pool,
        group_router=group_router,
    )
    push_service.set_chat_lifecycle_hook(chat_lifecycle_hook)
    chat_lifecycle_hook.set_on_room_summary_changed(chat_service.broadcast_room_summary_to_members)
    device_service.set_chat_router(group_router)
    share_service.set_on_device_access_changed(
        lambda uid, did: chat_service.notify_device_access_changed(user_id=uid, device_id=did)
    )
    mcp_service = McpService(
        settings=cfg,
        repo=repo,
        redis_store=redis_store,
        router_pool=pool,
        fanout_service=fanout_service,
        drive_service=drive_service,
        chat_service=chat_service,
    )
    preview_service = PreviewService(
        settings=cfg,
        repo=repo,
        redis_store=redis_store,
    )
    admin_service = AdminService(
        settings=cfg,
        repo=repo,
        admin_repo=admin_repo,
        redis_store=redis_store,
        router_pool=pool,
    )
    telemetry_service = TelemetryService(
        repo=repo,
        redis_store=redis_store,
    )
    control_rpc = ControlRpcService(
        device_service=device_service,
        tunnel_service=tunnel_service,
        fanout_service=fanout_service,
        push_service=push_service,
    )
    chat_rpc = ChatRpcService(chat_service=chat_service)
    push_worker = PushRetryWorker(
        redis_store=redis_store,
        provider=provider,
        token_store=repo,
        max_attempts=cfg.push_max_attempts,
        base_backoff_seconds=cfg.push_base_backoff_seconds,
    )
    push_status = provider.status() if isinstance(provider, PlatformPushProvider) else {"provider": "custom"}
    drive_cleanup_worker = DriveCleanupWorker(
        sweep_fn=drive_service.cleanup_expired,
        interval_seconds=cfg.drive.cleanup_interval_seconds,
        redis_store=redis_store,
    )
    preview_cleanup_worker = PreviewCleanupWorker(
        sweep_fn=preview_service.close_expired_slots,
        interval_seconds=cfg.previews.cleanup_interval_seconds,
        redis_store=redis_store,
    )
    analytics_prewarm_worker = AnalyticsPrewarmWorker(
        admin_service=admin_service,
        redis_store=redis_store,
        config=cfg.analytics,
        drive_enabled=drive_service.enabled,
    )
    run_drive_cleanup = (
        start_drive_cleanup_worker
        if start_drive_cleanup_worker is not None
        else (start_push_worker and store is not None)
    )
    run_preview_cleanup = (
        start_preview_cleanup_worker
        if start_preview_cleanup_worker is not None
        else start_push_worker
    )
    run_oidc_sync = (
        start_oidc_sync_worker
        and cfg.auth_mode == "oidc"
        and cfg.oidc_auth is not None
        and bool(cfg.oidc_auth.status_sync_endpoint)
    )
    run_analytics_prewarm = (
        start_analytics_prewarm_worker
        if start_analytics_prewarm_worker is not None
        else (start_push_worker and cfg.analytics.prewarm_enabled)
    )

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        app.state.started_at_monotonic = time.monotonic()
        app.state.started_at_iso = utc_now_iso()
        push_task: asyncio.Task[None] | None = None
        cleanup_task: asyncio.Task[None] | None = None
        preview_cleanup_task: asyncio.Task[None] | None = None
        oidc_sync_task: asyncio.Task[None] | None = None
        analytics_prewarm_task: asyncio.Task[None] | None = None
        try:
            control_rpc.bind_loop(asyncio.get_running_loop())
            chat_rpc.bind_loop(asyncio.get_running_loop())
            if isinstance(store, S3ObjectStore):
                await store.ensure_bucket()
            if isinstance(pool, MeshCallRouterPool):
                await pool.start(control_service=control_rpc, extra_services=(chat_rpc,))
            if start_push_worker:
                push_task = asyncio.create_task(push_worker.run_forever(), name="aa-control-push-worker")
            if run_drive_cleanup:
                cleanup_task = asyncio.create_task(
                    drive_cleanup_worker.run_forever(),
                    name="aa-control-drive-cleanup-worker",
                )
            if run_preview_cleanup:
                preview_cleanup_task = asyncio.create_task(
                    preview_cleanup_worker.run_forever(),
                    name="aa-control-preview-cleanup-worker",
                )
            if run_oidc_sync:
                oidc_sync_task = asyncio.create_task(
                    auth_service.run_oidc_status_sync_loop(),
                    name="aa-control-oidc-sync-worker",
                )
            if run_analytics_prewarm:
                analytics_prewarm_task = asyncio.create_task(
                    analytics_prewarm_worker.run_forever(),
                    name="aa-control-analytics-prewarm-worker",
                )
            logger.info(
                "aa-control-plane started version={} auth_mode={} routers={} drive={} previews={} push={} analytics_prewarm={}",
                APP_VERSION,
                cfg.auth_mode,
                pool.router_ids,
                drive_service.enabled,
                cfg.previews.enabled,
                push_status,
                run_analytics_prewarm,
            )
            yield
        finally:
            control_rpc.mark_shutting_down()
            chat_rpc.mark_shutting_down()
            for bg_task in (push_task, cleanup_task, preview_cleanup_task, oidc_sync_task, analytics_prewarm_task):
                if bg_task is not None:
                    bg_task.cancel()
                    with contextlib.suppress(asyncio.CancelledError, Exception):
                        await bg_task
            async def _safe_close(label: str, coro: Any) -> None:
                try:
                    await coro
                except Exception as exc:  # noqa: BLE001
                    logger.warning("shutdown teardown {} failed: {}", label, exc)

            await _safe_close("chat_lifecycle_hook", chat_lifecycle_hook.close())
            await _safe_close("auth_service", auth_service.close())
            if owns_router_pool and isinstance(pool, MeshCallRouterPool):
                await _safe_close("router_pool", pool.stop())
            if owns_oidc_verifier and verifier is not None:
                await _safe_close("oidc_verifier", verifier.close())
            if owns_object_store and store is not None:
                await _safe_close("object_store", store.close())
            if owns_tokens_client:
                await _safe_close("tokens_client", tc.close())
            if owns_push_provider and isinstance(provider, PlatformPushProvider):
                await _safe_close("push_provider", provider.close())
            if owns_redis:
                await _safe_close("redis_store", redis_store.close())
            else:
                await _safe_close("redis_pubsub", redis_store.close_pubsub())
            if owns_engine:
                await _safe_close("db_engine", db_engine.dispose())

    app = FastAPI(title="Agents Anywhere v3 Control Plane", version=APP_VERSION, lifespan=lifespan)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(cfg.cors_origins),
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.exception_handler(ControlError)
    async def handle_control_error(_request: Request, exc: ControlError) -> JSONResponse:
        return JSONResponse(
            status_code=exc.http_status,
            content={"code": exc.code, "detail": exc.message},
        )

    app.state.settings = cfg
    app.state.engine = db_engine
    app.state.repo = repo
    app.state.admin_repo = admin_repo
    app.state.chat_repo = chat_repo
    app.state.redis_store = redis_store
    app.state.router_pool = pool
    app.state.oidc_verifier = verifier
    app.state.object_store = store
    app.state.tokens_client = tc
    app.state.auth_service = auth_service
    app.state.device_service = device_service
    app.state.share_service = share_service
    app.state.drive_service = drive_service
    app.state.assistant_service = assistant_service
    app.state.tunnel_service = tunnel_service
    app.state.fanout_service = fanout_service
    app.state.push_service = push_service
    app.state.group_router = group_router
    app.state.chat_lifecycle_hook = chat_lifecycle_hook
    app.state.chat_service = chat_service
    app.state.mcp_service = mcp_service
    app.state.preview_service = preview_service
    app.state.admin_service = admin_service
    app.state.telemetry_service = telemetry_service
    app.state.control_rpc = control_rpc
    app.state.chat_rpc = chat_rpc
    app.state.push_worker = push_worker
    app.state.push_provider = provider
    app.state.push_status = push_status
    app.state.drive_cleanup_worker = drive_cleanup_worker
    app.state.preview_cleanup_worker = preview_cleanup_worker
    app.state.analytics_prewarm_worker = analytics_prewarm_worker
    app.state.started_at_monotonic = time.monotonic()
    app.state.started_at_iso = utc_now_iso()

    app.include_router(health_api.router)
    app.include_router(auth_api.router)
    app.include_router(devices_api.router)
    app.include_router(shares_api.router)
    app.include_router(previews_api.router)
    app.include_router(drive_api.router)
    app.include_router(assistant_api.router)
    app.include_router(providers_api.router)
    app.include_router(mcp_api.router)
    app.include_router(push_api.router)
    app.include_router(telemetry_api.router)
    app.include_router(admin_api.router)
    return app
