from __future__ import annotations

from tests.ai_failure_hints import (
    FailedPytestCase,
    classify_pytest_failure,
    format_pytest_ai_hints,
)


def test_ai_failure_hints_silent_when_all_pass() -> None:
    assert format_pytest_ai_hints([]) == ""


def test_ai_failure_hints_routes_taxonomy_and_minimal_rerun() -> None:
    assert classify_pytest_failure(
        FailedPytestCase(
            nodeid="tests/test_architecture.py::test_no_new_mega_files_and_legacy_ratchet_ceilings",
            message="infra/redis_store.py exceeds ratchet ceiling",
        )
    ) == ["ARCH-GUARD"]
    assert classify_pytest_failure(
        FailedPytestCase(
            nodeid="tests/test_architecture.py::test_committed_contracts_match_code",
            message="stale contract snapshot: generated/control.json",
        )
    ) == ["CONTRACT-DRIFT"]
    assert classify_pytest_failure(
        FailedPytestCase(
            nodeid="tests/test_auth_and_devices.py::test_login_rotates_refresh",
            message="AssertionError: expected 200",
        )
    ) == ["BEHAVIOR-FAILURE"]

    rendered = format_pytest_ai_hints(
        [
            FailedPytestCase(
                nodeid="tests/test_architecture.py::test_core_does_not_depend_on_outer_layers",
                message="violation in core",
            ),
            FailedPytestCase(
                nodeid="tests/test_auth_and_devices.py::test_login_rotates_refresh",
                message="AssertionError: 401 != 200",
            ),
        ]
    )
    assert "[AI-FIX-HINT: ARCH-GUARD]" in rendered
    assert "[AI-FIX-HINT: BEHAVIOR-FAILURE]" in rendered
    assert (
        "Rerun failed only: MESHCALL_STRICT=1 uv run pytest -q "
        "tests/test_architecture.py tests/test_auth_and_devices.py"
    ) in rendered
