"""Artifact storage and authorization, on both SQLite and PostgreSQL."""

import asyncio
import base64
from types import SimpleNamespace

import httpx
import pytest
from sqlalchemy import event, update

from aa_control.core.chat_artifacts import normalize_artifact
from aa_control.core.chat_models import (
    ERR_ARTIFACT_NOT_FOUND,
    ERR_PIN,
    ArtifactInput,
    MessagePayload,
)
from aa_control.core.config import S3ObjectStoreConfig
from aa_control.core.errors import (
    ConflictError,
    ForbiddenError,
    NotFoundError,
    UpstreamUnavailableError,
    ValidationError,
)
from aa_control.infra.db.repos.chat_artifacts import Artifacts
from aa_control.infra.db.repos.chat_events import Events
from aa_control.infra.db.schema import drive_files
from aa_control.infra.object_store import S3ObjectStore
from aa_control.services.mcp_group_tools import execute_mcp_group_tool
from tests.chat_fixtures import _register_user_and_device
from tests.chat_fixtures import group as group
from tests.fakes import FakeObjectStore
from tests.test_drive_share_links import _upload_file
from tests.test_user_providers import _fake_envelope_payload


@pytest.fixture
async def shared(group, app, http_client):
    g = group
    g.files = FakeObjectStore()
    app.state.drive_service._objects = g.chat.ctx.files = g.files
    g.bob, g.bob_headers, _, _ = await _register_user_and_device(
        app, http_client, email="bob@example.test", display_name="Bob"
    )
    invite = await g.chat.rooms.create_invite(g.uid, g.rid)
    detail = await g.chat.rooms.accept_invite(g.bob, invite.token)
    g.bob_pid = next(p.id for p in detail.participants if p.kind == "human" and p.role == "member")
    file = await _upload_file(http_client, g.files, g.headers, content=b"abcdefgh")
    g.file = ArtifactInput(kind="drive_file", drive_file_id=file["id"])
    return g


async def test_live_membership_and_no_drive_delegation(shared, app, http_client):
    g = shared
    a = g.chat.artifacts
    for fid in (g.file.drive_file_id, "not-a-real-file"):
        with pytest.raises(NotFoundError) as refused:
            await a.publish(g.bob, g.rid, ArtifactInput(kind="drive_file", drive_file_id=fid), "no")
        assert refused.value.code == "aa.chat.v1.artifact_file_unavailable"
    with pytest.raises(ForbiddenError):
        await a.publish(g.bob, g.rid, g.file, "no", as_handle=g.p.handle)
    result = await a.publish(g.uid, g.rid, g.file, "file", as_handle=g.p.handle)
    item = result.artifact
    aid = item.artifact_id
    assert result.event.message.artifact == item
    assert item.producer_participant_id == g.p.id
    assert (item.filename, item.size_bytes, item.mime_type) == ("report.pdf", 8, "application/pdf")
    listing = await a.list_artifacts(g.bob, g.rid)
    assert listing.artifacts == [item] and listing.archivable_artifact_ids == []
    assert "object_key" not in listing.model_dump_json() and not item.url
    with pytest.raises(ForbiddenError):
        await a.archive(g.bob, g.rid, aid)
    first = await a.read_chunk(g.bob, g.rid, aid, limit=3)
    assert first.next_offset == 3 and base64.b64decode(first.data_base64) == b"abc"
    tail = await a.read_chunk(g.bob, g.rid, aid, offset=first.next_offset)
    assert tail.next_offset is None and base64.b64decode(tail.data_base64) == b"defgh"
    assert not g.files.presign_download_calls
    for offset, limit in ((-1, 2), (9, 1), (0, 1048577), (0, 0)):
        with pytest.raises(ValidationError):
            await a.read_chunk(g.bob, g.rid, aid, offset, limit)

    other = (await g.chat.rooms.create_room(g.bob, "Other")).room.id
    stranger, *_ = await _register_user_and_device(
        app, http_client, email="stranger@example.test", display_name="Eve"
    )
    with pytest.raises(NotFoundError):
        await a.read_chunk(stranger, g.rid, aid)
    with pytest.raises(NotFoundError):
        await a.read_chunk(g.bob, other, aid)
    with pytest.raises(NotFoundError):
        await a.archive(g.bob, other, aid)
    await g.chat.rooms.remove_participant(g.uid, g.rid, g.bob_pid)
    with pytest.raises(NotFoundError):
        await a.read_chunk(g.bob, g.rid, aid, offset=3)
    with pytest.raises(NotFoundError):
        await a.list_artifacts(g.bob, g.rid)
    with pytest.raises(NotFoundError):
        await a.publish(g.bob, g.rid, ArtifactInput(kind="link", url="https://example.org"), "no")


async def test_device_collaboration_does_not_grant_owner_drive(shared, http_client):
    g = shared
    invite = await http_client.post(
        f"/devices/{g.did}/shares/invites",
        headers=g.headers,
        json={"invitee_email": "bob@example.test"},
    )
    accepted = await http_client.post(
        f"/shares/invites/{invite.json()['token']}/accept", headers=g.bob_headers
    )
    assert accepted.status_code == 200
    a = g.chat.artifacts
    with pytest.raises(NotFoundError):
        await a.publish(g.bob, g.rid, g.file, "other-drive", as_handle=g.p.handle, grant={g.did})
    own = await _upload_file(http_client, g.files, g.bob_headers, filename="b.txt")
    published = await a.publish(
        g.bob,
        g.rid,
        ArtifactInput(kind="drive_file", drive_file_id=own["id"]),
        "my-drive",
        as_handle=g.p.handle,
        grant={g.did},
    )
    assert published.artifact.producer_participant_id == g.p.id
    assert await a.read_chunk(g.uid, g.rid, published.artifact.artifact_id)
    await g.chat.rooms.leave_room(g.bob, g.rid)
    with pytest.raises(NotFoundError):
        await a.read_chunk(g.uid, g.rid, published.artifact.artifact_id)


async def test_block_rechecks_live_acl_twice_without_holding_database(shared, db_engine):
    g = shared
    result = await g.chat.artifacts.publish(g.uid, g.rid, g.file, "range")
    statements = []

    def capture(conn, cursor, statement, *args):
        if statement.lstrip().upper().startswith("SELECT"):
            statements.append(statement)

    engine = db_engine.sync_engine
    event.listen(engine, "before_cursor_execute", capture)
    try:
        await g.chat.artifacts.read_chunk(g.bob, g.rid, result.artifact.artifact_id)
    finally:
        event.remove(engine, "before_cursor_execute", capture)
    assert len(statements) == 2
    for query in statements:
        assert all(
            table in query
            for table in (
                "chat_artifacts",
                "chat_participants",
                "drive_files",
                "assistant_key_envelopes",
            )
        )


async def test_archive_during_read_and_no_resurrection(shared, monkeypatch):
    g = shared
    a = g.chat.artifacts
    result = await a.publish(g.uid, g.rid, g.file, "archive")
    aid = result.artifact.artifact_id
    read = g.files.read_range

    async def revoke(*args):
        data = await read(*args)
        archived = await a.archive(g.uid, g.rid, aid)
        assert archived.event.id == result.event.id and archived.event.message.artifact.archived_at
        return data

    monkeypatch.setattr(g.files, "read_range", revoke)
    with pytest.raises(NotFoundError):
        await a.read_chunk(g.bob, g.rid, aid)
    with pytest.raises(NotFoundError):
        await a.read_chunk(g.bob, g.rid, aid)
    assert (await a.archive(g.uid, g.rid, aid)).deduplicated
    dup = await a.publish(g.uid, g.rid, g.file, "archive")
    assert dup.deduplicated and dup.artifact.archived_at and dup.event.id == result.event.id
    assert not (await a.list_artifacts(g.bob, g.rid)).artifacts
    timeline = await g.chat.views.list_events(g.bob, g.rid)
    assert timeline.events[-1].message.artifact == dup.artifact


@pytest.mark.parametrize(
    "change",
    [
        {"status": "deleted"},
        {"expires_at": 1},
        {"encryption_mode": "account_dek"},
        {"purpose": "assistant_vfs"},
        {"status": "pending"},
        {"user_id": "other"},
    ],
)
async def test_original_drive_file_must_still_be_accessible(shared, db_engine, change):
    g = shared
    a = g.chat.artifacts
    aid = (await a.publish(g.uid, g.rid, g.file, "file")).artifact.artifact_id
    if "user_id" in change:
        change = {"user_id": g.bob}
    async with db_engine.begin() as conn:
        await conn.execute(
            update(drive_files).where(drive_files.c.id == g.file.drive_file_id).values(**change)
        )
    with pytest.raises(NotFoundError):
        await a.read_chunk(g.bob, g.rid, aid)
    with pytest.raises(NotFoundError):
        await a.publish(g.uid, g.rid, g.file, "another")


async def test_pin_revokes_reads_and_writes(shared, http_client):
    g = shared
    a = g.chat.artifacts
    aid = (await a.publish(g.uid, g.rid, g.file, "file")).artifact.artifact_id
    response = await http_client.put(
        "/assistant/encryption", headers=g.headers, json=_fake_envelope_payload()
    )
    assert response.status_code == 200
    with pytest.raises(ForbiddenError):
        await a.read_chunk(g.bob, g.rid, aid)
    with pytest.raises(ForbiddenError):
        await a.publish(g.uid, g.rid, g.file, "another")
    with pytest.raises(ForbiddenError):
        await a.list_artifacts(g.uid, g.rid)


async def test_human_drive_publish_rechecks_pin_after_file_lookup(shared, app, monkeypatch):
    g = shared
    lookup = Artifacts.owned_file

    async def enable_pin(self, uid, fid):
        file = await lookup(self, uid, fid)
        await app.state.repo.create_assistant_key_envelope_if_absent(
            user_id=uid, **_fake_envelope_payload(None)
        )
        return file

    monkeypatch.setattr(Artifacts, "owned_file", enable_pin)
    with pytest.raises(ForbiddenError) as denied:
        await g.chat.artifacts.publish(g.uid, g.rid, g.file, "late-pin")
    assert denied.value.code == ERR_PIN
    assert not (await g.chat.artifacts.list_artifacts(g.bob, g.rid)).artifacts


@pytest.mark.parametrize(
    ("tool", "params", "field", "reason"),
    [
        (
            "publish_group_artifact",
            {"kind": "link", "client_artifact_id": "a", "number": "private"},
            "number",
            "integer",
        ),
        (
            "publish_group_artifact",
            {"kind": "link", "url": "private"},
            "client_artifact_id",
            "required",
        ),
        ("list_group_artifacts", {"limit": "private"}, "limit", "integer"),
        ("list_group_artifacts", {"private_key": "private"}, "arguments", "extra"),
    ],
)
async def test_mcp_invalid_parameters_only_echo_known_fields(
    group, app, tool, params, field, reason
):
    with pytest.raises(ValidationError) as denied:
        await execute_mcp_group_tool(
            chat_service=group.chat,
            repo=app.state.repo,
            grant=SimpleNamespace(user_id=group.uid, device_ids=[]),
            actor="test",
            tool_name=tool,
            arguments={"room_id": group.rid, **params},
        )
    message = denied.value.message.lower()
    assert field in message and reason in message
    assert "private" not in message


async def test_request_race_atomicity_watch_and_legacy_fallback(group, monkeypatch):
    g = group
    a = g.chat.artifacts
    ref = ArtifactInput(
        kind="github_pr", url="https://github.com/a/b/pull/17", summary="@a1 done", state="merged"
    )
    stream = g.chat.views.watch_room(g.uid, g.rid)
    start = (await anext(stream)).snapshot
    try:

        async def crash(*args, **kwargs):
            raise RuntimeError("abort after insert")

        with monkeypatch.context() as patch:
            patch.setattr(Events, "append", crash)
            with pytest.raises(RuntimeError, match="abort"):
                await a.publish(g.uid, g.rid, ref, "retry")
        assert not (await a.list_artifacts(g.uid, g.rid)).artifacts
        results = await asyncio.gather(*(a.publish(g.uid, g.rid, ref, "retry") for _ in range(5)))
        assert sum(not r.deduplicated for r in results) == 1
        assert len({r.event.id for r in results}) == 1
        with pytest.raises(ConflictError):
            await a.publish(g.uid, g.rid, ref, "retry", False)
        async with asyncio.timeout(4):
            assert (await anext(stream)).artifacts_changed
            event = (await anext(stream)).event
            assert event.id == results[0].event.id
            item = event.message.artifact
            assert (item.number, item.repo, item.state) == (17, "a/b", "merged")
            assert item.source_event_seq == event.seq == start.room.next_seq
            legacy = MessagePayload.model_validate(event.message.model_dump(exclude={"artifact"}))
            assert legacy.artifact is None and legacy.parts[0].text.text == "a/b#17\n@a1 done"
            page = await g.chat.views.list_events(g.uid, g.rid)
            assert not page.deliveries and len(page.events) == len(start.events) + 1
            await a.archive(g.uid, g.rid, item.artifact_id)
            assert (await anext(stream)).artifacts_changed
            assert (await anext(stream)).event.message.artifact.archived_at
            quiet = await a.publish(g.uid, g.rid, ref, "quiet", False)
            assert quiet.event is None and quiet.artifact.source_event_seq is None
            assert (await anext(stream)).artifacts_changed
            assert (await g.chat.views.list_events(g.uid, g.rid)).events[-1].id == event.id
    finally:
        await stream.aclose()


async def test_historical_archive_keeps_watch_and_before_seq_contiguous(group):
    g = group
    a = g.chat.artifacts
    link = ArtifactInput(kind="link", url="https://example.test/report")

    async def fill_to(seq):
        async with g.chat.ctx.db.transaction(g.rid, lock=True) as tx:
            first = await tx.events.get(g.rid, seq=1)
            for _ in range((await tx.room(g.rid)).next_seq, seq + 1):
                await tx.events.append(g.rid, first.kind, getattr(first, first.kind))

    await fill_to(4)
    old = await a.publish(g.uid, g.rid, link, "old")
    assert old.event.seq == 5
    await fill_to(150)
    edge = await a.publish(g.uid, g.rid, link, "edge")
    await fill_to(200)
    stream = g.chat.views.watch_room(g.uid, g.rid, max_events=50)
    try:
        snap = (await anext(stream)).snapshot
        assert snap.has_more_before and [e.seq for e in snap.events] == list(range(151, 201))
        await a.archive(g.uid, g.rid, old.artifact.artifact_id)
        await a.archive(g.uid, g.rid, edge.artifact.artifact_id)
        async with asyncio.timeout(4):
            assert (await anext(stream)).artifacts_changed
            # No event at seq 5 between the two sidebar invalidations.
            assert (await anext(stream)).artifacts_changed
            at_floor = (await anext(stream)).event
            assert at_floor.seq == 151 and at_floor.message.artifact.archived_at
        history = await g.chat.views.list_events(
            g.uid, g.rid, before_seq=snap.events[0].seq, limit=150
        )
        assert [e.seq for e in history.events] == list(range(1, 151))
        assert history.events[4].message.artifact.archived_at
    finally:
        await stream.aclose()


async def test_archived_room_allows_revoking_an_existing_file(shared):
    g = shared
    a = g.chat.artifacts
    ref = (await a.publish(g.uid, g.rid, g.file, "one")).artifact
    await g.chat.rooms.update_room(g.uid, g.rid, archived=True)
    with pytest.raises(ConflictError):
        await a.publish(g.uid, g.rid, g.file, "two")
    assert (await a.read_chunk(g.bob, g.rid, ref.artifact_id)).data_base64
    assert (await a.archive(g.uid, g.rid, ref.artifact_id)).artifact.archived_at
    with pytest.raises(NotFoundError):
        await a.read_chunk(g.bob, g.rid, ref.artifact_id)


async def test_offset_at_eof_needs_no_storage_read(shared, monkeypatch):
    g = shared
    a = g.chat.artifacts
    ref = (await a.publish(g.uid, g.rid, g.file, "one")).artifact
    monkeypatch.setattr(g.files, "read_range", lambda *args: pytest.fail("read beyond EOF"))
    eof = await a.read_chunk(g.bob, g.rid, ref.artifact_id, offset=ref.size_bytes)
    assert eof.offset == eof.size_bytes == ref.size_bytes
    assert eof.data_base64 == "" and eof.next_offset is None


async def test_pagination_filter_and_publisher_archive(shared):
    g = shared
    a = g.chat.artifacts
    first = ArtifactInput(kind="github_issue", repo="org/repo", number=4, state="open")
    link = ArtifactInput(kind="link", title="demo", url="http://example.com/demo")
    branch = ArtifactInput(
        kind="git_branch", repo="org/repo", branch="feat/中文", commit_sha="abcdef123"
    )
    for i, ref in enumerate((first, link, branch, link)):
        await a.publish(g.bob, g.rid, ref, str(i), False)
    page = await a.list_artifacts(g.bob, g.rid, limit=2)
    assert [x.kind for x in page.artifacts] == ["link", "git_branch"]
    rest = await a.list_artifacts(g.bob, g.rid, cursor=page.next_cursor, limit=2)
    assert not rest.next_cursor and rest.artifacts[-1].url == "https://github.com/org/repo/issues/4"
    filtered = await a.list_artifacts(g.bob, g.rid, "link", limit=1)
    assert filtered.next_cursor == page.artifacts[0].artifact_id
    assert filtered.archivable_artifact_ids == [filtered.next_cursor]
    await a.archive(g.bob, g.rid, filtered.next_cursor)
    remaining = await a.list_artifacts(g.uid, g.rid, "link", cursor=filtered.next_cursor)
    assert remaining.artifacts == rest.artifacts[:1]
    await a.archive(g.uid, g.rid, remaining.artifacts[0].artifact_id)
    assert not (await a.list_artifacts(g.bob, g.rid, "link")).artifacts


@pytest.mark.parametrize(
    "url",
    [
        "javascript:alert(1)",
        "data:text/html,x",
        "file:///etc",
        "//example.org",
        "https:///bad",
        "https://user:pwd@example.org",
        "https://example.org:bad",
        "ht\ntps://example.org",
        "https://a\\b.com",
    ],
)
def test_unsafe_urls(url):
    with pytest.raises(ValidationError):
        normalize_artifact(ArtifactInput(kind="link", url=url))


@pytest.mark.parametrize(
    "args",
    [
        dict(kind="github_pr", number=1, repo="a/b", url="https://github.com/a/b/pull/2"),
        dict(kind="github_issue", repo="a/b", number=1, state="merged"),
        dict(kind="github_pr", url="https://github.com/a/b/issues/2"),
        dict(kind="drive_file", drive_file_id="file", url="https://example.org"),
        dict(kind="git_branch", repo="org/repo", branch="main", commit_sha="invalid"),
        dict(kind="link", url="https://example.org", drive_file_id="file"),
    ],
)
def test_incompatible_fields(args):
    with pytest.raises(ValidationError):
        normalize_artifact(ArtifactInput(**args))


@pytest.mark.parametrize(("kind", "route"), [("github_pr", "pull"), ("github_issue", "issues")])
def test_github_cards_require_an_official_https_origin(kind, route):
    for host in ("github.com", "www.github.com", "GITHUB.COM:443"):
        item = normalize_artifact(ArtifactInput(kind=kind, url=f"https://{host}/a/b/{route}/42"))
        assert (item.repo, item.number) == ("a/b", 42)
    for origin in (
        "http://github.com",
        "https://evil.example",
        "https://github.com.evil.example",
        "https://github.com:8443",
        "https://github.enterprise.example",
    ):
        url = f"{origin}/a/b/{route}/42"
        with pytest.raises(ValidationError):
            normalize_artifact(ArtifactInput(kind=kind, url=url))
        assert normalize_artifact(ArtifactInput(kind="link", url=url)).url == url


async def test_object_range_is_signed_and_bounded():
    def respond(request):
        assert request.headers["accept-encoding"] == "identity"
        assert request.headers["range"] == "bytes=1-3"
        assert request.headers["if-match"] == '"tag"'
        assert "range" in request.headers["authorization"]
        assert "if-match" in request.headers["authorization"]
        if request.url.path.endswith("/gone"):
            return httpx.Response(404)
        if request.url.path.endswith("/changed"):
            return httpx.Response(412)
        if request.url.path.endswith("/transient"):
            return httpx.Response(503)
        if request.url.path.endswith("full"):
            return httpx.Response(200, content=b"wrong")
        return httpx.Response(206, headers={"Content-Range": "bytes 1-3/5"}, content=b"abc")

    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        store = S3ObjectStore(
            S3ObjectStoreConfig(
                endpoint="https://s3.test",
                bucket="test",
                access_key_id="fake",
                secret_access_key="fake",
            ),
            http_client=client,
        )
        for etag in ("tag", '"tag"', ' W/"tag" ', ' W/ "tag" ', '""tag""'):
            assert await store.read_range("ok", 1, 3, 5, etag) == b"abc"
        with pytest.raises(NotFoundError) as gone:
            await store.read_range("gone", 1, 3, 5, "tag")
        assert gone.value.code == ERR_ARTIFACT_NOT_FOUND
        with pytest.raises(ConflictError, match="Drive file changed"):
            await store.read_range("changed", 1, 3, 5, "tag")
        for key in ("full", "transient"):
            with pytest.raises(UpstreamUnavailableError):
                await store.read_range(key, 1, 3, 5, "tag")
