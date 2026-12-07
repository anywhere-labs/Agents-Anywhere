from __future__ import annotations

import json
import secrets
import time
from datetime import datetime
from typing import Any

from aa_control.core.auth import (
    generate_opaque_token,
    hash_secret_digest,
    verify_pkce_s256,
)
from aa_control.core.config import ControlSettings
from aa_control.core.errors import (
    DeviceOfflineError,
    ForbiddenError,
    NotFoundError,
    UnauthenticatedError,
    ValidationError,
)
from aa_control.core.models import (
    ALL_MCP_SCOPES,
    DEFAULT_CHECKED_MCP_SCOPES,
    ListSessionsRequest,
)
from aa_control.infra.db.repositories import ControlRepository, DeviceRow, McpClientRow, McpGrantRow
from aa_control.infra.redis_store import RedisControlStore
from aa_control.infra.router_pool import AAP_SESSIONS_SERVICE_NAME, RouterPoolPort
from aa_control.services.fanout_service import FanoutService

MCP_PROTOCOL_VERSION = "2025-03-26"

DEFAULT_DEVICES_LIMIT = 50
MAX_DEVICES_LIMIT = 200
DEFAULT_SESSIONS_LIMIT = 20
MAX_SESSIONS_LIMIT = 100
DEFAULT_READ_SESSION_TURNS = 6
MAX_READ_SESSION_TURNS = 50
DEFAULT_READ_SESSION_MAX_CHARS = 24_000
MIN_READ_SESSION_MAX_CHARS = 2_000
MAX_READ_SESSION_MAX_CHARS = 120_000
SUMMARY_TOOL_PREVIEW_CHARS = 320
DETAIL_TOOL_PREVIEW_CHARS = 4_000
MAX_TEXT_ITEM_CHARS = 12_000

MCP_TOOLS_CATALOG: list[dict[str, Any]] = [
    {
        "name": "list_devices",
        "description": "List online and offline normal-mode devices authorized for this MCP grant (encrypted devices are excluded). Supports filtering and pagination.",
        "required_scope": "devices:read",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Optional case-insensitive filter matching device name, id, or platform."},
                "presence": {"type": "string", "enum": ["online", "offline"]},
                "limit": {"type": "integer", "minimum": 1, "maximum": MAX_DEVICES_LIMIT, "description": "Max devices to return (default 50)."},
                "offset": {"type": "integer", "minimum": 0, "description": "Zero-based pagination offset (default 0)."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "list_sessions",
        "description": "List sessions across authorized online normal-mode devices with filtering and pagination (sorted by updated_at descending, default limit 20). Use offset/limit to paginate instead of dumping all sessions.",
        "required_scope": "sessions:read",
        "inputSchema": {
            "type": "object",
            "properties": {
                "device_ids": {"type": "array", "items": {"type": "string"}},
                "agent": {"type": "string", "description": "Filter by agent id (case-insensitive, e.g. claude, codex, dsh)."},
                "cwd": {"type": "string", "description": "Filter by working directory substring (case-insensitive)."},
                "query": {"type": "string", "description": "Case-insensitive keyword matching title, id, cwd, or agent."},
                "state": {"type": "string", "enum": ["idle", "running", "waiting", "error"], "description": "Filter by normalized session state."},
                "updated_after": {"type": "string", "description": "Only include sessions updated at or after this ISO-8601 timestamp (or epoch ms)."},
                "limit": {"type": "integer", "minimum": 1, "maximum": MAX_SESSIONS_LIMIT, "description": "Page size (default 20, max 100)."},
                "offset": {"type": "integer", "minimum": 0, "description": "Zero-based offset for pagination (default 0)."},
                "limit_per_device": {"type": "integer", "minimum": 1, "maximum": MAX_SESSIONS_LIMIT, "description": "Deprecated alias for limit."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "read_session",
        "description": "Read a bounded, context-safe slice of a session's recent turns (default 6 turns, <=24k chars, thinking & raw tool payloads summarized). Pass before_turn_seq to paginate older turns, or include_tool_details/include_thinking when deeper inspection is needed.",
        "required_scope": "sessions:read",
        "inputSchema": {
            "type": "object",
            "required": ["device_id", "session_id"],
            "properties": {
                "device_id": {"type": "string"},
                "session_id": {"type": "string"},
                "max_turns": {"type": "integer", "minimum": 1, "maximum": MAX_READ_SESSION_TURNS, "description": "Number of turns to return (default 6, max 50)."},
                "limit": {"type": "integer", "minimum": 1, "maximum": MAX_READ_SESSION_TURNS, "description": "Alias for max_turns."},
                "before_turn_seq": {"type": "integer", "minimum": 1, "description": "Paginate older turns strictly before this turn seq (use next_before_turn_seq from the previous call)."},
                "role": {"type": "string", "enum": ["all", "user", "assistant"], "description": "Filter returned turn items by role (default all)."},
                "include_thinking": {"type": "boolean", "description": "Include assistant thinking traces (default false to save context)."},
                "include_tool_details": {"type": "boolean", "description": "Include fuller tool inputs/outputs instead of compact summaries (default false)."},
                "max_chars": {"type": "integer", "minimum": MIN_READ_SESSION_MAX_CHARS, "maximum": MAX_READ_SESSION_MAX_CHARS, "description": "Hard character budget for returned turn content (default 24000)."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "create_session",
        "description": "Create a new session on an authorized normal-mode device.",
        "required_scope": "sessions:write",
        "inputSchema": {
            "type": "object",
            "required": ["device_id", "agent", "cwd"],
            "properties": {
                "device_id": {"type": "string"},
                "agent": {"type": "string"},
                "cwd": {"type": "string"},
                "title": {"type": "string"},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "send_message",
        "description": "Send a user message to a session on an authorized normal-mode device.",
        "required_scope": "sessions:write",
        "inputSchema": {
            "type": "object",
            "required": ["device_id", "session_id", "text"],
            "properties": {
                "device_id": {"type": "string"},
                "session_id": {"type": "string"},
                "text": {"type": "string"},
                "delivery": {"type": "string", "enum": ["auto", "steer", "queue"]},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "stop_session",
        "description": "Interrupt an active turn in a session on an authorized normal-mode device.",
        "required_scope": "sessions:write",
        "inputSchema": {
            "type": "object",
            "required": ["device_id", "session_id"],
            "properties": {
                "device_id": {"type": "string"},
                "session_id": {"type": "string"},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "answer_approval",
        "description": "Respond to a pending interaction/approval on an authorized normal-mode device (requires approvals:answer scope, unchecked by default).",
        "required_scope": "approvals:answer",
        "inputSchema": {
            "type": "object",
            "required": ["device_id", "session_id", "approval_id", "decision"],
            "properties": {
                "device_id": {"type": "string"},
                "session_id": {"type": "string"},
                "approval_id": {"type": "string"},
                "decision": {"type": "string"},
                "action_id": {"type": "string"},
                "reason": {"type": "string"},
            },
            "additionalProperties": False,
        },
    },
]


class McpService:
    """OAuth 2.1 authorization server + MCP Streamable HTTP tool dispatcher over ``aap.v1.Sessions``."""

    def __init__(
        self,
        *,
        settings: ControlSettings,
        repo: ControlRepository,
        redis_store: RedisControlStore,
        router_pool: RouterPoolPort,
        fanout_service: FanoutService,
    ) -> None:
        self._settings = settings
        self._repo = repo
        self._redis = redis_store
        self._routers = router_pool
        self._fanout = fanout_service

    # ------------------------------------------------------------------
    # OAuth 2.1 Dynamic Client Registration & Authorization
    # ------------------------------------------------------------------

    def oauth_metadata(self, issuer: str) -> dict[str, Any]:
        base = issuer.rstrip("/")
        return {
            "issuer": base,
            "authorization_endpoint": self.authorization_endpoint(issuer),
            "token_endpoint": f"{base}/oauth/token",
            "registration_endpoint": f"{base}/oauth/register",
            "response_types_supported": ["code"],
            "grant_types_supported": ["authorization_code"],
            "code_challenge_methods_supported": ["S256"],
            "scopes_supported": list(ALL_MCP_SCOPES),
            "token_endpoint_auth_methods_supported": ["none", "client_secret_post"],
        }

    def authorization_endpoint(self, issuer: str) -> str:
        base = (self._settings.web_origin or issuer).rstrip("/")
        return f"{base}/oauth/authorize"

    def consent_page_redirect(self, query: str) -> str | None:
        if not self._settings.web_origin:
            return None
        target = f"{self._settings.web_origin}/oauth/authorize"
        return f"{target}?{query}" if query else target

    def protected_resource_metadata(self, issuer: str) -> dict[str, Any]:
        base = issuer.rstrip("/")
        return {
            "resource": f"{base}/mcp",
            "authorization_servers": [base],
            "scopes_supported": list(ALL_MCP_SCOPES),
            "bearer_methods_supported": ["header"],
        }

    async def register_client(
        self,
        *,
        client_name: str,
        redirect_uris: list[str],
    ) -> dict[str, Any]:
        if not client_name.strip():
            raise ValidationError("client_name is required")
        if not redirect_uris:
            raise ValidationError("at least one redirect_uri is required")
        row = await self._repo.create_mcp_oauth_client(
            client_name=client_name.strip(),
            redirect_uris=redirect_uris,
        )
        return {
            "client_id": row.client_id,
            "client_name": row.client_name,
            "redirect_uris": row.redirect_uris,
            "token_endpoint_auth_method": "none",
            "grant_types": ["authorization_code"],
            "response_types": ["code"],
        }

    async def consent_preview(
        self,
        *,
        user_id: str,
        client_id: str,
        redirect_uri: str,
        requested_scopes: list[str],
    ) -> dict[str, Any]:
        client = await self._validate_client_redirect(client_id, redirect_uri)
        all_devices = await self._repo.list_devices_for_user(user_id)
        normal_devices = [
            {"id": d.id, "name": d.name, "platform": d.platform}
            for d in all_devices
            if d.mode_hint == "normal"
        ]
        requested = [s for s in requested_scopes if s in ALL_MCP_SCOPES] or list(DEFAULT_CHECKED_MCP_SCOPES)
        # Hard requirement: approvals:answer is NEVER pre-checked by default on consent screen.
        scopes_ui = [
            {
                "scope": s,
                "default_checked": s in DEFAULT_CHECKED_MCP_SCOPES and s in requested,
                "high_risk": s == "approvals:answer",
            }
            for s in ALL_MCP_SCOPES
        ]
        return {
            "client_id": client.client_id,
            "client_name": client.client_name,
            "redirect_uri": redirect_uri,
            "scopes": scopes_ui,
            "eligible_devices": normal_devices,
            "note": "Encrypted devices cannot be controlled via MCP and are not selectable.",
        }

    async def approve_authorization(
        self,
        *,
        user_id: str,
        client_id: str,
        redirect_uri: str,
        code_challenge: str,
        code_challenge_method: str,
        approved_scopes: list[str],
        device_ids: list[str],
    ) -> str:
        await self._validate_client_redirect(client_id, redirect_uri)
        if code_challenge_method != "S256" or len(code_challenge) < 43:
            raise ValidationError("valid S256 code_challenge is required")
        valid_scopes = [s for s in approved_scopes if s in ALL_MCP_SCOPES]
        if not valid_scopes:
            raise ValidationError("at least one valid MCP scope must be approved")

        # Validate device_ids: only user-owned normal-mode devices are allowed.
        user_devices = {d.id: d for d in await self._repo.list_devices_for_user(user_id)}
        filtered_devices: list[str] = []
        for did in device_ids:
            dev = user_devices.get(did)
            if dev is None:
                raise NotFoundError(f"device {did} not found")
            if dev.mode_hint == "encrypted":
                raise ForbiddenError(f"encrypted device {did} cannot be granted to MCP")
            filtered_devices.append(did)

        raw_code = generate_opaque_token("aamcpc_", 24)
        await self._repo.create_mcp_auth_code(
            code_hash=hash_secret_digest(raw_code),
            client_id=client_id,
            user_id=user_id,
            redirect_uri=redirect_uri,
            code_challenge=code_challenge,
            scopes=valid_scopes,
            device_ids=filtered_devices,
            expires_at=int(time.time()) + self._settings.mcp_auth_code_ttl_seconds,
        )
        return raw_code

    async def exchange_code(
        self,
        *,
        client_id: str,
        code: str,
        redirect_uri: str,
        code_verifier: str,
    ) -> dict[str, Any]:
        client = await self._validate_client_redirect(client_id, redirect_uri)
        consumed = await self._repo.consume_mcp_auth_code(hash_secret_digest(code))
        if consumed is None:
            raise UnauthenticatedError("invalid, expired, or already used authorization code")
        if consumed.client_id != client.client_id or consumed.redirect_uri != redirect_uri:
            raise UnauthenticatedError("authorization code client/redirect mismatch")
        if not verify_pkce_s256(code_verifier, consumed.code_challenge):
            raise UnauthenticatedError("PKCE code_verifier verification failed")

        raw_token = generate_opaque_token("aamcp_", 32)
        expires_in = self._settings.mcp_access_token_ttl_seconds
        grant = await self._repo.create_mcp_grant(
            user_id=consumed.user_id,
            client_id=client.client_id,
            client_name=client.client_name,
            scopes=consumed.scopes,
            device_ids=consumed.device_ids,
            access_token_hash=hash_secret_digest(raw_token),
            expires_at=int(time.time()) + expires_in,
        )
        await self._repo.record_audit(
            user_id=consumed.user_id,
            actor=f"user:{consumed.user_id}",
            action="mcp.grant.create",
            metadata={
                "grant_id": grant.id,
                "client_id": client.client_id,
                "scopes": grant.scopes,
                "device_ids": grant.device_ids,
            },
        )
        return {
            "access_token": raw_token,
            "token_type": "Bearer",
            "expires_in": expires_in,
            "scope": " ".join(grant.scopes),
            "grant_id": grant.id,
        }

    async def authenticate_token(self, raw_token: str) -> McpGrantRow:
        grant = await self._repo.get_active_mcp_grant_by_token_hash(hash_secret_digest(raw_token))
        if grant is None:
            raise UnauthenticatedError("invalid, expired, or revoked MCP token")
        owner = await self._repo.get_user_by_id(grant.user_id)
        if owner is None or owner.disabled:
            raise UnauthenticatedError("account is unavailable")
        return grant

    async def list_grants(self, user_id: str) -> list[dict[str, Any]]:
        rows = await self._repo.list_mcp_grants_for_user(user_id)
        return [
            {
                "id": g.id,
                "client_id": g.client_id,
                "client_name": g.client_name,
                "scopes": g.scopes,
                "device_ids": g.device_ids,
                "expires_at": g.expires_at,
                "revoked_at": g.revoked_at,
                "created_at": g.created_at,
            }
            for g in rows
        ]

    async def revoke_grant(self, *, user_id: str, grant_id: str) -> bool:
        revoked = await self._repo.revoke_mcp_grant(user_id=user_id, grant_id=grant_id)
        if revoked:
            await self._repo.record_audit(
                user_id=user_id,
                actor=f"user:{user_id}",
                action="mcp.grant.revoke",
                metadata={"grant_id": grant_id},
            )
        return revoked

    # ------------------------------------------------------------------
    # MCP Streamable HTTP JSON-RPC 2.0 Handler
    # ------------------------------------------------------------------

    async def handle_jsonrpc(self, *, grant: McpGrantRow, request: dict[str, Any]) -> dict[str, Any] | None:
        req_id = request.get("id")
        method = request.get("method")
        params = request.get("params") or {}

        if method == "notifications/initialized":
            return None

        if method == "initialize":
            return _rpc_result(
                req_id,
                {
                    "protocolVersion": MCP_PROTOCOL_VERSION,
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "agents-anywhere-v3", "version": "3.0.0"},
                },
            )

        if method == "tools/list":
            tools = [
                {
                    "name": t["name"],
                    "description": t["description"],
                    "inputSchema": t["inputSchema"],
                }
                for t in MCP_TOOLS_CATALOG
                if t["required_scope"] in grant.scopes
            ]
            return _rpc_result(req_id, {"tools": tools})

        if method == "tools/call":
            tool_name = str(params.get("name") or "")
            arguments = params.get("arguments") or {}
            if not isinstance(arguments, dict):
                return _rpc_error(req_id, -32602, "arguments must be an object")
            try:
                result_payload = await self._execute_tool(
                    grant=grant,
                    tool_name=tool_name,
                    arguments=arguments,
                )
            except (ForbiddenError, UnauthenticatedError) as exc:
                return _rpc_error(req_id, -32003, exc.message)
            except (NotFoundError, ValidationError, DeviceOfflineError) as exc:
                return _rpc_result(
                    req_id,
                    {
                        "content": [{"type": "text", "text": exc.message}],
                        "isError": True,
                    },
                )
            except Exception as exc:  # noqa: BLE001
                return _rpc_result(
                    req_id,
                    {
                        "content": [{"type": "text", "text": str(exc)}],
                        "isError": True,
                    },
                )
            return _rpc_result(
                req_id,
                {
                    "content": [{"type": "text", "text": json.dumps(result_payload, ensure_ascii=False)}],
                    "structuredContent": result_payload,
                    "isError": False,
                },
            )

        return _rpc_error(req_id, -32601, f"method not found: {method}")

    async def _execute_tool(
        self,
        *,
        grant: McpGrantRow,
        tool_name: str,
        arguments: dict[str, Any],
    ) -> dict[str, Any]:
        tool_spec = next((t for t in MCP_TOOLS_CATALOG if t["name"] == tool_name), None)
        if tool_spec is None:
            raise NotFoundError(f"unknown MCP tool: {tool_name}")

        required_scope = tool_spec["required_scope"]
        if required_scope not in grant.scopes:
            raise ForbiddenError(f"MCP grant lacks required scope '{required_scope}'")

        allowed_ids = set(grant.device_ids) if grant.device_ids else None
        actor = f"mcp:{grant.client_name}"

        if tool_name == "list_devices":
            all_devs = await self._repo.list_devices_for_user(grant.user_id)
            presences = await self._redis.get_presences([d.id for d in all_devs])
            query = str(arguments.get("query") or "").strip().lower()
            presence_filter = arguments.get("presence") if arguments.get("presence") in ("online", "offline") else None
            limit = _clamp_int(arguments.get("limit"), DEFAULT_DEVICES_LIMIT, 1, MAX_DEVICES_LIMIT)
            offset = _clamp_int(arguments.get("offset"), 0, 0, 100_000)
            visible: list[dict[str, Any]] = []
            for d in all_devs:
                if allowed_ids is not None and d.id not in allowed_ids:
                    continue
                pres = presences.get(d.id)
                mode = pres.mode_hint if pres is not None else d.mode_hint
                if mode == "encrypted":
                    continue
                presence_val = "online" if pres is not None else "offline"
                if presence_filter and presence_val != presence_filter:
                    continue
                platform_val = pres.platform if pres is not None else d.platform
                if query and query not in f"{d.id} {d.name} {platform_val}".lower():
                    continue
                visible.append(
                    {
                        "id": d.id,
                        "name": d.name,
                        "platform": platform_val,
                        "presence": presence_val,
                        "summary": pres.summary.model_dump() if (pres and pres.summary) else None,
                    }
                )
            page = visible[offset : offset + limit]
            has_more = offset + len(page) < len(visible)
            await self._repo.record_audit(user_id=grant.user_id, actor=actor, action="mcp.list_devices")
            out: dict[str, Any] = {
                "devices": page,
                "total": len(visible),
                "offset": offset,
                "limit": limit,
                "has_more": has_more,
            }
            if has_more:
                out["next_offset"] = offset + len(page)
            return out

        if tool_name == "list_sessions":
            limit = _clamp_int(
                arguments.get("limit") if arguments.get("limit") is not None else arguments.get("limit_per_device"),
                DEFAULT_SESSIONS_LIMIT,
                1,
                MAX_SESSIONS_LIMIT,
            )
            offset = _clamp_int(arguments.get("offset"), 0, 0, 100_000)
            agent_filter = str(arguments.get("agent") or "").strip().lower()
            cwd_filter = str(arguments.get("cwd") or "").strip().lower()
            query_filter = str(arguments.get("query") or "").strip().lower()
            state_filter = (
                str(arguments.get("state")).strip().lower()
                if arguments.get("state") in ("idle", "running", "waiting", "error")
                else ""
            )
            updated_after_ms = _parse_timestamp_ms(arguments.get("updated_after"))

            # Fetch enough per device to cover filters + offset cleanly without pulling unbounded history.
            has_filters = bool(agent_filter or cwd_filter or query_filter or state_filter or updated_after_ms is not None)
            fanout_limit = min(500, max(offset + limit, 100 if has_filters else offset + limit))
            req = ListSessionsRequest(
                device_ids=arguments.get("device_ids"),
                limit_per_device=fanout_limit,
            )
            resp = await self._fanout.list_sessions_once(
                user_id=grant.user_id,
                req=req,
                via="mcp",
                mcp_client=grant.client_name,
                allowed_device_ids=allowed_ids,
            )
            all_devs = await self._repo.list_devices_for_user(grant.user_id)
            dev_names = {d.id: d.name for d in all_devs}

            matched_sessions: list[dict[str, Any]] = []
            device_statuses: list[dict[str, Any]] = []
            for r in resp.results:
                dev_matched = 0
                if r.value and r.value.sessions:
                    for s in r.value.sessions:
                        if agent_filter and s.agent.lower() != agent_filter:
                            continue
                        if cwd_filter and cwd_filter not in s.cwd.lower():
                            continue
                        if state_filter and s.state.lower() != state_filter:
                            continue
                        if updated_after_ms is not None:
                            ts = _parse_timestamp_ms(s.updated_at)
                            if ts is None or ts < updated_after_ms:
                                continue
                        if query_filter:
                            hay = f"{s.title} {s.id} {s.cwd} {s.agent}".lower()
                            if query_filter not in hay:
                                continue
                        dev_matched += 1
                        matched_sessions.append(
                            {
                                "id": s.id,
                                "title": s.title,
                                "agent": s.agent,
                                "device_id": s.device_id,
                                "device_name": dev_names.get(s.device_id, s.device_id),
                                "cwd": s.cwd,
                                "state": s.state,
                                "unread": s.unread,
                                "pinned": s.pinned,
                                "updated_at": s.updated_at,
                            }
                        )
                status_entry: dict[str, Any] = {
                    "device_id": r.device_id,
                    "name": dev_names.get(r.device_id, r.device_id),
                    "status": r.status,
                    "matched_count": dev_matched,
                }
                if r.error:
                    status_entry["error"] = r.error.message
                device_statuses.append(status_entry)

            matched_sessions.sort(key=lambda item: _parse_timestamp_ms(item.get("updated_at")) or 0, reverse=True)
            page = matched_sessions[offset : offset + limit]
            has_more = offset + len(page) < len(matched_sessions)
            await self._repo.record_audit(user_id=grant.user_id, actor=actor, action="mcp.list_sessions")
            out_sessions: dict[str, Any] = {
                "sessions": page,
                "total": len(matched_sessions),
                "offset": offset,
                "limit": limit,
                "has_more": has_more,
                "devices": device_statuses,
            }
            if has_more:
                out_sessions["next_offset"] = offset + len(page)
            return out_sessions

        # Single-device tools: enforce ownership, grant device scope, normal mode, online state.
        device_id = str(arguments.get("device_id") or "")
        if not device_id:
            raise ValidationError("device_id is required")
        dev = await self._require_mcp_normal_online_device(
            grant=grant,
            device_id=device_id,
            allowed_ids=allowed_ids,
        )
        session_id = str(arguments.get("session_id") or "") or None
        rpc_method, rpc_payload = _map_tool_to_aap_sessions(tool_name, arguments)

        result = await self._routers.call_device_rpc(
            device_id=dev.id,
            service=AAP_SESSIONS_SERVICE_NAME,
            method=rpc_method,
            payload=rpc_payload,
            on_behalf_of=f"user:{grant.user_id}",
            via="mcp",
            mcp_client=grant.client_name,
            timeout=20.0 if tool_name == "send_message" else 10.0,
        )
        # Metadata-only audit log: NEVER record message/prompt text or tool output!
        await self._repo.record_audit(
            user_id=grant.user_id,
            actor=actor,
            action=f"mcp.{tool_name}",
            device_id=dev.id,
            session_id=session_id or _extract_session_id(result),
        )
        if tool_name == "read_session" and isinstance(result, dict):
            return _compact_read_session_result(
                device_id=dev.id,
                session_id=session_id or str(arguments["session_id"]),
                raw=result,
                arguments=arguments,
            )
        if tool_name == "create_session" and isinstance(result, dict) and isinstance(result.get("session"), dict):
            compact_sess = _compact_session_header(result["session"], dev.id)
            return {
                "device_id": dev.id,
                "session_id": compact_sess.get("id") if compact_sess else _extract_session_id(result),
                "session": compact_sess,
            }
        return result

    async def _require_mcp_normal_online_device(
        self,
        *,
        grant: McpGrantRow,
        device_id: str,
        allowed_ids: set[str] | None,
    ) -> DeviceRow:
        if allowed_ids is not None and device_id not in allowed_ids:
            raise ForbiddenError(f"device {device_id} is outside this MCP grant scope")
        dev = await self._repo.get_device(device_id)
        if dev is None or dev.user_id != grant.user_id:
            raise NotFoundError(f"device {device_id} not found")
        pres = await self._redis.get_presence(dev.id)
        effective_mode = pres.mode_hint if pres is not None else dev.mode_hint
        if effective_mode == "encrypted":
            raise ForbiddenError("encrypted devices cannot be accessed through MCP")
        if pres is None:
            raise DeviceOfflineError(f"device {dev.id} is offline")
        return dev

    async def _validate_client_redirect(self, client_id: str, redirect_uri: str) -> McpClientRow:
        client = await self._repo.get_mcp_oauth_client(client_id)
        if client is None:
            raise NotFoundError(f"MCP OAuth client {client_id} not found")
        if redirect_uri not in client.redirect_uris:
            raise ValidationError("redirect_uri is not registered for this MCP client")
        return client


def _map_tool_to_aap_sessions(tool_name: str, arguments: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    if tool_name == "read_session":
        max_turns = _clamp_int(
            arguments.get("max_turns") if arguments.get("max_turns") is not None else arguments.get("limit"),
            DEFAULT_READ_SESSION_TURNS,
            1,
            MAX_READ_SESSION_TURNS,
        )
        before_turn_seq = arguments.get("before_turn_seq")
        if isinstance(before_turn_seq, int) and not isinstance(before_turn_seq, bool) and before_turn_seq >= 1:
            return (
                "get_timeline",
                {
                    "session_id": str(arguments["session_id"]),
                    "before_turn_seq": before_turn_seq,
                    "max_turns": max_turns,
                },
            )
        return (
            "get_snapshot",
            {
                "session_id": str(arguments["session_id"]),
                "max_turns": max_turns,
            },
        )

    if tool_name == "create_session":
        payload = {
            "agent": str(arguments["agent"]),
            "cwd": str(arguments["cwd"]),
            "client_request_id": f"mcp_{secrets.token_hex(12)}",
        }
        if arguments.get("title"):
            payload["title"] = str(arguments["title"])
        return "create", payload

    if tool_name == "send_message":
        payload = {
            "session_id": str(arguments["session_id"]),
            "client_msg_id": f"mcp_{secrets.token_hex(12)}",
            "parts": [{"type": "text", "text": str(arguments["text"])}],
        }
        if arguments.get("delivery"):
            payload["delivery"] = str(arguments["delivery"])
        return "send", payload

    if tool_name == "stop_session":
        return "interrupt", {"session_id": str(arguments["session_id"])}

    if tool_name == "answer_approval":
        action_id = str(arguments.get("action_id") or arguments["decision"])
        payload = {
            "session_id": str(arguments["session_id"]),
            "interaction_id": str(arguments["approval_id"]),
            "action_id": action_id,
        }
        if arguments.get("reason") is not None:
            payload["input"] = str(arguments["reason"])
        return "interact", payload

    raise NotFoundError(f"unknown MCP tool: {tool_name}")


def _clamp_int(raw: Any, fallback: int, lo: int, hi: int) -> int:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return fallback
    return max(lo, min(hi, int(raw)))


def _parse_timestamp_ms(raw: Any) -> int | None:
    if isinstance(raw, (int, float)) and not isinstance(raw, bool):
        return int(raw)
    if not isinstance(raw, str) or not raw.strip():
        return None
    text = raw.strip()
    if text.isdigit():
        return int(text)
    try:
        dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        return int(dt.timestamp() * 1000)
    except ValueError:
        return None


def _truncate_text(text: str, max_chars: int) -> str:
    if len(text) <= max_chars:
        return text
    if max_chars <= 40:
        return text[: max(0, max_chars - 1)] + "…"
    omitted = len(text) - max_chars
    return f"{text[:max_chars]}… [truncated {omitted} chars]"


def _stringify_compact(val: Any, max_chars: int) -> str:
    if val is None:
        return ""
    raw = val if isinstance(val, str) else json.dumps(val, ensure_ascii=False)
    return _truncate_text(raw, max_chars)


def _compact_content_parts(parts: Any) -> str:
    if not isinstance(parts, list):
        return ""
    chunks: list[str] = []
    for part in parts:
        if not isinstance(part, dict):
            continue
        ptype = part.get("type")
        if ptype == "text" and isinstance(part.get("text"), str):
            chunks.append(part["text"])
        elif ptype == "snippet" and isinstance(part.get("text"), str):
            lang = part.get("language") if isinstance(part.get("language"), str) else ""
            chunks.append(f"```{lang}\n{part['text']}\n```")
        elif ptype == "file_ref" and isinstance(part.get("path"), str):
            chunks.append(f"[file: {part['path']}]")
        elif ptype == "attachment":
            chunks.append(f"[attachment: {part.get('name') or part.get('path') or 'file'}]")
    return "\n".join(chunks).strip()


def _compact_session_header(session: dict[str, Any] | None, device_id: str) -> dict[str, Any] | None:
    if not isinstance(session, dict):
        return None
    agent_raw = session.get("agent")
    agent = agent_raw.get("id") if isinstance(agent_raw, dict) else agent_raw
    out: dict[str, Any] = {
        "id": session.get("id"),
        "device_id": device_id,
        "title": session.get("title"),
        "agent": agent,
        "cwd": session.get("cwd") or "",
        "status": session.get("status") or "idle",
        "updated_at": session.get("updated_at") or session.get("created_at"),
    }
    if session.get("branch"):
        out["branch"] = session["branch"]
    if isinstance(session.get("turn_count"), int):
        out["turn_count"] = session["turn_count"]
    return out


def _compact_turn_for_mcp(
    turn: dict[str, Any],
    *,
    role: str,
    include_thinking: bool,
    include_tool_details: bool,
) -> dict[str, Any]:
    raw_items = turn.get("items") if isinstance(turn.get("items"), list) else []
    items: list[dict[str, Any]] = []
    tool_cap = DETAIL_TOOL_PREVIEW_CHARS if include_tool_details else SUMMARY_TOOL_PREVIEW_CHARS

    for item in raw_items:
        if not isinstance(item, dict):
            continue
        itype = item.get("type")
        if itype == "user":
            if role == "assistant":
                continue
            text = _compact_content_parts(item.get("parts"))
            cmd_obj = item.get("command")
            cmd = ""
            if isinstance(cmd_obj, dict) and cmd_obj.get("name"):
                cmd_args = f" {cmd_obj['args']}" if cmd_obj.get("args") else ""
                cmd = f"/{cmd_obj['name']}{cmd_args}"
            combined = "\n".join(p for p in (cmd, text) if p).strip()
            items.append({"type": "user", "text": _truncate_text(combined, MAX_TEXT_ITEM_CHARS)})
        elif itype == "message":
            if role == "user":
                continue
            text = _compact_content_parts(item.get("parts"))
            if text:
                items.append({"type": "assistant", "text": _truncate_text(text, MAX_TEXT_ITEM_CHARS)})
        elif itype == "thinking":
            if role == "user" or not include_thinking:
                continue
            text = item.get("text") if isinstance(item.get("text"), str) else ""
            if text.strip():
                items.append(
                    {
                        "type": "thinking",
                        "text": _truncate_text(text, DETAIL_TOOL_PREVIEW_CHARS if include_tool_details else 800),
                    }
                )
        elif itype == "tool":
            if role == "user":
                continue
            entry: dict[str, Any] = {
                "type": "tool",
                "title": item.get("title") or "tool",
                "kind": item.get("kind") or "other",
                "status": item.get("status") or "completed",
            }
            if "input" in item and item["input"] is not None:
                entry["input" if include_tool_details else "input_summary"] = _stringify_compact(
                    item["input"], tool_cap
                )
            if "output" in item and item["output"] is not None:
                entry["output" if include_tool_details else "output_preview"] = _stringify_compact(
                    item["output"], tool_cap
                )
            if isinstance(item.get("diffs"), list) and item["diffs"]:
                entry["changed_files"] = [
                    d["path"] for d in item["diffs"] if isinstance(d, dict) and isinstance(d.get("path"), str)
                ][:20]
            items.append(entry)
        elif itype == "notice":
            if role == "user":
                continue
            text = item.get("text") if isinstance(item.get("text"), str) else item.get("title")
            if isinstance(text, str) and text:
                items.append({"type": "notice", "kind": item.get("kind") or "info", "text": _truncate_text(text, 800)})

    out: dict[str, Any] = {
        "seq": turn.get("seq"),
        "id": turn.get("id"),
        "status": turn.get("status"),
        "items": items,
    }
    if turn.get("started_at"):
        out["started_at"] = turn["started_at"]
    if turn.get("ended_at"):
        out["ended_at"] = turn["ended_at"]
    return out


def _compact_read_session_result(
    *,
    device_id: str,
    session_id: str,
    raw: dict[str, Any],
    arguments: dict[str, Any],
) -> dict[str, Any]:
    role = arguments.get("role") if arguments.get("role") in ("user", "assistant") else "all"
    include_thinking = arguments.get("include_thinking") is True
    include_tool_details = arguments.get("include_tool_details") is True
    max_chars = _clamp_int(
        arguments.get("max_chars"),
        DEFAULT_READ_SESSION_MAX_CHARS,
        MIN_READ_SESSION_MAX_CHARS,
        MAX_READ_SESSION_MAX_CHARS,
    )

    raw_turns = [t for t in (raw.get("turns") or []) if isinstance(t, dict)]
    kept = [
        _compact_turn_for_mcp(
            t,
            role=role,
            include_thinking=include_thinking,
            include_tool_details=include_tool_details,
        )
        for t in raw_turns
    ]

    has_more = bool(raw.get("has_more"))
    truncated = False
    while len(kept) > 1 and len(json.dumps(kept, ensure_ascii=False)) > max_chars:
        kept = kept[1:]
        truncated = True
        has_more = True

    char_count = len(json.dumps(kept, ensure_ascii=False))
    if len(kept) == 1 and char_count > max_chars:
        single = dict(kept[0])
        raw_items = single.get("items") if isinstance(single.get("items"), list) else []
        per_item_cap = max(240, (max_chars - 400) // max(1, len(raw_items)))
        trimmed_items: list[dict[str, Any]] = []
        for it in raw_items:
            if not isinstance(it, dict):
                continue
            nxt = dict(it)
            for field in ("text", "input", "input_summary", "output", "output_preview"):
                if isinstance(nxt.get(field), str):
                    nxt[field] = _truncate_text(nxt[field], per_item_cap)
            trimmed_items.append(nxt)
        single["items"] = trimmed_items
        kept = [single]
        char_count = len(json.dumps(kept, ensure_ascii=False))
        truncated = True

    oldest_seq = kept[0].get("seq") if kept and isinstance(kept[0].get("seq"), int) else None
    hints: list[str] = []
    if has_more and oldest_seq is not None:
        hints.append(
            f"More older turns exist; call read_session with before_turn_seq={oldest_seq} to load earlier history."
        )
    if not include_tool_details:
        hints.append(
            "Tool payloads are summarized; pass include_tool_details=true with a smaller max_turns to inspect full output."
        )
    if truncated:
        hints.append(f"Response trimmed to stay within max_chars={max_chars}.")

    out: dict[str, Any] = {
        "device_id": device_id,
        "session_id": session_id,
        "turns": kept,
        "returned_turns": len(kept),
        "has_more": has_more,
        "truncated": truncated,
        "char_count": char_count,
        "max_chars": max_chars,
    }
    compact_sess = _compact_session_header(raw.get("session") if isinstance(raw.get("session"), dict) else None, device_id)
    if compact_sess is not None:
        out["session"] = compact_sess
    if isinstance(raw.get("interactions"), list) and raw["interactions"]:
        out["pending_interactions"] = raw["interactions"]
    if has_more and oldest_seq is not None:
        out["next_before_turn_seq"] = oldest_seq
    if hints:
        out["hint"] = " ".join(hints)
    return out


def _extract_session_id(result: dict[str, Any]) -> str | None:
    if isinstance(result.get("session"), dict) and result["session"].get("id"):
        return str(result["session"]["id"])
    raw = result.get("session_id") or result.get("id")
    return str(raw) if raw else None


def _rpc_result(req_id: Any, result: dict[str, Any]) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": req_id, "result": result}


def _rpc_error(req_id: Any, code: int, message: str) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}}
