"""Long ACP turns are observed, never killed."""

import asyncio

from connector.runtimes.acp.application.sessions import _await_prompt


def test_a_prompt_outliving_the_threshold_completes():
    warnings = []

    async def prompt():
        await asyncio.sleep(0.05)
        return {"stopReason": "end_turn"}

    result = asyncio.run(
        _await_prompt(
            prompt(),
            session_id="s",
            operation_id="op",
            seconds=0.01,
            warn=lambda *args: warnings.append(args),
        )
    )

    assert result == {"stopReason": "end_turn"}
    assert len(warnings) == 1
    assert warnings[0][1] == "s"
    assert warnings[0][2] == "op"


def test_no_warning_when_the_prompt_finishes_first():
    warnings = []

    async def prompt():
        return {"stopReason": "end_turn"}

    async def run():
        result = await _await_prompt(
            prompt(),
            session_id="s",
            operation_id="op",
            seconds=10,
            warn=lambda *args: warnings.append(args),
        )
        # Give a stray watchdog a chance to fire before asserting.
        await asyncio.sleep(0.01)
        return result

    assert asyncio.run(run()) == {"stopReason": "end_turn"}
    assert warnings == []


def test_a_failing_prompt_still_raises():
    async def prompt():
        raise RuntimeError("boom")

    try:
        asyncio.run(
            _await_prompt(prompt(), session_id="s", operation_id="op", seconds=10)
        )
    except RuntimeError as error:
        assert str(error) == "boom"
    else:
        raise AssertionError("expected the prompt failure to propagate")


def test_zero_threshold_disables_the_watchdog():
    warnings = []

    async def prompt():
        await asyncio.sleep(0.02)
        return {"stopReason": "end_turn"}

    asyncio.run(
        _await_prompt(
            prompt(),
            session_id="s",
            operation_id="op",
            seconds=0,
            warn=lambda *args: warnings.append(args),
        )
    )

    assert warnings == []
