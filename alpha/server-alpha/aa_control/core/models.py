from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from aa_control.core.auth import AccessLevel
from aa_control.core.config import AuthMode
from aa_control.core.entitlements import EntitlementValue
from aa_control.core.telemetry import (
    ANON_ID_PATTERN,
    MAX_COUNT_PER_EVENT,
    MAX_DIMS_PER_EVENT,
    MAX_EVENTS_PER_BATCH,
    TELEMETRY_CONTRACT_VERSION,
    TelemetryChannel,
    TelemetryPlatform,
)

DeviceMode = Literal["normal", "encrypted"]
DeviceOwnership = Literal["owned", "shared"]
ShareRole = Literal["collaborator"]
ShareStatus = Literal["active", "revoked"]
DevicePlatform = Literal["macos", "linux", "windows"]
ClientPlatform = Literal["ios", "android", "desktop", "web"]
MobilePushPlatform = Literal["ios", "android"]
IosPushRoute = Literal["apns", "jpush", "disabled"]
AndroidPushRoute = Literal["jpush", "disabled"]
PresenceState = Literal["online", "offline"]
SessionState = Literal["idle", "running", "error", "disconnected", "waiting"]
DeviceResultStatus = Literal["ok", "offline", "timeout", "error", "encrypted"]
PushEventType = Literal[
    "started",
    "progress",
    "approval",
    "question",
    "activity",
    "error",
    "interrupted",
]
McpScope = Literal["devices:read", "sessions:read", "sessions:write", "approvals:answer"]
PreviewVisibility = Literal["private", "public"]
SasPairingStatus = Literal[
    "awaiting_allow",
    "pending_reveal",
    "awaiting_approval",
    "approved",
    "rejected",
    "expired",
    "invalidated",
]

ALL_MCP_SCOPES: tuple[McpScope, ...] = (
    "devices:read",
    "sessions:read",
    "sessions:write",
    "approvals:answer",
)
DEFAULT_CHECKED_MCP_SCOPES: tuple[McpScope, ...] = (
    "devices:read",
    "sessions:read",
    "sessions:write",
)


# ---------------------------------------------------------------------------
# Control Plane RPC & Presence models (`aa.v3.Control` / `aa.v3.DeviceAdmin`)
# ---------------------------------------------------------------------------


class DeviceError(BaseModel):
    model_config = ConfigDict(extra="forbid")

    code: str = Field(min_length=1)
    message: str


class NormalDeviceSummary(BaseModel):
    """Reported ONLY by normal-mode devices. Encrypted devices MUST omit this."""

    model_config = ConfigDict(extra="forbid")

    runtimes: list[str] = Field(default_factory=list)
    active_sessions: int = Field(default=0, ge=0)
    pending_approvals: int = Field(default=0, ge=0)


class PresenceProjectDigest(BaseModel):
    """Lightweight project digest reported ONLY by normal-mode devices (cached in Redis, never PG)."""

    model_config = ConfigDict(extra="ignore")

    id: str = Field(min_length=1, max_length=128)
    cwd: str = Field(max_length=2048)
    name: str = Field(max_length=256)
    updated_at: str | None = None


class PresenceSessionDigest(BaseModel):
    """Lightweight session digest reported ONLY by normal-mode devices (cached in Redis, never PG)."""

    model_config = ConfigDict(extra="ignore")

    id: str = Field(min_length=1, max_length=256)
    agent_id: str | None = None
    cwd: str | None = None
    title: str | None = None
    state: SessionState | None = None
    unread: bool = False
    pinned: bool = False
    archived: bool = False
    updated_at: str | None = None


class DeviceRecord(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=128)
    name: str = Field(min_length=1, max_length=128)
    color: str | None = Field(default=None, pattern=r"^[a-z0-9_-]{1,32}$")
    platform: DevicePlatform
    connector_version: str = Field(min_length=1, max_length=64)
    mode_hint: DeviceMode
    orches_cli_installed: bool | None = None
    presence: PresenceState
    created_at: str
    last_seen_at: str
    summary: NormalDeviceSummary | None = None
    e2e_public_key_hint: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{43}$")
    ownership: DeviceOwnership | None = None
    share_id: str | None = None
    share_role: ShareRole | None = None
    shared_at: str | None = None
    owner_user_id: str | None = None
    owner_display_name: str | None = None


class PresenceReport(BaseModel):
    model_config = ConfigDict(extra="ignore")

    device_id: str = Field(min_length=1, max_length=128)
    platform: DevicePlatform
    connector_version: str = Field(min_length=1, max_length=64)
    mode_hint: DeviceMode
    orches_cli_installed: bool | None = Field(default=None, strict=True)
    sent_at: str
    color: str | None = Field(default=None, pattern=r"^[a-z0-9_-]{1,32}$")
    clear_color: bool = False
    summary: NormalDeviceSummary | None = None
    projects: list[PresenceProjectDigest] | None = None
    sessions: list[PresenceSessionDigest] | None = None
    e2e_public_key_hint: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{43}$")


class WatchDevicesEvent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["snapshot", "upsert", "remove"]
    devices: list[DeviceRecord] | None = None
    device: DeviceRecord | None = None
    device_id: str | None = None

    def to_contract_dict(self) -> dict[str, Any]:
        if self.type == "snapshot":
            return {
                "type": "snapshot",
                "devices": [d.model_dump(exclude_none=True) for d in (self.devices or [])],
            }
        if self.type == "upsert":
            assert self.device is not None
            return {"type": "upsert", "device": self.device.model_dump(exclude_none=True)}
        return {"type": "remove", "device_id": self.device_id}


class OpenTunnelRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    device_id: str = Field(min_length=1, max_length=128)
    client_id: str | None = Field(default=None, min_length=1, max_length=128)
    e2e_key: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{43}$")


class OpenTunnelResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    router_url: str
    credential: str = Field(pattern=r"^mtun_")
    tunnel_id: str = Field(min_length=1, max_length=128)
    expires_at: str
    mode: DeviceMode


class RevokeTunnelRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    device_id: str = Field(min_length=1, max_length=128)
    tunnel_id: str = Field(min_length=1, max_length=128)


class RevokeTunnelResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    ok: bool
    revoked: bool
    device_notified: bool = False


class SessionSummary(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=256)
    title: str
    agent: str = Field(min_length=1)
    device_id: str = Field(min_length=1, max_length=128)
    cwd: str
    state: SessionState
    unread: bool = False
    pinned: bool = False
    archived: bool = False
    hidden: bool = False
    updated_at: str


class SessionListPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    sessions: list[SessionSummary] = Field(default_factory=list)
    projects: list[str] = Field(default_factory=list)


class DeviceSessionResult(BaseModel):
    model_config = ConfigDict(extra="forbid")

    device_id: str = Field(min_length=1, max_length=128)
    status: DeviceResultStatus
    value: SessionListPayload | None = None
    error: DeviceError | None = None


class ListSessionsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    device_ids: list[str] | None = None
    limit_per_device: int | None = Field(default=None, ge=1, le=500)


class ListSessionsOnceResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    results: list[DeviceSessionResult]


class DeviceAdminPingResponse(BaseModel):
    model_config = ConfigDict(extra="ignore")

    ok: Literal[True] = True
    device_id: str | None = None
    device_name: str | None = None
    mode: DeviceMode | None = None
    connector_version: str | None = None
    server_time: str
    uptime_seconds: int | None = None


class DeviceAdminCloseTunnelSessionsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    client_pub_key: str | None = Field(default=None, min_length=1, max_length=256)
    tunnel_id: str | None = Field(default=None, min_length=1, max_length=256)
    reason: str | None = Field(default=None, max_length=256)


class DeviceAdminCloseTunnelSessionsResponse(BaseModel):
    model_config = ConfigDict(extra="ignore")

    closed: int = Field(default=0, ge=0)


class DeviceAdminUpdateInfo(BaseModel):
    model_config = ConfigDict(extra="ignore")

    current_version: str | None = None
    latest_version: str | None = None
    update_available: bool = False
    checked_at: str | None = None
    release_url: str | None = None


class DeviceAdminRenameRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    device_name: str = Field(min_length=1, max_length=128)


class DeviceAdminRenameResponse(BaseModel):
    model_config = ConfigDict(extra="ignore")

    device_name: str


class DeviceAdminSetColorRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    device_color: str | None = Field(default=None, min_length=1, max_length=32)


class DeviceAdminSetColorResponse(BaseModel):
    model_config = ConfigDict(extra="ignore")

    device_color: str | None = None


class DeviceAdminForceLogoutRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    reason: str | None = Field(default=None, max_length=256)


class DeviceAdminForceLogoutResponse(BaseModel):
    model_config = ConfigDict(extra="ignore")

    ok: Literal[True] = True


class DeviceAdminRevokeCollaboratorClientsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    share_id: str | None = Field(default=None, min_length=1, max_length=128)
    user_id: str | None = Field(default=None, min_length=1, max_length=128)
    tunnel_ids: list[str] = Field(default_factory=list)


class DeviceAdminRevokeCollaboratorClientsResponse(BaseModel):
    model_config = ConfigDict(extra="ignore")

    revoked_clients: int = Field(default=0, ge=0)
    closed_sessions: int = Field(default=0, ge=0)


class PairingStartRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    pairing_id: str = Field(min_length=1, max_length=256)
    c_pub: str = Field(min_length=1, max_length=64)
    client_label: str = Field(min_length=1, max_length=128)
    commit: str = Field(min_length=1, max_length=64)
    platform: str | None = Field(default=None, max_length=32)


class DeviceAdminPairingStartRequest(PairingStartRequest):
    """Server -> Connector `DeviceAdmin/pairing_start` payload with server-authoritative collaborator metadata."""

    role: Literal["owner", "collaborator"] | None = None
    share_id: str | None = Field(default=None, min_length=1, max_length=128)
    requester_user_id: str | None = Field(default=None, min_length=1, max_length=128)
    requester_display_name: str | None = Field(default=None, max_length=256)
    requester_email: str | None = Field(default=None, max_length=320)


class PairingStartResponse(BaseModel):
    model_config = ConfigDict(extra="ignore")

    device_id: str
    status: SasPairingStatus
    expires_at: str


class PairingRevealRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    pairing_id: str = Field(min_length=1, max_length=256)
    nonce_c: str = Field(min_length=1, max_length=64)


class PairingStatusRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    pairing_id: str = Field(min_length=1, max_length=256)


class PairingStatusResponse(BaseModel):
    """SAS pairing relay status; deliberately NEVER carries `sas_code`."""

    model_config = ConfigDict(extra="ignore")

    pairing_id: str
    device_id: str
    status: SasPairingStatus
    expires_at: str
    d_pub: str | None = None
    nonce_d: str | None = None


class PushNotificationRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    device_id: str = Field(min_length=1, max_length=128)
    event_type: PushEventType
    session_id: str | None = Field(default=None, min_length=1, max_length=256)
    agent_id: str | None = Field(default=None, min_length=1, max_length=64)
    agent_name: str | None = Field(default=None, max_length=64)
    session_title: str | None = Field(default=None, max_length=160)
    title: str | None = Field(default=None, max_length=160)
    body: str | None = Field(default=None, max_length=512)
    actor_role: Literal["owner", "collaborator"] | None = None
    todo_done: int | None = Field(default=None, ge=0, le=1000)
    todo_total: int | None = Field(default=None, ge=0, le=1000)
    detail: str | None = Field(default=None, max_length=160)
    event_id: str | None = Field(default=None, max_length=128)
    interaction_id: str | None = Field(default=None, max_length=128)
    interaction_role: str | None = Field(default=None, max_length=64)
    blocking: bool | None = None


class PushPreferencesResponse(BaseModel):
    notify_shared_activity: bool = False
    notify_on_approval: bool = True
    notify_on_question: bool = True
    notify_on_complete: bool = True
    notify_on_error: bool = True
    notify_sound: bool = True


class PutPushPreferencesRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    notify_shared_activity: bool | None = None
    notify_on_approval: bool | None = None
    notify_on_question: bool | None = None
    notify_on_complete: bool | None = None
    notify_on_error: bool | None = None
    notify_sound: bool | None = None


class PushNotificationAck(BaseModel):
    model_config = ConfigDict(extra="forbid")

    queued: int
    content_stripped: bool


class RegisterClientPushRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    client_id: str = Field(min_length=1, max_length=128)
    platform: ClientPlatform
    push_token: str | None = Field(default=None, max_length=2048)
    label: str | None = Field(default=None, max_length=128)


class WebPushVapidKeyResponse(BaseModel):
    enabled: bool
    public_key: str | None = None


class WebPushSubscriptionKeys(BaseModel):
    model_config = ConfigDict(extra="forbid")

    p256dh: str = Field(min_length=16, max_length=256)
    auth: str = Field(min_length=8, max_length=128)


class WebPushSubscriptionPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    endpoint: str = Field(min_length=8, max_length=1500)
    keys: WebPushSubscriptionKeys


class PutWebPushSubscriptionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    client_id: str = Field(min_length=1, max_length=128)
    label: str | None = Field(default=None, max_length=128)
    subscription: WebPushSubscriptionPayload


class PutWebPushSubscriptionResponse(BaseModel):
    ok: Literal[True] = True
    client_id: str
    subscription_version: str | None = None


class DeleteWebPushSubscriptionResponse(BaseModel):
    ok: Literal[True] = True
    removed: bool


LiveActivityApnsEnvironment = Literal["production", "sandbox"]


class PutMobilePushTokenRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    client_id: str = Field(min_length=1, max_length=128)
    platform: MobilePushPlatform
    push_token: str = Field(min_length=1, max_length=512)
    label: str | None = Field(default=None, max_length=128)
    notifications_enabled: bool | None = None
    notify_on_approval: bool | None = None
    notify_on_question: bool | None = None
    notify_on_complete: bool | None = None
    notify_on_error: bool | None = None
    notify_sound: bool | None = None
    apns_environment: LiveActivityApnsEnvironment | None = None


class PutMobilePushTokenResponse(BaseModel):
    ok: Literal[True] = True
    client_id: str
    platform: MobilePushPlatform


class DeleteMobilePushTokenResponse(BaseModel):
    ok: Literal[True] = True
    removed: bool


class LiveActivityTrackedSessionModel(BaseModel):
    model_config = ConfigDict(extra="ignore")

    device_id: str = Field(min_length=1, max_length=128)
    session_id: str | None = Field(default=None, max_length=256)
    device_name: str = Field(default="", max_length=128)
    device_color: str | None = Field(default=None, max_length=32)
    title: str | None = Field(default=None, max_length=160)
    detail: str | None = Field(default=None, max_length=160)
    agent_id: str | None = Field(default=None, max_length=64)
    agent_name: str | None = Field(default=None, max_length=64)
    phase: str = Field(default="running", max_length=32)
    todo_done: int = Field(default=0, ge=0, le=10000)
    todo_total: int = Field(default=0, ge=0, le=10000)
    started_at_epoch: float = 0.0
    updated_at_epoch: float = 0.0
    encrypted: bool = False
    last_opened_at_epoch: float | None = None


class PutLiveActivityTokenRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    client_id: str = Field(min_length=1, max_length=128)
    activity_id: str = Field(min_length=1, max_length=128)
    push_token: str = Field(min_length=1, max_length=512)
    device_id: str = Field(min_length=1, max_length=128)
    session_id: str | None = Field(default=None, max_length=256)
    encrypted: bool = False
    device_name: str = Field(default="", max_length=128)
    device_color: str | None = Field(default=None, max_length=32)
    title: str | None = Field(default=None, max_length=160)
    agent_id: str | None = Field(default=None, max_length=64)
    agent_name: str | None = Field(default=None, max_length=64)
    started_at_epoch: float = 0.0
    todo_done: int = Field(default=0, ge=0, le=10000)
    todo_total: int = Field(default=0, ge=0, le=10000)
    apns_environment: LiveActivityApnsEnvironment = "production"
    expand_on_progress: bool = False
    expand_on_alerts: bool = False
    expand_on_approval: bool | None = None
    expand_on_question: bool | None = None
    expand_on_complete: bool | None = None
    expand_on_error: bool | None = None
    alert_sound_enabled: bool = True
    question_sound_enabled: bool = False
    notifications_enabled: bool | None = None
    pinned_device_id: str | None = Field(default=None, max_length=128)
    pinned_session_id: str | None = Field(default=None, max_length=256)
    sessions: list[LiveActivityTrackedSessionModel] | None = Field(default=None, max_length=12)
    total_active_count: int | None = Field(default=None, ge=0, le=1000)


class PutLiveActivityStartTokenRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    client_id: str = Field(min_length=1, max_length=128)
    push_to_start_token: str = Field(min_length=1, max_length=512)
    apns_environment: LiveActivityApnsEnvironment = "production"
    enabled: bool = True
    expand_on_progress: bool = False
    expand_on_alerts: bool = False
    expand_on_approval: bool | None = None
    expand_on_question: bool | None = None
    expand_on_complete: bool | None = None
    expand_on_error: bool | None = None
    alert_sound_enabled: bool = True
    question_sound_enabled: bool = False
    notifications_enabled: bool | None = None


class PutLiveActivityTokenResponse(BaseModel):
    ok: Literal[True] = True
    ttl_seconds: int


class DeleteLiveActivityTokenResponse(BaseModel):
    ok: Literal[True] = True
    removed: bool


class PushConfigResponse(BaseModel):
    ios_route: IosPushRoute
    android_route: AndroidPushRoute
    web_push_enabled: bool
    vapid_public_key: str | None = None
    apns_live_activity_enabled: bool = False
    apns_live_activity_push_to_start_enabled: bool = False


class EmptyRequest(BaseModel):
    pass


class OkResponse(BaseModel):
    ok: bool = True


class ListDevicesResponse(BaseModel):
    devices: list[DeviceRecord]


class PresenceAck(BaseModel):
    accepted: int


# ---------------------------------------------------------------------------
# FastAPI HTTP auth, RFC 8628 Device Flow & device lifecycle models
# ---------------------------------------------------------------------------


class UserView(BaseModel):
    id: str
    email: str | None = None
    display_name: str
    avatar: str | None = None
    role: str
    created_at: str
    plan: str | None = None
    entitlements: dict[str, EntitlementValue] = Field(default_factory=dict)
    active_context: dict[str, Any] | None = None


class OidcPublicConfig(BaseModel):
    issuer: str
    client_id: str | None = None
    scopes: str
    authorization_endpoint: str | None = None
    token_endpoint: str | None = None
    userinfo_endpoint: str | None = None
    jwks_uri: str | None = None
    end_session_endpoint: str | None = None


class AuthConfigResponse(BaseModel):
    auth_mode: AuthMode = "local"
    channel: Literal["release", "alpha"] = "release"
    needs_bootstrap: bool
    registration_open: bool
    oauth_enabled: bool
    oauth_provider_label: str | None = None
    oidc: OidcPublicConfig | None = None
    web_origin: str | None = None
    terms_url: str | None = None
    privacy_url: str | None = None
    server_time: str


class RegisterRequest(BaseModel):
    email: str = Field(min_length=3, max_length=254)
    password: str = Field(min_length=8, max_length=256)
    display_name: str = Field(default="", max_length=128)
    setup_token: str | None = None
    client_id: str | None = Field(default=None, max_length=128)
    client_platform: ClientPlatform = "web"


class LoginRequest(BaseModel):
    email: str = Field(min_length=3, max_length=254)
    password: str = Field(min_length=1, max_length=256)
    client_id: str | None = Field(default=None, max_length=128)
    client_platform: ClientPlatform = "web"


class AuthTokenResponse(BaseModel):
    user: UserView
    access_token: str
    refresh_token: str
    expires_in: int
    client_id: str
    access_level: AccessLevel = "full"


class RefreshRequest(BaseModel):
    refresh_token: str = Field(min_length=16)


class LogoutRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    refresh_token: str = Field(min_length=16)
    all_sessions: bool = False


class DeviceAuthStartRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    access_level: AccessLevel = "device"
    client_name: str | None = Field(default=None, max_length=128)
    client_label: str | None = Field(default=None, max_length=128)
    platform: str | None = Field(default=None, max_length=32)

    @property
    def effective_label(self) -> str | None:
        raw = (self.client_name or self.client_label or "").strip()
        return raw or None


class DeviceAuthStartResponse(BaseModel):
    device_code: str
    user_code: str
    verification_uri: str
    verification_uri_complete: str
    access_level: AccessLevel
    expires_at: str
    expires_in: int
    interval: int


class DeviceAuthPreviewResponse(BaseModel):
    user_code: str
    access_level: AccessLevel
    client_label: str | None = None
    platform: str | None = None
    expires_at: str
    status: Literal["pending", "claimed", "expired"]


class DeviceAuthClaimRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    user_code: str = Field(min_length=4, max_length=32)


class DeviceAuthClaimResponse(BaseModel):
    ok: Literal[True] = True
    access_level: AccessLevel


class DeviceAuthPollRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    device_code: str = Field(min_length=16, max_length=256)


MobileLoginStatus = Literal[
    "pending_scan",
    "pending_web_confirm",
    "approved",
    "rejected",
    "consumed",
    "expired",
]


class MobileLoginQrCreateResponse(BaseModel):
    user_id: str
    user_email: str | None = None
    display_name: str
    login_token: str
    expires_at: str
    expires_in: int
    server_time: str


class MobileLoginRequestPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    user_id: str = Field(min_length=1, max_length=128)
    login_token: str = Field(min_length=20, max_length=256)
    device_name: str = Field(min_length=1, max_length=128)
    client_id: str | None = Field(default=None, min_length=1, max_length=128)
    client_platform: ClientPlatform = "ios"


class MobileLoginRequestResponse(BaseModel):
    status: MobileLoginStatus
    request_secret: str
    expires_at: str
    server_time: str


class MobileLoginStatusRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    login_token: str = Field(min_length=20, max_length=256)
    request_secret: str | None = Field(default=None, min_length=20, max_length=256)


class MobileLoginConfirmRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    login_token: str = Field(min_length=20, max_length=256)
    approved: bool


class MobileLoginStatusResponse(BaseModel):
    status: MobileLoginStatus
    user_id: str
    device_name: str | None = None
    client_platform: ClientPlatform | None = None
    expires_at: str
    requested_at: str | None = None
    approved_at: str | None = None
    server_time: str


class MobileLoginExchangeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    user_id: str = Field(min_length=1, max_length=128)
    login_token: str = Field(min_length=20, max_length=256)
    request_secret: str = Field(min_length=20, max_length=256)


class ClientRouterTokenRequest(BaseModel):
    client_id: str = Field(min_length=1, max_length=128)
    platform: ClientPlatform = "web"


class RouterTokenEntry(BaseModel):
    router_id: str
    router_url: str
    token: str
    token_id: str
    expires_at: str


class ClientRouterTokenResponse(BaseModel):
    principal: str
    tokens: list[RouterTokenEntry]


class RegisterDeviceRequest(BaseModel):
    """Explicit device registration (spec §3): ``mode_hint`` is mandatory with NO default."""

    model_config = ConfigDict(extra="forbid")

    device_id: str | None = Field(default=None, min_length=8, max_length=128)
    name: str = Field(min_length=1, max_length=128)
    color: str | None = Field(default=None, pattern=r"^[a-z0-9_-]{1,32}$")
    platform: DevicePlatform
    mode_hint: DeviceMode
    connector_version: str = Field(default="3.0.0", min_length=1, max_length=64)
    e2e_public_key_hint: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{43}$")

    @model_validator(mode="after")
    def _validate_encrypted_key(self) -> RegisterDeviceRequest:
        if self.mode_hint == "encrypted" and not self.e2e_public_key_hint:
            raise ValueError("e2e_public_key_hint is required when mode_hint='encrypted'")
        return self


class UpdateDeviceRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str | None = Field(default=None, min_length=1, max_length=128)
    color: str | None = Field(default=None, pattern=r"^[a-z0-9_-]{1,32}$")
    clear_color: bool = False
    mode_hint: DeviceMode | None = None
    connector_version: str | None = Field(default=None, min_length=1, max_length=64)
    e2e_public_key_hint: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{43}$")


class DeviceEnvelopeResponse(BaseModel):
    device: DeviceRecord


class RegisterDeviceResponse(BaseModel):
    device: DeviceRecord
    device_secret: str
    notice: str = "Device name is visible to the control plane server."


class DeviceRouterTokenRequest(BaseModel):
    device_id: str = Field(min_length=1, max_length=128)
    device_secret: str = Field(min_length=16)


class DeviceRouterTokenResponse(BaseModel):
    device_id: str
    principal: str
    tokens: list[RouterTokenEntry]
    device_name: str | None = None
    device_color: str | None = None


# ---------------------------------------------------------------------------
# Port Previews & FRP HTTP Plugin models (spec §5)
# ---------------------------------------------------------------------------


class FrpTlsConfigView(BaseModel):
    enable: bool = True
    server_name: str | None = None
    ca_cert_pem: str | None = None
    disable_custom_tls_first_byte: bool | None = None


class CreatePreviewSlotRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    local_port: int = Field(ge=1, le=65535)
    local_host: str = Field(default="127.0.0.1", min_length=1, max_length=255)
    visibility: PreviewVisibility = "private"
    ttl_minutes: int | None = Field(default=None, ge=1, le=1440)
    title: str | None = Field(default=None, max_length=200)
    device_id: str | None = Field(default=None, min_length=1, max_length=128)


class PreviewSlotGrantResponse(BaseModel):
    preview_id: str
    url: str
    subdomain: str
    frp_server_addr: str
    frp_tls_config: FrpTlsConfigView | None = None
    preview_ticket: str
    visibility: PreviewVisibility
    expires_at: str
    title: str | None = None


class UpdatePreviewSlotRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    visibility: PreviewVisibility | None = None
    title: str | None = Field(default=None, max_length=200)


class UpdatedPreviewSlotResponse(BaseModel):
    preview_id: str
    visibility: PreviewVisibility
    title: str | None = None
    expires_at: str
    url: str


class PreviewSummaryView(BaseModel):
    preview_id: str
    device_id: str
    url: str
    subdomain: str
    local_host: str
    local_port: int
    visibility: PreviewVisibility
    title: str | None = None
    created_at: str
    expires_at: str


class ListPreviewsResponse(BaseModel):
    previews: list[PreviewSummaryView]


class AdminPreviewRecord(BaseModel):
    preview_id: str
    user_id: str
    user_email: str | None = None
    device_id: str
    url: str
    subdomain: str
    visibility: PreviewVisibility
    title: str | None = None
    created_at: str
    expires_at: str


class AdminPreviewListResponse(BaseModel):
    previews: list[AdminPreviewRecord]


class AdminPreviewPolicyRecord(BaseModel):
    user_id: str
    email: str | None = None
    display_name: str | None = None
    allow_private: bool | None = None
    allow_public: bool | None = None
    max_active: int | None = None
    max_ttl_minutes: int | None = None


class AdminPreviewPolicyListResponse(BaseModel):
    policies: list[AdminPreviewPolicyRecord]


class UpdateAdminPreviewPolicyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    allow_private: bool | None = None
    allow_public: bool | None = None
    max_active: int | None = Field(default=None, ge=0)
    max_ttl_minutes: int | None = Field(default=None, ge=1, le=1440)


class PreviewAuthCodeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    next_path: str = Field(default="/", max_length=1024)


class PreviewAuthCodeResponse(BaseModel):
    code: str
    redirect_url: str
    expires_in: int


class VerifyPreviewAuthCodeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    code: str = Field(min_length=16, max_length=256)
    subdomain: str = Field(min_length=1, max_length=63)


class VerifyPreviewAuthCodeResponse(BaseModel):
    preview_id: str
    user_id: str
    subdomain: str
    cookie_name: str
    cookie_value: str
    expires_at: str
    next_path: str


# ---------------------------------------------------------------------------
# Quota-limited cloud drive & large-file relay models
# ---------------------------------------------------------------------------

DrivePurpose = Literal["transfer", "assistant_vfs"]
DriveEncryptionMode = Literal["none", "account_dek", "ephemeral_key"]
DriveFileStatus = Literal["pending", "ready"]
DriveConflictPolicy = Literal["rename", "fail", "replace"]
DriveSystemFolder = Literal["transfers", "orches"]
DriveEntryKind = Literal["file", "folder"]
DriveTransferStatus = Literal["hashing", "uploading", "completing", "done", "failed", "cancelled"]
DriveTransferProgressPhase = Literal["hashing", "uploading", "completing"]
DriveTransferSourceKind = Literal["browser", "device", "attachment", "mcp", "mobile"]
DriveTransferEventType = Literal["upsert", "remove", "cleared"]


class PresignedHttpTarget(BaseModel):
    method: Literal["PUT", "GET"]
    url: str
    headers: dict[str, str] = Field(default_factory=dict)
    expires_at: str


class DriveFileView(BaseModel):
    id: str
    purpose: DrivePurpose
    status: DriveFileStatus
    size_bytes: int
    sha256: str
    etag: str | None = None
    filename: str | None = None
    mime_type: str | None = None
    vfs_path: str | None = None
    path: str
    name: str
    parent_path: str
    ref: str
    managed: bool = False
    encryption_mode: DriveEncryptionMode = "none"
    encryption_nonce: str | None = None
    encryption_key_version: int | None = None
    encrypted_meta: str | None = None
    source_device_id: str | None = None
    ttl_seconds: int
    created_at: str
    completed_at: str | None = None
    expires_at: str


class DriveFolderView(BaseModel):
    id: str
    path: str
    name: str
    parent_path: str
    ref: str
    system: DriveSystemFolder | None = None
    managed: bool = False
    created_at: str
    updated_at: str


class DriveQuotaView(BaseModel):
    enabled: bool
    rpc_direct_max_bytes: int
    quota_bytes: int | None = None
    used_bytes: int
    reserved_bytes: int
    remaining_bytes: int | None = None
    max_file_bytes: int | None = None
    default_ttl_seconds: int
    max_ttl_seconds: int
    file_count: int
    policy_source: str


class CreateDriveUploadRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    purpose: DrivePurpose = "transfer"
    size_bytes: int = Field(gt=0)
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    filename: str | None = Field(default=None, max_length=255)
    mime_type: str | None = Field(default=None, max_length=128)
    vfs_path: str | None = Field(default=None, max_length=512)
    path: str | None = Field(default=None, min_length=1, max_length=2048)
    folder: str | None = Field(default=None, min_length=1, max_length=2048)
    on_conflict: DriveConflictPolicy | None = None
    ttl_seconds: int | None = Field(default=None, ge=60)
    encryption_mode: DriveEncryptionMode = "none"
    encryption_nonce: str | None = Field(default=None, max_length=64)
    encryption_key_version: int | None = Field(default=None, ge=1)
    encrypted_meta: str | None = Field(default=None, max_length=8192)
    source_kind: DriveTransferSourceKind | None = None
    source_device_id: str | None = Field(default=None, max_length=128)
    source_device_name: str | None = Field(default=None, max_length=128)
    source_path: str | None = Field(default=None, max_length=2048)


class CreateDriveUploadResponse(BaseModel):
    file: DriveFileView
    upload: PresignedHttpTarget


class ReportDriveTransferProgressRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    phase: DriveTransferProgressPhase = "uploading"
    transferred_bytes: int = Field(ge=0)
    total_bytes: int | None = Field(default=None, ge=0)
    bytes_per_second: int | None = Field(default=None, ge=0)


class DriveTransferTaskView(BaseModel):
    id: str
    file_id: str
    name: str | None = None
    encrypted: bool = False
    folder: str
    drive_path: str | None = None
    size_bytes: int
    transferred_bytes: int = 0
    bytes_per_second: int | None = None
    status: DriveTransferStatus
    source_kind: DriveTransferSourceKind
    source_device_id: str | None = None
    source_device_name: str | None = None
    source_path: str | None = None
    error: str | None = None
    created_at_ms: int
    updated_at_ms: int
    completed_at_ms: int | None = None


class ListDriveTransfersResponse(BaseModel):
    transfers: list[DriveTransferTaskView]


class DriveTransferStreamEvent(BaseModel):
    event: DriveTransferEventType
    payload: dict[str, Any]


class CompleteDriveUploadRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    etag: str | None = Field(default=None, max_length=256)
    on_conflict: DriveConflictPolicy | None = None


class DriveDownloadUrlResponse(BaseModel):
    file: DriveFileView
    download: PresignedHttpTarget


class CreateDriveShareLinkRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    expires_in_seconds: int | None = Field(default=None, ge=300, le=30 * 86400)


class DriveShareLinkView(BaseModel):
    id: str
    file_id: str
    code: str
    url: str
    expires_at: str
    download_count: int = 0
    last_downloaded_at: str | None = None
    created_at: str


class ListDriveShareLinksResponse(BaseModel):
    links: list[DriveShareLinkView]


class ListDriveFilesResponse(BaseModel):
    files: list[DriveFileView]
    quota: DriveQuotaView


class DriveEntriesResponse(BaseModel):
    path: str
    ref: str
    folder: DriveFolderView | None = None
    folders: list[DriveFolderView]
    files: list[DriveFileView]
    total_files: int
    quota: DriveQuotaView


class CreateDriveFolderRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    path: str = Field(min_length=1, max_length=2048)
    exist_ok: bool = False


class MoveDriveEntryRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    path: str = Field(min_length=1, max_length=2048)


class DriveFolderMoveResponse(BaseModel):
    folder: DriveFolderView
    moved_folders: int
    moved_files: int


class DriveFolderDeleteResponse(BaseModel):
    ok: bool
    deleted_folders: int
    deleted_files: int


class DriveResolveResponse(BaseModel):
    kind: DriveEntryKind
    path: str
    ref: str
    folder: DriveFolderView | None = None
    file: DriveFileView | None = None


class DrivePolicyOverrideView(BaseModel):
    quota_bytes: int | None = None
    max_file_bytes: int | None = None
    default_ttl_seconds: int | None = None
    max_ttl_seconds: int | None = None
    updated_by: str | None = None
    updated_at: str | None = None


class UpdateDrivePolicyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    quota_bytes: int | None = Field(default=None, ge=-1)
    max_file_bytes: int | None = Field(default=None, ge=-1)
    default_ttl_seconds: int | None = Field(default=None, ge=60)
    max_ttl_seconds: int | None = Field(default=None, ge=60)


class AdminDrivePolicyResponse(BaseModel):
    user_id: str
    override: DrivePolicyOverrideView | None = None
    effective: DriveQuotaView


# ---------------------------------------------------------------------------
# Portable assistant (Orches) sync, KEK/DEK key envelope & Tokens Anywhere
# ---------------------------------------------------------------------------

AssistantKdf = Literal["pbkdf2-sha256", "argon2id"]
AssistantWrapAlg = Literal["AES-256-GCM"]
AssistantEventType = Literal["assistant", "assistant_encryption", "assistant_tokens", "providers"]
ProviderApiFormat = Literal[
    "anthropic-messages",
    "openai-completions",
    "openai-responses",
    "google-generative-ai",
]


class PutAssistantConversationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    encrypted: bool = False
    updated_at: int = Field(ge=0)
    hash: str = Field(min_length=1, max_length=64)
    device: str = Field(min_length=1, max_length=64)
    title: str | None = Field(default=None, max_length=200)
    messages: list[dict[str, Any]] | None = None
    settings: dict[str, Any] | None = None
    key_version: int | None = Field(default=None, ge=1)
    dek_epoch: int | None = Field(default=None, ge=1)
    nonce: str | None = Field(default=None, max_length=64)
    ciphertext: str | None = None
    encrypted_meta: str | None = None
    meta_nonce: str | None = Field(default=None, max_length=64)


class AssistantConversationMeta(BaseModel):
    id: str
    encrypted: bool = False
    title: str | None = None
    encrypted_meta: str | None = None
    meta_nonce: str | None = None
    key_version: int | None = None
    dek_epoch: int | None = None
    updated_at: int
    hash: str
    device: str
    size: int


class AssistantConversationDetail(AssistantConversationMeta):
    settings: dict[str, Any] | None = None
    messages: list[dict[str, Any]] | None = None
    nonce: str | None = None
    ciphertext: str | None = None


class AssistantConversationTombstone(BaseModel):
    id: str
    deleted_at: int


class ListAssistantConversationsResponse(BaseModel):
    conversations: list[AssistantConversationMeta]
    tombstones: list[AssistantConversationTombstone] = Field(default_factory=list)
    max_conversations: int
    max_conversation_bytes: int


class AssistantStreamEvent(BaseModel):
    event: AssistantEventType
    payload: dict[str, Any]


class AssistantKeyEnvelopePayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kdf: AssistantKdf
    kdf_params: dict[str, Any]
    salt: str = Field(min_length=16, max_length=256)
    wrap_alg: AssistantWrapAlg = "AES-256-GCM"
    wrap_nonce: str | None = Field(default=None, max_length=64)
    wrapped_dek: str = Field(min_length=32, max_length=1024)


class PutAssistantKeyEnvelopeRequest(AssistantKeyEnvelopePayload):
    expected_version: int | None = Field(default=None, ge=0)
    device: str | None = Field(default=None, max_length=64)


class ResetAssistantEncryptionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    confirm_wipe: bool
    new_envelope: AssistantKeyEnvelopePayload | None = None
    wipe_drive_vfs: bool = True
    device: str | None = Field(default=None, max_length=64)


class AssistantKeyEnvelopeView(BaseModel):
    kdf: AssistantKdf
    kdf_params: dict[str, Any]
    salt: str
    wrap_alg: AssistantWrapAlg
    wrap_nonce: str | None = None
    wrapped_dek: str
    key_version: int
    dek_epoch: int
    created_at: str
    updated_at: str


class AssistantEncryptionStatusResponse(BaseModel):
    enabled: bool
    envelope: AssistantKeyEnvelopeView | None = None


class ResetAssistantEncryptionResponse(BaseModel):
    enabled: bool
    envelope: AssistantKeyEnvelopeView | None = None
    wiped_conversations: int
    wiped_drive_files: int
    wiped_providers: int = 0


ReasoningEffort = Literal["off", "minimal", "low", "medium", "high", "xhigh", "max"]
ProviderModelMode = Literal["manual", "auto"]
ProviderModelSource = Literal["auto", "manual"]


class ProfileEndpointInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    format: ProviderApiFormat
    base_url: str = Field(min_length=1, max_length=2048)
    api_key: str | None = Field(default=None, max_length=4096)


class ProfileEndpointView(BaseModel):
    format: ProviderApiFormat
    base_url: str
    api_key: str | None = None
    has_key: bool = False


class ProfileModelEntryModel(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=256)
    name: str | None = Field(default=None, max_length=120)
    formats: list[ProviderApiFormat] | None = Field(default=None, max_length=4)
    reasoning: ReasoningEffort | None = None
    enabled: bool = True
    source: ProviderModelSource | None = None


class TokensModelOverrideEntry(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enabled: bool | None = None
    name: str | None = Field(default=None, max_length=120)
    reasoning: ReasoningEffort | None = None


class TokensModelOverrides(BaseModel):
    model_config = ConfigDict(extra="forbid")

    models: dict[str, TokensModelOverrideEntry] = Field(default_factory=dict)
    disabled_formats: list[ProviderApiFormat] = Field(default_factory=list, max_length=4)
    manual_models: list[ProfileModelEntryModel] = Field(default_factory=list, max_length=200)
    updated_at: int | None = Field(default=None, ge=0)


class PutUserProviderRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    schema_version: int | None = Field(default=None, ge=1, le=2)
    encrypted: bool = False
    updated_at: int = Field(ge=0)
    hash: str = Field(min_length=1, max_length=64)
    device: str = Field(min_length=1, max_length=64)
    # Non-E2EE sync payload (every api_key is still encrypted at rest on the server)
    name: str | None = Field(default=None, max_length=120)
    base_url: str | None = Field(default=None, max_length=2048)
    api_format: ProviderApiFormat | None = None
    api_key: str | None = Field(default=None, max_length=4096)
    model: str | None = Field(default=None, max_length=256)
    models: list[str] | None = Field(default=None, max_length=300)
    model_mode: ProviderModelMode | None = None
    endpoints: list[ProfileEndpointInput] | None = Field(default=None, max_length=4)
    model_entries: list[ProfileModelEntryModel] | None = Field(default=None, max_length=300)
    models_fetched_at: int | None = Field(default=None, ge=0)
    # E2EE sync payload (encrypted client-side with account DEK)
    key_version: int | None = Field(default=None, ge=1)
    dek_epoch: int | None = Field(default=None, ge=1)
    nonce: str | None = Field(default=None, max_length=64)
    ciphertext: str | None = Field(default=None, max_length=90_000)


class UserProviderRecordView(BaseModel):
    id: str
    schema_version: int = 1
    encrypted: bool = False
    deleted: bool = False
    updated_at: int
    hash: str
    device: str
    name: str | None = None
    base_url: str | None = None
    api_format: ProviderApiFormat | None = None
    api_key: str | None = None
    has_key: bool = False
    model: str | None = None
    models: list[str] | None = None
    model_mode: ProviderModelMode | None = None
    endpoints: list[ProfileEndpointView] | None = None
    model_entries: list[ProfileModelEntryModel] | None = None
    models_fetched_at: int | None = None
    key_version: int | None = None
    dek_epoch: int | None = None
    nonce: str | None = None
    ciphertext: str | None = None


class ListUserProvidersResponse(BaseModel):
    providers: list[UserProviderRecordView]
    max_providers: int


class PutAssistantTokensRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    key: str = Field(min_length=8, max_length=300)
    refresh: str | None = Field(default=None, max_length=500)
    tokens_url: str | None = Field(default=None, max_length=256)


class AssistantTokensView(BaseModel):
    connected: bool
    key: str | None = None
    prefix: str | None = None
    connected_at: str | None = None
    refreshed_at: str | None = None
    kept: bool | None = None
    hint: str | None = None
    tokens_url: str
    client_id: str
    available_sites: list[str] = Field(default_factory=list)
    model_overrides: TokensModelOverrides | None = None


class AssistantTokensBalanceView(BaseModel):
    connected: bool
    available: str | None = None
    balance: str | None = None
    held: str | None = None
    bonus: str | None = None
    currency: str = "USD"
    tokens_url: str | None = None
    billing_url: str | None = None
    reason: str | None = None


class DeleteAssistantTokensResponse(BaseModel):
    connected: bool
    removed: bool


class StartAssistantTokensDeviceRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    tokens_url: str | None = Field(default=None, max_length=256)


class AssistantTokensDeviceStartView(BaseModel):
    tokens_url: str
    client_id: str
    device_code: str
    user_code: str
    verification_uri: str
    verification_uri_complete: str
    expires_in: int
    interval: int


class PollAssistantTokensDeviceRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    tokens_url: str = Field(min_length=1, max_length=256)
    device_code: str = Field(min_length=8, max_length=512)
    interval: int | None = Field(default=None, ge=1, le=120)


class AssistantTokensDevicePollView(BaseModel):
    status: Literal["pending", "approved", "denied", "expired"]
    interval: int | None = None
    tokens: AssistantTokensView | None = None


# ---------------------------------------------------------------------------
# Admin console management, analytics & announcements models
# ---------------------------------------------------------------------------


class PublicAnnouncementView(BaseModel):
    markdown: str
    published_at: str


class PublicAnnouncementResponse(BaseModel):
    announcement: PublicAnnouncementView | None = None
    read_at: str | None = None


class AcknowledgeAnnouncementRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    published_at: str = Field(min_length=1, max_length=64)


class AcknowledgeAnnouncementResponse(BaseModel):
    read_at: str


class AdminAnnouncementSettings(BaseModel):
    enabled: bool = False
    markdown: str = ""
    published_at: str | None = None


class AdminSystemSettingsView(BaseModel):
    auth_mode: AuthMode
    registration_open: bool
    preview_enabled: bool
    preview_public_enabled: bool
    announcement: AdminAnnouncementSettings
    server_time: str


class UpdateAdminSystemSettingsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    registration_open: bool | None = None
    preview_enabled: bool | None = None
    preview_public_enabled: bool | None = None
    announcement: AdminAnnouncementSettings | None = None


class AdminServiceInfoResponse(BaseModel):
    version: str
    auth_mode: AuthMode
    public_origin: str
    web_origin: str | None = None
    database_dialect: str
    database_target: str
    postgres_ok: bool
    redis_ok: bool
    meshcall_routers_ok: bool
    router_ids: list[str]
    drive_enabled: bool
    previews_enabled: bool
    push_status: dict[str, Any]
    started_at: str
    uptime_seconds: int
    server_time: str


class AdminUserSummaryView(BaseModel):
    id: str
    email: str | None = None
    display_name: str
    avatar: str | None = None
    role: str
    disabled: bool
    created_at: str
    updated_at: str
    device_count: int = 0
    online_device_count: int = 0
    drive_used_bytes: int = 0
    active_previews: int = 0
    active_mcp_grants: int = 0
    last_active_at: str | None = None


AdminUserMatchField = Literal["id", "email", "display_name", "oauth_email"]
AdminUserSortField = Literal["created_desc", "created_asc", "last_active_desc", "devices_desc", "drive_desc"]
AnalyticsCacheSource = Literal["prewarm", "cache", "live"]


class AdminUserSearchHit(BaseModel):
    id: str
    email: str | None = None
    display_name: str
    avatar: str | None = None
    role: str
    disabled: bool
    matched_via: AdminUserMatchField = "email"


class AdminUserSearchResponse(BaseModel):
    users: list[AdminUserSearchHit]


class AdminUserOAuthAccountView(BaseModel):
    provider: str
    subject: str
    email: str | None = None
    display_name: str | None = None
    created_at: str


class AdminUserListResponse(BaseModel):
    users: list[AdminUserSummaryView]
    total: int
    server_time: str


class AdminCreateUserRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    email: str = Field(min_length=3, max_length=254)
    password: str = Field(min_length=8, max_length=256)
    display_name: str = Field(default="", max_length=128)
    role: Literal["admin", "member"] = "member"


class AdminUpdateUserRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    display_name: str | None = Field(default=None, max_length=128)
    role: Literal["admin", "member"] | None = None
    disabled: bool | None = None
    password: str | None = Field(default=None, min_length=8, max_length=256)


class AdminDeviceSummaryView(BaseModel):
    id: str
    user_id: str
    user_email: str | None = None
    user_display_name: str | None = None
    name: str
    platform: DevicePlatform
    connector_version: str
    mode_hint: DeviceMode
    presence: PresenceState
    created_at: str
    last_seen_at: str


class AdminDeviceListResponse(BaseModel):
    devices: list[AdminDeviceSummaryView]
    total: int
    online_total: int
    server_time: str


class AdminAuditLogView(BaseModel):
    id: str
    user_id: str
    user_email: str | None = None
    actor: str
    action: str
    device_id: str | None = None
    session_id: str | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)
    created_at: str


class AdminAuditLogListResponse(BaseModel):
    logs: list[AdminAuditLogView]
    total: int


class AdminUserDetailResponse(BaseModel):
    user: AdminUserSummaryView
    oauth_accounts: list[AdminUserOAuthAccountView]
    recent_devices: list[AdminDeviceSummaryView]
    drive_policy: DrivePolicyOverrideView | None = None
    preview_policy: AdminPreviewPolicyRecord | None = None
    recent_audit_logs: list[AdminAuditLogView]
    client_platforms: dict[str, int] = Field(default_factory=dict)
    server_time: str


class AdminTopDriveUserItem(BaseModel):
    user_id: str
    email: str | None = None
    display_name: str | None = None
    used_bytes: int = 0
    file_count: int = 0


class AdminAnalyticsLiveResponse(BaseModel):
    total_users: int
    active_users_24h: int
    active_users_7d: int
    active_users_30d: int
    disabled_users: int
    admin_users: int
    users_with_devices: int = 0
    dau_mau_ratio: float = 0.0
    wau_mau_ratio: float = 0.0
    new_users_24h: int = 0
    new_users_7d: int = 0
    new_users_prev_7d: int = 0
    active_users_prev_7d: int = 0
    new_devices_7d: int = 0
    new_devices_prev_7d: int = 0
    total_devices: int
    online_devices: int
    online_normal_devices: int
    online_encrypted_devices: int
    e2ee_device_ratio: float = 0.0
    devices_by_platform: dict[str, int]
    devices_by_mode: dict[str, int]
    clients_by_platform: dict[str, int] = Field(default_factory=dict)
    active_clients_30d_by_platform: dict[str, int] = Field(default_factory=dict)
    active_previews: int
    active_private_previews: int
    active_public_previews: int
    drive_enabled: bool
    drive_total_files: int
    drive_used_bytes: int
    drive_reserved_bytes: int
    top_drive_users: list[AdminTopDriveUserItem] = Field(default_factory=list)
    assistant_conversations: int
    assistant_encrypted_conversations: int
    assistant_e2ee_users: int
    assistant_tokens_users: int
    active_mcp_grants: int
    registered_mcp_clients: int
    postgres_ok: bool
    redis_ok: bool
    meshcall_routers_ok: bool
    push_queues: dict[str, int]
    uptime_seconds: int
    version: str
    auth_mode: AuthMode
    cache_hit: bool = False
    cache_source: AnalyticsCacheSource = "live"
    cached_at: str | None = None
    compute_ms: int = 0
    prewarm_enabled: bool = False
    last_prewarm_at: str | None = None
    server_time: str


class AdminAnalyticsDailyPoint(BaseModel):
    date: str
    new_users: int = 0
    active_users: int = 0
    new_devices: int = 0
    tunnels_opened: int = 0
    previews_created: int = 0
    mcp_calls: int = 0
    drive_uploads: int = 0
    drive_upload_bytes: int = 0
    audit_events: int = 0
    cumulative_users: int = 0
    cumulative_devices: int = 0


class AdminMetricDelta(BaseModel):
    current: int = 0
    previous: int = 0
    delta_pct: float | None = None


class AdminAnalyticsPeriodComparison(BaseModel):
    new_users: AdminMetricDelta = Field(default_factory=AdminMetricDelta)
    new_devices: AdminMetricDelta = Field(default_factory=AdminMetricDelta)
    tunnels_opened: AdminMetricDelta = Field(default_factory=AdminMetricDelta)
    previews_created: AdminMetricDelta = Field(default_factory=AdminMetricDelta)
    mcp_calls: AdminMetricDelta = Field(default_factory=AdminMetricDelta)
    drive_uploads: AdminMetricDelta = Field(default_factory=AdminMetricDelta)
    drive_upload_bytes: AdminMetricDelta = Field(default_factory=AdminMetricDelta)


class AdminHourlyActivityPoint(BaseModel):
    hour: int
    events: int = 0


class AdminRetentionCohortPoint(BaseModel):
    cohort_start: str
    cohort_end: str
    cohort_size: int = 0
    d1_retained: int | None = None
    d1_rate: float | None = None
    d7_retained: int | None = None
    d7_rate: float | None = None
    d30_retained: int | None = None
    d30_rate: float | None = None


class AdminKeyCountItem(BaseModel):
    key: str
    count: int


class AdminAnalyticsTrendsResponse(BaseModel):
    from_date: str
    to_date: str
    days: int
    timezone: str
    series: list[AdminAnalyticsDailyPoint]
    comparison: AdminAnalyticsPeriodComparison = Field(default_factory=AdminAnalyticsPeriodComparison)
    hourly_activity: list[AdminHourlyActivityPoint] = Field(default_factory=list)
    retention: list[AdminRetentionCohortPoint] = Field(default_factory=list)
    top_actions: list[AdminKeyCountItem]
    connector_versions: list[AdminKeyCountItem]
    cache_hit: bool = False
    cache_source: AnalyticsCacheSource = "live"
    cached_at: str | None = None
    compute_ms: int = 0
    rollup_days_reused: int = 0
    rollup_days_computed: int = 0
    server_time: str


class AdminDrivePolicyListItem(BaseModel):
    user_id: str
    email: str | None = None
    display_name: str | None = None
    used_bytes: int = 0
    file_count: int = 0
    override: DrivePolicyOverrideView | None = None


class AdminDrivePolicyListResponse(BaseModel):
    policies: list[AdminDrivePolicyListItem]
    total: int = 0


# ---------------------------------------------------------------------------
# Device Sharing REST models (`/devices/{id}/shares*`, `/shares/invites/*`)
# ---------------------------------------------------------------------------


class DeviceShareMemberView(BaseModel):
    share_id: str
    device_id: str
    guest_user_id: str
    guest_email: str | None = None
    guest_display_name: str = ""
    guest_avatar: str | None = None
    role: ShareRole = "collaborator"
    status: ShareStatus = "active"
    created_at: str
    connected: bool = False
    active_connections: int = 0


class DeviceShareInviteView(BaseModel):
    invite_id: str
    device_id: str
    invitee_email: str | None = None
    role: ShareRole = "collaborator"
    max_uses: int = 1
    use_count: int = 0
    expires_at: str
    created_at: str


class DeviceSharesListResponse(BaseModel):
    device_id: str
    shares: list[DeviceShareMemberView] = Field(default_factory=list)
    invites: list[DeviceShareInviteView] = Field(default_factory=list)


class CreateShareInviteRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    invitee_email: str | None = Field(default=None, max_length=320)
    expires_in_hours: int = Field(default=24, ge=1, le=24 * 30)
    max_uses: int = Field(default=1, ge=1, le=20)


class CreateShareInviteResponse(BaseModel):
    invite: DeviceShareInviteView
    token: str
    share_url: str


class ShareInvitePreviewResponse(BaseModel):
    invite_id: str
    device_id: str
    device_name: str
    device_platform: DevicePlatform
    device_mode_hint: DeviceMode
    device_presence: PresenceState
    owner_display_name: str = ""
    invitee_email: str | None = None
    role: ShareRole = "collaborator"
    expires_at: str
    requires_host_pairing: bool = False
    already_accepted: bool = False


class AcceptShareInviteResponse(BaseModel):
    share: DeviceShareMemberView
    device: DeviceRecord
    requires_host_pairing: bool = False


class RevokeShareResponse(BaseModel):
    ok: bool = True
    revoked_tunnels: int = 0
    device_notified: bool = False


# ---------------------------------------------------------------------------
# Product Improvement Program (anonymous telemetry & diagnostics) models
# ---------------------------------------------------------------------------


class TelemetryEventItem(BaseModel):
    model_config = ConfigDict(extra="ignore")

    name: str = Field(min_length=1, max_length=64)
    count: int = Field(default=1, ge=1, le=MAX_COUNT_PER_EVENT)
    dims: dict[str, Any] = Field(default_factory=dict)

    @field_validator("dims")
    @classmethod
    def _cap_dims(cls, v: dict[str, Any]) -> dict[str, Any]:
        if len(v) > MAX_DIMS_PER_EVENT:
            raise ValueError(f"dims may contain at most {MAX_DIMS_PER_EVENT} keys")
        return v


class TelemetryBatchRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    schema_version: int = Field(default=TELEMETRY_CONTRACT_VERSION, ge=1, le=10)
    anon_id: str = Field(pattern=ANON_ID_PATTERN)
    channel: TelemetryChannel
    platform: TelemetryPlatform
    app_version: str = Field(default="unknown", max_length=128)
    os_version: str | None = Field(default="unknown", max_length=128)
    webview_major: int | None = None
    form_factor: str | None = Field(default="unknown", max_length=32)
    events: list[TelemetryEventItem] = Field(default_factory=list, max_length=MAX_EVENTS_PER_BATCH)


class TelemetryBatchResponse(BaseModel):
    ok: bool = True
    accepted: int = 0
    dropped: int = 0
    bucket_date: str


class AdminTelemetryDimensionItem(BaseModel):
    platform: str | None = None
    key: str
    events: int = 0
    devices: int = 0


class AdminTelemetryAgentUsageItem(BaseModel):
    agent_id: str
    sessions: int = 0
    turns: int = 0
    devices: int = 0


class AdminTelemetryConnectionItem(BaseModel):
    connection: str
    ok_count: int = 0
    error_count: int = 0
    latency_buckets: dict[str, int] = Field(default_factory=dict)
    devices: int = 0


class AdminTelemetryLifecycleItem(BaseModel):
    agent_id: str
    op: str
    ok_count: int = 0
    error_count: int = 0
    top_errors: list[AdminKeyCountItem] = Field(default_factory=list)


class AdminTelemetryErrorItem(BaseModel):
    module: str
    error_code: str
    events: int = 0
    devices: int = 0


class AdminTelemetryDailyPoint(BaseModel):
    date: str
    events: int = 0
    active_devices: int = 0
    sessions: int = 0
    turns: int = 0


class AdminTelemetryInsightsResponse(BaseModel):
    from_date: str
    to_date: str
    days: int
    channel: TelemetryChannel | None = None
    total_events: int = 0
    active_anon_devices: int = 0
    by_channel: list[AdminKeyCountItem] = Field(default_factory=list)
    app_versions: list[AdminTelemetryDimensionItem] = Field(default_factory=list)
    os_versions: list[AdminTelemetryDimensionItem] = Field(default_factory=list)
    android_webviews: list[AdminTelemetryDimensionItem] = Field(default_factory=list)
    form_factors: list[AdminTelemetryDimensionItem] = Field(default_factory=list)
    agents_installed: list[AdminTelemetryDimensionItem] = Field(default_factory=list)
    agents_active: list[AdminTelemetryAgentUsageItem] = Field(default_factory=list)
    features: list[AdminTelemetryDimensionItem] = Field(default_factory=list)
    connections: list[AdminTelemetryConnectionItem] = Field(default_factory=list)
    agent_lifecycle: list[AdminTelemetryLifecycleItem] = Field(default_factory=list)
    client_errors: list[AdminTelemetryErrorItem] = Field(default_factory=list)
    daily_series: list[AdminTelemetryDailyPoint] = Field(default_factory=list)
    server_time: str


