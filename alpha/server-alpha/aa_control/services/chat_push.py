"""Dedicated group ``@mention`` push helper respecting per-account/per-client preferences,
silent mode, ``apns_environment``, and ``push_token_version`` registration metadata.
"""

from __future__ import annotations

import secrets
from collections.abc import Awaitable, Callable
from typing import Any, Protocol

from aa_control.core.utc import utc_now_iso


class PushClients(Protocol):
    async def list_push_clients_for_user(self, user_id: str): ...


class PushJobs(Protocol):
    async def claim_push_event_dedup(self, *, user_id: str, event_id: str) -> bool: ...
    async def get_client_push_preferences(self, *, user_id: str, client_id: str): ...
    async def enqueue_push_job(self, job: dict[str, Any]): ...


async def enqueue_chat_mention_pushes[Prefs](
    *,
    repo: PushClients,
    redis_store: PushJobs,
    get_user_prefs: Callable[[str], Awaitable[Prefs]],
    merge_effective_prefs: Callable[[Prefs, dict[str, Any] | None], dict[str, Any]],
    user_id: str,
    room_id: str,
    room_title: str,
    sender_display_name: str,
    preview_text: str,
    event_id: str,
) -> int:
    """Enqueue group ``@mention`` push jobs for every eligible client of ``user_id``."""
    if not await redis_store.claim_push_event_dedup(user_id=user_id, event_id=f"chat:{event_id}"):
        return 0
    user_prefs = await get_user_prefs(user_id)
    clients = await repo.list_push_clients_for_user(user_id)
    queued = 0
    for client in clients:
        if not client.push_token:
            continue
        client_prefs = await redis_store.get_client_push_preferences(
            user_id=user_id,
            client_id=client.id,
        )
        eff = merge_effective_prefs(user_prefs, client_prefs)
        if not bool(eff.get("notifications_enabled", True)):
            continue
        is_silent = not bool(eff.get("notify_sound", True))
        job: dict[str, Any] = {
            "job_id": f"push_chat_{secrets.token_hex(10)}",
            "user_id": user_id,
            "client_id": client.id,
            "platform": client.platform,
            "push_token": client.push_token,
            "push_token_version": getattr(client, "push_token_version", None) or "",
            "device_id": "",
            "room_id": room_id,
            "deep_link": f"aa://groups/{room_id}",
            "event_type": "activity",
            "encrypted_device": False,
            "title": f"{sender_display_name} · {room_title}",
            "body": preview_text or f"{sender_display_name} 提到了你",
            "event_id": event_id,
            "attempt": 0,
            "created_at": utc_now_iso(),
        }
        if is_silent:
            job["silent"] = True
        apns_env = eff.get("apns_environment")
        if isinstance(apns_env, str) and apns_env:
            job["apns_environment"] = apns_env
        await redis_store.enqueue_push_job(job)
        queued += 1
    return queued
