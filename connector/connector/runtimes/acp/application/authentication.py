"""Runs the Agent CLI's own sign-in command and reports its progress.

The command opens the browser on the device and exits once the user finishes (or
refuses), so the runtime only needs to start it and expose the current state.
"""

from __future__ import annotations

import asyncio
import os
import subprocess
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime

from ..domain.definitions import LaunchDefinition

#: How long a sign-in command may wait for the browser authorization.
LOGIN_TIMEOUT_SECONDS = 900


def utc_timestamp() -> str:
    return datetime.now(UTC).isoformat()


def last_line(text: str) -> str | None:
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    return lines[-1] if lines else None


class AgentAuthentication:
    """One sign-in attempt per runtime, with a state the client can poll."""

    def __init__(
        self,
        prepare: Callable[[], Awaitable[LaunchDefinition]],
        *,
        timeout: float = LOGIN_TIMEOUT_SECONDS,
    ) -> None:
        self._prepare = prepare
        self._timeout = timeout
        self._state: dict | None = None
        self._task: asyncio.Task | None = None

    def state(self) -> dict | None:
        return dict(self._state) if self._state is not None else None

    async def start(self) -> dict:
        """Start the command unless an attempt is already running."""
        if self._task is not None and not self._task.done():
            return self.state() or {}
        launch = await self._prepare()
        self._state = {
            "state": "waiting",
            "startedAt": utc_timestamp(),
            "finishedAt": None,
            "message": None,
        }
        self._task = asyncio.create_task(self._run(launch))
        return self.state() or {}

    async def _run(self, launch: LaunchDefinition) -> None:
        environment = {**os.environ, **dict(launch.environment)}
        try:
            process = await asyncio.create_subprocess_exec(
                launch.executable,
                *launch.arguments,
                env=environment,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
            )
        except OSError as error:
            self._finish("failed", f"无法启动登录命令：{error}")
            return
        try:
            async with asyncio.timeout(self._timeout):
                output, _ = await process.communicate()
        except TimeoutError:
            process.kill()
            await process.wait()
            self._finish("failed", "登录等待超时，请在该设备上重新登录。")
            return
        if process.returncode == 0:
            self._finish("done", None)
        else:
            text = (output or b"").decode("utf-8", "replace")
            self._finish("failed", last_line(text) or "登录失败。")

    def _finish(self, state: str, message: str | None) -> None:
        self._state = {
            **(self._state or {}),
            "state": state,
            "finishedAt": utc_timestamp(),
            "message": message,
        }

    def cancel(self) -> None:
        if self._task is not None and not self._task.done():
            self._task.cancel()
