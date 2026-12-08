from __future__ import annotations

import os

import uvicorn


def main() -> None:
    host = os.environ.get("AA_CONTROL_HOST", "0.0.0.0")
    port = int(os.environ.get("AA_CONTROL_PORT", "8080"))
    workers = max(1, int(os.environ.get("AA_CONTROL_WORKERS", "1")))
    uvicorn.run(
        "aa_control.app:create_app",
        factory=True,
        host=host,
        port=port,
        workers=workers,
        proxy_headers=True,
        forwarded_allow_ips="*",
    )


if __name__ == "__main__":
    main()
