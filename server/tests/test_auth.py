"""End-to-end tests for /auth/* and /admin/* covering the open-source bootstrap flow."""

from __future__ import annotations

import asyncio
import base64
import datetime as dt
import hashlib
import time
from urllib.parse import parse_qs, urlparse

import pytest
from agent_server.core.auth import (
    create_signed_token,
    hash_password,
)
from agent_server.core.setup_token import SetupToken
from agent_server.services.oauth import OAuthIdentity, create_pending_token
from conftest import ApiV2TestClient as TestClient
from conftest import make_test_client


def make_client(tmp_path) -> TestClient:
    return make_test_client()


# ---------- helpers ----------------------------------------------------------


def register(client: TestClient, user_id: str, password: str = "secret"):
    """Bootstrap-aware register helper.

    Probes /auth/config to learn whether the instance still needs bootstrap;
    if it does, includes the in-memory setup token (which the server already
    generated to surface in its log) on the request. Once bootstrap is done
    the token field is omitted, matching what the frontend sends.
    """
    body: dict[str, object] = {"email": user_id if "@" in user_id else f"{user_id}@example.test", "displayName": user_id, "password": password}
    cfg = client.get("/auth/config").json()
    if cfg["needsBootstrap"]:
        token = client.app.state.setup_token.peek()
        if token is not None:
            body["setupToken"] = token
    return client.post("/auth/register", json=body)


def login(client: TestClient, user_id: str, password: str = "secret"):
    return client.post("/auth/login", json={"email": user_id if "@" in user_id else f"{user_id}@example.test", "password": password})


def user_id(client: TestClient, name: str) -> str:
    user = asyncio.run(client.app.state.store.user_for_email(f"{name}@example.test"))
    assert user is not None
    return user.userId


def password_verifier(password: str, salt: str) -> str:
    return hash_password(password, salt=salt).split("$", 2)[2]


def bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def pkce_challenge(verifier: str) -> str:
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


def admin_token(client: TestClient) -> str:
    """Bootstrap user1 as admin and return their access token."""
    response = register(client, "user1")
    assert response.status_code == 200, response.text
    assert response.json()["role"] == "admin"
    return response.json()["accessToken"]


# ---------- /auth/config -----------------------------------------------------


def test_auth_config_empty_database_needs_bootstrap(tmp_path):
    client = make_client(tmp_path)
    body = client.get("/auth/config").json()
    assert body["needsBootstrap"] is True
    assert body["registrationOpen"] is False


def test_auth_config_after_bootstrap_reports_registration_closed(tmp_path):
    client = make_client(tmp_path)
    admin_token(client)
    body = client.get("/auth/config").json()
    assert body["needsBootstrap"] is False
    assert body["registrationOpen"] is False


def test_auth_config_reflects_admin_opening_registration(tmp_path):
    client = make_client(tmp_path)
    token = admin_token(client)
    client.patch("/admin/settings", headers=bearer(token), json={"registrationOpen": True})
    body = client.get("/auth/config").json()
    assert body["registrationOpen"] is True


# ---------- /auth/register ---------------------------------------------------


def test_register_first_user_becomes_admin_and_closes_registration(tmp_path):
    client = make_client(tmp_path)
    response = register(client, "user1")
    assert response.status_code == 200
    body = response.json()
    assert body["email"] == "user1@example.test"
    assert body["userId"].startswith("usr_")
    assert body["role"] == "admin"
    assert body["accessToken"]
    # second register attempt must hit the 403 gate
    second = register(client, "user2")
    assert second.status_code == 403
    assert "closed" in second.json()["detail"]


def test_register_succeeds_when_admin_opens_registration(tmp_path):
    client = make_client(tmp_path)
    token = admin_token(client)
    client.patch("/admin/settings", headers=bearer(token), json={"registrationOpen": True})
    response = register(client, "user2")
    assert response.status_code == 200
    assert response.json()["role"] == "member"


def test_register_accepts_password_verifier(tmp_path):
    client = make_client(tmp_path)
    client.get("/auth/config")
    salt = "new-user-salt"
    response = client.post(
        "/auth/register",
        json={
            "email": "user1@example.test", "displayName": "user1",
            "passwordSalt": salt,
            "passwordVerifier": password_verifier("secret", salt),
            "setupToken": client.app.state.setup_token.peek(),
        },
    )
    assert response.status_code == 200, response.text
    assert login(client, "user1").status_code == 200


def test_register_rejects_duplicate_email(tmp_path):
    client = make_client(tmp_path)
    token = admin_token(client)
    client.patch("/admin/settings", headers=bearer(token), json={"registrationOpen": True})
    register(client, "alice")
    duplicate = register(client, "alice")
    assert duplicate.status_code == 409


def test_register_normalizes_email_to_lowercase(tmp_path):
    client = make_client(tmp_path)
    response = register(client, "ADMIN_User")
    assert response.status_code == 200
    assert response.json()["email"] == "admin_user@example.test"
    # login with mixed case still works
    assert login(client, "Admin_USER").status_code == 200


def test_register_rejects_invalid_emails(tmp_path):
    # Bootstrap path returns 422 when the username is invalid *before* any user
    # is created, so the same client (empty DB) can reject every bad value.
    client = make_client(tmp_path)
    for bad in ("ab", "with space@example.test", "a@@example.test", "x" * 65 + "@example.test", "用户@example.test"):
        client.get("/auth/config")
        response = client.post("/auth/register", json={"email": bad, "displayName": "Example", "password": "secret", "setupToken": client.app.state.setup_token.peek()})
        assert response.status_code == 422, f"expected 422 for {bad!r}, got {response.status_code}"


# ---------- /auth/login ------------------------------------------------------


def test_login_returns_role_in_response(tmp_path):
    client = make_client(tmp_path)
    admin_token(client)
    response = login(client, "user1")
    assert response.status_code == 200
    assert response.json()["role"] == "admin"


def test_login_rate_limit_blocks_flood(tmp_path):
    client = make_client(tmp_path)
    admin_token(client)
    # Default in-process window: 30 attempts / 5 min. TestClient shares one
    # client host, so hammering login must eventually answer 429.
    statuses = [login(client, "nobody", "wrong").status_code for _ in range(35)]
    assert 429 in statuses
    assert client.post(
        "/auth/login", json={"email": "user1@example.test", "password": "secret"}
    ).status_code == 429


def test_password_salt_is_deterministic_for_unknown_addresses(tmp_path):
    client = make_client(tmp_path)
    body = {"email": "ghost@example.test"}
    first = client.post("/auth/password-salt", json=body).json()["salt"]
    second = client.post("/auth/password-salt", json=body).json()["salt"]
    assert first == second, "unknown addresses must not mint a fresh random salt"
    assert client.post("/auth/password-salt", json={"email": "GHOST@example.test"}).json()["salt"] == first


def test_login_accepts_password_verifier(tmp_path):
    client = make_client(tmp_path)
    admin_token(client)
    salt = client.post("/auth/password-salt", json={"email": "user1@example.test", "displayName": "user1"}).json()["salt"]
    response = client.post(
        "/auth/login",
        json={"email": "user1@example.test", "displayName": "user1", "passwordVerifier": password_verifier("secret", salt)},
    )
    assert response.status_code == 200, response.text


def test_login_rejects_wrong_password_verifier(tmp_path):
    client = make_client(tmp_path)
    admin_token(client)
    salt = client.post("/auth/password-salt", json={"email": "user1@example.test", "displayName": "user1"}).json()["salt"]
    response = client.post(
        "/auth/login",
        json={"email": "user1@example.test", "displayName": "user1", "passwordVerifier": password_verifier("wrong", salt)},
    )
    assert response.status_code == 401


def test_password_salt_does_not_reveal_unknown_user(tmp_path):
    client = make_client(tmp_path)
    admin_token(client)
    known = client.post("/auth/password-salt", json={"email": "user1@example.test", "displayName": "user1"}).json()["salt"]
    unknown = client.post("/auth/password-salt", json={"email": "missing@example.test", "displayName": "missing"}).json()["salt"]
    assert known
    assert unknown
    assert unknown != known


def test_login_rejects_disabled_account(tmp_path):
    client = make_client(tmp_path)
    admin = admin_token(client)
    # Admin creates a second account, then disables it.
    created = client.post(
        "/admin/users",
        headers=bearer(admin),
        json={"email": "victim@example.test", "displayName": "victim", "password": "secret", "role": "member"},
    )
    assert created.status_code == 201
    client.patch(f"/admin/users/{user_id(client, 'victim')}", headers=bearer(admin), json={"disabled": True})
    response = login(client, "victim")
    assert response.status_code == 401


def test_login_rejects_wrong_password(tmp_path):
    client = make_client(tmp_path)
    admin_token(client)
    response = login(client, "user1", password="wrong")
    assert response.status_code == 401


# ---------- /auth/me ---------------------------------------------------------


def test_auth_me_returns_role_and_disabled(tmp_path):
    client = make_client(tmp_path)
    token = admin_token(client)
    body = client.get("/auth/me", headers=bearer(token)).json()
    assert body == {
        "userId": user_id(client, "user1"),
        "email": "user1@example.test", "displayName": "user1", "emailVerified": True,
        "role": "admin",
        "disabled": False,
        "avatar": None,
        "serverTime": body["serverTime"],
    }


def test_auth_me_requires_token(tmp_path):
    client = make_client(tmp_path)
    assert client.get("/auth/me").status_code == 401


# ---------- /auth/change-password --------------------------------------------


def test_change_password_succeeds_without_old_password(tmp_path):
    client = make_client(tmp_path)
    token = admin_token(client)
    response = client.post(
        "/auth/change-password",
        headers=bearer(token),
        json={"newPassword": "new-secret"},
    )
    assert response.status_code == 204
    assert login(client, "user1", password="secret").status_code == 401
    assert login(client, "user1", password="new-secret").status_code == 200


def test_change_password_accepts_verifiers(tmp_path):
    client = make_client(tmp_path)
    token = admin_token(client)
    new_salt = "changed-salt"
    response = client.post(
        "/auth/change-password",
        headers=bearer(token),
        json={
            "newPasswordSalt": new_salt,
            "newPasswordVerifier": password_verifier("new-secret", new_salt),
        },
    )
    assert response.status_code == 204
    assert login(client, "user1", password="secret").status_code == 401
    assert login(client, "user1", password="new-secret").status_code == 200


def test_change_password_ignores_old_password_when_present(tmp_path):
    client = make_client(tmp_path)
    token = admin_token(client)
    response = client.post(
        "/auth/change-password",
        headers=bearer(token),
        json={"oldPassword": "wrong", "newPassword": "new-secret"},
    )
    assert response.status_code == 204
    assert login(client, "user1", password="new-secret").status_code == 200


def test_change_password_requires_non_empty_new_password(tmp_path):
    client = make_client(tmp_path)
    token = admin_token(client)
    response = client.post(
        "/auth/change-password",
        headers=bearer(token),
        json={"newPassword": ""},
    )
    assert response.status_code == 422


# ---------- /admin/* gating --------------------------------------------------


def test_admin_endpoints_reject_non_admin(tmp_path):
    client = make_client(tmp_path)
    admin = admin_token(client)
    # promote registration so we can make a member account quickly
    client.patch("/admin/settings", headers=bearer(admin), json={"registrationOpen": True})
    member_token = register(client, "bob").json()["accessToken"]
    for path in ("/admin/users", "/admin/settings"):
        response = client.get(path, headers=bearer(member_token))
        assert response.status_code == 403, path


def test_admin_endpoints_reject_missing_token(tmp_path):
    client = make_client(tmp_path)
    assert client.get("/admin/users").status_code == 401


# ---------- /admin/settings --------------------------------------------------


def test_admin_settings_toggle_round_trip(tmp_path):
    client = make_client(tmp_path)
    token = admin_token(client)
    assert client.get("/admin/settings", headers=bearer(token)).json()["registrationOpen"] is False
    client.patch("/admin/settings", headers=bearer(token), json={"registrationOpen": True})
    assert client.get("/admin/settings", headers=bearer(token)).json()["registrationOpen"] is True
    client.patch("/admin/settings", headers=bearer(token), json={"registrationOpen": False})
    assert client.get("/admin/settings", headers=bearer(token)).json()["registrationOpen"] is False


def test_admin_settings_oauth_registration_toggle_round_trip(tmp_path):
    client = make_client(tmp_path)
    token = admin_token(client)
    assert client.get("/admin/settings", headers=bearer(token)).json()["oauthRegistrationOpen"] is False
    client.patch("/admin/settings", headers=bearer(token), json={"oauthRegistrationOpen": True})
    assert client.get("/admin/settings", headers=bearer(token)).json()["oauthRegistrationOpen"] is True
    client.patch("/admin/settings", headers=bearer(token), json={"oauthRegistrationOpen": False})
    assert client.get("/admin/settings", headers=bearer(token)).json()["oauthRegistrationOpen"] is False


# ---------- /admin/users CRUD ------------------------------------------------


def test_admin_create_user(tmp_path):
    client = make_client(tmp_path)
    admin = admin_token(client)
    response = client.post(
        "/admin/users",
        headers=bearer(admin),
        json={"email": "carol@example.test", "displayName": "carol", "password": "secret", "role": "member"},
    )
    assert response.status_code == 201
    body = response.json()
    assert body["email"] == "carol@example.test"
    assert body["role"] == "member"
    assert body["disabled"] is False
    # And carol can login
    assert login(client, "carol").status_code == 200


def test_admin_can_create_another_admin(tmp_path):
    client = make_client(tmp_path)
    admin = admin_token(client)
    response = client.post(
        "/admin/users",
        headers=bearer(admin),
        json={"email": "alice@example.test", "displayName": "alice", "password": "secret", "role": "admin"},
    )
    assert response.status_code == 201
    assert response.json()["role"] == "admin"


def test_admin_list_users_returns_all(tmp_path):
    client = make_client(tmp_path)
    admin = admin_token(client)
    client.post(
        "/admin/users",
        headers=bearer(admin),
        json={"email": "dave@example.test", "displayName": "dave", "password": "secret", "role": "member"},
    )
    body = client.get("/admin/users", headers=bearer(admin)).json()
    emails = {u["email"] for u in body["users"]}
    assert emails == {"user1@example.test", "dave@example.test"}


def test_admin_change_user_role_and_reset_password(tmp_path):
    client = make_client(tmp_path)
    admin = admin_token(client)
    client.post(
        "/admin/users",
        headers=bearer(admin),
        json={"email": "eve@example.test", "displayName": "eve", "password": "secret", "role": "member"},
    )
    # promote to admin
    promoted = client.patch(
        f"/admin/users/{user_id(client, 'eve')}", headers=bearer(admin), json={"role": "admin"}
    )
    assert promoted.status_code == 200
    assert promoted.json()["role"] == "admin"
    # reset password (admin path, no old password required)
    reset = client.patch(
        f"/admin/users/{user_id(client, 'eve')}", headers=bearer(admin), json={"password": "newer-secret"}
    )
    assert reset.status_code == 200
    assert login(client, "eve", password="secret").status_code == 401
    assert login(client, "eve", password="newer-secret").status_code == 200


def test_admin_can_disable_and_reenable_user(tmp_path):
    client = make_client(tmp_path)
    admin = admin_token(client)
    client.post(
        "/admin/users",
        headers=bearer(admin),
        json={"email": "frank@example.test", "displayName": "frank", "password": "secret", "role": "member"},
    )
    client.patch(f"/admin/users/{user_id(client, 'frank')}", headers=bearer(admin), json={"disabled": True})
    assert login(client, "frank").status_code == 401
    client.patch(f"/admin/users/{user_id(client, 'frank')}", headers=bearer(admin), json={"disabled": False})
    assert login(client, "frank").status_code == 200


def test_admin_delete_user(tmp_path):
    client = make_client(tmp_path)
    admin = admin_token(client)
    client.post(
        "/admin/users",
        headers=bearer(admin),
        json={"email": "grace@example.test", "displayName": "grace", "password": "secret", "role": "member"},
    )
    response = client.delete(f"/admin/users/{user_id(client, 'grace')}", headers=bearer(admin))
    assert response.status_code == 204
    assert login(client, "grace").status_code == 401


def test_deleted_user_token_is_revoked_immediately(tmp_path):
    client = make_client(tmp_path)
    admin = admin_token(client)
    client.patch("/admin/settings", headers=bearer(admin), json={"registrationOpen": True})
    reg = register(client, "grace")
    assert reg.status_code == 200, reg.text
    member_token = reg.json()["accessToken"]
    grace = user_id(client, "grace")
    assert client.get("/auth/me", headers=bearer(member_token)).status_code == 200

    assert client.delete(f"/admin/users/{grace}", headers=bearer(admin)).status_code == 204

    # The pre-delete token must die at once, not after its 7-day expiry.
    assert client.get("/auth/me", headers=bearer(member_token)).status_code == 401


def test_disabled_user_token_is_revoked_immediately(tmp_path):
    client = make_client(tmp_path)
    admin = admin_token(client)
    client.patch("/admin/settings", headers=bearer(admin), json={"registrationOpen": True})
    reg = register(client, "hank")
    assert reg.status_code == 200, reg.text
    member_token = reg.json()["accessToken"]
    hank = user_id(client, "hank")
    assert client.get("/connectors", headers=bearer(member_token)).status_code == 200

    response = client.patch(f"/admin/users/{hank}", headers=bearer(admin), json={"disabled": True})
    assert response.status_code == 200

    assert client.get("/connectors", headers=bearer(member_token)).status_code == 401


def test_disabling_user_revokes_their_connectors(tmp_path):
    client = make_client(tmp_path)
    admin = admin_token(client)
    client.patch("/admin/settings", headers=bearer(admin), json={"registrationOpen": True})
    member_token = register(client, "hank").json()["accessToken"]
    hank = user_id(client, "hank")
    connector = client.post(
        "/connectors", headers=bearer(member_token), json={"name": "hanks-mac"}
    ).json()["connector"]
    assert connector["status"] == "offline"

    # Exchange the connector credential for an access token first.
    connector_token = client.post(
        "/connectors", headers=bearer(member_token), json={"name": "hanks-mac-2"}
    ).json()["connectorToken"]
    first = client.post(
        "/connectors", headers=bearer(member_token), json={"name": "hanks-mac-3"}
    ).json()
    access = client.post(
        "/connector/auth",
        headers={"Authorization": f"Connector {first['connector']['id']}:{first['connectorToken']}"},
    )
    assert access.status_code == 200
    connector_access_token = access.json()["accessToken"]

    assert client.patch(f"/admin/users/{hank}", headers=bearer(admin), json={"disabled": True}).status_code == 200

    # The connector's long-lived credential dies with the owner's access.
    assert (
        client.post(
            "/connector/auth",
            headers={"Authorization": f"Connector {first['connector']['id']}:{first['connectorToken']}"},
        ).status_code
        == 401
    )
    # The previously minted access token is dead too.
    assert (
        client.post(
            "/connector/ingest",
            headers={"Authorization": f"Bearer {connector_access_token}"},
            json={"notifications": [{"method": "connector.heartbeat", "params": {}}]},
        ).status_code
        == 401
    )
    # The disabled owner's own token no longer lists any connector.
    import asyncio as _asyncio

    rows = _asyncio.run(
        client.app.state.store.list_connectors(user_id=hank)
    )
    assert rows == [], "disabled user's connectors must all be revoked"


def test_password_change_revokes_older_tokens(tmp_path):
    client = make_client(tmp_path)
    reg = register(client, "iris")
    assert reg.status_code == 200, reg.text
    old_token = reg.json()["accessToken"]
    assert client.get("/auth/me", headers=bearer(old_token)).status_code == 200

    response = client.post(
        "/auth/change-password", headers=bearer(old_token), json={"newPassword": "replaced-secret"}
    )
    assert response.status_code == 204

    # The token that performed the change was issued before the write lands:
    # it must be treated as revoked too.
    assert client.get("/auth/me", headers=bearer(old_token)).status_code == 401
    fresh = login(client, "iris", "replaced-secret")
    assert fresh.status_code == 200
    assert client.get("/auth/me", headers=bearer(fresh.json()["accessToken"])).status_code == 200


def test_change_password_cannot_be_replayed_with_stolen_token(tmp_path):
    client = make_client(tmp_path)
    admin = admin_token(client)
    client.patch("/admin/settings", headers=bearer(admin), json={"registrationOpen": True})
    victim = register(client, "judy").json()["accessToken"]
    stolen = victim

    client.post("/auth/change-password", headers=bearer(victim), json={"newPassword": "rotated-1"})
    # The stolen token predates the rotation: re-running change-password must
    # 401, or an attacker could keep the account locked under their password.
    assert client.post(
        "/auth/change-password", headers=bearer(stolen), json={"newPassword": "attacker-password"}
    ).status_code == 401
    assert login(client, "judy", "rotated-1").status_code == 200


def test_recycled_user_id_does_not_revive_old_tokens(tmp_path):
    client = make_client(tmp_path)
    admin = admin_token(client)
    client.patch("/admin/settings", headers=bearer(admin), json={"registrationOpen": True})
    old_token = register(client, "kyle").json()["accessToken"]
    kyle = user_id(client, "kyle")

    assert client.delete(f"/admin/users/{kyle}", headers=bearer(admin)).status_code == 204
    assert client.get("/auth/me", headers=bearer(old_token)).status_code == 401

    # A new account registering the same recycled id must not accept the old
    # account's stolen tokens: the new epoch is strictly past the old one.
    reborn = register(client, "kyle", "new-secret")
    assert reborn.status_code == 200, reborn.text
    assert client.get("/auth/me", headers=bearer(old_token)).status_code == 401
    assert client.get("/auth/me", headers=bearer(reborn.json()["accessToken"])).status_code == 200


# ---------- last-admin and self-protection guards ----------------------------


def test_cannot_demote_last_admin(tmp_path):
    client = make_client(tmp_path)
    admin = admin_token(client)
    response = client.patch(
        f"/admin/users/{user_id(client, 'user1')}", headers=bearer(admin), json={"role": "member"}
    )
    # self-role-change guard fires first
    assert response.status_code == 409


def test_cannot_demote_last_admin_via_other_admin_account(tmp_path):
    """Promote eve to admin, then have eve try to demote the only other admin (user1)
    after also disabling herself indirectly — but really: ensure when only one admin
    remains, demoting them is blocked."""
    client = make_client(tmp_path)
    admin = admin_token(client)
    # Create a second admin
    client.post(
        "/admin/users",
        headers=bearer(admin),
        json={"email": "alice@example.test", "displayName": "alice", "password": "secret", "role": "admin"},
    )
    # Admin demotes the other admin -> OK (still one admin left: user1)
    demoted = client.patch(
        f"/admin/users/{user_id(client, 'alice')}", headers=bearer(admin), json={"role": "member"}
    )
    assert demoted.status_code == 200
    # Now only user1 is admin. user1 demoting themselves -> blocked.
    response = client.patch(
        f"/admin/users/{user_id(client, 'user1')}", headers=bearer(admin), json={"role": "member"}
    )
    assert response.status_code == 409


def test_cannot_disable_self(tmp_path):
    client = make_client(tmp_path)
    admin = admin_token(client)
    response = client.patch(
        f"/admin/users/{user_id(client, 'user1')}", headers=bearer(admin), json={"disabled": True}
    )
    assert response.status_code == 409


def test_cannot_delete_self(tmp_path):
    client = make_client(tmp_path)
    admin = admin_token(client)
    response = client.delete(f"/admin/users/{user_id(client, 'user1')}", headers=bearer(admin))
    assert response.status_code == 409


def test_cannot_disable_last_admin_when_two_admins_then_one(tmp_path):
    client = make_client(tmp_path)
    admin = admin_token(client)
    client.post(
        "/admin/users",
        headers=bearer(admin),
        json={"email": "alice@example.test", "displayName": "alice", "password": "secret", "role": "admin"},
    )
    # Disable alice -> OK (user1 still active)
    response = client.patch(
        f"/admin/users/{user_id(client, 'alice')}", headers=bearer(admin), json={"disabled": True}
    )
    assert response.status_code == 200
    # Try to disable user1 -> blocked (self-guard kicks in first, but the store guard
    # would also catch it). Verify the response.
    response = client.patch(
        f"/admin/users/{user_id(client, 'user1')}", headers=bearer(admin), json={"disabled": True}
    )
    assert response.status_code == 409


def test_admin_create_user_rejects_invalid_email(tmp_path):
    client = make_client(tmp_path)
    admin = admin_token(client)
    response = client.post(
        "/admin/users",
        headers=bearer(admin),
        json={"email": "ab", "displayName": "ab", "password": "secret", "role": "member"},
    )
    assert response.status_code == 422


def test_admin_create_user_rejects_duplicate(tmp_path):
    client = make_client(tmp_path)
    admin = admin_token(client)
    client.post(
        "/admin/users",
        headers=bearer(admin),
        json={"email": "alice@example.test", "displayName": "alice", "password": "secret", "role": "member"},
    )
    response = client.post(
        "/admin/users",
        headers=bearer(admin),
        json={"email": "alice@example.test", "displayName": "alice", "password": "secret", "role": "member"},
    )
    assert response.status_code == 409


def test_admin_create_and_reset_user_accepts_password_verifier(tmp_path):
    client = make_client(tmp_path)
    admin = admin_token(client)
    create_salt = "create-salt"
    created = client.post(
        "/admin/users",
        headers=bearer(admin),
        json={
            "email": "alice@example.test", "displayName": "alice",
            "role": "member",
            "passwordSalt": create_salt,
            "passwordVerifier": password_verifier("secret", create_salt),
        },
    )
    assert created.status_code == 201, created.text
    assert login(client, "alice").status_code == 200

    reset_salt = "reset-salt"
    reset = client.patch(
        f"/admin/users/{user_id(client, 'alice')}",
        headers=bearer(admin),
        json={
            "passwordSalt": reset_salt,
            "passwordVerifier": password_verifier("new-secret", reset_salt),
        },
    )
    assert reset.status_code == 200, reset.text
    assert login(client, "alice").status_code == 401
    assert login(client, "alice", password="new-secret").status_code == 200


# ---------- setup token (first-run bootstrap gate) ---------------------------


class _FakeClock:
    """Manually-advanced UTC clock for SetupToken expiry tests."""

    def __init__(self, start: dt.datetime | None = None) -> None:
        self.now = start or dt.datetime(2026, 1, 1, tzinfo=dt.UTC)

    def __call__(self) -> dt.datetime:
        return self.now

    def advance(self, seconds: int) -> None:
        self.now = self.now + dt.timedelta(seconds=seconds)


def _install_setup_token(client: TestClient, **kwargs) -> SetupToken:
    """Swap in a SetupToken with custom params (clock, TTL) before any
    request kicks off lifespan / first /auth/config call."""
    token = SetupToken(**kwargs)
    client.app.state.setup_token = token
    return token


def test_auth_config_exposes_setup_token_expiry_but_not_value(tmp_path):
    client = make_client(tmp_path)
    body = client.get("/auth/config").json()
    assert body["needsBootstrap"] is True
    assert body.get("setupTokenExpiresAt"), body
    # The token value is intentionally absent — it must come from the server log.
    assert "setupToken" not in body
    assert "setup_token" not in body


def test_auth_config_clears_setup_token_expiry_after_bootstrap(tmp_path):
    client = make_client(tmp_path)
    admin_token(client)
    body = client.get("/auth/config").json()
    assert body["needsBootstrap"] is False
    assert body["setupTokenExpiresAt"] is None


def test_bootstrap_rejects_missing_setup_token(tmp_path):
    client = make_client(tmp_path)
    # Surface the token in app.state by hitting /auth/config first.
    client.get("/auth/config")
    response = client.post(
        "/auth/register", json={"email": "user1@example.test", "displayName": "user1", "password": "secret"}
    )
    assert response.status_code == 401
    assert "setup token" in response.json()["detail"].lower()


def test_bootstrap_rejects_wrong_setup_token(tmp_path):
    client = make_client(tmp_path)
    client.get("/auth/config")
    response = client.post(
        "/auth/register",
        json={"email": "user1@example.test", "displayName": "user1", "password": "secret", "setupToken": "not-the-token"},
    )
    assert response.status_code == 401


def test_bootstrap_accepts_correct_setup_token(tmp_path):
    client = make_client(tmp_path)
    client.get("/auth/config")
    token = client.app.state.setup_token.peek()
    assert token is not None
    response = client.post(
        "/auth/register",
        json={"email": "user1@example.test", "displayName": "user1", "password": "secret", "setupToken": token},
    )
    assert response.status_code == 200
    assert response.json()["role"] == "admin"


def test_setup_token_is_consumed_after_successful_bootstrap(tmp_path):
    client = make_client(tmp_path)
    admin_token(client)
    assert client.app.state.setup_token.peek() is None


def test_setup_token_auto_regenerates_after_expiry(tmp_path):
    """The token TTL has elapsed → the next /auth/config call must produce a
    fresh token (visible to the operator in the log). The old value is no
    longer accepted."""
    clock = _FakeClock()
    client = make_client(tmp_path)
    _install_setup_token(client, ttl_seconds=60, clock=clock)

    first_cfg = client.get("/auth/config").json()
    first_expiry = first_cfg["setupTokenExpiresAt"]
    first_token = client.app.state.setup_token.peek()
    assert first_token is not None

    clock.advance(120)  # well past 60s TTL

    second_cfg = client.get("/auth/config").json()
    second_expiry = second_cfg["setupTokenExpiresAt"]
    second_token = client.app.state.setup_token.peek()

    assert second_expiry != first_expiry
    assert second_token is not None
    assert second_token != first_token

    # Expired token no longer works.
    expired = client.post(
        "/auth/register",
        json={"email": "user1@example.test", "displayName": "user1", "password": "secret", "setupToken": first_token},
    )
    assert expired.status_code == 401

    # Fresh token works.
    accepted = client.post(
        "/auth/register",
        json={"email": "user1@example.test", "displayName": "user1", "password": "secret", "setupToken": second_token},
    )
    assert accepted.status_code == 200
    assert accepted.json()["role"] == "admin"


# ---------- built-in OAuth authorization service ----------------------------


def test_oauth_metadata_advertises_authorization_code_pkce(tmp_path):
    client = make_client(tmp_path)
    body = client.get("/.well-known/oauth-authorization-server").json()
    assert body["authorization_endpoint"].endswith("/api/v2/oauth/authorize")
    assert body["token_endpoint"].endswith("/api/v2/oauth/token")
    assert body["grant_types_supported"] == ["authorization_code"]
    assert body["code_challenge_methods_supported"] == ["S256"]


def test_oauth_finalize_requires_oauth_registration_for_new_user(tmp_path):
    client = make_client(tmp_path)
    admin = admin_token(client)
    pending = create_pending_token(
        OAuthIdentity(
            provider="gitlab",
            provider_label="GitLab",
            subject="sub-1",
            suggested_user_id="oauthuser",
            email="oauth@example.test",
            display_name="OAuth User",
        )
    )
    # Nonces are recorded by the /oauth/callback flow; tests that mint a
    # token out-of-band must register the nonce the same way, or finalize
    # correctly rejects it as already-used/untracked.
    import asyncio as _asyncio
    from agent_server.services.oauth import pending_token_jti
    from datetime import datetime, timedelta, UTC as _UTC

    _asyncio.run(client.app.state.store.record_oauth_pending_nonce(
        jti=pending_token_jti(pending),
        expires_at=(datetime.now(_UTC) + timedelta(seconds=600)).isoformat().replace("+00:00", "Z"),
    ))
    closed = client.post(
        "/auth/oauth/finalize",
        json={"pendingToken": pending, "email": "oauthuser@example.test", "displayName": "oauthuser"},
    )
    assert closed.status_code == 403
    # A finalize that only reached a validation gate must NOT burn the nonce.
    replay = client.post(
        "/auth/oauth/finalize",
        json={"pendingToken": pending, "email": "oauthuser@example.test", "displayName": "oauthuser"},
    )
    assert replay.status_code == 403

    client.patch("/admin/settings", headers=bearer(admin), json={"oauthRegistrationOpen": True})
    opened = client.post(
        "/auth/oauth/finalize",
        json={"pendingToken": pending, "email": "oauthuser@example.test", "displayName": "oauthuser"},
    )
    assert opened.status_code == 200, opened.text
    assert opened.json()["auth"]["email"] == "oauthuser@example.test"
    # The successful finalize consumed the nonce: replay is now dead.
    again = client.post(
        "/auth/oauth/finalize",
        json={"pendingToken": pending, "email": "oauthuser@example.test", "displayName": "oauthuser"},
    )
    assert again.status_code == 401


def test_oauth_start_uses_return_to_origin_for_redirect_uri(tmp_path):
    client = make_client(tmp_path)
    admin = admin_token(client)
    client.patch(
        "/admin/settings",
        headers=bearer(admin),
        json={
            "oauth": {
                "enabled": True,
                "provider": "gitlab",
                "label": "GitLab",
                "authorizeUrl": "https://gitlab.example.com/oauth/authorize",
                "tokenUrl": "https://gitlab.example.com/oauth/token",
                "userInfoUrl": "https://gitlab.example.com/oauth/userinfo",
                "clientId": "client-id",
                "clientSecret": "client-secret",
                "scopes": "openid profile email",
                "usernameClaim": "nickname",
                "subjectClaim": "sub",
                "emailClaim": "email",
                "nameClaim": "name",
            }
        },
    )

    # Self-hosted policy: returnTo is origin-relative only. The redirect_uri
    # always points at this deployment, never at a caller-chosen host.
    response = client.get(
        "/auth/oauth/start",
        params={"returnTo": "/zh-CN/login"},
    )

    assert response.status_code == 200, response.text
    authorize_url = response.json()["authorizeUrl"]
    query = parse_qs(urlparse(authorize_url).query)
    assert query["redirect_uri"] == ["http://testserver/api/v2/auth/oauth/callback"]


def test_oauth_start_rejects_cross_origin_return_to(tmp_path):
    client = make_client(tmp_path)
    admin = admin_token(client)
    client.patch(
        "/admin/settings",
        headers=bearer(admin),
        json={
            "oauth": {
                "enabled": True,
                "provider": "gitlab",
                "label": "GitLab",
                "authorizeUrl": "https://gitlab.example.com/oauth/authorize",
                "tokenUrl": "https://gitlab.example.com/oauth/token",
                "userInfoUrl": "https://gitlab.example.com/oauth/userinfo",
                "clientId": "client-id",
                "clientSecret": "client-secret",
            }
        },
    )

    import json as _json
    import base64 as _b64

    def state_return_to(authorize_url: str) -> str:
        query = parse_qs(urlparse(authorize_url).query)
        body = query["state"][0].split(".", 1)[0]
        body += "=" * (-len(body) % 4)
        return _json.loads(_b64.urlsafe_b64decode(body))["returnTo"]

    for hostile in (
        "https://evil.example/login",
        "http://evil.example",
        "//evil.example",
        "/\\evil.example",
        "evil.example/x",
    ):
        response = client.get("/auth/oauth/start", params={"returnTo": hostile})
        assert response.status_code == 200, response.text
        # A cross-origin destination is dropped entirely: no returnTo is
        # signed into the state, and the callback lands on this origin.
        assert "state" not in parse_qs(urlparse(response.json()["authorizeUrl"]).query)

    # Relative destinations survive and are signed as-is.
    ok = client.get("/auth/oauth/start", params={"returnTo": "/sessions?x=1"})
    assert state_return_to(ok.json()["authorizeUrl"]) == "/sessions?x=1"


def test_admin_oauth_client_configuration_is_closed(tmp_path):
    client = make_client(tmp_path)
    token = admin_token(client)
    assert client.get("/admin/oauth/clients", headers=bearer(token)).status_code == 404
    assert client.post(
        "/admin/oauth/clients",
        headers=bearer(token),
        json={"name": "Desktop App", "redirectUris": ["agents-anywhere://oauth/callback"]},
    ).status_code == 404


def test_first_party_oauth_authorization_code_pkce_round_trip(tmp_path):
    client = make_client(tmp_path)
    token = admin_token(client)
    verifier = "test-verifier-value"
    auth = client.get(
        "/oauth/authorize",
        headers=bearer(token),
        params={
            "response_type": "code",
            "client_id": "agents-anywhere-mobile",
            "redirect_uri": "agents-anywhere://oauth/callback",
            "code_challenge": pkce_challenge(verifier),
            "code_challenge_method": "S256",
            "scope": "profile",
            "state": "abc",
        },
        follow_redirects=False,
    )
    assert auth.status_code in (302, 307), auth.text
    redirected = urlparse(auth.headers["location"])
    params = parse_qs(redirected.query)
    assert params["state"] == ["abc"]
    code = params["code"][0]

    bad = client.post(
        "/oauth/token",
        data={
            "grant_type": "authorization_code",
            "code": code,
            "client_id": "agents-anywhere-mobile",
            "redirect_uri": "agents-anywhere://oauth/callback",
            "code_verifier": "wrong",
        },
    )
    assert bad.status_code == 400

    good = client.post(
        "/oauth/token",
        data={
            "grant_type": "authorization_code",
            "code": code,
            "client_id": "agents-anywhere-mobile",
            "redirect_uri": "agents-anywhere://oauth/callback",
            "code_verifier": verifier,
        },
    )
    assert good.status_code == 200, good.text
    token_body = good.json()
    assert token_body["access_token"]
    assert token_body["token_type"] == "Bearer"
    assert token_body["scope"] == "profile"
    assert client.get("/auth/me", headers=bearer(token_body["access_token"])).json()["userId"] == user_id(client, "user1")

    reused = client.post(
        "/oauth/token",
        data={
            "grant_type": "authorization_code",
            "code": code,
            "client_id": "agents-anywhere-mobile",
            "redirect_uri": "agents-anywhere://oauth/callback",
            "code_verifier": verifier,
        },
    )
    assert reused.status_code == 400


def test_first_party_oauth_authorize_json_returns_app_callback(tmp_path):
    client = make_client(tmp_path)
    token = admin_token(client)
    verifier = "test-verifier-value"
    response = client.post(
        "/oauth/authorize",
        headers=bearer(token),
        json={
            "response_type": "code",
            "client_id": "agents-anywhere-mobile",
            "redirect_uri": "agents-anywhere://oauth/callback",
            "code_challenge": pkce_challenge(verifier),
            "code_challenge_method": "S256",
            "scope": "profile",
            "state": "mobile-state",
        },
    )
    assert response.status_code == 200, response.text
    redirected = urlparse(response.json()["redirectUrl"])
    params = parse_qs(redirected.query)
    assert redirected.scheme == "agents-anywhere"
    assert params["state"] == ["mobile-state"]
    assert params["code"]


def test_desktop_oauth_authorization_code_pkce_round_trip(tmp_path):
    client = make_client(tmp_path)
    token = admin_token(client)
    verifier = "desktop-test-verifier-value"
    auth = client.get(
        "/oauth/authorize",
        headers=bearer(token),
        params={
            "response_type": "code",
            "client_id": "agents-anywhere-desktop",
            "redirect_uri": "agents-anywhere-desktop://oauth/callback",
            "code_challenge": pkce_challenge(verifier),
            "code_challenge_method": "S256",
            "scope": "profile",
            "state": "desktop-state",
        },
        follow_redirects=False,
    )
    assert auth.status_code in (302, 307), auth.text
    redirected = urlparse(auth.headers["location"])
    params = parse_qs(redirected.query)
    assert redirected.scheme == "agents-anywhere-desktop"
    assert params["state"] == ["desktop-state"]

    exchanged = client.post(
        "/oauth/token",
        data={
            "grant_type": "authorization_code",
            "code": params["code"][0],
            "client_id": "agents-anywhere-desktop",
            "redirect_uri": "agents-anywhere-desktop://oauth/callback",
            "code_verifier": verifier,
        },
    )
    assert exchanged.status_code == 200, exchanged.text
    assert exchanged.json()["access_token"]


def test_oauth_authorize_rejects_unregistered_redirects(tmp_path):
    client = make_client(tmp_path)
    token = admin_token(client)
    response = client.get(
        "/oauth/authorize",
        headers=bearer(token),
        params={
            "response_type": "code",
            "client_id": "agents-anywhere-mobile",
            "redirect_uri": "http://127.0.0.1:7777/callback",
            "code_challenge": pkce_challenge("test-verifier-value"),
        },
        follow_redirects=False,
    )
    assert response.status_code == 422


def test_fs_preview_token_is_consumed_once(tmp_path):
    client = make_client(tmp_path)
    token = admin_token(client)
    connector = client.post("/connectors", headers=bearer(token), json={"name": "Desktop"}).json()["connector"]
    created = client.post(
        f"/connectors/{connector['id']}/fs/preview-token",
        headers=bearer(token),
        params={"root": "/tmp/project"},
        json={"path": "README.md"},
    )
    assert created.status_code == 200, created.text
    preview_token = created.json()["previewToken"]

    first = client.post("/connectors/fs/preview-session", json={"previewToken": preview_token})
    assert first.status_code == 200, first.text
    assert first.json()["connectorId"] == connector["id"]
    assert first.json()["root"] == "/tmp/project"
    assert first.json()["path"] == "/tmp/project/README.md"

    reused = client.post("/connectors/fs/preview-session", json={"previewToken": preview_token})
    assert reused.status_code == 400


# ---------- mobile QR login --------------------------------------------------


def test_mobile_login_qr_requires_phone_request_and_web_confirm(tmp_path, monkeypatch):
    client = make_client(tmp_path)
    token = admin_token(client)
    qr = client.post("/auth/mobile-login/qr", headers=bearer(token))
    assert qr.status_code == 200, qr.text
    qr_body = qr.json()
    assert qr_body["userId"] == user_id(client, "user1")
    assert qr_body["loginToken"]
    assert qr_body["expiresAt"]
    assert "payload" not in qr_body
    assert "serverUrl" not in qr_body

    premature = client.post(
        "/auth/mobile-login/exchange",
        json={"userId": user_id(client, "user1"), "loginToken": qr_body["loginToken"]},
    )
    assert premature.status_code == 401

    requested = client.post(
        "/auth/mobile-login/request",
        json={"userId": user_id(client, "user1"), "loginToken": qr_body["loginToken"], "deviceName": "iPhone"},
    )
    assert requested.status_code == 200, requested.text
    assert requested.json()["status"] == "pending_web_confirm"
    assert requested.json()["deviceName"] == "iPhone"

    status = client.post(
        "/auth/mobile-login/status",
        headers=bearer(token),
        json={"loginToken": qr_body["loginToken"]},
    )
    assert status.status_code == 200, status.text
    assert status.json()["status"] == "pending_web_confirm"

    still_blocked = client.post(
        "/auth/mobile-login/exchange",
        json={"userId": user_id(client, "user1"), "loginToken": qr_body["loginToken"]},
    )
    assert still_blocked.status_code == 401

    confirmed = client.post(
        "/auth/mobile-login/confirm",
        headers=bearer(token),
        json={"loginToken": qr_body["loginToken"], "approved": True},
    )
    assert confirmed.status_code == 200, confirmed.text
    assert confirmed.json()["status"] == "approved"

    exchanged = client.post(
        "/auth/mobile-login/exchange",
        json={"userId": user_id(client, "user1"), "loginToken": qr_body["loginToken"]},
    )
    assert exchanged.status_code == 200, exchanged.text
    body = exchanged.json()
    assert body["auth"]["userId"] == user_id(client, "user1")
    assert body["auth"]["accessToken"]
    assert body["refreshToken"]
    assert client.get("/auth/me", headers=bearer(body["auth"]["accessToken"])).json()["userId"] == user_id(client, "user1")

    replay = client.post(
        "/auth/mobile-login/exchange",
        json={"userId": user_id(client, "user1"), "loginToken": qr_body["loginToken"]},
    )
    assert replay.status_code == 401

    issued_at = time.time()
    with monkeypatch.context() as clock:
        clock.setattr(time, "time", lambda: issued_at + 8 * 24 * 60 * 60)
        assert client.get("/auth/me", headers=bearer(body["auth"]["accessToken"])).status_code == 401
        refreshed = client.post(
            "/auth/mobile-login/refresh", json={"refreshToken": body["refreshToken"]},
        )
        assert refreshed.status_code == 200, refreshed.text
        auth = refreshed.json()
        assert auth["userId"] == body["auth"]["userId"]
        assert auth["accessToken"] != body["auth"]["accessToken"]
        assert client.get("/auth/me", headers=bearer(auth["accessToken"])).status_code == 200
        assert client.get("/sessions", headers=bearer(auth["accessToken"])).status_code == 200
        assert "refreshToken" not in auth

    with monkeypatch.context() as clock:
        clock.setattr(time, "time", lambda: issued_at + 31 * 24 * 60 * 60)
        expired = client.post(
            "/auth/mobile-login/refresh", json={"refreshToken": body["refreshToken"]},
        )
        assert expired.status_code == 401


@pytest.mark.parametrize(
    ("kind", "claims", "expires_in"),
    [
        ("mobile_login", {"sub": "user", "aud": "agents-anywhere-mobile"}, 60),
        ("mobile_refresh", {"sub": "user", "aud": "other-client"}, 60),
        ("mobile_refresh", {"aud": "agents-anywhere-mobile"}, 60),
        ("mobile_refresh", {"sub": 123, "aud": "agents-anywhere-mobile"}, 60),
        ("mobile_refresh", {"sub": "user", "aud": "agents-anywhere-mobile"}, -1),
    ],
)
def test_mobile_login_refresh_rejects_invalid_claims(tmp_path, kind, claims, expires_in):
    client = make_client(tmp_path)
    admin_token(client)
    if claims.get("sub") == "user":
        claims = {**claims, "sub": user_id(client, "user1")}
    token = create_signed_token(kind, claims, expires_in)
    response = client.post("/auth/mobile-login/refresh", json={"refreshToken": token})
    assert response.status_code == 401
    assert response.json()["detail"] == "invalid or expired mobile refresh token"


@pytest.mark.parametrize("token", ["", "not.a.valid.token"])
def test_mobile_login_refresh_rejects_invalid_signature(tmp_path, token):
    client = make_client(tmp_path)
    assert client.post("/auth/mobile-login/refresh", json={"refreshToken": token}).status_code == 401


def test_mobile_login_refresh_rejects_missing_user(tmp_path):
    client = make_client(tmp_path)
    token = create_signed_token(
        "mobile_refresh", {"sub": "deleted-user", "aud": "agents-anywhere-mobile"}, 60,
    )
    response = client.post("/auth/mobile-login/refresh", json={"refreshToken": token})
    assert response.status_code == 401
    assert response.json()["detail"] == "user no longer exists"


def test_mobile_login_refresh_rejects_disabled_user(tmp_path):
    client = make_client(tmp_path)
    admin = admin_token(client)
    created = client.post(
        "/admin/users", headers=bearer(admin),
        json={"email": "mobile@example.test", "displayName": "Mobile", "password": "secret", "role": "member"},
    )
    subject = created.json()["userId"]
    token = create_signed_token(
        "mobile_refresh", {"sub": subject, "aud": "agents-anywhere-mobile"}, 60,
    )
    client.patch(f"/admin/users/{subject}", headers=bearer(admin), json={"disabled": True})
    response = client.post("/auth/mobile-login/refresh", json={"refreshToken": token})
    assert response.status_code == 403
    assert response.json()["detail"] == "account disabled"


def test_mobile_login_reject_flow_blocks_exchange(tmp_path):
    client = make_client(tmp_path)
    token = admin_token(client)
    qr_body = client.post("/auth/mobile-login/qr", headers=bearer(token)).json()
    client.post(
        "/auth/mobile-login/request",
        json={"userId": user_id(client, "user1"), "loginToken": qr_body["loginToken"], "deviceName": "iPhone"},
    )
    rejected = client.post(
        "/auth/mobile-login/confirm",
        headers=bearer(token),
        json={"loginToken": qr_body["loginToken"], "approved": False},
    )
    assert rejected.status_code == 200, rejected.text
    assert rejected.json()["status"] == "rejected"
    exchanged = client.post(
        "/auth/mobile-login/exchange",
        json={"userId": user_id(client, "user1"), "loginToken": qr_body["loginToken"]},
    )
    assert exchanged.status_code == 401


def test_mobile_login_exchange_rejects_user_mismatch(tmp_path):
    client = make_client(tmp_path)
    token = admin_token(client)
    qr_body = client.post("/auth/mobile-login/qr", headers=bearer(token)).json()
    exchanged = client.post(
        "/auth/mobile-login/exchange",
        json={"userId": "other", "loginToken": qr_body["loginToken"]},
    )
    assert exchanged.status_code == 401
