"""Cursor's private plan request and the continuation it unlocks."""

import asyncio
from types import SimpleNamespace

import pytest
from acp import RequestError

from connector.runtimes.acp.application.sessions import SessionService
from connector.runtimes.acp.infrastructure.acp.callbacks import Callbacks
from connector.runtimes.acp.infrastructure.acp.client import AgentClient
from connector.runtimes.acp.profiles.cursor.dialect import CursorDialect

SESSION = "sess-test"
NATIVE = "native-test"


def client(session_id=SESSION):
    return SimpleNamespace(current_session=session_id)


def plan_params(**overrides):
    params = {
        "toolCallId": "call-1",
        "name": "五条回复",
        "plan": "# 计划\n\n一、二、三。\n",
    }
    params.update(overrides)
    return params


def test_plan_request_is_accepted_and_kept_for_continuation():
    dialect = CursorDialect()

    answer = asyncio.run(
        dialect.extension_request(client(), "cursor/create_plan", plan_params())
    )

    assert answer == {"outcome": {"outcome": "accepted"}}
    plan = dialect.take_plan_continuation(SESSION)
    assert plan["toolCallId"] == "call-1"
    assert plan["plan"].startswith("# 计划")
    assert plan["config"] == {"id": "mode", "value": "agent"}
    assert plan["text"] == "继续"
    assert dialect.take_plan_continuation(SESSION) is None


def test_other_private_requests_stay_unsupported():
    dialect = CursorDialect()

    assert asyncio.run(
        dialect.extension_request(client(), "cursor/ask_question", {"question": "?"})
    ) is None


def test_plan_without_content_is_accepted_but_not_continued():
    dialect = CursorDialect()

    answer = asyncio.run(
        dialect.extension_request(
            client(), "cursor/create_plan", plan_params(plan="   ")
        )
    )

    assert answer == {"outcome": {"outcome": "accepted"}}
    assert dialect.take_plan_continuation(SESSION) is None


def test_plan_without_an_active_session_is_not_recorded():
    dialect = CursorDialect()

    answer = asyncio.run(
        dialect.extension_request(
            client(None), "cursor/create_plan", plan_params()
        )
    )

    assert answer == {"outcome": {"outcome": "accepted"}}
    assert dialect.take_plan_continuation(SESSION) is None


def test_callbacks_offer_private_requests_to_the_handler():
    async def handler(method, params):
        return {"outcome": {"outcome": "accepted"}}

    callbacks = Callbacks(None, None, handler)

    assert asyncio.run(callbacks.ext_method("cursor/create_plan", {})) == {
        "outcome": {"outcome": "accepted"}
    }


def test_callbacks_keep_unhandled_requests_unsupported():
    async def handler(method, params):
        return None

    callbacks = Callbacks(None, None, handler)

    with pytest.raises(RequestError):
        asyncio.run(callbacks.ext_method("cursor/ask_question", {}))


def test_callbacks_without_a_handler_keep_requests_unsupported():
    callbacks = Callbacks(None, None)

    with pytest.raises(RequestError):
        asyncio.run(callbacks.ext_method("cursor/create_plan", {}))


def test_continuation_switches_mode_and_submits_one_message():
    class RecordingClient:
        def __init__(self):
            self.configures = []

        async def configure(self, session_id, key, value):
            self.configures.append((session_id, key, value))

    submitted = []

    async def submit(session_id, message_id, content):
        submitted.append((session_id, message_id, content))

    service = object.__new__(SessionService)
    service.submit = submit
    context = {"client": RecordingClient(), "agentSessionId": NATIVE}
    plan = {
        "toolCallId": "call-9",
        "config": {"id": "mode", "value": "agent"},
        "text": "继续",
    }

    asyncio.run(service._continue_after_plan(context, SESSION, plan))

    # The Agent knows its native session id, not AA's.
    assert context["client"].configures == [(NATIVE, "mode", "agent")]
    assert submitted == [(SESSION, "plan-continuation-call-9", "继续")]


def test_continuation_is_looked_up_by_the_native_session_id():
    dialect = CursorDialect()
    asyncio.run(
        dialect.extension_request(client(NATIVE), "cursor/create_plan", plan_params())
    )
    service = object.__new__(SessionService)
    context = {"client": SimpleNamespace(dialect=dialect), "agentSessionId": NATIVE}

    plan = service._take_plan_continuation(context)

    assert plan["toolCallId"] == "call-1"
    assert service._take_plan_continuation(context) is None


def test_continuation_is_skipped_without_a_matching_native_session_id():
    dialect = CursorDialect()
    asyncio.run(
        dialect.extension_request(client(NATIVE), "cursor/create_plan", plan_params())
    )
    service = object.__new__(SessionService)

    assert (
        service._take_plan_continuation(
            {"client": SimpleNamespace(dialect=dialect), "agentSessionId": "native-other"}
        )
        is None
    )
    assert (
        service._take_plan_continuation({"client": SimpleNamespace(dialect=dialect)})
        is None
    )


def test_client_answers_private_requests_before_the_sdk_router():
    dialect = CursorDialect()
    agent_client = object.__new__(AgentClient)
    agent_client.dialect = dialect
    agent_client.current_session = NATIVE

    routed = []

    class Router:
        async def __call__(self, method, params, is_notification):
            routed.append(method)
            return {"routed": True}

    class Connection:
        _handler = Router()

    class Side:
        _conn = Connection()

    agent_client._accept_agent_extensions(Side())

    # Cursor's method has no ``_`` prefix, so the SDK router would reject it.
    answer = asyncio.run(
        Side._conn._handler("cursor/create_plan", plan_params(), False)
    )
    assert answer == {"outcome": {"outcome": "accepted"}}
    assert routed == []

    # Everything else still reaches the SDK router.
    answer = asyncio.run(Side._conn._handler("session/request_permission", {}, False))
    assert answer == {"routed": True}
    assert routed == ["session/request_permission"]

    # The accepted plan is ready for the turn to continue.
    assert dialect.take_plan_continuation(NATIVE)["toolCallId"] == "call-1"


def test_client_without_a_router_is_left_alone():
    agent_client = object.__new__(AgentClient)
    agent_client.dialect = CursorDialect()

    agent_client._accept_agent_extensions(SimpleNamespace(_conn=None))


def test_continuation_without_text_does_not_submit():
    class RecordingClient:
        async def configure(self, session_id, key, value):
            self.failed = True

    submitted = []

    async def submit(session_id, message_id, content):
        submitted.append((session_id, message_id, content))

    service = object.__new__(SessionService)
    service.submit = submit

    asyncio.run(
        service._continue_after_plan(
            {"client": RecordingClient(), "agentSessionId": NATIVE},
            SESSION,
            {"config": {"id": "mode", "value": "agent"}},
        )
    )

    assert submitted == []
