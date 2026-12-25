"""AI-friendly failure-driven guidance formatter for Server Alpha pytest runs (Issue #13)."""

from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass

ARCH_PATTERN = re.compile(r"ratchet|ceiling|_violations|test_architecture\.py", re.IGNORECASE)
CONTRACT_PATTERN = re.compile(
    r"contract|export_contracts|generated/|MESHCALL_STRICT|test_committed_contracts",
    re.IGNORECASE,
)

HINTS: dict[str, tuple[str, ...]] = {
    "ARCH-GUARD": (
        "[AI-FIX-HINT: ARCH-GUARD]",
        "- DO NOT raise ratchet ceilings, weaken layer-boundary checks, or strip comments to compress lines.",
        "- DO inspect server-v3/AGENTS.md good examples and extract a focused service/infra/core module.",
    ),
    "CONTRACT-DRIFT": (
        "[AI-FIX-HINT: CONTRACT-DRIFT]",
        "- DO NOT hand-edit files under generated/ or weaken contract snapshots.",
        "- DO update the Pydantic/MeshCall source definition and run `MESHCALL_STRICT=1 uv run python scripts/export_contracts.py`.",
    ),
    "BEHAVIOR-FAILURE": (
        "[AI-FIX-HINT: BEHAVIOR-FAILURE]",
        "- Classify root cause before editing: (1) production regression -> fix root cause (never swallow errors or bypass security checks); (2) intentional contract change -> sync contracts & generated files; (3) refactor broke a test tied to deleted internals -> update assertions to external observable behavior and note why.",
    ),
}


@dataclass(frozen=True)
class FailedPytestCase:
    nodeid: str
    message: str


def _extract_file(nodeid: str) -> str:
    return nodeid.split("::", 1)[0].replace("\\", "/")


def classify_pytest_failure(failure: FailedPytestCase) -> list[str]:
    file_path = _extract_file(failure.nodeid)
    combined = f"{failure.nodeid}\n{failure.message}"
    categories: list[str] = []
    if file_path.endswith("test_architecture.py") or ARCH_PATTERN.search(combined):
        if CONTRACT_PATTERN.search(combined):
            categories.append("CONTRACT-DRIFT")
        else:
            categories.append("ARCH-GUARD")
    elif CONTRACT_PATTERN.search(combined):
        categories.append("CONTRACT-DRIFT")
    if not categories:
        categories.append("BEHAVIOR-FAILURE")
    return categories


def format_pytest_ai_hints(failures: Iterable[FailedPytestCase]) -> str:
    items = list(failures)
    if not items:
        return ""

    matched: set[str] = set()
    failed_files: list[str] = []
    seen_files: set[str] = set()
    for item in items:
        rel_file = _extract_file(item.nodeid)
        if rel_file and rel_file not in seen_files:
            seen_files.add(rel_file)
            failed_files.append(rel_file)
        matched.update(classify_pytest_failure(item))

    lines: list[str] = []
    for category in ("ARCH-GUARD", "CONTRACT-DRIFT", "BEHAVIOR-FAILURE"):
        if category in matched:
            lines.extend(HINTS[category])

    rerun = " ".join(failed_files[:8])
    suffix = f"  # (+{len(failed_files) - 8} more)" if len(failed_files) > 8 else ""
    lines.append(f"Rerun failed only: MESHCALL_STRICT=1 uv run pytest -q {rerun}{suffix}")
    return "\n".join(lines)
