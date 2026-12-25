"""Pure domain rules for v3 Port Previews (spec §5).

Covers:
- Three-tier effective preview policy resolution:
  1. Global server config (`preview_enabled`, `preview_public_enabled`, defaults)
  2. User entitlements (`aa.preview_allow_private`, `aa.preview_allow_public`,
     `aa.preview_max_active`, `aa.preview_max_ttl_minutes`)
  3. Admin per-user policy overrides (`preview_policies` table)
- Subdomain generation & host extraction (`<subdomain>.<preview_domain>`)
- Host-only `__Host-aa_preview` cookie signing & verification bound to `(preview_id, user_id, subdomain)`
"""

from __future__ import annotations

import re
import secrets
import time
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from aa_control.core.auth import create_access_token, verify_access_token
from aa_control.core.entitlements import EntitlementSet

PREVIEW_COOKIE_NAME = "__Host-aa_preview"
PREVIEW_SUBDOMAIN_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"
_SUBDOMAIN_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")


@dataclass(frozen=True)
class PreviewPolicyDefaults:
    enabled: bool = False
    public_enabled: bool = False
    default_allow_private: bool = True
    default_allow_public: bool = False
    default_max_active: int = 5
    default_ttl_minutes: int = 60
    default_max_ttl_minutes: int = 240


@dataclass(frozen=True)
class PreviewPolicyOverride:
    allow_private: bool | None = None
    allow_public: bool | None = None
    max_active: int | None = None
    max_ttl_minutes: int | None = None


@dataclass(frozen=True)
class EffectivePreviewPolicy:
    enabled: bool
    allow_private: bool
    allow_public: bool
    max_active: int
    default_ttl_minutes: int
    max_ttl_minutes: int
    source: str


def resolve_preview_policy(
    *,
    defaults: PreviewPolicyDefaults,
    entitlements: Mapping[str, Any] | None = None,
    override: PreviewPolicyOverride | None = None,
) -> EffectivePreviewPolicy:
    """Resolve effective per-user preview permissions across global -> entitlement -> admin override."""
    if not defaults.enabled:
        return EffectivePreviewPolicy(
            enabled=False,
            allow_private=False,
            allow_public=False,
            max_active=0,
            default_ttl_minutes=defaults.default_ttl_minutes,
            max_ttl_minutes=defaults.default_max_ttl_minutes,
            source="global_disabled",
        )

    ent = EntitlementSet.from_mapping(entitlements)
    allow_private = defaults.default_allow_private
    allow_public = defaults.default_allow_public and defaults.public_enabled
    max_active = defaults.default_max_active
    max_ttl = defaults.default_max_ttl_minutes
    source = "default"

    ent_priv = ent.preview_allow_private()
    ent_pub = ent.preview_allow_public()
    ent_active = ent.preview_max_active()
    ent_ttl = ent.preview_max_ttl_minutes()
    if any(v is not None for v in (ent_priv, ent_pub, ent_active, ent_ttl)):
        source = "entitlement"
        if ent_priv is not None:
            allow_private = ent_priv
        if ent_pub is not None:
            allow_public = ent_pub and defaults.public_enabled
        if ent_active is not None:
            max_active = ent_active
        if ent_ttl is not None and ent_ttl > 0:
            max_ttl = ent_ttl

    if override is not None:
        if any(
            v is not None
            for v in (
                override.allow_private,
                override.allow_public,
                override.max_active,
                override.max_ttl_minutes,
            )
        ):
            source = "admin_override"
        if override.allow_private is not None:
            allow_private = override.allow_private
        if override.allow_public is not None:
            # Admin explicit override is still bounded by the global public kill-switch.
            allow_public = override.allow_public and defaults.public_enabled
        if override.max_active is not None:
            max_active = max(0, override.max_active)
        if override.max_ttl_minutes is not None and override.max_ttl_minutes > 0:
            max_ttl = override.max_ttl_minutes

    default_ttl = min(defaults.default_ttl_minutes, max_ttl)
    return EffectivePreviewPolicy(
        enabled=True,
        allow_private=allow_private,
        allow_public=allow_public,
        max_active=max(0, max_active),
        default_ttl_minutes=max(1, default_ttl),
        max_ttl_minutes=max(1, max_ttl),
        source=source,
    )


def generate_preview_subdomain(length: int = 12) -> str:
    """Generate an unguessable lowercase DNS label for a preview subdomain."""
    return "p-" + "".join(secrets.choice(PREVIEW_SUBDOMAIN_ALPHABET) for _ in range(max(8, length)))


def extract_preview_subdomain(host: str, preview_domain: str) -> str | None:
    """Extract the single-label subdomain from ``Host`` matching ``<subdomain>.<preview_domain>``."""
    cleaned_host = host.strip().lower().split(":", 1)[0].rstrip(".")
    cleaned_domain = preview_domain.strip().lower().lstrip(".").rstrip(".")
    if not cleaned_host or not cleaned_domain:
        return None
    suffix = f".{cleaned_domain}"
    if not cleaned_host.endswith(suffix):
        return None
    sub = cleaned_host[: -len(suffix)]
    if not sub or "." in sub or not _SUBDOMAIN_RE.match(sub):
        return None
    return sub


def build_preview_url(*, subdomain: str, preview_domain: str, scheme: str = "https") -> str:
    cleaned_domain = preview_domain.strip().lower().lstrip(".").rstrip(".")
    return f"{scheme}://{subdomain}.{cleaned_domain}"


def sign_preview_cookie(
    *,
    secret_key: str,
    preview_id: str,
    user_id: str,
    subdomain: str,
    expires_at_unix: int,
) -> str:
    ttl = max(1, expires_at_unix - int(time.time()))
    return create_access_token(
        secret_key=secret_key,
        user_id=user_id,
        expires_in=ttl,
        token_type="preview_cookie",
        extra={
            "pid": preview_id,
            "sub_domain": subdomain.lower(),
        },
    )


def extract_verified_preview_cookie_user(
    *,
    secret_key: str,
    cookie_value: str,
    expected_preview_id: str,
    expected_subdomain: str,
) -> str | None:
    """Verify preview cookie signature, expiry, preview_id, and subdomain; return authenticated user_id."""
    payload = verify_access_token(
        secret_key=secret_key,
        token=cookie_value,
        expected_type="preview_cookie",
    )
    if payload is None:
        return None
    if (
        payload.get("pid") != expected_preview_id
        or str(payload.get("sub_domain") or "").lower() != expected_subdomain.lower()
    ):
        return None
    sub = payload.get("sub")
    return str(sub) if isinstance(sub, str) and sub else None


def verify_preview_cookie(
    *,
    secret_key: str,
    cookie_value: str,
    expected_preview_id: str,
    expected_subdomain: str,
    expected_user_id: str,
) -> bool:
    user_id = extract_verified_preview_cookie_user(
        secret_key=secret_key,
        cookie_value=cookie_value,
        expected_preview_id=expected_preview_id,
        expected_subdomain=expected_subdomain,
    )
    return user_id == expected_user_id
