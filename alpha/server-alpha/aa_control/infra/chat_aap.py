"""Only outbound device port for Chat. Never fetch a conversation or snapshot."""

from __future__ import annotations

from meshcall import MeshCallError
from pydantic import ValidationError

from aa_control.core.chat_rules import Acceptance, DeviceError, SessionInfo
from aa_control.core.errors import DeviceOfflineError, UpstreamUnavailableError
from aa_control.infra.router_pool import AAP_SESSIONS_SERVICE_NAME, RouterPoolPort


class ChatAAP:
    def __init__(self, pool: RouterPoolPort):
        self.pool = pool

    async def _call(self, device_id, uid, method, **payload):
        try:
            return await self.pool.call_device_rpc(
                device_id=device_id,
                service=AAP_SESSIONS_SERVICE_NAME,
                method=method,
                payload=payload,
                on_behalf_of=f"user:{uid}",
                via="chat",
                mcp_client="aa.chat.v1",
                timeout=15,
            )
        except DeviceOfflineError as exc:
            raise DeviceError("offline") from exc
        except MeshCallError as exc:
            details = exc.details if isinstance(exc.details, dict) else {}
            code = details.get("aap_code") or details.get("reason") or exc.code
            if code == "unimplemented" or (method == "get_session" and code == "mcp_forbidden"):
                code = "method_not_found"
            if code in ("instance_offline", "instance_unknown", "no_instances"):
                code = "offline"
            if code not in (
                "offline",
                "not_found",
                "interaction_closed",
                "permission_denied",
                "unsupported_capability",
                "busy",
                "invalid_argument",
                "method_not_found",
                "mcp_disabled",
            ):
                code = "unknown"
            raise DeviceError(code) from exc
        except (TimeoutError, UpstreamUnavailableError, OSError) as exc:
            raise DeviceError("unknown") from exc

    async def probe(self, did, uid, sid):
        raw = await self._call(did, uid, "get_session", session_id=sid)
        try:
            session = raw["session"]
            if session["id"] != sid:
                raise DeviceError("invalid_response")
            agent = session["agent"]

            def available(name):
                cap = session["capabilities"][name]
                # MultiAgentAapHub returns coldCapabilities until send wakes a sleeping runtime.
                can_wake = name == "send" and cap.get("reason") == "agent_not_running"
                return cap["supported"] is True and (cap["available"] is True or can_wake)

            return SessionInfo(
                id=sid,
                agent_id=agent["id"],
                agent_name=agent.get("title") or agent["id"],
                title=session["title"],
                cwd=session.get("cwd"),
                status=session["status"],
                send=available("send"),
                queue=available("queue"),
                steer=available("steer"),
                interrupt=available("interrupt"),
            )
        except (KeyError, TypeError, AttributeError, ValidationError) as exc:
            raise DeviceError("invalid_response") from exc

    async def send(self, did, uid, sid, client_id, prompt, delivery):
        result = await self._call(
            did,
            uid,
            "send",
            session_id=sid,
            client_msg_id=client_id,
            parts=[{"type": "text", "text": prompt}],
            delivery=delivery,
        )
        try:
            ack = Acceptance.model_validate(result)
        except ValidationError as exc:
            raise DeviceError("unknown") from exc
        if not (ack.queue_id if ack.outcome == "queued" else ack.turn_id and ack.item_id):
            raise DeviceError("unknown")
        return ack

    async def interrupt(self, did, uid, sid):
        await self._call(did, uid, "interrupt", session_id=sid)

    async def interact(self, did, uid, sid, iid, option, reason):
        extra = {"input": reason} if reason else {}
        res = await self._call(
            did, uid, "interact", session_id=sid, interaction_id=iid, action_id=option, **extra
        )
        if res.get("resolved") is not True:
            raise DeviceError("interaction_closed")
