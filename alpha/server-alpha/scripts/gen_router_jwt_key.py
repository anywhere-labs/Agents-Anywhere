#!/usr/bin/env python3
"""Generate an Ed25519 keypair for stateless MeshCall Router JWT authentication.

Prints ready-to-paste ``.env`` variables for ``server-v3`` and the matching
``jwt_issuers`` block to include in ``MESHCALL_ROUTER_AUTH``.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from aa_control.infra.router_jwt import generate_ed25519_keypair  # noqa: E402


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate Ed25519 JWT signing keys for AA v3 + meshcall-router.")
    parser.add_argument("--issuer", default="aa-control", help="JWT issuer name (default: aa-control)")
    parser.add_argument("--kid", default="k1", help="Key ID for rotation (default: k1)")
    parser.add_argument("--audience", default="meshcall", help="JWT audience (default: meshcall)")
    parser.add_argument("--max-ttl", type=int, default=3600, help="Max token TTL accepted by router (default: 3600)")
    args = parser.parse_args()

    private_seed, public_key = generate_ed25519_keypair()
    issuer_entry = {
        "issuer": args.issuer,
        "audience": args.audience,
        "max_ttl_seconds": args.max_ttl,
        "roles": ["client", "server"],
        "register": ["*"],
        "call": ["*"],
        "keys": [{"kid": args.kid, "public_key": public_key}],
    }

    print("# --- Paste into server-v3 .env (KEEP PRIVATE KEY SECRET) ---")
    print(f"AA_CONTROL_ROUTER_JWT_PRIVATE_KEY={private_seed}")
    print(f"AA_CONTROL_ROUTER_JWT_ISSUER={args.issuer}")
    print(f"AA_CONTROL_ROUTER_JWT_KID={args.kid}")
    print(f"AA_CONTROL_ROUTER_JWT_AUDIENCE={args.audience}")
    print()
    print("# --- Add to MESHCALL_ROUTER_AUTH JSON under top-level \"jwt_issuers\": [...] ---")
    print(json.dumps([issuer_entry], indent=2))


if __name__ == "__main__":
    main()
