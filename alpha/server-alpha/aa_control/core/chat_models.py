"""Strongly-typed Tagged Envelope Pydantic models and protocol constants for ``aa.chat.v1.Chat``.

Invariants:
- Pure core module: ZERO imports from outer layers (``api``, ``rpc``, ``infra``, ``services``,
  ``fastapi``, ``sqlalchemy``, ``redis``, ``meshcall``).
- Every polymorphic envelope (``ParticipantSubject``, ``MessagePart``, ``ChatEvent``,
  ``RoomWatchFrame``, ``RoomsWatchFrame``) uses a named ``BaseModel`` with a required,
  default-less ``Literal[...]`` discriminator field + named optional payload slots, and NEVER
  uses ``oneOf`` unions or untyped ``dict[str, Any]`` so TypeScript, Swift, and Kotlin clients
  generate with zero ``JSONValue`` / ``JsonElement`` / ``typealias Annotated`` degradation.
"""

from __future__ import annotations

import re
from typing import Literal

from pydantic import BaseModel, Field, model_validator

CHAT_SERVICE_NAME = "aa.chat.v1.Chat"

CLIENT_CHAT_METHODS: tuple[str, ...] = (
    "get_eligibility",
    "update_participant",
    "list_rooms",
    "get_room",
    "list_events",
    "catchup_group",
    "create_room",
    "update_room",
    "update_orchestration",
    "delete_room",
    "add_agent_participant",
    "remove_participant",
    "leave_room",
    "send_message",
    "publish_artifact",
    "list_artifacts",
    "archive_artifact",
    "read_artifact_chunk",
    "retry_delivery",
    "cancel_delivery",
    "answer_interaction",
    "set_read_cursor",
    "create_invite",
    "list_invites",
    "revoke_invite",
    "preview_invite",
    "accept_invite",
    "watch_rooms",
    "watch_room",
)

DEVICE_CHAT_METHODS: tuple[str, ...] = (
    "report_agent_activity",
    "list_tracked_sessions",
    "report_private_chat_activity",
)

HANDLE_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")
CHAT_MSG_CLIENT_ID_PREFIX = "chat_msg_"
CHAT_NUDGE_CLIENT_ID_PREFIX = "chat_nudge_"

# Namespaced aa.chat.v1 domain error codes (never mapped to standard `unavailable`).
ERR_ARTIFACT_NOT_FOUND = "aa.chat.v1.artifact_not_found"
ERR_ARTIFACT_FILE_UNAVAILABLE = "aa.chat.v1.artifact_file_unavailable"
ERR_ROOM_NOT_FOUND = "aa.chat.v1.room_not_found"
ERR_PARTICIPANT_NOT_FOUND = "aa.chat.v1.participant_not_found"
ERR_DEVICE_E2EE_UNSUPPORTED = "aa.chat.v1.device_e2ee_unsupported"
ERR_SESSION_ALREADY_IN_ROOM = "aa.chat.v1.session_already_in_room"
ERR_DEVICE_ORCHES_CLI_REQUIRED = "aa.chat.v1.device_orches_cli_required"
ERR_DEVICE_PERMISSION_REQUIRED = "aa.chat.v1.device_permission_required"
ERR_DEVICE_OFFLINE = "aa.chat.v1.device_offline"
ERR_INTERRUPT_HUMAN_ONLY = "aa.chat.v1.interrupt_human_only"
ERR_INTERACTION_NOT_INLINE = "aa.chat.v1.interaction_not_inline"
ERR_INTERACTION_CLOSED = "aa.chat.v1.interaction_closed"
ERR_INVITE_EMAIL_MISMATCH = "aa.chat.v1.invite_email_mismatch"
ERR_CONNECTOR_UPGRADE_REQUIRED = "aa.chat.v1.connector_upgrade_required"
ERR_INVITE_INVALID = "aa.chat.v1.invite_invalid"
ERR_HANDLE_TAKEN = "aa.chat.v1.handle_taken"
ERR_ROOM_PAUSED = "aa.chat.v1.room_paused"

RoomKind = Literal["group", "dm"]
RoomEncryption = Literal["none"]
BusyDeliveryPolicy = Literal["queue", "defer", "interrupt"]
PauseReason = Literal["manual", "auto_hop_limit"]

ParticipantKind = Literal["human", "agent", "system"]
ParticipantRole = Literal["owner", "member"]
ParticipantActivity = Literal["idle", "running", "waiting", "offline", "paused_e2ee", "error"]
ParticipantSubjectType = Literal["user", "aap_session", "system"]

MessagePartType = Literal["text", "mention", "resource_ref", "attachment"]
ResourceRefKind = Literal["session", "project", "agent", "device", "file"]
SenderKind = Literal["human", "agent"]
NoticeType = Literal["private_chat"]
InteractionRole = Literal["approval", "question"]
InteractionOptionStyle = Literal["primary", "default", "danger"]
InteractionStatus = Literal["pending", "resolved", "expired", "dismissed"]
SystemEventType = Literal[
    "room_created",
    "participant_joined",
    "participant_left",
    "leader_changed",
    "orchestration_paused",
    "orchestration_resumed",
    "auto_hop_limit_reached",
    "member_paused_e2ee",
]
ChatEventKind = Literal["message", "notice", "interaction", "system"]

DeliveryRole = Literal["primary", "leader_cc"]
DeliveryStatus = Literal[
    "pending",
    "steered",
    "delivered",
    "queued",
    "deferred",
    "waiting_approval",
    "replied",
    "offline_queued",
    "expired",
    "paused_e2ee",
    "cancelled",
    "failed",
]

RoomWatchFrameType = Literal[
    "snapshot",
    "room_upsert",
    "participant_upsert",
    "participant_removed",
    "event_upsert",
    "delivery_upsert",
    "cursor_upsert",
    "viewer_capabilities_upsert",
    "heartbeat",
]

RoomsWatchFrameType = Literal[
    "snapshot",
    "room_summary_upsert",
    "room_removed",
    "cursor_upsert",
    "heartbeat",
]

PrivateChatActorRole = Literal["owner", "collaborator"]


# ---------------------------------------------------------------------------
# 3.1 Room & OrchestrationConfig
# ---------------------------------------------------------------------------


NudgePolicy = Literal["manual", "once", "off"]
ActivityPhase = Literal["running", "waiting_approval", "completed", "interrupted", "error"]
ExecutionStatus = Literal[
    "pending",
    "queued",
    "running",
    "waiting_approval",
    "completed",
    "interrupted",
    "error",
    "unknown",
]
ToolKind = Literal["read", "edit", "write", "delete", "execute", "search", "fetch", "mcp", "other"]
ERR_PIN = "aa.chat.v1.sync_pin_unsupported"


class Eligibility(BaseModel):
    allowed: bool
    reason: str | None = None
    existing_room_id: str | None = None


class ActivityDetail(BaseModel):
    phase: Literal["running", "tool", "steps", "waiting_approval"]
    tool_kind: ToolKind | None = None
    step: int | None = Field(default=None, ge=0)
    total: int | None = Field(default=None, ge=0)
    started_at: str | None = None
    updated_at: str | None = None


class Completion(BaseModel):
    turn_id: str | None = None
    finished_at: str
    result: Literal["completed", "interrupted", "error"]
    publication: Literal["unpublished", "posted", "no_reply", "not_required", "unknown"]
    posted_event_id: str | None = None
    version: int = 1


class ForwardedFrom(BaseModel):
    source_delivery_id: str
    participant_id: str
    display_name: str


class OrchestrationConfig(BaseModel):
    """First-class optional group orchestration policy and runtime hop counters."""

    leader_participant_id: str | None = None
    busy_delivery_policy: BusyDeliveryPolicy = "queue"
    paused: bool = False
    pause_reason: PauseReason | None = None
    max_auto_hops: int = 20
    current_auto_hops: int = 0
    nudge_policy: NudgePolicy = "manual"


class Room(BaseModel):
    """Viewer-agnostic canonical chat room entity."""

    id: str
    kind: RoomKind = "group"
    title: str
    encryption: RoomEncryption = "none"
    owner_user_id: str
    has_external_humans: bool = False
    epoch: int = 1
    roster_version: int = 1
    next_seq: int = 1
    created_at: str
    updated_at: str
    archived_at: str | None = None
    orchestration: OrchestrationConfig | None = None
    ext: dict[str, str] | None = None


# ---------------------------------------------------------------------------
# 3.2 Participant & ViewerRoomCapabilities
# ---------------------------------------------------------------------------


class HumanSubject(BaseModel):
    """Identity metadata for a human room participant."""

    user_id: str
    email: str | None = None
    avatar_url: str | None = None


class AapSessionSubject(BaseModel):
    """Binding metadata for an Agent participant backed by a single AAP session."""

    device_id: str
    device_name: str
    device_color: str | None = None
    session_id: str
    agent_id: str
    agent_name: str
    cwd: str | None = None
    owner_user_id: str


class ParticipantSubject(BaseModel):
    """Tagged Envelope for participant backing identity (user | aap_session | system)."""

    type: ParticipantSubjectType
    user: HumanSubject | None = None
    aap_session: AapSessionSubject | None = None


class Participant(BaseModel):
    """Per-viewer participant projection. Never publish on a shared channel."""

    id: str
    room_id: str
    kind: ParticipantKind
    handle: str
    display_name: str
    role: ParticipantRole
    subject: ParticipantSubject
    activity: ParticipantActivity = "idle"
    activity_updated_at: str | None = None
    activity_detail: ActivityDetail | None = None
    activity_revision: int = 0
    can_preview: bool = False
    can_open_session: bool = False
    can_forward: bool = False
    agent_label: str | None = None
    joined_at: str
    removed_at: str | None = None


class ViewerRoomCapabilities(BaseModel):
    """Viewer-specific permissions computed per subscriber user_id (never broadcast on shared room channels)."""

    room_id: str
    user_id: str
    can_manage_room: bool
    can_toggle_pause: bool
    accessible_device_ids: list[str] = Field(default_factory=list)
    editable_participant_ids: list[str] = Field(default_factory=list)
    interruptible_participant_ids: list[str] = Field(default_factory=list)
    removable_participant_ids: list[str] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# 3.3 ChatEvent & MessagePart (Tagged Envelopes)
# ---------------------------------------------------------------------------


class TextPartPayload(BaseModel):
    """Plain or Markdown text segment in a structured message."""

    text: str


class MentionPartPayload(BaseModel):
    """Structured @mention targeting a room participant."""

    participant_id: str
    handle: str = ""
    display_name: str = ""
    kind: ParticipantKind | None = None


class ResourceRefPartPayload(BaseModel):
    """Read-only resource capsule reference (session, project, agent, device, or file)."""

    ref_kind: ResourceRefKind
    key: str
    label: str
    device_id: str
    device_name: str
    path: str | None = None
    session_id: str | None = None
    cwd: str | None = None


class AttachmentPartPayload(BaseModel):
    """Cloud Drive or path attachment metadata."""

    name: str
    mime_type: str | None = None
    size_bytes: int | None = None
    drive_uri: str | None = None
    path: str | None = None


class MessagePart(BaseModel):
    """Tagged Envelope for one structured message segment."""

    type: MessagePartType
    text: TextPartPayload | None = None
    mention: MentionPartPayload | None = None
    resource_ref: ResourceRefPartPayload | None = None
    attachment: AttachmentPartPayload | None = None

    @model_validator(mode="after")
    def check_slots(self):
        if [
            slot
            for slot in ("text", "mention", "attachment", "resource_ref")
            if getattr(self, slot) is not None
        ] != [self.type]:
            raise ValueError("expected exactly the tagged message part")
        return self


ArtifactKind = Literal["drive_file", "github_pr", "github_issue", "git_branch", "link"]


class ArtifactInput(BaseModel):
    """Only kind-specific references are accepted. Drive metadata is server-controlled."""

    kind: ArtifactKind
    title: str | None = None
    summary: str | None = None
    drive_file_id: str | None = None
    url: str | None = None
    repo: str | None = None
    number: int | None = None
    state: str | None = None
    branch: str | None = None
    commit_sha: str | None = None


class Artifact(ArtifactInput):
    """A group deliverable. The Drive reference is not a download credential."""

    artifact_id: str
    room_id: str
    producer_participant_id: str
    producer_display_name: str
    filename: str | None = None
    size_bytes: int | None = None
    mime_type: str | None = None
    source_event_seq: int | None = None
    created_at: str
    archived_at: str | None = None


class MessagePayload(BaseModel):
    """Structured chat message payload."""

    sender_participant_id: str
    sender_kind: SenderKind
    sender_display_name: str | None = None
    forwarded_from: ForwardedFrom | None = None
    source_delivery_id: str | None = None
    in_reply_to_delivery_ids: list[str] | None = None
    parts: list[MessagePart] = Field(default_factory=list)
    preview_text: str
    artifact: Artifact | None = None
    reply_to_seq: int | None = None


class NoticePayload(BaseModel):
    """Atomic non-content activity notice (e.g. human 1v1 private chat activity)."""

    notice_type: NoticeType = "private_chat"
    actor_user_id: str
    actor_display_name: str
    actor_participant_id: str | None = None
    target_participant_id: str
    target_handle: str
    target_display_name: str


class InteractionButtonOption(BaseModel):
    """Single actionable button for inline approval or question cards."""

    id: str
    label: str
    style: InteractionOptionStyle | None = None
    tone: Literal["default", "accent", "warning", "danger", "success"] | None = None
    confirm: str | None = None


class InteractionPayload(BaseModel):
    """Lightweight timeline projection of an AAP blocking approval or question."""

    source_participant_id: str
    # No locator keys on the wire for a viewer without access. Accept legacy empty strings.
    device_id: str = Field(default="", exclude_if=lambda value: not value)
    session_id: str = Field(default="", exclude_if=lambda value: not value)
    interaction_id: str = Field(default="", exclude_if=lambda value: not value)
    role: InteractionRole
    blocking: bool = True
    title: str
    summary: str | None = None
    can_answer_inline: bool = False
    options: list[InteractionButtonOption] = Field(default_factory=list)
    status: InteractionStatus = "pending"
    resolved_by_user_id: str | None = None
    resolved_by_display_name: str | None = None
    resolved_option_label: str | None = None
    resolved_at: str | None = None
    delivery_id: str | None = None
    can_answer: bool = False
    can_open_interaction: bool = False
    result_code: str | None = None
    version: int = 1
    expires_at: str | None = None

    def strip_details(self) -> None:
        """Do not project pre-upgrade command text or native action labels."""
        self.title = f"pending_{self.role}" if self.status == "pending" else self.status
        self.summary = self.resolved_option_label = None
        self.options = []


class ActivityInteraction(BaseModel):
    interaction_id: str
    role: InteractionRole
    title: str
    summary: str | None = None
    options: list[InteractionButtonOption] = Field(default_factory=list)
    expires_at: str | None = None


class SystemPayload(BaseModel):
    """Room lifecycle or orchestration system marker event."""

    system_type: SystemEventType
    text: str
    meta: dict[str, str] | None = None


class ChatEvent(BaseModel):
    """Monotonic event with an access-filtered payload on every read."""

    id: str
    room_id: str
    epoch: int
    seq: int
    kind: ChatEventKind
    created_at: str
    client_msg_id: str | None = None
    message: MessagePayload | None = None
    notice: NoticePayload | None = None
    interaction: InteractionPayload | None = None
    system: SystemPayload | None = None


# ---------------------------------------------------------------------------
# 3.4 Delivery & ReadCursor
# ---------------------------------------------------------------------------


class Delivery(BaseModel):
    """Protocol-level routing receipt tracking delivery of a message to one Agent participant."""

    id: str
    room_id: str
    event_id: str
    event_seq: int
    target_participant_id: str
    role: DeliveryRole
    requested_policy: BusyDeliveryPolicy
    status: DeliveryStatus
    execution_status: ExecutionStatus | None = None
    reply_event_id: str | None = None
    allowed_actions: list[str] = Field(default_factory=list)
    reason_code: str | None = None
    retry_after: str | None = None
    expires_at: str | None = None
    version: int = 1
    completion: Completion | None = None
    aap_turn_id: str | None = None
    aap_epoch: str | None = None
    error_code: str | None = None
    error_message: str | None = None
    updated_at: str


class ReadCursor(BaseModel):
    """Per-user monotonic read watermark for a room."""

    room_id: str
    user_id: str
    last_read_seq: int = 0
    updated_at: str


# ---------------------------------------------------------------------------
# 4.x RPC Input / Output & Stream Frame Models
# ---------------------------------------------------------------------------


class AgentSessionRef(BaseModel):
    """Initial Agent session binding supplied when creating a room."""

    device_id: str
    session_id: str
    handle: str | None = None
    display_name: str | None = None


class RoomSummary(BaseModel):
    """Sidebar room list summary with unread counts, latest preview, and active status counts."""

    room: Room
    unread_count: int = 0
    last_event_seq: int = 0
    last_event_preview: str | None = None
    last_event_at: str | None = None
    participant_count: int = 0
    active_agent_count: int = 0
    pending_interaction_count: int = 0
    read_cursor: ReadCursor


class ListRoomsResponse(BaseModel):
    """Response for ``aa.chat.v1.Chat/list_rooms``."""

    rooms: list[RoomSummary] = Field(default_factory=list)


class RoomDetailResponse(BaseModel):
    """Response for ``get_room``, ``create_room``, and ``accept_invite``."""

    room: Room
    participants: list[Participant] = Field(default_factory=list)
    read_cursor: ReadCursor
    viewer_capabilities: ViewerRoomCapabilities


class RoomResponse(BaseModel):
    """Response for ``update_room`` and ``update_orchestration``."""

    room: Room


class ListEventsResponse(BaseModel):
    """Bounded backward-paginated room timeline slice with associated deliveries."""

    events: list[ChatEvent] = Field(default_factory=list)
    deliveries: list[Delivery] = Field(default_factory=list)
    has_more: bool = False


class ParticipantResponse(BaseModel):
    """Response for ``add_agent_participant``."""

    participant: Participant
    room: Room


class CatchupMember(BaseModel):
    handle: str
    display_name: str
    kind: ParticipantKind
    leader: bool = False


class CatchupEvent(BaseModel):
    seq: int
    kind: Literal["message", "notice"]
    handle: str | None = None
    display_name: str | None = None
    text: str | None = None
    target_handle: str | None = None
    artifact_id: str | None = None
    reply_to_seq: int | None = None


class PendingReply(BaseModel):
    delivery_id: str
    event_seq: int


class CatchupResponse(BaseModel):
    room_id: str
    title: str
    as_handle: str
    after_seq: int
    read_seq: int
    has_more: bool
    events: list[CatchupEvent]
    members: list[CatchupMember] | None = None
    artifacts: list[Artifact]
    pending_deliveries: list[PendingReply]


class ArtifactResponse(BaseModel):
    artifact: Artifact
    event: ChatEvent | None = None
    deduplicated: bool = False


class ListArtifactsResponse(BaseModel):
    artifacts: list[Artifact] = Field(default_factory=list)
    next_cursor: str | None = None
    archivable_artifact_ids: list[str] = Field(default_factory=list)


class ArtifactChunk(BaseModel):
    offset: int
    data_base64: str
    size_bytes: int
    next_offset: int | None = None


class SendMessageResponse(BaseModel):
    """Response for ``send_message`` including created/deduplicated event and initial deliveries."""

    event: ChatEvent
    deliveries: list[Delivery] = Field(default_factory=list)
    deduplicated: bool = False


class DeliveryResponse(BaseModel):
    """Response for ``retry_delivery`` and ``cancel_delivery``."""

    delivery: Delivery


class EventResponse(BaseModel):
    """Response for ``answer_interaction``."""

    event: ChatEvent


class ReadCursorResponse(BaseModel):
    """Response for ``set_read_cursor``."""

    read_cursor: ReadCursor


class RoomInviteView(BaseModel):
    """Public metadata for a room invitation (never exposes raw token)."""

    invite_id: str
    room_id: str
    invitee_email: str | None = None
    expires_at: str
    created_at: str
    accepted_at: str | None = None
    revoked_at: str | None = None


class CreateRoomInviteResponse(BaseModel):
    """Response for ``create_invite`` including one-time token and deep link."""

    invite: RoomInviteView
    token: str
    invite_url: str


class ListRoomInvitesResponse(BaseModel):
    """Response for ``list_invites``."""

    invites: list[RoomInviteView] = Field(default_factory=list)


class RoomInvitePreviewResponse(BaseModel):
    """Authenticated preview returned by ``preview_invite`` prior to joining a room."""

    invite_id: str
    room_id: str
    room_title: str
    owner_display_name: str
    participant_count: int
    encryption: RoomEncryption = "none"
    invitee_email: str | None = None
    expires_at: str
    already_member: bool = False
    eligibility: Eligibility | None = None
    full_history: bool = True


class TrackedSessionsResponse(BaseModel):
    """Active room-bound session IDs on one device for private-chat activity filtering."""

    device_id: str
    tracked_session_ids: list[str] = Field(default_factory=list)


class ChatOkResponse(BaseModel):
    """Simple boolean acknowledgement response for mutating chat RPCs."""

    ok: bool = True


class RoomSnapshotPayload(BaseModel):
    """Complete room window snapshot emitted as the first frame of ``watch_room`` and on resync."""

    room: Room
    participants: list[Participant] = Field(default_factory=list)
    events: list[ChatEvent] = Field(default_factory=list)
    deliveries: list[Delivery] = Field(default_factory=list)
    read_cursor: ReadCursor
    viewer_capabilities: ViewerRoomCapabilities
    has_more_before: bool = False


class RoomWatchFrame(BaseModel):
    """Tagged Envelope stream frame yielded by ``aa.chat.v1.Chat/watch_room``."""

    type: RoomWatchFrameType
    artifacts_changed: bool = False
    snapshot: RoomSnapshotPayload | None = None
    room: Room | None = None
    participant: Participant | None = None
    participant_id: str | None = None
    event: ChatEvent | None = None
    delivery: Delivery | None = None
    read_cursor: ReadCursor | None = None
    viewer_capabilities: ViewerRoomCapabilities | None = None
    server_time: str | None = None


class RoomsSnapshotPayload(BaseModel):
    """Complete room summary snapshot emitted as the first frame of ``watch_rooms`` and on resync."""

    rooms: list[RoomSummary] = Field(default_factory=list)


class RoomsWatchFrame(BaseModel):
    """Tagged Envelope stream frame yielded by ``aa.chat.v1.Chat/watch_rooms``."""

    type: RoomsWatchFrameType
    snapshot: RoomsSnapshotPayload | None = None
    room_summary: RoomSummary | None = None
    room_id: str | None = None
    read_cursor: ReadCursor | None = None
    server_time: str | None = None
