from __future__ import annotations

import ast
from importlib.util import resolve_name
from pathlib import Path

from meshcall import get_service_warnings

from aa_control.rpc.chat_service import ChatRpcService
from aa_control.rpc.control_service import ControlRpcService
from scripts.export_contracts import build_artifacts

PACKAGE_ROOT = Path(__file__).parents[1] / "aa_control"


def _imports(path: Path) -> set[str]:
    modules: set[str] = set()
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            modules.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            package = ".".join(path.parent.relative_to(PACKAGE_ROOT.parent).parts)
            base = resolve_name("." * node.level + (node.module or ""), package)
            modules.add(base)
            modules.update(f"{base}.{alias.name}" for alias in node.names)
    return modules


def _violations(layer: str, forbidden: tuple[str, ...]) -> list[str]:
    files = sorted((PACKAGE_ROOT / layer).rglob("*.py"))
    assert len(files) > 0, f"expected non-empty Python layer under {PACKAGE_ROOT / layer}"
    result: list[str] = []
    for path in files:
        for module in sorted(_imports(path)):
            if module.startswith(forbidden):
                result.append(f"{path.relative_to(PACKAGE_ROOT)} -> {module}")
    return result


def test_core_does_not_depend_on_outer_layers() -> None:
    assert (
        _violations(
            "core",
            (
                "aa_control.api",
                "aa_control.rpc",
                "aa_control.infra",
                "aa_control.services",
                "fastapi",
                "starlette",
                "sqlalchemy",
                "redis",
                "meshcall",
            ),
        )
        == []
    )


def test_services_do_not_depend_on_fastapi_or_api() -> None:
    assert (
        _violations(
            "services",
            (
                "aa_control.api",
                "aa_control.rpc",
                "fastapi",
                "starlette",
            ),
        )
        == []
    )


def test_chat_application_has_no_transport_or_database_imports() -> None:
    assert (
        _violations(
            "services/chat",
            (
                "aa_control.infra",
                "sqlalchemy",
                "redis",
                "meshcall",
                "aa_control.api",
                "aa_control.rpc",
                "fastapi",
            ),
        )
        == []
    )


def test_meshcall_control_service_has_zero_strict_warnings() -> None:
    assert list(get_service_warnings(ControlRpcService)) == []


def test_meshcall_chat_service_has_zero_strict_warnings() -> None:
    assert list(get_service_warnings(ChatRpcService)) == []


def test_committed_contracts_match_code() -> None:
    for path, expected in build_artifacts().items():
        assert path.exists(), f"missing generated contract snapshot: {path}"
        assert path.read_text(encoding="utf-8") == expected, f"stale contract snapshot: {path}"


NEW_FILE_MAX_LINES = 1000
LEGACY_FILE_CEILINGS: dict[str, int] = {
    "infra/redis_store.py": 2930,
    "services/mcp_service.py": 2690,
    "core/models.py": 2130,
    "services/push_service.py": 1850,
    "infra/db/admin_repository.py": 1710,
    "services/auth_service.py": 1670,
    "services/assistant_service.py": 1540,
    "services/admin_service.py": 1400,
    "services/drive_service.py": 1400,
    "infra/router_pool.py": 1260,
    "core/config.py": 1200,
}


def test_no_new_mega_files_and_legacy_ratchet_ceilings() -> None:
    py_files = sorted(PACKAGE_ROOT.rglob("*.py"))
    assert len(py_files) > 30, (
        f"expected > 30 Python source files under {PACKAGE_ROOT}, got {len(py_files)}"
    )

    violations: list[str] = []
    for path in py_files:
        rel = path.relative_to(PACKAGE_ROOT).as_posix()
        line_count = len(path.read_text(encoding="utf-8").splitlines())
        ceiling = LEGACY_FILE_CEILINGS.get(rel, NEW_FILE_MAX_LINES)
        if line_count > ceiling:
            violations.append(
                f"{rel}: {line_count} lines exceeds ratchet ceiling of {ceiling} "
                "(extract a focused module instead of inflating this file)"
            )

    assert violations == [], "Server monolith ratchet violated:\n" + "\n".join(violations)
