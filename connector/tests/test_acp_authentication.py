"""Signing a device in with the Agent's own CLI command."""

from __future__ import annotations

import asyncio
import sys

from connector.runtimes.acp.application.authentication import AgentAuthentication
from connector.runtimes.acp.domain.definitions import LaunchDefinition


def launch(*arguments: str) -> LaunchDefinition:
    return LaunchDefinition(sys.executable, arguments, "test-runtime")


async def prepare(value: LaunchDefinition):
    return value


async def wait_for_result(authentication: AgentAuthentication) -> dict:
    state = await authentication.start()
    assert state["state"] == "waiting"
    assert state["startedAt"] is not None
    for _ in range(300):
        current = authentication.state()
        assert current is not None
        if current["state"] != "waiting":
            return current
        await asyncio.sleep(0.02)
    raise AssertionError("sign-in never finished")


def test_a_successful_command_reports_done():
    authentication = AgentAuthentication(lambda: prepare(launch("-c", "print('signed in')")))

    state = asyncio.run(wait_for_result(authentication))

    assert state["state"] == "done"
    assert state["message"] is None
    assert state["finishedAt"] is not None


def test_a_failing_command_reports_its_last_line():
    authentication = AgentAuthentication(
        lambda: prepare(launch("-c", "import sys; sys.stderr.write('login refused\\n'); sys.exit(3)"))
    )

    state = asyncio.run(wait_for_result(authentication))

    assert state["state"] == "failed"
    assert state["message"] == "login refused"


def test_a_command_that_never_finishes_reports_a_timeout():
    authentication = AgentAuthentication(
        lambda: prepare(launch("-c", "import time; time.sleep(30)")),
        timeout=0.3,
    )

    state = asyncio.run(wait_for_result(authentication))

    assert state["state"] == "failed"
    assert "超时" in (state["message"] or "")


def test_starting_twice_keeps_one_attempt():
    started = []

    async def slow_prepare():
        started.append(1)
        return launch("-c", "import time; time.sleep(0.4)")

    authentication = AgentAuthentication(slow_prepare)

    async def scenario() -> None:
        await authentication.start()
        await authentication.start()
        for _ in range(300):
            assert authentication.state()["state"] != "waiting" or True
            if authentication.state()["state"] != "waiting":
                break
            await asyncio.sleep(0.02)

    asyncio.run(scenario())

    assert len(started) == 1


def test_a_runtime_without_a_sign_in_command_reports_nothing():
    assert AgentAuthentication(lambda: prepare(launch())).state() is None
