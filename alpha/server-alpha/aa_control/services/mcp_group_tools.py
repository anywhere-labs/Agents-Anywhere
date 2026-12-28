"""Cloud MCP tool definitions & handlers for ``aa.chat.v1`` group collaboration.

Shared by ``orches group`` CLI and external Cloud MCP clients via the same ``ChatService`` domain layer:
- ``publish_group_artifact`` (``sessions:write``) and ``list_group_artifacts`` (``sessions:read``)
- ``list_groups`` (``sessions:read``)
- ``get_group_status`` (``sessions:read``)
- ``catchup_group`` (``sessions:write`` — consumes an Agent page)
- ``read_group_messages`` (``sessions:read`` — returns uncollapsed atomic event stream)
- ``list_group_members`` (``sessions:read``)
- ``post_group_message`` (``sessions:write`` — validates owner/collaborator + ``grant.device_ids`` when ``as_handle`` is set)
"""

from __future__ import annotations

import secrets
from typing import Any, Protocol

from pydantic import BaseModel, ConfigDict
from pydantic import ValidationError as ModelError

from aa_control.core.chat_models import (
    ArtifactInput,
    ArtifactKind,
    BusyDeliveryPolicy,
    MentionPartPayload,
    MessagePart,
    TextPartPayload,
)
from aa_control.core.errors import NotFoundError, UpstreamUnavailableError, ValidationError
from aa_control.services.chat import ChatService


class GroupGrant(Protocol):
    @property
    def user_id(self) -> str: ...
    @property
    def device_ids(self) -> list[str]: ...


class Audit(Protocol):
    async def record_audit(
        self, *, user_id: str, actor: str, action: str, metadata: dict[str, Any] | None = None
    ): ...


MCP_GROUP_TOOL_NAMES = frozenset(
    {
        "list_groups",
        "catchup_group",
        "get_group_status",
        "read_group_messages",
        "list_group_members",
        "post_group_message",
        "publish_group_artifact",
        "list_group_artifacts",
    }
)


class _Publish(ArtifactInput):
    model_config = ConfigDict(extra="forbid", strict=True)
    room_id: str
    client_artifact_id: str
    as_handle: str | None = None
    post_message: bool = True


class _List(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    room_id: str
    kind: ArtifactKind | None = None
    cursor: str | None = None
    limit: int = 50


MCP_GROUP_TOOLS_CATALOG: list[dict[str, Any]] = [
    {
        "name": "publish_group_artifact",
        "description": "Publish a group deliverable. Only publish your own unencrypted Drive transfers intended for all group members. Reuse client_artifact_id on retry.",
        "required_scope": "sessions:write",
        "annotations": {"readOnlyHint": False, "idempotentHint": True},
        "inputSchema": _Publish.model_json_schema(),
    },
    {
        "name": "list_group_artifacts",
        "description": "List unarchived group deliverables, newest first. Optionally filter by kind and resume with next_cursor.",
        "required_scope": "sessions:read",
        "annotations": {"readOnlyHint": True},
        "inputSchema": _List.model_json_schema(),
    },
    {
        "name": "list_groups",
        "description": "List human+AI collaboration groups that the authenticated account belongs to, including unread counts, paused state, and active/waiting agent counts.",
        "required_scope": "sessions:read",
        "annotations": {"readOnlyHint": True},
        "inputSchema": {
            "type": "object",
            "properties": {
                "include_archived": {
                    "type": "boolean",
                    "description": "Include archived groups (default false).",
                },
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "get_group_status",
        "description": "Get room orchestration config (leader, busy delivery policy, paused state, auto-hop count), member activities, and viewer capabilities for one group.",
        "required_scope": "sessions:read",
        "annotations": {"readOnlyHint": True},
        "inputSchema": {
            "type": "object",
            "required": ["room_id"],
            "properties": {
                "room_id": {
                    "type": "string",
                    "description": "Target room id (rm_...) from list_groups.",
                },
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "read_group_messages",
        "description": "Read bounded uncollapsed atomic group events (messages, private_chat notices, interaction cards, system events) with delivery receipts.",
        "required_scope": "sessions:read",
        "annotations": {"readOnlyHint": True},
        "inputSchema": {
            "type": "object",
            "required": ["room_id"],
            "properties": {
                "room_id": {"type": "string", "description": "Target room id (rm_...)."},
                "after_seq": {
                    "type": "integer",
                    "minimum": 0,
                    "description": "Return events strictly after this seq in ascending order.",
                },
                "before_seq": {
                    "type": "integer",
                    "minimum": 1,
                    "description": "Paginate older events strictly before this seq.",
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 200,
                    "description": "Max events to return (default 50, max 200).",
                },
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "list_group_members",
        "description": "List active human and Agent participants in a group with @handle, display_name, device, agent, cwd, role, and live activity state.",
        "required_scope": "sessions:read",
        "annotations": {"readOnlyHint": True},
        "inputSchema": {
            "type": "object",
            "required": ["room_id"],
            "properties": {
                "room_id": {"type": "string", "description": "Target room id (rm_...)."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "catchup_group",
        "description": "Read and acknowledge the next page for an authorized Agent. Returns new messages, same-device private activity notices, artifacts, changed members and pending delivery IDs.",
        "required_scope": "sessions:write",
        "annotations": {"readOnlyHint": False, "idempotentHint": False},
        "inputSchema": {
            "type": "object",
            "required": ["room_id", "as_handle"],
            "properties": {
                "room_id": {"type": "string"},
                "as_handle": {"type": "string"},
                "limit": {"type": "integer", "minimum": 1, "maximum": 200},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "post_group_message",
        "description": "Post content to room_id as a human or authorized as_handle. To reply as the targeted Agent, provide just content and delivery_id (or in_reply_to_delivery_ids).",
        "required_scope": "sessions:write",
        "annotations": {"readOnlyHint": False, "idempotentHint": True},
        "inputSchema": {
            "type": "object",
            "required": ["content"],
            "properties": {
                "room_id": {"type": "string", "description": "Target room id (rm_...)."},
                "content": {
                    "type": "string",
                    "description": "Message text body (standard @handle mentions are parsed automatically).",
                },
                "as_handle": {
                    "type": "string",
                    "description": "Optional Agent @handle to post on behalf of; omit to post as the authenticated human.",
                },
                "mentions": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Optional explicit list of participant @handles to attach as structured mention parts.",
                },
                "delivery": {
                    "type": "string",
                    "enum": ["queue", "defer", "interrupt"],
                    "description": "Optional busy delivery policy override (interrupt is human-only).",
                },
                "client_msg_id": {
                    "type": "string",
                    "description": "Optional idempotency key for safe retries.",
                },
                "delivery_id": {"type": "string"},
                "in_reply_to_delivery_ids": {"type": "array", "items": {"type": "string"}},
                "mention_participant_ids": {"type": "array", "items": {"type": "string"}},
                "reply_to_seq": {
                    "type": "integer",
                    "minimum": 1,
                    "description": "Optional seq of the event being replied to.",
                },
            },
            "additionalProperties": False,
        },
    },
]


def _clamp_limit(raw: Any, default: int = 50) -> int:
    if isinstance(raw, int) and not isinstance(raw, bool):
        return max(1, min(raw, 200))
    return default


async def execute_mcp_group_tool(
    *,
    chat_service: ChatService | None,
    repo: Audit,
    grant: GroupGrant,
    actor: str,
    tool_name: str,
    arguments: dict[str, Any],
) -> dict[str, Any]:
    if chat_service is None:
        raise UpstreamUnavailableError("group collaboration service is not enabled on this server")

    allowed_ids = set(grant.device_ids) if grant.device_ids else None
    if tool_name == "list_groups":
        include_archived = arguments.get("include_archived") is True
        resp = await chat_service.views.list_rooms(
            user_id=grant.user_id, include_archived=include_archived
        )
        await repo.record_audit(user_id=grant.user_id, actor=actor, action="mcp.list_groups")
        return resp.model_dump()

    room_id = str(arguments.get("room_id") or "").strip()
    if tool_name == "post_group_message":
        ids = arguments.get("in_reply_to_delivery_ids", [])
        if "delivery_id" in arguments:
            if ids:
                raise ValidationError("provide a single delivery source")
            ids = [arguments["delivery_id"]]
        if not isinstance(ids, list) or not all(isinstance(x, str) and x.strip() for x in ids):
            raise ValidationError("invalid delivery ids")
        ids = [x.strip() for x in ids]
        if ids and not room_id:
            room_id = await chat_service.messages.reply_room(grant.user_id, ids[0])
    if not room_id:
        raise ValidationError("room_id is required")

    if tool_name == "catchup_group":
        handle, limit = arguments.get("as_handle"), arguments.get("limit", 50)
        if not isinstance(handle, str) or type(limit) is not int:
            raise ValidationError("as_handle and integer limit required")
        result = await chat_service.messages.catchup_group(
            grant.user_id, room_id, handle, limit, grant=allowed_ids
        )
        await repo.record_audit(
            user_id=grant.user_id,
            actor=actor,
            action="mcp.catchup_group",
            metadata={"room_id": room_id},
        )
        return result.model_dump(exclude_none=True)

    if tool_name in {"publish_group_artifact", "list_group_artifacts"}:
        model = _Publish if tool_name == "publish_group_artifact" else _List
        try:
            req = model.model_validate(arguments)
        except ModelError as exc:
            error = exc.errors(include_url=False, include_context=False, include_input=False)[0]
            # Extra field names can be caller-controlled secrets, too.
            field = next((key for key in error["loc"] if key in model.model_fields), "arguments")
            raise ValidationError(f"Invalid {field}. {error['msg']}") from None
        if isinstance(req, _Publish):
            data = ArtifactInput.model_validate(
                req.model_dump(include=set(ArtifactInput.model_fields))
            )
            result = await chat_service.artifacts.publish(
                grant.user_id,
                room_id,
                data,
                req.client_artifact_id,
                req.post_message,
                req.as_handle,
                grant=allowed_ids,
            )
        else:
            result = await chat_service.artifacts.list_artifacts(
                grant.user_id, room_id, req.kind, req.cursor, req.limit
            )
        await repo.record_audit(
            user_id=grant.user_id,
            actor=actor,
            action=f"mcp.{tool_name}",
            metadata={"room_id": room_id},
        )
        return result.model_dump()

    if tool_name == "get_group_status":
        detail = await chat_service.views.get_room(
            user_id=grant.user_id, room_id=room_id, grant=allowed_ids
        )
        await repo.record_audit(
            user_id=grant.user_id,
            actor=actor,
            action="mcp.get_group_status",
            metadata={"room_id": room_id},
        )
        return detail.model_dump()

    if tool_name == "list_group_members":
        detail = await chat_service.views.get_room(
            user_id=grant.user_id, room_id=room_id, grant=allowed_ids
        )
        leader_id = (
            detail.room.orchestration.leader_participant_id if detail.room.orchestration else None
        )
        members = []
        for p in detail.participants:
            entry: dict[str, Any] = {
                "id": p.id,
                "kind": p.kind,
                "handle": p.handle,
                "display_name": p.display_name,
                "role": p.role,
                "is_leader": p.id == leader_id,
                "activity": p.activity,
            }
            if p.subject.type == "aap_session" and p.subject.aap_session is not None:
                s = p.subject.aap_session
                entry.update(
                    {
                        "device_id": s.device_id,
                        "device_name": s.device_name,
                        "session_id": s.session_id,
                        "agent_id": s.agent_id,
                        "agent_name": s.agent_name,
                        "cwd": s.cwd,
                    }
                )
            elif p.subject.type == "user" and p.subject.user is not None:
                entry["user_id"] = p.subject.user.user_id
            members.append(entry)
        await repo.record_audit(
            user_id=grant.user_id,
            actor=actor,
            action="mcp.list_group_members",
            metadata={"room_id": room_id},
        )
        return {"room_id": room_id, "title": detail.room.title, "members": members}

    if tool_name == "read_group_messages":
        after_raw = arguments.get("after_seq")
        before_raw = arguments.get("before_seq")
        after_seq = (
            int(after_raw)
            if isinstance(after_raw, int) and not isinstance(after_raw, bool) and after_raw >= 0
            else None
        )
        before_seq = (
            int(before_raw)
            if isinstance(before_raw, int) and not isinstance(before_raw, bool) and before_raw >= 1
            else None
        )
        limit = _clamp_limit(arguments.get("limit"), 50)
        events_resp = await chat_service.views.list_events(
            grant=allowed_ids,
            user_id=grant.user_id,
            room_id=room_id,
            before_seq=before_seq,
            after_seq=after_seq,
            limit=limit,
        )
        await repo.record_audit(
            user_id=grant.user_id,
            actor=actor,
            action="mcp.read_group_messages",
            metadata={"room_id": room_id},
        )
        return {"room_id": room_id, **events_resp.model_dump()}

    if tool_name == "post_group_message":
        content = arguments.get("content")
        if not isinstance(content, str) or not content.strip():
            raise ValidationError("content must be a non-empty string")
        raw_delivery = arguments.get("delivery")
        busy_policy: BusyDeliveryPolicy | None = (
            raw_delivery if raw_delivery in ("queue", "defer", "interrupt") else None
        )
        if raw_delivery is not None and busy_policy is None:
            raise ValidationError("delivery must be one of queue, defer, interrupt")

        raw_cmid = arguments.get("client_msg_id")
        client_msg_id = (
            raw_cmid.strip()
            if isinstance(raw_cmid, str) and raw_cmid.strip()
            else f"mcp_{secrets.token_hex(12)}"
        )
        reply_raw = arguments.get("reply_to_seq")
        reply_to_seq = (
            int(reply_raw)
            if isinstance(reply_raw, int) and not isinstance(reply_raw, bool) and reply_raw >= 1
            else None
        )

        parts: list[MessagePart] = [MessagePart(type="text", text=TextPartPayload(text=content))]
        raw_mentions = arguments.get("mentions")
        if isinstance(raw_mentions, list) and raw_mentions:
            detail = await chat_service.views.get_room(
                user_id=grant.user_id, room_id=room_id, grant=allowed_ids
            )
            by_handle = {p.handle.lower(): p for p in detail.participants}
            for raw_h in raw_mentions:
                h = str(raw_h or "").strip().lstrip("@").lower()
                target = by_handle.get(h)
                if target is not None:
                    parts.append(
                        MessagePart(
                            type="mention",
                            mention=MentionPartPayload(
                                participant_id=target.id,
                                handle=target.handle,
                                display_name=target.display_name,
                                kind=target.kind,
                            ),
                        )
                    )

        as_handle_raw = arguments.get("as_handle")
        as_handle = (
            str(as_handle_raw).strip()
            if isinstance(as_handle_raw, str) and as_handle_raw.strip()
            else None
        )
        mentions = arguments.get("mention_participant_ids", [])
        if not isinstance(mentions, list) or not all(isinstance(x, str) and x for x in mentions):
            raise ValidationError("invalid participant ids")
        parts.extend(
            MessagePart(type="mention", mention=MentionPartPayload(participant_id=pid))
            for pid in mentions
        )
        send_resp = await chat_service.messages.send_message(
            grant.user_id,
            room_id,
            parts,
            client_msg_id,
            busy_policy,
            reply_to_seq,
            as_handle=as_handle,
            grant=allowed_ids,
            parse_handles=True,
            in_reply_to_delivery_ids=ids or None,
        )

        await repo.record_audit(
            user_id=grant.user_id,
            actor=actor,
            action="mcp.post_group_message",
            metadata={"room_id": room_id, "as_agent": bool(as_handle or ids)},
        )
        return send_resp.model_dump()

    raise NotFoundError(f"unknown MCP group tool: {tool_name}")
