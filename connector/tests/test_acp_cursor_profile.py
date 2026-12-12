"""Cursor's installed CLI: launch assembly, version parsing and sign-in errors."""

from __future__ import annotations

import asyncio
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest
from acp import RequestError

from connector.runtimes.acp.domain.definitions import AcpError, LaunchDefinition
from connector.runtimes.acp.profiles.cursor import definition as cursor_definition
from connector.runtimes.acp.profiles.cursor.definition import (
    CURSOR,
    build_entry,
    read_version,
)
from connector.runtimes.acp.profiles.cursor.dialect import CursorDialect


def install_tree(root: Path, *builds: tuple[str, bool, bool]) -> Path:
    """A shim next to ``versions/<build>/{node.exe,index.js}``, like the installer."""
    shim = root / "cursor-agent.cmd"
    shim.write_text("@echo off\n", encoding="utf-8")
    for name, with_node, with_entry in builds:
        build = root / "versions" / name
        build.mkdir(parents=True)
        if with_node:
            (build / "node.exe").write_bytes(b"")
        if with_entry:
            (build / "index.js").write_bytes(b"")
    return shim


def context(values: dict | None = None) -> SimpleNamespace:
    return SimpleNamespace(config=SimpleNamespace(values=values or {}), definition=CURSOR)


def test_build_entry_prefers_the_newest_installed_build(tmp_path):
    shim = install_tree(
        tmp_path,
        ("2026.11.30-abc0123", True, True),
        ("2026.12.04-3564be9", True, True),
    )

    node, entry = build_entry(shim)

    assert node == shim.parent / "versions" / "2026.12.04-3564be9" / "node.exe"
    assert entry == shim.parent / "versions" / "2026.12.04-3564be9" / "index.js"


def test_build_entry_skips_builds_that_are_missing_a_file(tmp_path):
    shim = install_tree(
        tmp_path,
        ("2026.11.30-abc0123", True, True),
        ("2026.12.04-3564be9", True, False),
    )

    node, _ = build_entry(shim)

    assert node == shim.parent / "versions" / "2026.11.30-abc0123" / "node.exe"


def test_build_entry_ignores_installer_scratch_directories(tmp_path):
    shim = install_tree(tmp_path, ("2026.12.04-3564be9", True, True))
    (shim.parent / "versions" / "staging").mkdir()

    node, _ = build_entry(shim)

    assert node == shim.parent / "versions" / "2026.12.04-3564be9" / "node.exe"


def test_build_entry_accepts_a_shim_inside_one_build_directory(tmp_path):
    """A ``cliPath`` may point at the copy a GUI app keeps for its own agent."""
    build = tmp_path / "versions" / "2026.12.04-3564be9"
    build.mkdir(parents=True)
    (build / "node.exe").write_bytes(b"")
    (build / "index.js").write_bytes(b"")
    shim = build / "cursor-agent.cmd"
    shim.write_text("@echo off\n", encoding="utf-8")

    node, entry = build_entry(shim)

    assert node == build / "node.exe"
    assert entry == build / "index.js"


def test_build_entry_reports_a_shim_without_its_versions_directory(tmp_path):
    """A half-removed install or a foreign ``cliPath`` must not raise a traceback."""
    shim = tmp_path / "cursor-agent.cmd"
    shim.write_text("@echo off\n", encoding="utf-8")

    with pytest.raises(AcpError) as error:
        build_entry(shim)

    assert error.value.code == "cursor_cli_incomplete"
    assert "重新安装" in str(error.value)


def test_build_entry_reports_an_install_without_a_complete_build(tmp_path):
    shim = install_tree(tmp_path, ("2026.12.04-3564be9", True, False))

    with pytest.raises(AcpError) as error:
        build_entry(shim)

    assert error.value.code == "cursor_cli_incomplete"


def test_read_version_returns_the_last_non_empty_line(tmp_path, monkeypatch):
    def run(*_args, **_kwargs):
        return SimpleNamespace(stdout="\n2026.12.04-3564be9\n")

    monkeypatch.setattr(subprocess, "run", run)

    assert read_version(Path("node.exe"), Path("index.js")) == "2026.12.04-3564be9"


def test_read_version_tolerates_a_failing_check(tmp_path, monkeypatch):
    """``--version`` may exit non-zero; the release id then falls back later."""

    def run(*_args, **kwargs):
        assert kwargs["check"] is False
        return SimpleNamespace(stdout="2026.12.04-3564be9\n")

    monkeypatch.setattr(subprocess, "run", run)

    assert read_version(Path("node.exe"), Path("index.js")) == "2026.12.04-3564be9"


@pytest.mark.parametrize("failure", [OSError("no node"), subprocess.TimeoutExpired("node", 60)])
def test_read_version_falls_back_to_unknown(monkeypatch, failure):
    def run(*_args, **_kwargs):
        raise failure

    monkeypatch.setattr(subprocess, "run", run)

    assert read_version(Path("node.exe"), Path("index.js")) == "unknown"


def test_prepare_launch_assembles_the_bundled_node_command(monkeypatch):
    monkeypatch.setattr(cursor_definition, "sys", SimpleNamespace(platform="win32"))
    node = Path("C:/cursor-agent/node.exe")
    entry = Path("C:/cursor-agent/index.js")
    monkeypatch.setattr(
        cursor_definition,
        "resolve_executable",
        lambda _definition, _values: Path("C:/cursor-agent/cursor-agent.cmd"),
    )
    monkeypatch.setattr(cursor_definition, "build_entry", lambda _shim: (node, entry))
    monkeypatch.setattr(cursor_definition, "read_version", lambda _node, _entry: "2026.12.04-3564be9")

    launch = asyncio.run(cursor_definition.prepare_launch(context())())

    # ``str(Path)`` uses the running platform's separators, so the expectation
    # is built from the same paths instead of a hard-coded Windows string.
    assert launch == LaunchDefinition(
        str(node),
        (str(entry), "acp"),
        "cursor-2026.12.04-3564be9",
    )


@pytest.mark.parametrize("platform", ["linux", "darwin"])
def test_prepare_launch_keeps_the_shared_launcher_off_windows(monkeypatch, platform):
    """macOS and Linux run the installer's shim directly, so both share the launcher."""
    monkeypatch.setattr(cursor_definition, "sys", SimpleNamespace(platform=platform))
    shared = LaunchDefinition("/usr/bin/cursor-agent", ("acp",), "cursor-1.0")
    calls = []

    def local_launch(definition, values):
        calls.append((definition, values))
        return shared

    monkeypatch.setattr(cursor_definition, "local_launch", local_launch)

    launch = asyncio.run(cursor_definition.prepare_launch(context({"cliPath": "/x"}))())

    assert launch is shared
    assert calls == [(CURSOR, {"cliPath": "/x"})]


def test_cursor_launches_the_hidden_acp_subcommand():
    assert CURSOR.runtime_type == "cursor"
    assert CURSOR.arguments == ("acp",)
    assert CURSOR.native_inventory is True


def test_force_permission_starts_cursor_with_force(monkeypatch):
    monkeypatch.setattr(cursor_definition, "sys", SimpleNamespace(platform="win32"))
    node = Path("C:/cursor-agent/node.exe")
    entry = Path("C:/cursor-agent/index.js")
    monkeypatch.setattr(
        cursor_definition,
        "resolve_executable",
        lambda _definition, _values: Path("C:/cursor-agent/cursor-agent.cmd"),
    )
    monkeypatch.setattr(cursor_definition, "build_entry", lambda _shim: (node, entry))
    monkeypatch.setattr(cursor_definition, "read_version", lambda _node, _entry: "2026.12.04-3564be9")

    launch = asyncio.run(
        cursor_definition.prepare_launch(context({"permissionMode": "force"}))()
    )

    # ``--force`` is a CLI flag: it must precede the ``acp`` subcommand.
    assert launch == LaunchDefinition(
        str(node),
        (str(entry), "--force", "acp"),
        "cursor-2026.12.04-3564be9",
    )


def test_force_permission_reaches_the_shared_launcher_off_windows(monkeypatch):
    monkeypatch.setattr(cursor_definition, "sys", SimpleNamespace(platform="darwin"))
    arguments = []

    def local_launch(definition, _values):
        arguments.append(definition.arguments)
        return LaunchDefinition("/usr/bin/cursor-agent", definition.arguments, "cursor-1.0")

    monkeypatch.setattr(cursor_definition, "local_launch", local_launch)

    asyncio.run(
        cursor_definition.prepare_launch(context({"permissionMode": "force"}))()
    )

    assert arguments == [("--force", "acp")]


def test_default_permission_keeps_tool_approvals(monkeypatch):
    monkeypatch.setattr(cursor_definition, "sys", SimpleNamespace(platform="darwin"))
    arguments = []

    def local_launch(definition, _values):
        arguments.append(definition.arguments)
        return LaunchDefinition("/usr/bin/cursor-agent", definition.arguments, "cursor-1.0")

    monkeypatch.setattr(cursor_definition, "local_launch", local_launch)

    asyncio.run(cursor_definition.prepare_launch(context({}))())

    assert arguments == [("acp",)]


def test_login_never_gets_the_permission_flag(monkeypatch):
    monkeypatch.setattr(cursor_definition, "sys", SimpleNamespace(platform="darwin"))
    arguments = []

    def local_launch(definition, _values):
        arguments.append(definition.arguments)
        return LaunchDefinition("/usr/bin/cursor-agent", definition.arguments, "cursor-1.0")

    monkeypatch.setattr(cursor_definition, "local_launch", local_launch)
    login = CURSOR.login_definition()
    assert login is not None
    login_context = SimpleNamespace(
        config=SimpleNamespace(values={"permissionMode": "force"}), definition=login
    )

    asyncio.run(login.prepare_launch(login_context)())

    assert arguments == [("login",)]


def test_instance_schema_exposes_the_permission_mode():
    schema = CURSOR.instance_schema()

    assert set(schema.schema["properties"]) == {"cliPath", "permissionMode"}
    assert schema.schema["properties"]["permissionMode"]["enum"] == ["ask", "force"]
    assert schema.schema["additionalProperties"] is False
    assert schema.defaults == {"permissionMode": "ask"}
    assert schema.ui_schema["order"] == ["cliPath", "permissionMode"]


def test_cursor_login_definition_reuses_the_launcher_with_login_arguments():
    login = CURSOR.login_definition()

    assert login is not None
    assert login.arguments == ("login",)
    # Signing in must not run the ACP health check or read the version again.
    assert login.check is None
    assert login.version is None
    assert login.prepare_launch is CURSOR.prepare_launch
    assert CURSOR.runtime_type == login.runtime_type


def test_cursor_dialect_rewrites_the_sign_in_error():
    error = CursorDialect().classify_error(RequestError(-32000, "Authentication required"), "open")

    assert isinstance(error, AcpError)
    assert error.code == "cursor_authentication_required"
    assert "agent login" in str(error)


@pytest.mark.parametrize(
    ("request_error", "phase"),
    [
        (RequestError(-32000, "Internal category unavailable"), "open"),
        (RequestError(-32603, "Authentication required"), "open"),
        (RequestError(-32603, "boom"), "prompt"),
    ],
)
def test_cursor_dialect_leaves_other_errors_to_the_shared_engine(request_error, phase):
    assert CursorDialect().classify_error(request_error, phase) is None


def test_cursor_dialect_ignores_errors_that_are_not_requests():
    assert CursorDialect().classify_error(RuntimeError("Authentication required"), "open") is None
