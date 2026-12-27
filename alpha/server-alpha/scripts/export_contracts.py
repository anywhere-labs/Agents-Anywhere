"""Export OpenAPI 3.1 schema and MeshCall ``aa.v3.Control`` contract snapshots (spec §8).

Run with ``MESHCALL_STRICT=1 uv run python scripts/export_contracts.py`` (or ``--check`` in CI).
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

os.environ.setdefault("MESHCALL_STRICT", "1")

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from meshcall import get_service_contract, get_service_warnings, render_contract  # noqa: E402

from aa_control.app import create_app  # noqa: E402
from aa_control.core.config import ControlSettings  # noqa: E402
from aa_control.rpc.chat_service import ChatRpcService  # noqa: E402
from aa_control.rpc.control_service import ControlRpcService  # noqa: E402


def build_artifacts() -> dict[Path, str]:
    warnings = get_service_warnings(ControlRpcService)
    if warnings:
        raise RuntimeError(f"MESHCALL_STRICT warnings on ControlRpcService: {warnings}")
    chat_warnings = get_service_warnings(ChatRpcService)
    if chat_warnings:
        raise RuntimeError(f"MESHCALL_STRICT warnings on ChatRpcService: {chat_warnings}")

    contract = get_service_contract(ControlRpcService)
    meshcall_json = render_contract([contract]).rstrip() + "\n"
    chat_contract = get_service_contract(ChatRpcService)
    chat_meshcall_json = render_contract([chat_contract]).rstrip() + "\n"

    cfg = ControlSettings(
        database_url="sqlite+aiosqlite:///:memory:",
        redis_url="redis://127.0.0.1:6379/0",
        secret_key="contract-export-dummy-secret",
    )
    app = create_app(
        settings=cfg,
        start_push_worker=False,
        start_drive_cleanup_worker=False,
        start_oidc_sync_worker=False,
        start_analytics_prewarm_worker=False,
    )
    openapi_json = json.dumps(app.openapi(), indent=2, sort_keys=True, ensure_ascii=False) + "\n"

    out_dir = ROOT / "generated"
    return {
        out_dir / "aa-v3-control.meshcall.json": meshcall_json,
        out_dir / "aa-chat-v1.meshcall.json": chat_meshcall_json,
        out_dir / "openapi.json": openapi_json,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Export or verify server-v3 OpenAPI & MeshCall contracts.")
    parser.add_argument("--check", action="store_true", help="Exit non-zero if committed snapshots are stale.")
    args = parser.parse_args()

    artifacts = build_artifacts()
    stale: list[Path] = []
    for path, content in artifacts.items():
        if args.check:
            current = path.read_text(encoding="utf-8") if path.exists() else None
            if current != content:
                stale.append(path)
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8")
            print(f"wrote {path.relative_to(ROOT)} ({len(content)} bytes)")

    if args.check:
        if stale:
            for p in stale:
                print(f"STALE CONTRACT: {p.relative_to(ROOT)}", file=sys.stderr)
            return 1
        print("all server-v3 contracts up to date")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
