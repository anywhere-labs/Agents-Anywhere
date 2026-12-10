from __future__ import annotations

import base64
import time

import httpx
import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncEngine

from aa_control.infra.db import schema


async def _register_user(http_client: httpx.AsyncClient, email: str = "alice@example.com") -> tuple[str, dict[str, str]]:
    res = await http_client.post(
        "/auth/register",
        json={"email": email, "password": "StrongPassword123!", "display_name": "Alice"},
    )
    assert res.status_code == 200, res.text
    data = res.json()
    return data["user"]["id"], {"Authorization": f"Bearer {data['access_token']}"}


def _fake_envelope_payload(expected_version: int | None = 0) -> dict[str, object]:
    salt = base64.urlsafe_b64encode(b"0123456789abcdef").decode("ascii").rstrip("=")
    nonce = base64.urlsafe_b64encode(b"123456789012").decode("ascii").rstrip("=")
    wrapped = base64.urlsafe_b64encode(b"x" * 48).decode("ascii").rstrip("=")
    body: dict[str, object] = {
        "kdf": "pbkdf2-sha256",
        "kdf_params": {"iterations": 600_000, "hash": "SHA-256"},
        "salt": salt,
        "wrap_alg": "AES-256-GCM",
        "wrap_nonce": nonce,
        "wrapped_dek": wrapped,
    }
    if expected_version is not None:
        body["expected_version"] = expected_version
    return body


@pytest.mark.asyncio
async def test_user_providers_plaintext_crud_encrypts_key_at_rest_and_tombstones(
    http_client: httpx.AsyncClient,
    db_engine: AsyncEngine,
) -> None:
    user_id, headers = await _register_user(http_client)
    secret_key = "sk-super-secret-relay-key-999"

    # Empty initially with no-store header
    res = await http_client.get("/providers", headers=headers)
    assert res.status_code == 200
    assert "no-store" in res.headers.get("cache-control", "")
    assert res.json()["providers"] == []
    assert res.json()["max_providers"] == 100

    # Put plaintext-sync provider
    now_ms = int(time.time() * 1000)
    put_res = await http_client.put(
        "/providers/prov_relay_1",
        headers=headers,
        json={
            "encrypted": False,
            "updated_at": now_ms,
            "hash": "a" * 32,
            "device": "tab-mac-1",
            "name": "Tokens Relay",
            "base_url": "https://relay.example.com/v1",
            "api_format": "openai-completions",
            "api_key": secret_key,
            "model": "gpt-5.4",
            "models": ["gpt-5.4", "claude-sonnet-4-5", "gpt-5.4"],
        },
    )
    assert put_res.status_code == 200, put_res.text
    assert "no-store" in put_res.headers.get("cache-control", "")
    body = put_res.json()
    assert body["id"] == "prov_relay_1"
    assert body["encrypted"] is False
    assert body["deleted"] is False
    assert body["name"] == "Tokens Relay"
    assert body["api_format"] == "openai-completions"
    assert body["api_key"] == secret_key
    assert body["has_key"] is True
    assert body["models"] == ["gpt-5.4", "claude-sonnet-4-5"]

    # Verify raw API key NEVER sits in plaintext in the DB column!
    async with db_engine.connect() as conn:
        row = (
            await conn.execute(
                select(schema.user_model_providers).where(
                    schema.user_model_providers.c.user_id == user_id,
                    schema.user_model_providers.c.provider_id == "prov_relay_1",
                )
            )
        ).mappings().one()
        assert row["api_key_enc"] is not None
        assert secret_key not in str(row["api_key_enc"])

    # List returns decrypted key over authenticated HTTPS
    list_res = await http_client.get("/providers", headers=headers)
    assert list_res.status_code == 200
    assert len(list_res.json()["providers"]) == 1
    assert list_res.json()["providers"][0]["api_key"] == secret_key

    # Delete marks tombstone and wipes all secret & metadata columns
    del_res = await http_client.delete(
        "/providers/prov_relay_1",
        params={"device": "tab-mac-1", "updated_at": now_ms + 50},
        headers=headers,
    )
    assert del_res.status_code == 200
    assert del_res.json() == {"ok": True}

    async with db_engine.connect() as conn:
        tomb = (
            await conn.execute(
                select(schema.user_model_providers).where(
                    schema.user_model_providers.c.user_id == user_id,
                    schema.user_model_providers.c.provider_id == "prov_relay_1",
                )
            )
        ).mappings().one()
        assert tomb["deleted"] == 1
        assert tomb["api_key_enc"] is None
        assert tomb["name"] is None
        assert tomb["base_url"] is None
        assert tomb["ciphertext"] is None

    list_after = await http_client.get("/providers", headers=headers)
    assert list_after.status_code == 200
    tomb_view = list_after.json()["providers"][0]
    assert tomb_view["deleted"] is True
    assert tomb_view["hash"] == "deleted"
    assert tomb_view["api_key"] is None
    assert tomb_view["has_key"] is False


@pytest.mark.asyncio
async def test_user_providers_coupled_with_shared_account_encryption_lifecycle(
    http_client: httpx.AsyncClient,
    db_engine: AsyncEngine,
) -> None:
    user_id, headers = await _register_user(http_client, "bob@example.com")
    now_ms = int(time.time() * 1000)

    # Encrypted upload rejected before encryption is enabled
    nonce = base64.urlsafe_b64encode(b"abcdefghijkl").decode("ascii").rstrip("=")
    ct = base64.urlsafe_b64encode(b"z" * 40).decode("ascii").rstrip("=")
    bad_before = await http_client.put(
        "/providers/p_enc_1",
        headers=headers,
        json={
            "encrypted": True,
            "updated_at": now_ms,
            "hash": "b" * 32,
            "device": "tab-1",
            "key_version": 1,
            "dek_epoch": 1,
            "nonce": nonce,
            "ciphertext": ct,
        },
    )
    assert bad_before.status_code == 422
    assert bad_before.json()["code"] == "encryption_not_enabled"

    # Enable shared account encryption
    enc_res = await http_client.put(
        "/assistant/encryption",
        headers=headers,
        json=_fake_envelope_payload(0),
    )
    assert enc_res.status_code == 200, enc_res.text

    # Plaintext provider upload is now rejected with 409 encryption_required
    plain_rejected = await http_client.put(
        "/providers/p_plain",
        headers=headers,
        json={
            "encrypted": False,
            "updated_at": now_ms,
            "hash": "c" * 32,
            "device": "tab-1",
            "name": "Plain",
            "base_url": "https://plain.example.com",
            "api_format": "anthropic-messages",
            "api_key": "sk-1",
        },
    )
    assert plain_rejected.status_code == 409
    assert plain_rejected.json()["code"] == "encryption_required"

    # Encrypted upload with leaked plaintext field is rejected
    mixed_rejected = await http_client.put(
        "/providers/p_enc_1",
        headers=headers,
        json={
            "encrypted": True,
            "updated_at": now_ms,
            "hash": "d" * 32,
            "device": "tab-1",
            "name": "Leaked",
            "key_version": 1,
            "dek_epoch": 1,
            "nonce": nonce,
            "ciphertext": ct,
        },
    )
    assert mixed_rejected.status_code == 422
    assert mixed_rejected.json()["code"] == "plaintext_not_allowed"

    # Valid encrypted upload succeeds and stores zero plaintext
    ok_enc = await http_client.put(
        "/providers/p_enc_1",
        headers=headers,
        json={
            "encrypted": True,
            "updated_at": now_ms,
            "hash": "e" * 32,
            "device": "tab-1",
            "key_version": 1,
            "dek_epoch": 1,
            "nonce": nonce,
            "ciphertext": ct,
        },
    )
    assert ok_enc.status_code == 200, ok_enc.text
    assert ok_enc.json()["encrypted"] is True
    assert ok_enc.json()["nonce"] == nonce
    assert ok_enc.json()["ciphertext"] == ct
    assert ok_enc.json()["name"] is None

    async with db_engine.connect() as conn:
        row = (
            await conn.execute(
                select(schema.user_model_providers).where(
                    schema.user_model_providers.c.user_id == user_id,
                    schema.user_model_providers.c.provider_id == "p_enc_1",
                )
            )
        ).mappings().one()
        assert row["encrypted"] == 1
        assert row["name"] is None
        assert row["base_url"] is None
        assert row["api_key_enc"] is None

    # Disabling encryption without confirm_wipe fails because encrypted provider exists!
    del_enc_blocked = await http_client.delete(
        "/assistant/encryption",
        params={"confirm_wipe": "false"},
        headers=headers,
    )
    assert del_enc_blocked.status_code == 409
    assert del_enc_blocked.json()["code"] == "encrypted_data_exists"

    # Resetting encryption wipes encrypted providers and reports wiped_providers == 1
    reset_res = await http_client.post(
        "/assistant/encryption/reset",
        headers=headers,
        json={"confirm_wipe": True, "new_envelope": None, "wipe_drive_vfs": True},
    )
    assert reset_res.status_code == 200, reset_res.text
    assert reset_res.json()["enabled"] is False
    assert reset_res.json()["wiped_providers"] == 1

    # Provider list is now empty after wipe
    after_reset = await http_client.get("/providers", headers=headers)
    assert after_reset.status_code == 200
    assert after_reset.json()["providers"] == []


@pytest.mark.asyncio
async def test_user_providers_rejects_unauthenticated_and_mcp_tokens(
    http_client: httpx.AsyncClient,
) -> None:
    unauth = await http_client.get("/providers")
    assert unauth.status_code == 401

    mcp_bad = await http_client.get("/providers", headers={"Authorization": "Bearer aamcp_fake_token"})
    assert mcp_bad.status_code == 403
    assert mcp_bad.json()["code"] == "oauth_app_forbidden"
