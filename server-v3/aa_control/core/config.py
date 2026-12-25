"""Immutable `ControlSettings` and subsystem configuration dataclasses parsed from
`AA_CONTROL_*` environment variables.

Invariants (fail-closed startup security wall):
- Refuses empty, short (<16 chars), or placeholder `AA_CONTROL_SECRET` and refuses wildcard
  `*` in `AA_CONTROL_CORS_ORIGINS` (since `CORSMiddleware` enables `allow_credentials=True`).
- `AA_CONTROL_ALLOW_INSECURE_DEFAULTS=1` is honored ONLY when `public_origin` is loopback.
- `auth_mode="oidc"` strictly requires complete `oidc_auth` configuration.

Gotchas:
- Secret fields must use `field(repr=False)` to avoid leaking in logs; `_read_secret_env`
  supports both file paths and inline values (with PEM newline unescaping).
- Legacy `AGENT_SERVER_*` fallback env vars remain for migration compatibility.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from typing import Any, Literal
from urllib.parse import urlparse

from aa_control.core.assistant import (
    DEFAULT_MAX_CONVERSATION_BYTES,
    DEFAULT_MAX_CONVERSATIONS,
    DEFAULT_MAX_ENCRYPTED_META_BYTES,
    DEFAULT_MAX_SSE_CONNECTIONS_PER_USER,
    DEFAULT_SSE_HEARTBEAT_SECONDS,
    DEFAULT_TOKENS_CLIENT_ID,
    DEFAULT_TOKENS_DEVICE_CLIENT_ID,
    DEFAULT_TOKENS_REFRESH_INTERVAL_SECONDS,
    DEFAULT_TOKENS_URL,
)
from aa_control.core.channel import DEFAULT_SERVER_CHANNEL, ServerChannel, resolve_server_channel
from aa_control.core.drive import DAY_SECONDS, MIB, DrivePolicyDefaults
from aa_control.core.entitlements import EntitlementMap, sanitize_entitlements
from aa_control.core.oidc import ALLOWED_OIDC_ALGORITHMS, DEFAULT_OIDC_ALGORITHMS
from aa_control.core.previews import PreviewPolicyDefaults

AuthMode = Literal["local", "oidc"]

MIN_CONTROL_SECRET_LENGTH = 16
INSECURE_SECRET_PLACEHOLDERS: frozenset[str] = frozenset(
    {
        "aa-control-dev-secret",
        "change-me",
        "change-me-jwt-signing-secret-at-least-32-bytes",
    }
)


def _is_loopback_origin(url: str) -> bool:
    host = (urlparse(url).hostname or "").strip().lower()
    return host in {"127.0.0.1", "localhost", "::1"}


@dataclass(frozen=True)
class RouterEndpoint:
    """MeshCall Router bootstrap target (supports single URL or comma-separated cluster failover URLs)."""

    id: str
    url: str
    public_url: str
    username: str
    password: str = field(repr=False)
    failover_urls: tuple[str, ...] = ()
    cluster_id: str | None = None

    @property
    def bootstrap_urls(self) -> tuple[str, ...]:
        urls = [self.url, *self.failover_urls]
        seen: list[str] = []
        for item in urls:
            cleaned = item.strip()
            if cleaned and cleaned not in seen:
                seen.append(cleaned)
        return tuple(seen)


@dataclass(frozen=True)
class RouterJwtConfig:
    """Optional offline Ed25519 JWT signing config for stateless MeshCall Router auth."""

    private_key: str = field(repr=False)
    issuer: str = "aa-control"
    kid: str = "k1"
    audience: str | None = "meshcall"


@dataclass(frozen=True)
class OAuthProviderConfig:
    """Optional external OAuth login provider configured via environment (local mode)."""

    name: str
    authorize_url: str
    token_url: str
    userinfo_url: str
    client_id: str
    client_secret: str = field(repr=False)
    scopes: str = "openid email profile"
    label: str = "OAuth"


@dataclass(frozen=True)
class OidcAuthConfig:
    """OIDC / JWKS verification config for ``auth_mode="oidc"`` (anywhere-auth or third-party OIDC)."""

    issuer: str
    audiences: tuple[str, ...] = ()
    client_id: str | None = None
    client_secret: str | None = field(default=None, repr=False)
    verify_audience: bool = True
    jwks_uri: str | None = None
    authorization_endpoint: str | None = None
    token_endpoint: str | None = None
    userinfo_endpoint: str | None = None
    end_session_endpoint: str | None = None
    status_sync_endpoint: str | None = None
    status_sync_api_key: str | None = field(default=None, repr=False)
    status_sync_client_id: str | None = None
    status_sync_client_secret: str | None = field(default=None, repr=False)
    status_sync_interval_seconds: int = 300
    profile_sync_interval_seconds: int = 5
    scopes: str = "openid profile email offline_access entitlements"
    provider_label: str = "Agents Anywhere"
    algorithms: tuple[str, ...] = DEFAULT_OIDC_ALGORITHMS
    jwks_cache_ttl_seconds: int = 300
    jwks_min_refresh_interval_seconds: int = 10
    leeway_seconds: int = 30
    role_claim: str = "role"
    admin_roles: tuple[str, ...] = ("admin",)
    plan_claim: str = "plan"
    entitlements_claim: str = "entitlements"

    def __post_init__(self) -> None:
        cleaned_issuer = self.issuer.strip().rstrip("/")
        if not cleaned_issuer:
            raise ValueError("OIDC issuer must be non-empty when auth_mode='oidc'")
        object.__setattr__(self, "issuer", cleaned_issuer)

        cleaned_audiences = tuple(item.strip() for item in self.audiences if item.strip())
        object.__setattr__(self, "audiences", cleaned_audiences)

        cleaned_client_id = self.client_id.strip() if self.client_id and self.client_id.strip() else None
        object.__setattr__(self, "client_id", cleaned_client_id)

        if not self.algorithms:
            raise ValueError("OIDC algorithms must not be empty")
        invalid_algs = [alg for alg in self.algorithms if alg not in ALLOWED_OIDC_ALGORITHMS]
        if invalid_algs:
            raise ValueError(
                f"OIDC algorithms must be asymmetric ({', '.join(sorted(ALLOWED_OIDC_ALGORITHMS))}); "
                f"rejected: {', '.join(invalid_algs)}"
            )
        if self.verify_audience and not self.effective_audiences:
            raise ValueError(
                "AA_CONTROL_OIDC_AUDIENCE or AA_CONTROL_OIDC_CLIENT_ID must be set when "
                "auth_mode='oidc' and verify_audience=True"
            )
        if self.jwks_cache_ttl_seconds < 1:
            raise ValueError("jwks_cache_ttl_seconds must be >= 1")
        if self.jwks_min_refresh_interval_seconds < 0:
            raise ValueError("jwks_min_refresh_interval_seconds must be >= 0")
        if self.leeway_seconds < 0:
            raise ValueError("leeway_seconds must be >= 0")
        if self.status_sync_interval_seconds < 15:
            raise ValueError("status_sync_interval_seconds must be >= 15")
        if self.profile_sync_interval_seconds < 0:
            raise ValueError("profile_sync_interval_seconds must be >= 0")

    @property
    def effective_audiences(self) -> tuple[str, ...]:
        if self.audiences:
            return self.audiences
        if self.client_id:
            return (self.client_id,)
        return ()

    @property
    def discovery_url(self) -> str:
        return f"{self.issuer}/.well-known/openid-configuration"


@dataclass(frozen=True)
class FrpTlsSettings:
    enable: bool = True
    server_name: str | None = None
    ca_cert_pem: str | None = None
    disable_custom_tls_first_byte: bool | None = None


@dataclass(frozen=True)
class PreviewConfig:
    """Optional FRP-backed port preview gateway & policy defaults (spec §5)."""

    enabled: bool = False
    public_enabled: bool = False
    domain: str = ""
    scheme: str = "https"
    frp_server_addr: str = ""
    frp_tls: FrpTlsSettings = field(default_factory=FrpTlsSettings)
    frp_plugin_secret: str | None = field(default=None, repr=False)
    tls_ask_secret: str | None = field(default=None, repr=False)
    default_allow_private: bool = True
    default_allow_public: bool = False
    default_max_active: int = 5
    default_ttl_minutes: int = 60
    default_max_ttl_minutes: int = 240
    auth_code_ttl_seconds: int = 60
    cleanup_interval_seconds: float = 60.0

    def policy_defaults(self) -> PreviewPolicyDefaults:
        return PreviewPolicyDefaults(
            enabled=self.enabled,
            public_enabled=self.public_enabled,
            default_allow_private=self.default_allow_private,
            default_allow_public=self.default_allow_public,
            default_max_active=self.default_max_active,
            default_ttl_minutes=self.default_ttl_minutes,
            default_max_ttl_minutes=self.default_max_ttl_minutes,
        )


@dataclass(frozen=True)
class S3ObjectStoreConfig:
    """S3-compatible object storage configuration for cloud drive presigned transfers."""

    endpoint: str
    bucket: str
    access_key_id: str
    secret_access_key: str = field(repr=False)
    region: str = "us-east-1"
    public_endpoint: str | None = None
    path_style: bool = True
    key_prefix: str = "aa-drive"

    def __post_init__(self) -> None:
        if not self.endpoint.strip():
            raise ValueError("S3 endpoint must be non-empty")
        if not self.bucket.strip():
            raise ValueError("S3 bucket must be non-empty")
        if not self.access_key_id.strip() or not self.secret_access_key.strip():
            raise ValueError("S3 access_key_id and secret_access_key must be non-empty")
        object.__setattr__(self, "endpoint", self.endpoint.strip().rstrip("/"))
        if self.public_endpoint is not None:
            cleaned_pub = self.public_endpoint.strip().rstrip("/") or None
            object.__setattr__(self, "public_endpoint", cleaned_pub)
        object.__setattr__(self, "key_prefix", self.key_prefix.strip().strip("/"))

    @property
    def presign_endpoint(self) -> str:
        return self.public_endpoint or self.endpoint


@dataclass(frozen=True)
class DriveConfig:
    """Quota-limited cloud drive & large-file relay defaults."""

    default_quota_bytes: int = 2048 * MIB
    default_max_file_bytes: int = 2048 * MIB
    default_ttl_seconds: int = 7 * DAY_SECONDS
    max_ttl_seconds: int = 30 * DAY_SECONDS
    rpc_direct_max_bytes: int = 10 * MIB
    upload_url_ttl_seconds: int = 900
    download_url_ttl_seconds: int = 300
    cleanup_interval_seconds: float = 300.0
    s3: S3ObjectStoreConfig | None = None

    def policy_defaults(self) -> DrivePolicyDefaults:
        return DrivePolicyDefaults(
            quota_bytes=self.default_quota_bytes,
            max_file_bytes=self.default_max_file_bytes,
            default_ttl_seconds=self.default_ttl_seconds,
            max_ttl_seconds=self.max_ttl_seconds,
            rpc_direct_max_bytes=self.rpc_direct_max_bytes,
        )


@dataclass(frozen=True)
class TokensAnywhereConfig:
    """Tokens Anywhere managed API key reuse & auto-refresh configuration."""

    base_url: str = DEFAULT_TOKENS_URL
    allowed_urls: tuple[str, ...] = ()
    client_id: str = DEFAULT_TOKENS_CLIENT_ID
    device_client_id: str = DEFAULT_TOKENS_DEVICE_CLIENT_ID
    client_secret: str | None = field(default=None, repr=False)
    refresh_interval_seconds: int = DEFAULT_TOKENS_REFRESH_INTERVAL_SECONDS
    encryption_secret: str | None = field(default=None, repr=False)
    request_timeout_seconds: float = 15.0
    refresh_lock_ttl_seconds: int = 30

    def __post_init__(self) -> None:
        cleaned_url = self.base_url.strip().rstrip("/")
        if not cleaned_url or not (cleaned_url.startswith("https://") or cleaned_url.startswith("http://")):
            raise ValueError("Tokens Anywhere base_url must be a valid http(s) URL")
        object.__setattr__(self, "base_url", cleaned_url)
        normalized_allowed: list[str] = []
        for raw in self.allowed_urls:
            candidate = raw.strip().rstrip("/")
            if not candidate:
                continue
            if not (candidate.startswith("https://") or candidate.startswith("http://")):
                raise ValueError(f"Tokens Anywhere allowed_urls entry must be a valid http(s) URL: {raw!r}")
            if candidate not in normalized_allowed:
                normalized_allowed.append(candidate)
        if cleaned_url not in normalized_allowed:
            normalized_allowed.insert(0, cleaned_url)
        object.__setattr__(self, "allowed_urls", tuple(normalized_allowed))
        cleaned_client = self.client_id.strip()
        if not cleaned_client:
            raise ValueError("Tokens Anywhere client_id must be non-empty")
        object.__setattr__(self, "client_id", cleaned_client)
        cleaned_device_client = self.device_client_id.strip()
        if not cleaned_device_client:
            raise ValueError("Tokens Anywhere device_client_id must be non-empty")
        object.__setattr__(self, "device_client_id", cleaned_device_client)
        if self.refresh_interval_seconds < 60:
            raise ValueError("Tokens Anywhere refresh_interval_seconds must be >= 60")


@dataclass(frozen=True)
class AssistantConfig:
    """Portable assistant (Orches) sync, KEK/DEK envelope, and Tokens Anywhere settings."""

    max_conversation_bytes: int = DEFAULT_MAX_CONVERSATION_BYTES
    max_conversations: int = DEFAULT_MAX_CONVERSATIONS
    max_encrypted_meta_bytes: int = DEFAULT_MAX_ENCRYPTED_META_BYTES
    sse_heartbeat_seconds: float = DEFAULT_SSE_HEARTBEAT_SECONDS
    max_sse_connections_per_user: int = DEFAULT_MAX_SSE_CONNECTIONS_PER_USER
    allowed_tokens_client_ids: tuple[str, ...] = ()
    tokens: TokensAnywhereConfig = field(default_factory=TokensAnywhereConfig)

    def __post_init__(self) -> None:
        if self.max_conversation_bytes < 1024:
            raise ValueError("max_conversation_bytes must be >= 1024")
        if self.max_conversations < 1:
            raise ValueError("max_conversations must be >= 1")
        if self.max_encrypted_meta_bytes < 256:
            raise ValueError("max_encrypted_meta_bytes must be >= 256")
        if self.sse_heartbeat_seconds <= 0:
            raise ValueError("sse_heartbeat_seconds must be > 0")
        if self.max_sse_connections_per_user < 1:
            raise ValueError("max_sse_connections_per_user must be >= 1")
        cleaned_ids = tuple(cid.strip() for cid in self.allowed_tokens_client_ids if cid.strip())
        object.__setattr__(self, "allowed_tokens_client_ids", cleaned_ids)


ApnsEnvironment = Literal["production", "sandbox"]
IosPushProviderChoice = Literal["auto", "apns", "jpush"]

APNS_HOSTS: dict[str, str] = {
    "production": "https://api.push.apple.com",
    "sandbox": "https://api.sandbox.push.apple.com",
}

DEFAULT_JPUSH_ENDPOINT = "https://api.jpush.cn/v3/push"
DEFAULT_JPUSH_ANDROID_CHANNEL_HIGH = "aa_alerts"
DEFAULT_JPUSH_ANDROID_CHANNEL_DEFAULT = "aa_activity"


@dataclass(frozen=True)
class ApnsConfig:
    """APNs HTTP/2 provider API with token-based (``.p8`` ES256) authentication."""

    key_id: str
    team_id: str
    bundle_id: str
    private_key_pem: str = field(repr=False)
    environment: ApnsEnvironment = "production"
    request_timeout_seconds: float = 10.0

    def __post_init__(self) -> None:
        for name in ("key_id", "team_id", "bundle_id", "private_key_pem"):
            value = getattr(self, name).strip()
            if not value:
                raise ValueError(f"APNs {name} must be non-empty")
            object.__setattr__(self, name, value)
        if self.environment not in APNS_HOSTS:
            raise ValueError(
                f"APNs environment must be 'production' or 'sandbox', got {self.environment!r}"
            )
        if self.request_timeout_seconds <= 0:
            raise ValueError("APNs request_timeout_seconds must be > 0")

    @property
    def host(self) -> str:
        return APNS_HOSTS[self.environment]


@dataclass(frozen=True)
class JPushConfig:
    """JPush (极光推送) REST API v3 sender for Android and iOS via registration_id."""

    app_key: str
    master_secret: str = field(repr=False)
    endpoint: str = DEFAULT_JPUSH_ENDPOINT
    apns_production: bool = True
    android_channel_high: str = DEFAULT_JPUSH_ANDROID_CHANNEL_HIGH
    android_channel_default: str = DEFAULT_JPUSH_ANDROID_CHANNEL_DEFAULT
    third_party_channel: dict[str, Any] | None = None
    classification: int | None = None
    request_timeout_seconds: float = 10.0

    def __post_init__(self) -> None:
        for name in ("app_key", "master_secret", "endpoint", "android_channel_high", "android_channel_default"):
            value = getattr(self, name).strip()
            if not value:
                raise ValueError(f"JPush {name} must be non-empty")
            object.__setattr__(self, name, value)
        if not (self.endpoint.startswith("https://") or self.endpoint.startswith("http://")):
            raise ValueError("JPush endpoint must be a valid http(s) URL")
        object.__setattr__(self, "endpoint", self.endpoint.rstrip("/"))
        if self.classification is not None and self.classification not in (0, 1):
            raise ValueError("JPush classification must be 0 or 1")
        if self.third_party_channel is not None and not isinstance(self.third_party_channel, dict):
            raise ValueError("JPush third_party_channel must be a JSON object")
        if self.request_timeout_seconds <= 0:
            raise ValueError("JPush request_timeout_seconds must be > 0")


@dataclass(frozen=True)
class WebPushConfig:
    """Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID ES256) sender configuration."""

    vapid_private_key: str = field(repr=False)
    vapid_subject: str
    vapid_public_key: str | None = None
    request_timeout_seconds: float = 10.0

    def __post_init__(self) -> None:
        priv = self.vapid_private_key.strip()
        if not priv:
            raise ValueError("Web Push vapid_private_key must be non-empty")
        object.__setattr__(self, "vapid_private_key", priv)
        subj = self.vapid_subject.strip()
        if not subj or not (subj.startswith("mailto:") or subj.startswith("https://")):
            raise ValueError("Web Push vapid_subject must start with 'mailto:' or 'https://'")
        object.__setattr__(self, "vapid_subject", subj)
        pub = self.vapid_public_key.strip() if self.vapid_public_key else ""
        object.__setattr__(self, "vapid_public_key", pub or None)
        if self.request_timeout_seconds <= 0:
            raise ValueError("Web Push request_timeout_seconds must be > 0")


@dataclass(frozen=True)
class PushConfig:
    """Platform push senders; a platform left unconfigured is logged and skipped."""

    apns: ApnsConfig | None = None
    jpush: JPushConfig | None = None
    web_push: WebPushConfig | None = None
    ios_provider: IosPushProviderChoice = "auto"

    def __post_init__(self) -> None:
        if self.ios_provider not in ("auto", "apns", "jpush"):
            raise ValueError(
                f"AA_CONTROL_IOS_PUSH_PROVIDER must be 'auto', 'apns', or 'jpush', got {self.ios_provider!r}"
            )


@dataclass(frozen=True)
class DesktopUpdateConfig:
    """What the control plane announces about the Desktop app on ``/healthz``.

    Desktop reads ``desktop_latest_version`` / ``desktop_download_urls`` / ``desktop_release_notes`` from a
    connected server when its own update feed is unreachable, so self-hosted deployments can point
    ``desktop_download_urls`` at their own release assets.
    """

    latest_version: str | None = None
    release_notes: str | None = None
    download_urls: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class AnalyticsConfig:
    """Admin analytics caching and scheduled background prewarming settings."""

    prewarm_enabled: bool = True
    live_cache_ttl_seconds: int = 120
    trends_cache_ttl_seconds: int = 600
    live_prewarm_interval_seconds: float = 60.0
    trends_prewarm_interval_seconds: float = 300.0
    prewarm_timezones: tuple[str, ...] = ("UTC", "Asia/Shanghai")
    prewarm_windows_days: tuple[int, ...] = (7, 14, 30, 90)

    def __post_init__(self) -> None:
        if self.live_cache_ttl_seconds < 5:
            raise ValueError("live_cache_ttl_seconds must be >= 5")
        if self.trends_cache_ttl_seconds < 10:
            raise ValueError("trends_cache_ttl_seconds must be >= 10")
        if self.live_prewarm_interval_seconds < 5.0:
            raise ValueError("live_prewarm_interval_seconds must be >= 5.0")
        if self.trends_prewarm_interval_seconds < 10.0:
            raise ValueError("trends_prewarm_interval_seconds must be >= 10.0")
        clean_tzs = tuple(dict.fromkeys(tz.strip() for tz in self.prewarm_timezones if tz.strip())) or ("UTC",)
        object.__setattr__(self, "prewarm_timezones", clean_tzs)
        clean_windows = tuple(
            dict.fromkeys(int(d) for d in self.prewarm_windows_days if 1 <= int(d) <= 90)
        ) or (7, 30)
        object.__setattr__(self, "prewarm_windows_days", clean_windows)


@dataclass(frozen=True)
class ControlSettings:
    database_url: str
    redis_url: str
    secret_key: str = field(repr=False)
    public_origin: str = "http://127.0.0.1:8080"
    web_origin: str | None = None
    channel: ServerChannel = DEFAULT_SERVER_CHANNEL
    routers: tuple[RouterEndpoint, ...] = ()
    router_jwt: RouterJwtConfig | None = None
    auth_mode: AuthMode = "local"
    oidc_auth: OidcAuthConfig | None = None
    default_entitlements: EntitlementMap = field(default_factory=dict)
    drive: DriveConfig = field(default_factory=DriveConfig)
    assistant: AssistantConfig = field(default_factory=AssistantConfig)
    previews: PreviewConfig = field(default_factory=PreviewConfig)
    push: PushConfig = field(default_factory=PushConfig)
    desktop_update: DesktopUpdateConfig = field(default_factory=DesktopUpdateConfig)
    analytics: AnalyticsConfig = field(default_factory=AnalyticsConfig)
    registration_open: bool = True
    bootstrap_setup_token: str | None = field(default=None, repr=False)
    access_token_ttl_seconds: int = 3600
    refresh_token_ttl_seconds: int = 60 * 60 * 24 * 30
    device_flow_ttl_seconds: int = 600
    device_flow_poll_interval_seconds: int = 1
    device_flow_min_poll_interval_seconds: float = 0.5
    client_router_token_ttl_seconds: int = 30 * 60
    device_router_token_ttl_seconds: int = 30 * 60
    tunnel_ttl_seconds: int = 4 * 3600
    presence_ttl_seconds: int = 45
    normal_digest_cache_ttl_seconds: int = 3600
    redis_max_connections: int = 512
    max_watch_streams_per_user: int = 16
    db_pool_size: int = 10
    db_max_overflow: int = 15
    db_pool_timeout_seconds: float = 15.0
    db_pool_recycle_seconds: int = 1800
    fanout_timeout_seconds: float = 3.0
    token_issue_rate_limit_per_min: int = 60
    tunnel_open_rate_limit_per_min: int = 120
    push_max_attempts: int = 5
    push_base_backoff_seconds: float = 5.0
    push_dedup_window_seconds: int = 5
    mcp_access_token_ttl_seconds: int = 3600
    mcp_auth_code_ttl_seconds: int = 300
    password_iterations: int = 120_000
    cors_origins: tuple[str, ...] = ()
    allow_insecure_defaults: bool = False
    oauth_provider: OAuthProviderConfig | None = None
    terms_url: str | None = None
    privacy_url: str | None = None

    def __post_init__(self) -> None:
        if self.channel not in ("release", "alpha"):
            raise ValueError(f"unsupported channel: {self.channel!r} (expected 'release' or 'alpha')")
        if self.auth_mode not in ("local", "oidc"):
            raise ValueError(f"unsupported auth_mode: {self.auth_mode!r} (expected 'local' or 'oidc')")
        if self.auth_mode == "oidc" and self.oidc_auth is None:
            raise ValueError("oidc_auth configuration is required when auth_mode='oidc'")
        cleaned_secret = (self.secret_key or "").strip()
        if not cleaned_secret:
            raise ValueError("AA_CONTROL_SECRET (secret_key) must be non-empty")
        if not self.allow_insecure_defaults and cleaned_secret.lower() in INSECURE_SECRET_PLACEHOLDERS:
            raise ValueError(
                "AA_CONTROL_SECRET must not use a default/example placeholder secret; "
                "generate a strong random secret (>= 16 chars) or set AA_CONTROL_ALLOW_INSECURE_DEFAULTS=1 for local dev"
            )
        if not self.allow_insecure_defaults and any(origin.strip() == "*" for origin in self.cors_origins):
            raise ValueError(
                "AA_CONTROL_CORS_ORIGINS must not contain '*' with credentialed CORS; "
                "configure explicit origin(s) or set AA_CONTROL_ALLOW_INSECURE_DEFAULTS=1 for local dev"
            )
        object.__setattr__(self, "default_entitlements", sanitize_entitlements(self.default_entitlements))
        cleaned_web_origin = (self.web_origin or "").strip().rstrip("/") or None
        object.__setattr__(self, "web_origin", cleaned_web_origin)
        object.__setattr__(self, "terms_url", _clean_legal_url(self.terms_url, "terms_url"))
        object.__setattr__(self, "privacy_url", _clean_legal_url(self.privacy_url, "privacy_url"))

    @classmethod
    def from_env(cls) -> ControlSettings:
        db_url = os.environ.get(
            "AA_CONTROL_DB_URL",
            os.environ.get(
                "AGENT_SERVER_DB_URL",
                "postgresql+asyncpg://agents_anywhere:agents_anywhere_dev_password@127.0.0.1:55432/agents_anywhere",
            ),
        )
        redis_url = os.environ.get(
            "AA_CONTROL_REDIS_URL",
            os.environ.get("AGENT_SERVER_REDIS_URL", "redis://127.0.0.1:56379/0"),
        )
        public_origin = os.environ.get("AA_CONTROL_PUBLIC_ORIGIN", "http://127.0.0.1:8080").rstrip("/")
        web_origin = os.environ.get("AA_CONTROL_WEB_ORIGIN", "").strip().rstrip("/") or None
        channel = resolve_server_channel(os.environ.get("AA_CONTROL_CHANNEL"))
        allow_insecure_defaults = _env_bool("AA_CONTROL_ALLOW_INSECURE_DEFAULTS", default=False)
        raw_secret = (os.environ.get("AA_CONTROL_SECRET") or os.environ.get("AGENT_SERVER_SECRET") or "").strip()
        if not raw_secret or raw_secret.lower() in INSECURE_SECRET_PLACEHOLDERS or len(raw_secret) < MIN_CONTROL_SECRET_LENGTH:
            if allow_insecure_defaults and _is_loopback_origin(public_origin):
                secret_key = raw_secret or "aa-control-dev-secret"
            else:
                raise ValueError(
                    "AA_CONTROL_SECRET must be set to a strong non-placeholder secret "
                    f"(at least {MIN_CONTROL_SECRET_LENGTH} characters); "
                    "set AA_CONTROL_ALLOW_INSECURE_DEFAULTS=1 only for local loopback development"
                )
        else:
            secret_key = raw_secret
        routers = _parse_routers_env()
        raw_auth_mode = os.environ.get("AA_CONTROL_AUTH_MODE", "local").strip().lower()
        if raw_auth_mode not in ("local", "oidc"):
            raise ValueError(f"AA_CONTROL_AUTH_MODE must be 'local' or 'oidc', got {raw_auth_mode!r}")
        auth_mode: AuthMode = raw_auth_mode  # type: ignore[assignment]
        oidc_auth = _parse_oidc_auth_env(required=auth_mode == "oidc")
        default_entitlements = _parse_default_entitlements_env()
        drive = _parse_drive_env()
        assistant = _parse_assistant_env()
        previews = _parse_preview_env()
        push = _parse_push_env()
        desktop_update = parse_desktop_update_env()
        analytics = _parse_analytics_env()
        registration_open = _env_bool("AA_CONTROL_REGISTRATION_OPEN", default=True)
        password_iterations = int(
            os.environ.get(
                "AA_CONTROL_PASSWORD_ITERATIONS",
                os.environ.get("AGENT_SERVER_PASSWORD_ITERATIONS", "120000"),
            )
        )
        cors_raw = os.environ.get("AA_CONTROL_CORS_ORIGINS", "").strip()
        if cors_raw:
            cors_origins = tuple(item.strip().rstrip("/") for item in cors_raw.split(",") if item.strip())
        else:
            cors_origins = tuple(dict.fromkeys(origin for origin in (web_origin, public_origin) if origin))
        if not allow_insecure_defaults and any(origin == "*" for origin in cors_origins):
            raise ValueError(
                "AA_CONTROL_CORS_ORIGINS must not contain '*' with credentialed CORS; "
                "configure explicit origin(s) or set AA_CONTROL_ALLOW_INSECURE_DEFAULTS=1 for local dev"
            )
        oauth_provider = _parse_oauth_provider_env()
        router_jwt_key = os.environ.get("AA_CONTROL_ROUTER_JWT_PRIVATE_KEY", "").strip()
        router_jwt: RouterJwtConfig | None = None
        if router_jwt_key:
            router_jwt = RouterJwtConfig(
                private_key=router_jwt_key,
                issuer=os.environ.get("AA_CONTROL_ROUTER_JWT_ISSUER", "aa-control").strip() or "aa-control",
                kid=os.environ.get("AA_CONTROL_ROUTER_JWT_KID", "k1").strip() or "k1",
                audience=os.environ.get("AA_CONTROL_ROUTER_JWT_AUDIENCE", "meshcall").strip() or None,
            )
        return cls(
            database_url=db_url,
            redis_url=redis_url,
            secret_key=secret_key,
            public_origin=public_origin,
            web_origin=web_origin,
            channel=channel,
            routers=routers,
            router_jwt=router_jwt,
            auth_mode=auth_mode,
            oidc_auth=oidc_auth,
            default_entitlements=default_entitlements,
            drive=drive,
            assistant=assistant,
            previews=previews,
            push=push,
            desktop_update=desktop_update,
            analytics=analytics,
            registration_open=registration_open,
            bootstrap_setup_token=os.environ.get("AA_CONTROL_SETUP_TOKEN") or None,
            access_token_ttl_seconds=int(os.environ.get("AA_CONTROL_ACCESS_TOKEN_TTL", "3600")),
            refresh_token_ttl_seconds=int(os.environ.get("AA_CONTROL_REFRESH_TOKEN_TTL", str(60 * 60 * 24 * 30))),
            device_flow_ttl_seconds=int(os.environ.get("AA_CONTROL_DEVICE_FLOW_TTL", "600")),
            device_flow_poll_interval_seconds=int(os.environ.get("AA_CONTROL_DEVICE_FLOW_INTERVAL", "1")),
            device_flow_min_poll_interval_seconds=float(os.environ.get("AA_CONTROL_DEVICE_FLOW_MIN_INTERVAL", "0.5")),
            client_router_token_ttl_seconds=max(
                60, int(os.environ.get("AA_CONTROL_CLIENT_ROUTER_TOKEN_TTL", str(30 * 60)))
            ),
            device_router_token_ttl_seconds=max(
                60, int(os.environ.get("AA_CONTROL_DEVICE_ROUTER_TOKEN_TTL", str(30 * 60)))
            ),
            tunnel_ttl_seconds=int(os.environ.get("AA_CONTROL_TUNNEL_TTL", str(4 * 3600))),
            presence_ttl_seconds=int(os.environ.get("AA_CONTROL_PRESENCE_TTL", "45")),
            normal_digest_cache_ttl_seconds=int(os.environ.get("AA_CONTROL_DIGEST_CACHE_TTL", "3600")),
            redis_max_connections=max(32, int(os.environ.get("AA_CONTROL_REDIS_MAX_CONNECTIONS", "512"))),
            max_watch_streams_per_user=max(1, int(os.environ.get("AA_CONTROL_MAX_WATCH_STREAMS_PER_USER", "16"))),
            db_pool_size=max(2, int(os.environ.get("AA_CONTROL_DB_POOL_SIZE", "10"))),
            db_max_overflow=max(0, int(os.environ.get("AA_CONTROL_DB_MAX_OVERFLOW", "15"))),
            db_pool_timeout_seconds=max(1.0, float(os.environ.get("AA_CONTROL_DB_POOL_TIMEOUT", "15"))),
            db_pool_recycle_seconds=max(60, int(os.environ.get("AA_CONTROL_DB_POOL_RECYCLE", "1800"))),
            fanout_timeout_seconds=float(os.environ.get("AA_CONTROL_FANOUT_TIMEOUT", "3.0")),
            token_issue_rate_limit_per_min=int(os.environ.get("AA_CONTROL_TOKEN_RATE_LIMIT", "60")),
            tunnel_open_rate_limit_per_min=int(os.environ.get("AA_CONTROL_TUNNEL_RATE_LIMIT", "120")),
            push_max_attempts=max(1, int(os.environ.get("AA_CONTROL_PUSH_MAX_ATTEMPTS", "5"))),
            push_base_backoff_seconds=max(0.1, float(os.environ.get("AA_CONTROL_PUSH_BASE_BACKOFF", "5.0"))),
            push_dedup_window_seconds=max(0, int(os.environ.get("AA_CONTROL_PUSH_DEDUP_WINDOW_SECONDS", "5"))),
            password_iterations=password_iterations,
            cors_origins=cors_origins,
            allow_insecure_defaults=allow_insecure_defaults,
            oauth_provider=oauth_provider,
            terms_url=os.environ.get("AA_CONTROL_TERMS_URL") or None,
            privacy_url=os.environ.get("AA_CONTROL_PRIVACY_URL") or None,
        )


def _clean_legal_url(raw: str | None, field_name: str) -> str | None:
    if raw is None:
        return None
    cleaned = raw.strip()
    if not cleaned:
        return None
    if cleaned.startswith(("https://", "http://", "/")):
        return cleaned
    raise ValueError(f"{field_name} must be an http(s) URL or relative path starting with '/'")


def _env_bool(name: str, *, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _env_csv(name: str) -> tuple[str, ...]:
    raw = os.environ.get(name, "")
    return tuple(item.strip() for item in raw.split(",") if item.strip())


def _parse_default_entitlements_env() -> EntitlementMap:
    raw = os.environ.get("AA_CONTROL_DEFAULT_ENTITLEMENTS_JSON", "").strip()
    if not raw:
        return {}
    parsed = json.loads(raw)
    if not isinstance(parsed, dict):
        raise ValueError("AA_CONTROL_DEFAULT_ENTITLEMENTS_JSON must be a JSON object")
    return sanitize_entitlements(parsed)


def _parse_preview_env() -> PreviewConfig:
    domain = os.environ.get("AA_CONTROL_PREVIEW_DOMAIN", "").strip().lstrip(".").rstrip(".")
    frp_addr = os.environ.get("AA_CONTROL_PREVIEW_FRP_SERVER_ADDR", "").strip()
    enabled = _env_bool("AA_CONTROL_PREVIEW_ENABLED", default=bool(domain and frp_addr))
    ca_cert_pem = _read_secret_env(
        path_var="AA_CONTROL_PREVIEW_FRP_CA_CERT_PATH",
        inline_var="AA_CONTROL_PREVIEW_FRP_CA_CERT_PEM",
        unescape_newlines=True,
    )
    tls_disable_first = os.environ.get("AA_CONTROL_PREVIEW_FRP_TLS_DISABLE_FIRST_BYTE")
    frp_tls = FrpTlsSettings(
        enable=_env_bool("AA_CONTROL_PREVIEW_FRP_TLS_ENABLE", default=True),
        server_name=os.environ.get("AA_CONTROL_PREVIEW_FRP_TLS_SERVER_NAME", "").strip() or None,
        ca_cert_pem=ca_cert_pem,
        disable_custom_tls_first_byte=(
            tls_disable_first.strip().lower() in {"1", "true", "yes", "on"}
            if tls_disable_first is not None
            else None
        ),
    )
    return PreviewConfig(
        enabled=enabled,
        public_enabled=_env_bool("AA_CONTROL_PREVIEW_PUBLIC_ENABLED", default=False),
        domain=domain,
        scheme=os.environ.get("AA_CONTROL_PREVIEW_SCHEME", "https").strip() or "https",
        frp_server_addr=frp_addr,
        frp_tls=frp_tls,
        frp_plugin_secret=os.environ.get("AA_CONTROL_PREVIEW_FRP_PLUGIN_SECRET", "").strip() or None,
        tls_ask_secret=os.environ.get("AA_CONTROL_PREVIEW_TLS_ASK_SECRET", "").strip() or None,
        default_allow_private=_env_bool("AA_CONTROL_PREVIEW_DEFAULT_ALLOW_PRIVATE", default=True),
        default_allow_public=_env_bool("AA_CONTROL_PREVIEW_DEFAULT_ALLOW_PUBLIC", default=False),
        default_max_active=max(0, int(os.environ.get("AA_CONTROL_PREVIEW_MAX_ACTIVE", "5"))),
        default_ttl_minutes=max(1, int(os.environ.get("AA_CONTROL_PREVIEW_DEFAULT_TTL_MINUTES", "60"))),
        default_max_ttl_minutes=max(1, int(os.environ.get("AA_CONTROL_PREVIEW_MAX_TTL_MINUTES", "240"))),
        auth_code_ttl_seconds=max(10, int(os.environ.get("AA_CONTROL_PREVIEW_AUTH_CODE_TTL", "60"))),
        cleanup_interval_seconds=max(5.0, float(os.environ.get("AA_CONTROL_PREVIEW_CLEANUP_INTERVAL", "60"))),
    )


def _parse_drive_env() -> DriveConfig:
    quota_mb = int(os.environ.get("AA_CONTROL_DRIVE_DEFAULT_QUOTA_MB", "2048"))
    max_file_mb = int(os.environ.get("AA_CONTROL_DRIVE_MAX_FILE_MB", "2048"))
    ttl_days = int(os.environ.get("AA_CONTROL_DRIVE_DEFAULT_TTL_DAYS", "7"))
    max_ttl_days = int(os.environ.get("AA_CONTROL_DRIVE_MAX_TTL_DAYS", "30"))
    rpc_max_bytes = int(os.environ.get("AA_CONTROL_DRIVE_RPC_MAX_BYTES", str(10 * MIB)))

    s3: S3ObjectStoreConfig | None = None
    endpoint = os.environ.get("AA_CONTROL_S3_ENDPOINT", "").strip()
    bucket = os.environ.get("AA_CONTROL_S3_BUCKET", "").strip()
    if endpoint and bucket:
        s3 = S3ObjectStoreConfig(
            endpoint=endpoint,
            bucket=bucket,
            access_key_id=os.environ.get("AA_CONTROL_S3_ACCESS_KEY_ID", ""),
            secret_access_key=os.environ.get("AA_CONTROL_S3_SECRET_ACCESS_KEY", ""),
            region=os.environ.get("AA_CONTROL_S3_REGION", "us-east-1"),
            public_endpoint=os.environ.get("AA_CONTROL_S3_PUBLIC_ENDPOINT") or None,
            path_style=_env_bool("AA_CONTROL_S3_PATH_STYLE", default=True),
            key_prefix=os.environ.get("AA_CONTROL_S3_KEY_PREFIX", "aa-drive"),
        )

    return DriveConfig(
        default_quota_bytes=-1 if quota_mb < 0 else quota_mb * MIB,
        default_max_file_bytes=-1 if max_file_mb < 0 else max_file_mb * MIB,
        default_ttl_seconds=max(60, ttl_days * DAY_SECONDS),
        max_ttl_seconds=max(60, max_ttl_days * DAY_SECONDS),
        rpc_direct_max_bytes=max(1024, rpc_max_bytes),
        upload_url_ttl_seconds=max(60, int(os.environ.get("AA_CONTROL_DRIVE_UPLOAD_URL_TTL", "900"))),
        download_url_ttl_seconds=max(30, int(os.environ.get("AA_CONTROL_DRIVE_DOWNLOAD_URL_TTL", "300"))),
        cleanup_interval_seconds=max(5.0, float(os.environ.get("AA_CONTROL_DRIVE_CLEANUP_INTERVAL", "300"))),
        s3=s3,
    )


def _parse_assistant_env() -> AssistantConfig:
    refresh_days = int(os.environ.get("AA_CONTROL_TOKENS_REFRESH_INTERVAL_DAYS", "30"))
    allowed_urls = _env_csv("AA_CONTROL_TOKENS_URLS")
    explicit_url = os.environ.get("AA_CONTROL_TOKENS_URL", "").strip()
    base_url = explicit_url or (allowed_urls[0] if allowed_urls else DEFAULT_TOKENS_URL)
    tokens = TokensAnywhereConfig(
        base_url=base_url,
        allowed_urls=allowed_urls,
        client_id=os.environ.get("AA_CONTROL_TOKENS_CLIENT_ID", DEFAULT_TOKENS_CLIENT_ID),
        device_client_id=os.environ.get(
            "AA_CONTROL_TOKENS_DEVICE_CLIENT_ID", DEFAULT_TOKENS_DEVICE_CLIENT_ID
        ),
        client_secret=os.environ.get("AA_CONTROL_TOKENS_CLIENT_SECRET") or None,
        refresh_interval_seconds=max(60, refresh_days * DAY_SECONDS),
        encryption_secret=os.environ.get("AA_CONTROL_TOKENS_ENCRYPTION_SECRET") or None,
        request_timeout_seconds=max(1.0, float(os.environ.get("AA_CONTROL_TOKENS_TIMEOUT", "15"))),
    )
    return AssistantConfig(
        max_conversation_bytes=int(
            os.environ.get("AA_CONTROL_ASSISTANT_MAX_BYTES", str(DEFAULT_MAX_CONVERSATION_BYTES))
        ),
        max_conversations=int(
            os.environ.get("AA_CONTROL_ASSISTANT_MAX_CONVERSATIONS", str(DEFAULT_MAX_CONVERSATIONS))
        ),
        max_encrypted_meta_bytes=int(
            os.environ.get("AA_CONTROL_ASSISTANT_MAX_META_BYTES", str(DEFAULT_MAX_ENCRYPTED_META_BYTES))
        ),
        sse_heartbeat_seconds=float(
            os.environ.get("AA_CONTROL_ASSISTANT_SSE_HEARTBEAT", str(DEFAULT_SSE_HEARTBEAT_SECONDS))
        ),
        max_sse_connections_per_user=max(
            1,
            int(
                os.environ.get(
                    "AA_CONTROL_ASSISTANT_MAX_SSE_PER_USER",
                    str(DEFAULT_MAX_SSE_CONNECTIONS_PER_USER),
                )
            ),
        ),
        allowed_tokens_client_ids=_env_csv("AA_CONTROL_ASSISTANT_ALLOWED_TOKENS_CLIENT_IDS"),
        tokens=tokens,
    )


def _read_secret_env(*, path_var: str, inline_var: str, unescape_newlines: bool = False) -> str | None:
    """Read a credential from a file path (preferred) or an inline env value; never logged."""
    path = os.environ.get(path_var, "").strip()
    inline = os.environ.get(inline_var, "")
    if path and inline.strip():
        raise ValueError(f"set only one of {path_var} or {inline_var}")
    if path:
        try:
            with open(os.path.expanduser(path), encoding="utf-8") as fh:
                return fh.read()
        except OSError as exc:
            raise ValueError(f"{path_var} could not be read: {exc.strerror or type(exc).__name__}") from None
    if not inline.strip():
        return None
    if unescape_newlines:
        return inline.replace("\\n", "\n")
    return inline


def _parse_apns_env() -> ApnsConfig | None:
    key_pem = _read_secret_env(
        path_var="AA_CONTROL_APNS_KEY_PATH",
        inline_var="AA_CONTROL_APNS_KEY",
        unescape_newlines=True,
    )
    key_id = os.environ.get("AA_CONTROL_APNS_KEY_ID", "").strip()
    team_id = os.environ.get("AA_CONTROL_APNS_TEAM_ID", "").strip()
    bundle_id = os.environ.get("AA_CONTROL_APNS_BUNDLE_ID", "").strip()
    if key_pem is None and not (key_id or team_id or bundle_id):
        return None
    missing = [
        name
        for name, value in (
            ("AA_CONTROL_APNS_KEY_PATH or AA_CONTROL_APNS_KEY", key_pem),
            ("AA_CONTROL_APNS_KEY_ID", key_id),
            ("AA_CONTROL_APNS_TEAM_ID", team_id),
            ("AA_CONTROL_APNS_BUNDLE_ID", bundle_id),
        )
        if not value
    ]
    if missing:
        raise ValueError(f"APNs is partially configured; missing {', '.join(missing)}")
    assert key_pem is not None
    environment = os.environ.get("AA_CONTROL_APNS_ENVIRONMENT", "production").strip().lower()
    if environment not in APNS_HOSTS:
        raise ValueError(
            f"AA_CONTROL_APNS_ENVIRONMENT must be 'production' or 'sandbox', got {environment!r}"
        )
    return ApnsConfig(
        key_id=key_id,
        team_id=team_id,
        bundle_id=bundle_id,
        private_key_pem=key_pem,
        environment=environment,  # type: ignore[arg-type]
        request_timeout_seconds=float(os.environ.get("AA_CONTROL_APNS_TIMEOUT", "10")),
    )


def parse_jpush_third_party_channel(raw: str) -> dict[str, Any]:
    """Parse optional JPush ``options.third_party_channel`` JSON object for OEM channels."""
    try:
        data = json.loads(raw)
    except ValueError:
        raise ValueError("AA_CONTROL_JPUSH_THIRD_PARTY_CHANNEL_JSON must be valid JSON") from None
    if not isinstance(data, dict):
        raise ValueError("AA_CONTROL_JPUSH_THIRD_PARTY_CHANNEL_JSON must be a JSON object")
    return data


def _parse_jpush_env() -> JPushConfig | None:
    app_key = os.environ.get("AA_CONTROL_JPUSH_APP_KEY", "").strip()
    master_secret = _read_secret_env(
        path_var="AA_CONTROL_JPUSH_MASTER_SECRET_PATH",
        inline_var="AA_CONTROL_JPUSH_MASTER_SECRET",
    )
    if not app_key and master_secret is None:
        return None
    missing = [
        name
        for name, value in (
            ("AA_CONTROL_JPUSH_APP_KEY", app_key),
            ("AA_CONTROL_JPUSH_MASTER_SECRET_PATH or AA_CONTROL_JPUSH_MASTER_SECRET", master_secret),
        )
        if not value
    ]
    if missing:
        raise ValueError(f"JPush is partially configured; missing {', '.join(missing)}")
    assert master_secret is not None

    raw_third_party = os.environ.get("AA_CONTROL_JPUSH_THIRD_PARTY_CHANNEL_JSON", "").strip()
    third_party_channel = parse_jpush_third_party_channel(raw_third_party) if raw_third_party else None

    raw_classification = os.environ.get("AA_CONTROL_JPUSH_CLASSIFICATION", "").strip()
    classification: int | None = None
    if raw_classification:
        try:
            classification = int(raw_classification)
        except ValueError:
            raise ValueError("AA_CONTROL_JPUSH_CLASSIFICATION must be 0 or 1") from None

    return JPushConfig(
        app_key=app_key,
        master_secret=master_secret,
        endpoint=os.environ.get("AA_CONTROL_JPUSH_ENDPOINT", DEFAULT_JPUSH_ENDPOINT).strip()
        or DEFAULT_JPUSH_ENDPOINT,
        apns_production=_env_bool("AA_CONTROL_JPUSH_APNS_PRODUCTION", default=True),
        android_channel_high=os.environ.get(
            "AA_CONTROL_JPUSH_ANDROID_CHANNEL_HIGH", DEFAULT_JPUSH_ANDROID_CHANNEL_HIGH
        ).strip()
        or DEFAULT_JPUSH_ANDROID_CHANNEL_HIGH,
        android_channel_default=os.environ.get(
            "AA_CONTROL_JPUSH_ANDROID_CHANNEL_DEFAULT", DEFAULT_JPUSH_ANDROID_CHANNEL_DEFAULT
        ).strip()
        or DEFAULT_JPUSH_ANDROID_CHANNEL_DEFAULT,
        third_party_channel=third_party_channel,
        classification=classification,
        request_timeout_seconds=float(os.environ.get("AA_CONTROL_JPUSH_TIMEOUT", "10")),
    )


def parse_desktop_update_env() -> DesktopUpdateConfig:
    raw_urls = os.environ.get("AA_CONTROL_DESKTOP_DOWNLOAD_URLS", "").strip()
    download_urls: dict[str, str] = {}
    if raw_urls:
        try:
            parsed = json.loads(raw_urls)
        except json.JSONDecodeError as exc:
            raise ValueError(
                "AA_CONTROL_DESKTOP_DOWNLOAD_URLS must be a JSON object of platform → URL"
            ) from exc
        if not isinstance(parsed, dict):
            raise ValueError("AA_CONTROL_DESKTOP_DOWNLOAD_URLS must be a JSON object of platform → URL")
        download_urls = {
            str(platform): str(url).strip()
            for platform, url in parsed.items()
            if str(url).strip()
        }
    return DesktopUpdateConfig(
        latest_version=os.environ.get("AA_CONTROL_DESKTOP_LATEST_VERSION", "").strip() or None,
        release_notes=os.environ.get("AA_CONTROL_DESKTOP_RELEASE_NOTES", "").strip() or None,
        download_urls=download_urls,
    )


def _parse_web_push_env() -> WebPushConfig | None:
    private_key = _read_secret_env(
        path_var="AA_CONTROL_WEB_PUSH_VAPID_PRIVATE_KEY_PATH",
        inline_var="AA_CONTROL_WEB_PUSH_VAPID_PRIVATE_KEY",
        unescape_newlines=True,
    )
    public_key = os.environ.get("AA_CONTROL_WEB_PUSH_VAPID_PUBLIC_KEY", "").strip() or None
    subject = os.environ.get("AA_CONTROL_WEB_PUSH_VAPID_SUBJECT", "").strip()
    if private_key is None and not (public_key or subject):
        return None
    missing = [
        name
        for name, value in (
            (
                "AA_CONTROL_WEB_PUSH_VAPID_PRIVATE_KEY_PATH or AA_CONTROL_WEB_PUSH_VAPID_PRIVATE_KEY",
                private_key,
            ),
            ("AA_CONTROL_WEB_PUSH_VAPID_SUBJECT", subject),
        )
        if not value
    ]
    if missing:
        raise ValueError(f"Web Push is partially configured; missing {', '.join(missing)}")
    assert private_key is not None
    return WebPushConfig(
        vapid_private_key=private_key,
        vapid_subject=subject,
        vapid_public_key=public_key,
        request_timeout_seconds=float(os.environ.get("AA_CONTROL_WEB_PUSH_TIMEOUT", "10")),
    )


def _parse_push_env() -> PushConfig:
    raw_ios_provider = os.environ.get("AA_CONTROL_IOS_PUSH_PROVIDER", "auto").strip().lower() or "auto"
    if raw_ios_provider not in ("auto", "apns", "jpush"):
        raise ValueError(
            f"AA_CONTROL_IOS_PUSH_PROVIDER must be 'auto', 'apns', or 'jpush', got {raw_ios_provider!r}"
        )
    return PushConfig(
        apns=_parse_apns_env(),
        jpush=_parse_jpush_env(),
        web_push=_parse_web_push_env(),
        ios_provider=raw_ios_provider,  # type: ignore[arg-type]
    )


def _parse_analytics_env() -> AnalyticsConfig:
    tzs = _env_csv("AA_CONTROL_ANALYTICS_PREWARM_TIMEZONES") or ("UTC", "Asia/Shanghai")
    raw_windows = _env_csv("AA_CONTROL_ANALYTICS_PREWARM_WINDOWS")
    windows = tuple(int(item) for item in raw_windows) if raw_windows else (7, 14, 30, 90)
    return AnalyticsConfig(
        prewarm_enabled=_env_bool("AA_CONTROL_ANALYTICS_PREWARM_ENABLED", default=True),
        live_cache_ttl_seconds=max(5, int(os.environ.get("AA_CONTROL_ANALYTICS_LIVE_CACHE_TTL", "120"))),
        trends_cache_ttl_seconds=max(10, int(os.environ.get("AA_CONTROL_ANALYTICS_TRENDS_CACHE_TTL", "600"))),
        live_prewarm_interval_seconds=max(
            5.0, float(os.environ.get("AA_CONTROL_ANALYTICS_LIVE_PREWARM_INTERVAL", "60"))
        ),
        trends_prewarm_interval_seconds=max(
            10.0, float(os.environ.get("AA_CONTROL_ANALYTICS_TRENDS_PREWARM_INTERVAL", "300"))
        ),
        prewarm_timezones=tzs,
        prewarm_windows_days=windows,
    )


def _parse_oidc_auth_env(*, required: bool) -> OidcAuthConfig | None:
    issuer = os.environ.get("AA_CONTROL_OIDC_ISSUER", "").strip()
    if not issuer:
        if required:
            raise ValueError("AA_CONTROL_OIDC_ISSUER is required when AA_CONTROL_AUTH_MODE=oidc")
        return None
    algorithms = _env_csv("AA_CONTROL_OIDC_ALGORITHMS") or DEFAULT_OIDC_ALGORITHMS
    admin_roles = _env_csv("AA_CONTROL_OIDC_ADMIN_ROLES") or ("admin",)
    return OidcAuthConfig(
        issuer=issuer,
        audiences=_env_csv("AA_CONTROL_OIDC_AUDIENCE"),
        client_id=os.environ.get("AA_CONTROL_OIDC_CLIENT_ID") or None,
        client_secret=os.environ.get("AA_CONTROL_OIDC_CLIENT_SECRET") or None,
        verify_audience=_env_bool("AA_CONTROL_OIDC_VERIFY_AUDIENCE", default=True),
        jwks_uri=os.environ.get("AA_CONTROL_OIDC_JWKS_URI") or None,
        authorization_endpoint=os.environ.get("AA_CONTROL_OIDC_AUTHORIZE_URL") or None,
        token_endpoint=os.environ.get("AA_CONTROL_OIDC_TOKEN_URL") or None,
        userinfo_endpoint=os.environ.get("AA_CONTROL_OIDC_USERINFO_URL") or None,
        end_session_endpoint=os.environ.get("AA_CONTROL_OIDC_END_SESSION_URL") or None,
        status_sync_endpoint=os.environ.get("AA_CONTROL_OIDC_STATUS_SYNC_URL") or None,
        status_sync_api_key=os.environ.get("AA_CONTROL_OIDC_STATUS_SYNC_API_KEY") or None,
        status_sync_client_id=os.environ.get("AA_CONTROL_OIDC_STATUS_SYNC_CLIENT_ID") or None,
        status_sync_client_secret=os.environ.get("AA_CONTROL_OIDC_STATUS_SYNC_CLIENT_SECRET") or None,
        status_sync_interval_seconds=int(os.environ.get("AA_CONTROL_OIDC_STATUS_SYNC_INTERVAL", "300")),
        profile_sync_interval_seconds=int(os.environ.get("AA_CONTROL_OIDC_PROFILE_SYNC_INTERVAL", "5")),
        scopes=os.environ.get("AA_CONTROL_OIDC_SCOPES", "openid profile email offline_access entitlements"),
        provider_label=os.environ.get("AA_CONTROL_OIDC_LABEL", "Agents Anywhere"),
        algorithms=algorithms,
        jwks_cache_ttl_seconds=int(os.environ.get("AA_CONTROL_OIDC_JWKS_TTL", "300")),
        jwks_min_refresh_interval_seconds=int(os.environ.get("AA_CONTROL_OIDC_JWKS_MIN_REFRESH", "10")),
        leeway_seconds=int(os.environ.get("AA_CONTROL_OIDC_LEEWAY", "30")),
        role_claim=os.environ.get("AA_CONTROL_OIDC_ROLE_CLAIM", "role"),
        admin_roles=admin_roles,
        plan_claim=os.environ.get("AA_CONTROL_OIDC_PLAN_CLAIM", "plan"),
        entitlements_claim=os.environ.get("AA_CONTROL_OIDC_ENTITLEMENTS_CLAIM", "entitlements"),
    )


def _parse_routers_env() -> tuple[RouterEndpoint, ...]:
    raw_json = os.environ.get("AA_CONTROL_ROUTERS_JSON")
    if raw_json:
        items = json.loads(raw_json)
        return tuple(
            RouterEndpoint(
                id=str(item["id"]),
                url=str(item["url"]),
                public_url=str(item.get("public_url") or item["url"]),
                username=str(item["username"]),
                password=str(item["password"]),
                failover_urls=tuple(str(u) for u in (item.get("failover_urls") or [])),
                cluster_id=(str(item["cluster_id"]).strip() or None) if item.get("cluster_id") else None,
            )
            for item in items
        )
    raw_url = os.environ.get("AA_CONTROL_ROUTER_URL") or os.environ.get("MESHCALL_ROUTER_URL")
    if not raw_url:
        return ()
    urls = [u.strip() for u in raw_url.split(",") if u.strip()]
    if not urls:
        return ()
    primary = urls[0]
    failover = tuple(urls[1:])
    return (
        RouterEndpoint(
            id=os.environ.get("AA_CONTROL_ROUTER_ID", "router-1"),
            url=primary,
            public_url=os.environ.get("AA_CONTROL_ROUTER_PUBLIC_URL", primary),
            username=os.environ.get("AA_CONTROL_ROUTER_USERNAME", "control"),
            password=os.environ.get("AA_CONTROL_ROUTER_PASSWORD", "control-dev-password"),
            failover_urls=failover,
        ),
    )


def _parse_oauth_provider_env() -> OAuthProviderConfig | None:
    client_id = os.environ.get("AA_CONTROL_OAUTH_CLIENT_ID")
    authorize_url = os.environ.get("AA_CONTROL_OAUTH_AUTHORIZE_URL")
    token_url = os.environ.get("AA_CONTROL_OAUTH_TOKEN_URL")
    userinfo_url = os.environ.get("AA_CONTROL_OAUTH_USERINFO_URL")
    if not (client_id and authorize_url and token_url and userinfo_url):
        return None
    return OAuthProviderConfig(
        name=os.environ.get("AA_CONTROL_OAUTH_PROVIDER_NAME", "oidc"),
        authorize_url=authorize_url,
        token_url=token_url,
        userinfo_url=userinfo_url,
        client_id=client_id,
        client_secret=os.environ.get("AA_CONTROL_OAUTH_CLIENT_SECRET", ""),
        scopes=os.environ.get("AA_CONTROL_OAUTH_SCOPES", "openid email profile"),
        label=os.environ.get("AA_CONTROL_OAUTH_LABEL", "OAuth"),
    )
