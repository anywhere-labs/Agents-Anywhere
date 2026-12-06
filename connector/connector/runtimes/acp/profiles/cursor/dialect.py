"""Cursor's differences from standard ACP, as hooks around the shared engine."""

from __future__ import annotations

from typing import Any

from acp import RequestError

from ...domain.definitions import AcpError
from ...domain.dialect import AcpDialect

#: Cursor answers every unauthenticated call with this JSON-RPC code.
AUTHENTICATION_REQUIRED = -32000

#: Cursor asks the client to accept the plan it just wrote. Without an answer
#: Cursor treats the plan as cancelled and ends the turn, which is why plans
#: used to stop right after being created.
PLAN_REQUEST = "cursor/create_plan"

#: The agent keeps ``mode=plan`` after writing a plan, so the client has to show
#: the plan and continue in the regular mode, as the Cursor IDE does.
CONTINUATION_TEXT = "继续"
REGULAR_MODE = "agent"


class CursorDialect(AcpDialect):
    """Sign-in wording plus Cursor's private plan request."""

    def __init__(self) -> None:
        self._plans: dict[str, dict] = {}
        self._continuations: set[str] = set()

    def classify_error(self, error, phase):
        if not isinstance(error, RequestError):
            return None
        # ``acp.RequestError`` keeps its text in ``args``; it has no ``message``.
        if error.code == AUTHENTICATION_REQUIRED and "authentication" in str(error).lower():
            return AcpError(
                "cursor_authentication_required",
                "Cursor 需要先登录：请在工作设备上运行 `agent login` 完成登录，再重试这个会话。",
            )
        return None

    async def extension_request(
        self, client: Any, method: str, params: dict
    ) -> dict | None:
        if method != PLAN_REQUEST:
            return None
        session_id = getattr(client, "current_session", None)
        plan = params.get("plan")
        if session_id and isinstance(plan, str) and plan.strip():
            self._plans[session_id] = {
                "toolCallId": params.get("toolCallId"),
                "name": params.get("name"),
                "plan": plan,
                "config": {"id": "mode", "value": REGULAR_MODE},
                "text": CONTINUATION_TEXT,
            }
            self._continuations.add(session_id)
        # Cursor's ACP plan request is an approval handshake; accepting it keeps
        # the plan editable by the agent instead of cancelling the turn.
        return {"outcome": {"outcome": "accepted"}}

    def take_plan_continuation(self, session_id: str) -> dict | None:
        """Return an accepted plan once so the turn can continue in agent mode."""
        if session_id not in self._continuations:
            return None
        self._continuations.discard(session_id)
        return self._plans.pop(session_id, None)
