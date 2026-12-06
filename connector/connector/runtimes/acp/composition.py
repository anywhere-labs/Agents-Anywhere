from __future__ import annotations

import hashlib

from .application.sessions import SessionService
from .application.synchronization import SynchronizationService
from .infrastructure.acp.client import AgentClient
from .infrastructure.persistence import Store
from .infrastructure.projection import Projection


def runtime_root(config, host):
    """Private state directory of one Runtime instance."""
    namespace = hashlib.sha256(
        f"{host.session_namespace}:{config.runtime_id}".encode()
    ).hexdigest()
    return host.runtime_kv.path.parent / "acp" / namespace


def build_services(config, host, profile, launch, *, preparation_driver=None, client_factory=AgentClient):
    root = runtime_root(config, host)
    store = Store(root / "coordination.sqlite")
    app = SessionService(
        store,
        profile,
        launch,
        client_factory,
        Projection,
        root,
        max_workers=config.values.get("maxWorkers", 8),
        max_runs=config.values.get("maxConcurrentRuns", 4),
        # Long turns are legitimate (watched shells, scheduled wakes): the
        # threshold only logs a warning and never stops the turn. 0 disables it.
        max_run_seconds=(
            config.values.get("maxRunMs", 600000) / 1000
            if config.values.get("maxRunMs", 600000)
            else None
        ),
        preparation_driver=preparation_driver,
        runtime_type=config.runtime,
    )

    async def publish(notifications):
        batch = []

        async def flush_batch():
            if batch:
                await host.publish_runtime_notifications(config.runtime, list(batch), runtime_id=config.runtime_id)
                batch.clear()

        for item in notifications:
            params = {**item["params"], "runtimeId": config.runtime_id}
            if item["method"] == "timeline.sync" and params.get("complete") and hasattr(host, "publish_runtime_snapshot"):
                await flush_batch()
                source = store.get("pi_native_source", params["sessionId"]) or {}
                await host.publish_runtime_snapshot(config.runtime, params["sessionId"], {
                    "externalSessionId": params.get("externalSessionId"),
                    **({"cwd": source["cwd"], "title": source.get("title"), "orderingTime": source.get("updatedAt")} if source else {}),
                }, params["items"], runtime_id=config.runtime_id)
            else:
                batch.append({**item, "params": params})
        await flush_batch()

    sync = SynchronizationService(store, publish)
    return app, sync
