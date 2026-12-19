from __future__ import annotations

import ipaddress
import re
from urllib.parse import urlsplit

from aa_control.core.errors import ValidationError

MAX_MCP_REDIRECT_URI_LENGTH = 2048
MAX_MCP_REDIRECT_URIS = 16

LOOPBACK_HTTP_HOSTS: frozenset[str] = frozenset({"localhost", "127.0.0.1", "::1"})

FORBIDDEN_MCP_REDIRECT_SCHEMES: frozenset[str] = frozenset(
    {
        "javascript",
        "data",
        "vbscript",
        "file",
        "blob",
        "about",
        "filesystem",
        "view-source",
        "jar",
        "mailto",
        "tel",
        "ftp",
        "ws",
        "wss",
    }
)

ALLOWED_NATIVE_MCP_REDIRECT_SCHEMES: frozenset[str] = frozenset(
    {
        "agents-anywhere",
        "agents-anywhere-alpha",
        "cursor",
        "vscode",
        "vscode-insiders",
        "windsurf",
        "claude",
        "zed",
        "kiro",
        "trae",
        "antigravity",
        "raycast",
        "cherry-studio",
    }
)

# RFC 8252 §7.1 private-use reverse-DNS URI scheme (at least one dot, no empty labels).
_REVERSE_DNS_SCHEME_RE = re.compile(r"^[a-z][a-z0-9+-]*(?:\.[a-z0-9+-]+)+$")

# DNS hostname characters (ASCII labels separated by single dots; also accepts single-label intranet hosts).
_HOSTNAME_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$")


def _reject(message: str) -> ValidationError:
    return ValidationError(message, code="invalid_redirect_uri", http_status=400)


def _is_valid_https_hostname(hostname: str) -> bool:
    if not hostname or len(hostname) > 253:
        return False
    try:
        ipaddress.ip_address(hostname)
        return True
    except ValueError:
        pass
    return bool(_HOSTNAME_RE.fullmatch(hostname.lower()))


def validate_mcp_redirect_uri(raw: str) -> str:
    """Validate an MCP OAuth 2.1 / RFC 8252 redirect URI and return it unchanged.

    Allows:
    - ``https://`` with a valid hostname and no userinfo;
    - ``http://`` strictly on loopback hosts (``localhost``, ``127.0.0.1``, ``[::1]``) with no userinfo;
    - native client custom schemes (explicit allowlist or RFC 8252 reverse-DNS scheme) using ``scheme://...``.

    Rejects empty strings, whitespace/control characters, fragments (``#``), excessive length,
    non-hierarchical ``scheme:...`` URIs, and disallowed schemes.
    """
    if not isinstance(raw, str) or not raw:
        raise _reject("redirect_uri must be a non-empty string")
    if len(raw) > MAX_MCP_REDIRECT_URI_LENGTH:
        raise _reject(f"redirect_uri exceeds maximum length of {MAX_MCP_REDIRECT_URI_LENGTH} characters")
    if any(ord(ch) <= 0x20 or ord(ch) == 0x7F or ch.isspace() for ch in raw):
        raise _reject("redirect_uri must not contain whitespace or control characters")
    if "#" in raw:
        raise _reject("redirect_uri must not contain a fragment")

    try:
        parsed = urlsplit(raw)
    except ValueError as exc:
        raise _reject("redirect_uri is not a valid URI") from exc

    scheme = parsed.scheme.lower()
    if not scheme:
        raise _reject("redirect_uri must include a URI scheme")
    if scheme in FORBIDDEN_MCP_REDIRECT_SCHEMES:
        raise _reject(f"redirect_uri scheme '{scheme}' is not permitted")
    if raw[len(scheme) : len(scheme) + 3] != "://":
        raise _reject("redirect_uri must use hierarchical 'scheme://...' syntax")

    if scheme in {"https", "http"}:
        if parsed.username is not None or parsed.password is not None or "@" in parsed.netloc or "\\" in parsed.netloc:
            raise _reject("redirect_uri must not include credentials or invalid authority characters")
        try:
            _ = parsed.port
        except ValueError as exc:
            raise _reject("redirect_uri has an invalid port") from exc

        hostname = (parsed.hostname or "").lower()
        if not hostname:
            raise _reject("redirect_uri must include a valid host")
        if scheme == "http":
            if hostname not in LOOPBACK_HTTP_HOSTS:
                raise _reject("http redirect_uri is only permitted for loopback hosts (localhost, 127.0.0.1, ::1)")
            return raw
        if not _is_valid_https_hostname(hostname):
            raise _reject("https redirect_uri must include a valid host")
        return raw

    if scheme not in ALLOWED_NATIVE_MCP_REDIRECT_SCHEMES and not _REVERSE_DNS_SCHEME_RE.fullmatch(scheme):
        raise _reject(f"redirect_uri scheme '{scheme}' is not an allowed native client scheme")
    if "\\" in parsed.netloc:
        raise _reject("redirect_uri contains invalid authority characters")
    remainder = raw[len(scheme) + 3 :]
    if not remainder or not (parsed.netloc or parsed.path.lstrip("/")):
        raise _reject("native redirect_uri must include a destination after '://'")
    return raw
