# `aa.chat.v1` — Anywhere Chat Protocol Contract & Golden Vectors (v0.1 RC)

Cross-platform Single Source of Truth (SSOT) for the `aa.chat.v1.Chat` multi-party human + AI collaboration protocol.

## Canonical Naming

- **MeshCall Service**: `aa.chat.v1.Chat` (exported to `alpha/server-alpha/generated/aa-chat-v1.meshcall.json`)
- **Entity ID Prefixes**: Room `rm_...` · Participant `pt_...` · Event `ev_...` · Delivery `dlv_...` · Invite `cinv_...`
- **Database Tables**: `chat_rooms`, `chat_participants`, `chat_events`, `chat_deliveries`, `chat_read_cursors`, `chat_invites`, `chat_wake_states`
- **Group Router `client_msg_id` Prefixes**: `chat_msg_<delivery_id>` (routed group delivery) · `chat_nudge_<wake_id>` (1-shot post-turn nudge)
- **Redis Pub/Sub Channels**: `aa:chat:v1:room:<room_id>` (viewer-independent canonical frames) · `aa:chat:v1:user:<user_id>` (room summaries + `viewer_capabilities_upsert` triggers)
- **Handle Regex**: `^[a-z0-9][a-z0-9_-]{0,31}$` (unique per active room)

## Six Core Invariants

1. **Pure MeshCall RPC (Unary + Server Stream)**: Clients never use `duplex` and zero standalone HTTP endpoints are added (including post-login `preview_invite` and `accept_invite`).
2. **Full Snapshot First + Idempotent Entity Replacement + Zero Silent Drops**: Every `watch_room` / `watch_rooms` stream opens with a full `snapshot` frame; subsequent frames carry complete entities (`*_upsert`). Chat stream pumps never silently `drop-oldest`—queue overflow or Redis Pub/Sub reconnect emits a fresh `snapshot`.
3. **Continuous `epoch`, Transactional Monotonic `seq`, Bounded Pagination**: Event `seq` is allocated atomically via `UPDATE chat_rooms SET next_seq = next_seq + 1 WHERE id = :id RETURNING next_seq - 1, epoch`, and Redis `PUBLISH` runs strictly after DB commit. Pagination enforces `events.length <= limit` (default `50`, max `200`).
4. **Short-Term `client_msg_id` Idempotency**: `send_message` and `report_private_chat_activity` deduplicate via unique index `(room_id, client_msg_id) WHERE client_msg_id IS NOT NULL`.
5. **Observation Isolated from Background Orchestration**: Closing a `watch_room` stream only releases the viewer handle; routing, offline merge, `deferred` flush, and 1-shot Nudge keep running unless explicitly paused or auto-hop limited.
6. **Viewer-Agnostic Shared Channel + Server-Authoritative Permissions**: Room frames never embed per-viewer permission booleans. Per-viewer `ViewerRoomCapabilities` (`accessible_device_ids`, `can_manage_room`, `can_toggle_pause`, `removable_participant_ids`) is delivered separately and hot-updated on device share grant/revoke. One `(device_id, session_id)` belongs to at most one active room.

## Tagged Envelope Rule (Four-Platform Strong Typing)

All polymorphic models (`ParticipantSubject`, `MessagePart`, `ChatEvent`, `RoomWatchFrame`, `RoomsWatchFrame`) use a named Pydantic `BaseModel` with a required, default-less `Literal[...]` discriminator field plus named optional payload slots—**never** `oneOf` unions, `AsyncIterator[Annotated[Union[...]]]`, or untyped `dict[str, Any]`—guaranteeing zero `JSONValue` / `JsonElement` degradation and zero `typealias Annotated` across TypeScript, Swift, and Kotlin generated clients.

## Golden Test Vectors

All clients (Web / Desktop / iOS / Android / HarmonyOS) and server reference tests MUST execute these vectors identically:

- [`reducer-vectors.json`](./reducer-vectors.json): Pure reducer `reduceRoomState(state, frame)` semantics including `snapshot`, `event_upsert`, `delivery_upsert`, `participant_upsert`, `participant_removed`, `room_upsert`, `cursor_upsert`, `viewer_capabilities_upsert` (including hot revocation invalidating historical approval cards), and `heartbeat`.
- [`projector-vectors.json`](./projector-vectors.json): Human-facing timeline projector `projectHumanTimeline(events, viewerUserId)` covering unbounded consecutive `private_chat` Notice collapsing (single/multi-target deduplication, multi-actor interleaving, self-label `"你"`, segmentation across non-notice events) and IM message bubble grouping (`groupPosition: "single" | "first" | "middle" | "last"`).
