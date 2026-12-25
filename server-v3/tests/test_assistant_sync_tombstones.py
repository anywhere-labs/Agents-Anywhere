"""Regression tests for Orches Assistant persistent deletion tombstones (Round-3 P1-1 & P1-2)."""

from __future__ import annotations

import asyncio
import base64

import pytest
from sqlalchemy import func, select

from aa_control.core.errors import ConflictError
from aa_control.core.models import ListAssistantConversationsResponse
from aa_control.infra.db import schema
from aa_control.infra.db.admin_repository import AdminRepository


async def _register_user(http_client, email: str = "orches-tombstone@example.test") -> tuple[str, dict[str, str]]:
    res = await http_client.post(
        "/auth/register",
        json={"email": email, "password": "password-1234", "display_name": "Orches Sync"},
    )
    assert res.status_code == 200
    data = res.json()
    return str(data["user"]["id"]), {"Authorization": f"Bearer {data['access_token']}"}


def _plain_payload(title: str, hash_val: str, updated_at: int = 1700000000000, device: str = "web-1") -> dict:
    return {
        "encrypted": False,
        "updated_at": updated_at,
        "hash": hash_val,
        "device": device,
        "title": title,
        "messages": [{"role": "user", "content": f"hello {title}"}],
        "settings": {"model": "test-model"},
    }


async def test_delete_creates_tombstone_blocks_late_put_and_wipes_payload(app, http_client, db_engine) -> None:
    uid, hdr = await _register_user(http_client, "tombstone-late-put@example.test")

    # 1. PUT live conversation.
    put_res = await http_client.put(
        "/assistant/conversations/conv_tomb_1",
        json=_plain_payload("Original Chat", "hash_v1", updated_at=1700000001000, device="dev-a"),
        headers=hdr,
    )
    assert put_res.status_code == 200

    # 2. Subscribe to SSE events to verify deleted_at is published on DELETE.
    async with app.state.assistant_service.open_events(uid) as sub:
        del_res = await http_client.delete(
            "/assistant/conversations/conv_tomb_1?device=dev-a",
            headers=hdr,
        )
        assert del_res.status_code == 200
        assert del_res.json() == {"ok": True}

        sse_ev = await sub.next_event(timeout=2.0)
        assert sse_ev is not None
        assert sse_ev.event == "assistant"
        assert sse_ev.payload["id"] == "conv_tomb_1"
        assert sse_ev.payload["deleted"] is True
        assert sse_ev.payload["device"] == "dev-a"
        assert isinstance(sse_ev.payload["deleted_at"], int)
        assert sse_ev.payload["deleted_at"] > 0

    # 3. GET single returns 404; DB row keeps tombstone with wiped payload.
    get_res = await http_client.get("/assistant/conversations/conv_tomb_1", headers=hdr)
    assert get_res.status_code == 404

    async with db_engine.connect() as conn:
        raw_row = (
            await conn.execute(
                select(schema.assistant_conversations).where(
                    schema.assistant_conversations.c.user_id == uid,
                    schema.assistant_conversations.c.conversation_id == "conv_tomb_1",
                )
            )
        ).mappings().one()
        assert int(raw_row["deleted"]) == 1
        assert isinstance(raw_row["deleted_at"], int) and raw_row["deleted_at"] > 0
        assert raw_row["title"] is None
        assert raw_row["messages_json"] is None
        assert raw_row["settings_json"] is None
        assert raw_row["nonce"] is None
        assert raw_row["ciphertext"] is None
        assert raw_row["encrypted_meta"] is None
        assert raw_row["meta_nonce"] is None
        assert int(raw_row["size_bytes"]) == 0
        assert raw_row["content_hash"] == ""
        assert int(raw_row["encrypted"]) == 0

    # 4. GET list returns ONLY live rows in conversations[] AND exposes tombstone in tombstones[].
    listed = (await http_client.get("/assistant/conversations", headers=hdr)).json()
    assert listed["conversations"] == []
    assert len(listed["tombstones"]) == 1
    assert listed["tombstones"][0]["id"] == "conv_tomb_1"
    assert isinstance(listed["tombstones"][0]["deleted_at"], int)

    # 5. Late PUT to tombstoned ID returns HTTP 409 `conversation_deleted` and NEVER resurrects!
    late_put = await http_client.put(
        "/assistant/conversations/conv_tomb_1",
        json=_plain_payload("Late Stale Upload", "hash_stale", updated_at=1700000002000, device="dev-b"),
        headers=hdr,
    )
    assert late_put.status_code == 409
    assert late_put.json()["code"] == "conversation_deleted"

    # Confirm still deleted after rejected PUT.
    assert (await http_client.get("/assistant/conversations/conv_tomb_1", headers=hdr)).status_code == 404
    listed_after = (await http_client.get("/assistant/conversations", headers=hdr)).json()
    assert listed_after["conversations"] == []
    assert [t["id"] for t in listed_after["tombstones"]] == ["conv_tomb_1"]


async def test_delete_not_yet_synced_id_creates_tombstone_preventing_late_put(http_client) -> None:
    _, hdr = await _register_user(http_client, "tombstone-unsynced@example.test")

    # DELETE arrives BEFORE any PUT for this conversation ID ever reached the server.
    del_res = await http_client.delete("/assistant/conversations/conv_never_put?device=dev-a", headers=hdr)
    assert del_res.status_code == 200

    # Idempotent second DELETE also succeeds cleanly.
    del_res_2 = await http_client.delete("/assistant/conversations/conv_never_put?device=dev-a", headers=hdr)
    assert del_res_2.status_code == 200

    # Late PUT for that ID is rejected with 409 `conversation_deleted`.
    late_put = await http_client.put(
        "/assistant/conversations/conv_never_put",
        json=_plain_payload("Delayed Initial Upload", "hash_init", updated_at=1700000001000),
        headers=hdr,
    )
    assert late_put.status_code == 409
    assert late_put.json()["code"] == "conversation_deleted"

    listed = (await http_client.get("/assistant/conversations", headers=hdr)).json()
    assert listed["conversations"] == []
    assert [t["id"] for t in listed["tombstones"]] == ["conv_never_put"]


async def test_concurrent_put_and_delete_never_resurrect_after_tombstone(app, http_client) -> None:
    uid, hdr = await _register_user(http_client, "tombstone-race@example.test")

    # Seed conversation then fire concurrent PUTs alongside DELETE, followed by another late PUT.
    assert (
        await http_client.put(
            "/assistant/conversations/conv_race_1",
            json=_plain_payload("Seed", "hash_seed", updated_at=1700000000100),
            headers=hdr,
        )
    ).status_code == 200

    put_task_1 = http_client.put(
        "/assistant/conversations/conv_race_1",
        json=_plain_payload("Race Put 1", "hash_r1", updated_at=1700000000200),
        headers=hdr,
    )
    del_task = http_client.delete("/assistant/conversations/conv_race_1?device=dev-a", headers=hdr)
    put_task_2 = http_client.put(
        "/assistant/conversations/conv_race_1",
        json=_plain_payload("Race Put 2", "hash_r2", updated_at=1700000000300),
        headers=hdr,
    )
    r1, rd, r2 = await asyncio.gather(put_task_1, del_task, put_task_2)
    assert rd.status_code == 200
    assert r1.status_code in (200, 409)
    assert r2.status_code in (200, 409)
    for r in (r1, r2):
        if r.status_code == 409:
            assert r.json()["code"] == "conversation_deleted"

    # Once DELETE has completed, the conversation MUST be deleted and any subsequent PUT MUST fail with 409.
    assert (await http_client.get("/assistant/conversations/conv_race_1", headers=hdr)).status_code == 404
    after_put = await http_client.put(
        "/assistant/conversations/conv_race_1",
        json=_plain_payload("After Delete", "hash_after", updated_at=1700000000400),
        headers=hdr,
    )
    assert after_put.status_code == 409
    assert after_put.json()["code"] == "conversation_deleted"

    # Direct repo race check: calling upsert on a tombstoned row raises ConflictError(code="conversation_deleted").
    with pytest.raises(ConflictError) as exc_info:
        await app.state.repo.upsert_assistant_conversation_and_trim(
            user_id=uid,
            conversation_id="conv_race_1",
            encrypted=False,
            title="Repo Late",
            updated_at=1700000000500,
            content_hash="hash_repo",
            device="dev-b",
            size_bytes=16,
            messages_json="[]",
            settings_json=None,
            key_version=None,
            dek_epoch=None,
            nonce=None,
            ciphertext=None,
            encrypted_meta=None,
            meta_nonce=None,
            max_conversations=100,
        )
    assert exc_info.value.code == "conversation_deleted"


async def test_tombstones_excluded_from_trim_encrypted_counts_and_analytics(app, http_client, db_engine) -> None:
    uid, hdr = await _register_user(http_client, "tombstone-counts@example.test")

    # 1. Create 3 tombstones + 2 live conversations with max_conversations=2:
    # tombstones must NOT evict live rows, and live trim must NOT delete tombstones.
    for i in range(3):
        await app.state.repo.delete_assistant_conversation(
            user_id=uid,
            conversation_id=f"tomb_{i}",
            device="dev-a",
            deleted_at=1700000001000 + i,
        )

    for i in range(3):
        await app.state.repo.upsert_assistant_conversation_and_trim(
            user_id=uid,
            conversation_id=f"live_{i}",
            encrypted=False,
            title=f"Live {i}",
            updated_at=1700000002000 + i,
            content_hash=f"hl_{i}",
            device="dev-a",
            size_bytes=10,
            messages_json="[]",
            settings_json=None,
            key_version=None,
            dek_epoch=None,
            nonce=None,
            ciphertext=None,
            encrypted_meta=None,
            meta_nonce=None,
            max_conversations=2,
        )

    listed = (await http_client.get("/assistant/conversations", headers=hdr)).json()
    assert [c["id"] for c in listed["conversations"]] == ["live_2", "live_1"]
    assert {t["id"] for t in listed["tombstones"]} == {"tomb_0", "tomb_1", "tomb_2"}

    # 2. Verify delete_assistant_conversation retains all tombstones permanently while
    # list_assistant_conversations_and_tombstones caps ONLY the list response without touching live rows.
    await app.state.repo.delete_assistant_conversation(
        user_id=uid,
        conversation_id="tomb_3",
        device="dev-a",
        deleted_at=1700000009999,
    )
    live_capped, tombstones_capped = await app.state.repo.list_assistant_conversations_and_tombstones(
        uid,
        max_tombstones=2,
    )
    assert [c.conversation_id for c in live_capped] == ["live_2", "live_1"]
    assert [t.conversation_id for t in tombstones_capped] == ["tomb_3", "tomb_2"]
    # Older tombstones remain in DB and still appear when listed with a larger cap.
    listed_all = (await http_client.get("/assistant/conversations", headers=hdr)).json()
    assert [c["id"] for c in listed_all["conversations"]] == ["live_2", "live_1"]
    assert [t["id"] for t in listed_all["tombstones"]] == ["tomb_3", "tomb_2", "tomb_1", "tomb_0"]

    # 3. Verify encrypted conversation count + encryption delete guard + admin analytics exclude tombstones.
    salt_b64 = base64.urlsafe_b64encode(b"s" * 24).decode().rstrip("=")
    nonce_b64 = base64.urlsafe_b64encode(b"n" * 16).decode().rstrip("=")
    wrapped_b64 = base64.urlsafe_b64encode(b"w" * 48).decode().rstrip("=")
    ct_b64 = base64.urlsafe_b64encode(b"c" * 32).decode().rstrip("=")

    env_res = await http_client.put(
        "/assistant/encryption",
        json={
            "kdf": "pbkdf2-sha256",
            "kdf_params": {"iterations": 600000},
            "salt": salt_b64,
            "wrap_alg": "AES-256-GCM",
            "wrap_nonce": nonce_b64,
            "wrapped_dek": wrapped_b64,
            "expected_version": 0,
        },
        headers=hdr,
    )
    assert env_res.status_code == 200

    enc_put = await http_client.put(
        "/assistant/conversations/enc_1",
        json={
            "encrypted": True,
            "updated_at": 1700000010000,
            "hash": "henc_1",
            "device": "dev-a",
            "key_version": 1,
            "dek_epoch": 1,
            "nonce": nonce_b64,
            "ciphertext": ct_b64,
        },
        headers=hdr,
    )
    assert enc_put.status_code == 200
    assert await app.state.repo.count_encrypted_assistant_conversations(uid) == 1

    # Delete the encrypted conversation -> becomes tombstone -> encrypted count drops to 0.
    assert (await http_client.delete("/assistant/conversations/enc_1?device=dev-a", headers=hdr)).status_code == 200
    assert await app.state.repo.count_encrypted_assistant_conversations(uid) == 0

    # Admin live analytics count must count ONLY the 2 live rows (not tombstones).
    admin_repo = AdminRepository(db_engine)
    counts = await admin_repo.get_analytics_live_counts(
        cutoff_24h_iso="2020-01-01T00:00:00Z",
        cutoff_7d_iso="2020-01-01T00:00:00Z",
        cutoff_14d_iso="2020-01-01T00:00:00Z",
        cutoff_30d_iso="2020-01-01T00:00:00Z",
    )
    assert counts.assistant_conversations == 2
    assert counts.assistant_encrypted_conversations == 0

    # Disabling encryption without confirm_wipe succeeds because 0 live encrypted conversations remain.
    del_enc = await http_client.delete("/assistant/encryption?confirm_wipe=false", headers=hdr)
    assert del_enc.status_code == 200


def test_list_assistant_conversations_response_backward_compatible_without_tombstones() -> None:
    parsed = ListAssistantConversationsResponse.model_validate(
        {
            "conversations": [],
            "max_conversations": 200,
            "max_conversation_bytes": 1048576,
        }
    )
    assert parsed.conversations == []
    assert parsed.tombstones == []


async def test_tombstones_never_physically_deleted_past_1000_and_list_remains_bounded(
    app, http_client, db_engine
) -> None:
    """Round-4 P1-1: never physically prune tombstones past 1,000 while keeping GET list bounded."""
    uid, hdr = await _register_user(http_client, "tombstone-permanent-1000@example.test")

    # 1. Create and delete "old" first, plus keep one live conversation to ensure live list stays intact.
    assert (
        await http_client.put(
            "/assistant/conversations/old",
            json=_plain_payload("Old Deleted Chat", "hash_old", updated_at=1700000000000, device="dev-a"),
            headers=hdr,
        )
    ).status_code == 200
    assert (
        await http_client.put(
            "/assistant/conversations/live_keep",
            json=_plain_payload("Live Chat", "hash_live", updated_at=1700000000001, device="dev-a"),
            headers=hdr,
        )
    ).status_code == 200
    await app.state.repo.delete_assistant_conversation(
        user_id=uid,
        conversation_id="old",
        device="dev-a",
        deleted_at=1700000000100,
    )

    # 2. Delete 1,005 newer conversations (exceeding the 1,000 list cap).
    overflow_count = 1005
    for i in range(overflow_count):
        await app.state.repo.delete_assistant_conversation(
            user_id=uid,
            conversation_id=f"other_{i:04d}",
            device="dev-a",
            deleted_at=1700000001000 + i,
        )

    # 3. Verify "old" tombstone is STILL retained in DB and total tombstone count is 1,006 (zero pruning).
    async with db_engine.connect() as conn:
        old_row = (
            await conn.execute(
                select(schema.assistant_conversations).where(
                    schema.assistant_conversations.c.user_id == uid,
                    schema.assistant_conversations.c.conversation_id == "old",
                )
            )
        ).mappings().first()
        assert old_row is not None
        assert int(old_row["deleted"]) == 1
        assert int(old_row["deleted_at"]) == 1700000000100
        assert int(old_row["size_bytes"]) == 0
        assert old_row["title"] is None
        assert old_row["messages_json"] is None
        assert old_row["settings_json"] is None
        assert old_row["ciphertext"] is None

        total_tombstones = int(
            (
                await conn.execute(
                    select(func.count())
                    .select_from(schema.assistant_conversations)
                    .where(
                        schema.assistant_conversations.c.user_id == uid,
                        schema.assistant_conversations.c.deleted == 1,
                    )
                )
            ).scalar_one()
        )
        assert total_tombstones == 1 + overflow_count

    # 4. Late PUT to "old" MUST STILL fail with HTTP 409 `conversation_deleted` and NEVER resurrect!
    late_put = await http_client.put(
        "/assistant/conversations/old",
        json=_plain_payload("Resurrect Attempt", "hash_resurrect", updated_at=1700009999999, device="dev-offline"),
        headers=hdr,
    )
    assert late_put.status_code == 409
    assert late_put.json()["code"] == "conversation_deleted"
    assert (await http_client.get("/assistant/conversations/old", headers=hdr)).status_code == 404

    # 5. GET /assistant/conversations MUST remain bounded to latest 1,000 tombstones (ordered newest-first)
    # while returning all live conversations normally.
    listed = (await http_client.get("/assistant/conversations", headers=hdr)).json()
    assert [c["id"] for c in listed["conversations"]] == ["live_keep"]
    tombstones = listed["tombstones"]
    assert len(tombstones) == 1000
    assert tombstones[0]["id"] == f"other_{overflow_count - 1:04d}"
    assert tombstones[-1]["id"] == f"other_{overflow_count - 1000:04d}"
    assert all(t["id"] != "old" for t in tombstones)
    assert all(
        (tombstones[i]["deleted_at"], tombstones[i]["id"])
        >= (tombstones[i + 1]["deleted_at"], tombstones[i + 1]["id"])
        for i in range(len(tombstones) - 1)
    )
