"""A dispatched-but-unconfirmed message stays pending instead of failing."""

from agent_server.core.models import MessageCreateRequest, RpcResponsePayload
from agent_server.services.session_run import _pending_message_result


def payload() -> MessageCreateRequest:
    return MessageCreateRequest(content="继续", clientMessageId="msg-1")


def test_unknown_acceptance_is_reported_as_dispatching() -> None:
    result = _pending_message_result(
        {
            "ok": False,
            "code": "operation_outcome_unknown",
            "phase": "dispatching",
            "clientMessageId": "msg-1",
        },
        payload(),
    )

    assert isinstance(result, RpcResponsePayload)
    assert result.ok is True
    assert result.result["delivery"] == "dispatching"
    assert result.result["phase"] == "dispatching"
    assert result.result["messageAccepted"] is None
    assert result.result["resultUnknown"] is True
    assert result.result["clientMessageId"] == "msg-1"


def test_pending_dispatch_without_a_phase_is_still_pending() -> None:
    result = _pending_message_result(
        {"ok": False, "code": "operation_pending", "phase": "dispatching"},
        payload(),
    )

    assert isinstance(result, RpcResponsePayload)
    assert result.ok is True
    assert result.result["clientMessageId"] == "msg-1"


def test_confirmed_acceptance_is_not_reclassified() -> None:
    assert (
        _pending_message_result(
            {"ok": True, "messageAccepted": True, "clientMessageId": "msg-1"},
            payload(),
        )
        is None
    )


def test_confirmed_rejection_stays_a_failure() -> None:
    assert (
        _pending_message_result(
            {
                "ok": False,
                "code": "run_capacity",
                "messageAccepted": False,
                "message": "并发执行已达上限",
            },
            payload(),
        )
        is None
    )
