import fs from "node:fs"
import path from "node:path"
import vm from "node:vm"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"

import { mapAapSessionSummary } from "@/lib/aap/timeline-adapter"
import {
  fetchPushPreferences,
  getPushPreferences,
  putPushPreferences,
  updatePushPreferences,
} from "@/lib/api/control-http"
import { searchHelpContent } from "@/lib/help"
import { sessionSummaryListEqual } from "@/lib/mesh/session-merge"
import type { ChromePrefsMessage } from "@/lib/mobile-embed/protocol"
import {
  buildEncryptedEventId,
  buildInteractionEventId,
  buildNotificationTag,
  buildRedactedEncryptedNotice,
  buildTurnEventId,
  CANONICAL_PUSH_EVENT_TYPES,
  canonicalEventTypeToClientKind,
  classifyPendingInteraction,
  deliverClientNotification,
  evaluateClientChannelPolicy,
  EventDedupTracker,
  isSharedActivitySession,
  LIVE_ACTIVITY_ONLY_EVENTS,
  markSessionInterrupted,
  resetInterruptedTrackersForTests,
  shouldPlaySoundForEvent,
} from "@/lib/notifications/dispatcher"
import {
  notificationPrefsToPushPayload,
  pushPreferencesToLocalPatch,
  resolveNotificationPrefs,
} from "@/lib/notifications/prefs"
import { SessionNotificationObserver } from "@/lib/notifications/session-observer"
import type { PendingInteractionSummary, PushEventType, SessionSummary } from "@/lib/types/v3"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const CONTRACT_PATH = path.resolve(ROOT, "../contracts/aa-v3/notifications-and-live-activity.json")

interface NotificationContract {
  schema_version: number
  contract: string
  event_types: {
    ordered: PushEventType[]
    live_activity_only: PushEventType[]
    push_to_start_triggers: PushEventType[]
    specs: Record<
      PushEventType,
      {
        live_activity_only: boolean
        can_banner: boolean
        can_sound: boolean
        blocking?: boolean
        default_enabled: boolean
        default_sound: boolean
        preference_key: string | null
      }
    >
  }
  event_id_rules: {
    legacy_connector_cooldown_ms: number
    connector_ev_dedup_ttl_ms: number
    connector_ev_dedup_max_entries: number
    vectors: Array<{
      id: string
      kind: "interaction" | "turn"
      device_id: string
      session_id: string
      interaction_id?: string
      turn_key?: string
      event_type?: PushEventType
      device_salt: string
      expected_normal_event_id: string
      expected_encrypted_event_id: string
    }>
  }
  deduplication_vectors: Array<{
    id: string
    window_seconds?: number
    events?: Array<{
      t_seconds: number
      device_id: string
      session_id: string
      event_type: PushEventType
      event_id: string | null
      title: string
      body: string
    }>
    sources?: Array<"snapshot_hydrate" | "history_replay" | "fork_inherited">
    sequence?: string[]
    expected_delivered_count?: number
    expected_delivered_indices?: number[]
    expected_alert_events?: string[]
    expected_live_activity_events?: string[]
  }>
  channel_policy_vectors: Array<{
    id: string
    input: {
      event_type: PushEventType
      app_in_foreground?: boolean
      viewing_target_session?: boolean
      only_when_background?: boolean
      notifications_enabled?: boolean
      category_enabled?: boolean
      sound_enabled?: boolean
      question_sound_enabled?: boolean
      has_active_live_activity?: boolean
      live_activity_expand_enabled?: boolean
    }
    expected: {
      show_banner?: boolean
      play_sound?: boolean
      expand_live_activity?: boolean
      allow_silent_status_update?: boolean
    }
  }>
  e2ee_redaction: {
    stripped_fields: string[]
    push_title: string
    live_activity_title: string
    generic_alerts: Record<PushEventType, string>
    vectors: Array<{
      id: string
      input?: {
        device_id: string
        event_type: PushEventType
        session_id: string
        title: string
        detail: string
        agent_id: string
        agent_name: string
        interaction_id: string
        interaction_role: string
        blocking: boolean
        device_salt: string
        raw_event_id: string
      }
      expected?: {
        push_title: string
        push_body: string
        live_activity_title: string
        event_id: string
        deep_link_scope: "device"
        forbidden_substrings: string[]
      }
      cases?: Array<{
        actor_role: "owner" | "collaborator" | null
        notify_shared_activity: boolean
        expected_allowed: boolean
      }>
    }>
  }
}

const CONTRACT = JSON.parse(fs.readFileSync(CONTRACT_PATH, "utf8")) as NotificationContract

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "claude:s1",
    title: "Refactor auth",
    agent: "claude",
    device_id: "dev_1",
    cwd: "/repo",
    state: "running",
    unread: false,
    pinned: false,
    updated_at: "2026-12-19T12:00:00Z",
    ...overrides,
  }
}

function loadServiceWorkerHarness() {
  const swSource = fs.readFileSync(path.join(ROOT, "public/sw.js"), "utf8")
  const listeners = new Map<string, (event: unknown) => void>()
  const showNotification = vi.fn(async () => undefined)
  const openWindow = vi.fn(async () => undefined)
  const focus = vi.fn(async () => undefined)
  const postMessage = vi.fn()
  let mockClients: Array<{
    url: string
    focused: boolean
    visibilityState: string
    focus: typeof focus
    postMessage: typeof postMessage
  }> = []

  const sandbox = {
    URL,
    self: {
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        listeners.set(type, fn)
      },
      skipWaiting: vi.fn(),
      clients: {
        claim: vi.fn(),
        matchAll: vi.fn(async () => mockClients),
        openWindow,
      },
      registration: {
        showNotification,
      },
    },
  }
  vm.runInNewContext(swSource, sandbox)

  const dispatchPush = async (payload: Record<string, unknown>) => {
    const waitPromises: Promise<unknown>[] = []
    listeners.get("push")!({
      data: { json: () => payload },
      waitUntil: (p: Promise<unknown>) => waitPromises.push(p),
    })
    await Promise.all(waitPromises)
  }

  return {
    dispatchPush,
    showNotification,
    setClients: (next: typeof mockClients) => {
      mockClients = next
    },
    focus,
    postMessage,
    openWindow,
  }
}

afterEach(() => {
  resetInterruptedTrackersForTests()
  vi.restoreAllMocks()
})

describe("Issue #1263 — Notifications & Live Activity SSOT Contract Suite", () => {
  it("matches all 7 canonical event types and live-activity-only / banner / default-sound specs", () => {
    expect(CONTRACT.schema_version).toBe(1)
    expect(CONTRACT.contract).toBe("aa-v3/notifications-and-live-activity")
    expect([...CANONICAL_PUSH_EVENT_TYPES]).toEqual(CONTRACT.event_types.ordered)
    expect([...LIVE_ACTIVITY_ONLY_EVENTS].sort()).toEqual([...CONTRACT.event_types.live_activity_only].sort())

    const defaultPrefs = resolveNotificationPrefs(undefined)
    for (const evType of CONTRACT.event_types.ordered) {
      const spec = CONTRACT.event_types.specs[evType]
      const clientKind = canonicalEventTypeToClientKind(evType)
      if (spec.live_activity_only) {
        expect(LIVE_ACTIVITY_ONLY_EVENTS.has(evType), `${evType} live_activity_only`).toBe(true)
        expect(clientKind, `${evType} must not map to client alert`).toBeNull()
        expect(spec.can_banner).toBe(false)
      } else {
        expect(clientKind, `${evType} should map to client alert`).not.toBeNull()
        expect(spec.can_banner).toBe(true)
        expect(shouldPlaySoundForEvent(clientKind!, defaultPrefs), `${evType} default sound`).toBe(
          spec.default_sound
        )
      }
    }

    // Question interaction classification: non-blocking question vs blocking approval vs informational
    expect(classifyPendingInteraction({ role: "question", blocking: false })).toBe("question")
    expect(classifyPendingInteraction({ role: "question", blocking: true })).toBe("approval")
    expect(classifyPendingInteraction({ role: "permission", blocking: true })).toBe("approval")
    expect(classifyPendingInteraction({ role: "notice", blocking: false })).toBeNull()
  })

  it("reproduces every normal and E2EE opaque event_id vector verbatim from the contract", () => {
    expect(CONTRACT.event_id_rules.vectors.length).toBeGreaterThanOrEqual(4)
    for (const vec of CONTRACT.event_id_rules.vectors) {
      const normalId =
        vec.kind === "interaction"
          ? buildInteractionEventId(vec.device_id, vec.session_id, vec.interaction_id!)
          : buildTurnEventId(vec.device_id, vec.session_id, vec.turn_key!, vec.event_type!)
      expect(normalId, `${vec.id} normal event_id`).toBe(vec.expected_normal_event_id)

      const encId = buildEncryptedEventId(vec.device_salt, normalId)
      expect(encId, `${vec.id} encrypted event_id`).toBe(vec.expected_encrypted_event_id)
    }
  })

  it("satisfies all deduplication vectors (back-to-back approvals, 5x retry dedup, legacy fallback, reconnect/replay/fork silence, manual interrupt)", () => {
    // 1) Back-to-back independent approvals 2s apart -> BOTH fire immediately
    const vBackToBack = CONTRACT.deduplication_vectors.find((v) => v.id === "two_independent_approvals_2s_apart")!
    expect(vBackToBack).toBeDefined()
    {
      const tracker = new EventDedupTracker({
        legacyWindowMs: (vBackToBack.window_seconds ?? 5) * 1000,
      })
      const delivered: number[] = []
      vBackToBack.events!.forEach((ev, idx) => {
        const ok = tracker.claim({
          eventId: ev.event_id,
          fallbackKey: `session:${ev.device_id}::${ev.session_id}:${ev.event_type}`,
          nowMs: 1_000_000 + ev.t_seconds * 1000,
        })
        if (ok) delivered.push(idx)
      })
      expect(delivered).toEqual(vBackToBack.expected_delivered_indices)
      expect(delivered.length).toBe(vBackToBack.expected_delivered_count)
    }

    // 2) Same approval retransmitted 5x across 60s -> strictly ONCE
    const v5x = CONTRACT.deduplication_vectors.find((v) => v.id === "same_approval_retransmitted_5x")!
    expect(v5x).toBeDefined()
    {
      const tracker = new EventDedupTracker()
      const delivered: number[] = []
      v5x.events!.forEach((ev, idx) => {
        const ok = tracker.claim({
          eventId: ev.event_id,
          fallbackKey: `session:${ev.device_id}::${ev.session_id}:${ev.event_type}`,
          nowMs: 1_000_000 + ev.t_seconds * 1000,
        })
        if (ok) delivered.push(idx)
      })
      expect(delivered).toEqual(v5x.expected_delivered_indices)
      expect(delivered.length).toBe(v5x.expected_delivered_count)
    }

    // 3) Legacy events without event_id -> fall back to time window
    const vLegacy = CONTRACT.deduplication_vectors.find((v) => v.id === "legacy_without_event_id_uses_time_window")!
    expect(vLegacy).toBeDefined()
    {
      const tracker = new EventDedupTracker({
        legacyWindowMs: CONTRACT.event_id_rules.legacy_connector_cooldown_ms,
      })
      const delivered: number[] = []
      vLegacy.events!.forEach((ev, idx) => {
        const ok = tracker.claim({
          eventId: ev.event_id,
          fallbackKey: `session:${ev.device_id}::${ev.session_id}:${ev.event_type}`,
          nowMs: 1_000_000 + ev.t_seconds * 1000,
        })
        if (ok) delivered.push(idx)
      })
      expect(delivered).toEqual(vLegacy.expected_delivered_indices)
      expect(delivered.length).toBe(vLegacy.expected_delivered_count)
    }

    // 4) Reconnect snapshot hydration, history replay, and forked session inheritance -> 0 alerts
    const vSilent = CONTRACT.deduplication_vectors.find(
      (v) => v.id === "reconnect_replay_and_fork_inherited_interaction_suppressed"
    )!
    expect(vSilent).toBeDefined()
    {
      const observer = new SessionNotificationObserver()
      const pending: PendingInteractionSummary[] = [
        { id: "int_parent_1", role: "permission", blocking: true, title: "Run build?", created_at: "2026-12-19T12:00:00Z" },
        { id: "q_parent_1", role: "question", blocking: false, title: "Which target?", created_at: "2026-12-19T12:00:01Z" },
      ]
      for (const source of vSilent.sources!) {
        const alerts = observer.observe(
          [makeSession({ state: "waiting", pending_interactions: pending })],
          { accountId: "acc_1", source, nowMs: 1_000_000 }
        )
        expect(alerts, `source=${source}`).toHaveLength(vSilent.expected_delivered_count!)
      }

      // Disconnect + reconnect with the same handled interactions still emits 0 alerts
      observer.markDeviceDisconnected("dev_1")
      expect(
        observer.observe([makeSession({ state: "waiting", pending_interactions: pending })], {
          accountId: "acc_1",
          nowMs: 1_005_000,
        })
      ).toHaveLength(0)

      // Forked child session inheriting parent interaction IDs on the same device emits 0 alerts even on live stream
      expect(
        observer.observe(
          [
            makeSession({ state: "waiting", pending_interactions: pending }),
            makeSession({
              id: "claude:s_fork",
              forked_from: "claude:s1",
              state: "running",
              pending_interactions: pending,
            }),
          ],
          { accountId: "acc_1", nowMs: 1_006_000 }
        )
      ).toHaveLength(0)

      // A brand-new interaction emitted later by the forked child (not inherited from parent) still alerts
      const forkOwnAlerts = observer.observe(
        [
          makeSession({ state: "waiting", pending_interactions: pending }),
          makeSession({
            id: "claude:s_fork",
            forked_from: "claude:s1",
            state: "running",
            pending_interactions: [
              ...pending,
              {
                id: "q_fork_only",
                role: "question",
                blocking: false,
                title: "Child-only question?",
                created_at: "2026-12-19T12:00:05Z",
              },
            ],
          }),
        ],
        { accountId: "acc_1", nowMs: 1_007_000 }
      )
      expect(forkOwnAlerts.map((a) => a.eventId)).toEqual(["int:dev_1:claude:s_fork:q_fork_only"])
    }

    // 5) Manual stop (interrupted) followed by idle or error -> 0 completion/error alerts
    const vInterrupt = CONTRACT.deduplication_vectors.find(
      (v) => v.id === "manual_interrupt_suppresses_completion_and_error"
    )!
    expect(vInterrupt).toBeDefined()
    {
      const observer = new SessionNotificationObserver()
      // Seed running session
      expect(
        observer.observe([makeSession({ state: "running" })], { accountId: "acc_1", nowMs: 2_000_000 })
      ).toHaveLength(0)

      // Manual stop recorded locally & remotely
      markSessionInterrupted("dev_1", "claude:s1", 2_001_000)
      const idleAlerts = observer.observe(
        [makeSession({ state: "idle", last_interrupted_at: "2026-12-19T12:00:02Z" })],
        { accountId: "acc_1", nowMs: 2_001_500 }
      )
      const errorAlerts = observer.observe(
        [makeSession({ state: "error", last_interrupted_at: "2026-12-19T12:00:02Z" })],
        { accountId: "acc_1", nowMs: 2_002_000 }
      )
      expect([...idleAlerts, ...errorAlerts]).toEqual(vInterrupt.expected_alert_events)

      // Next fresh turn starting `running` (last_interrupted_at cleared) resumes normal completion alerts
      observer.observe([makeSession({ state: "running", last_interrupted_at: null })], {
        accountId: "acc_1",
        nowMs: 2_020_000,
      })
      const nextDone = observer.observe([makeSession({ state: "idle", last_interrupted_at: null })], {
        accountId: "acc_1",
        nowMs: 2_025_000,
      })
      expect(nextDone.map((a) => a.kind)).toEqual(["complete"])
    }
  })

  it("fires back-to-back approvals immediately and handles non-blocking questions silently via SessionNotificationObserver", () => {
    const observer = new SessionNotificationObserver()
    // Initial seed
    expect(
      observer.observe([makeSession({ state: "running" })], { accountId: "acc_1", nowMs: 5_000_000 })
    ).toHaveLength(0)

    // Approval #1 arrives
    const a1 = observer.observe(
      [
        makeSession({
          state: "waiting",
          pending_interactions: [
            { id: "int_101", role: "permission", blocking: true, title: "Run npm test?", created_at: "2026-12-19T12:00:01Z" },
          ],
        }),
      ],
      { accountId: "acc_1", nowMs: 5_001_000 }
    )
    expect(a1).toHaveLength(1)
    expect(a1[0]).toMatchObject({
      kind: "approval",
      eventId: "int:dev_1:claude:s1:int_101",
      interactionId: "int_101",
      blocking: true,
    })

    // Approval #2 arrives 2s later while state remains `waiting` -> fires immediately with distinct eventId!
    const a2 = observer.observe(
      [
        makeSession({
          state: "waiting",
          pending_interactions: [
            { id: "int_102", role: "permission", blocking: true, title: "Run git push?", created_at: "2026-12-19T12:00:03Z" },
          ],
        }),
      ],
      { accountId: "acc_1", nowMs: 5_003_000 }
    )
    expect(a2).toHaveLength(1)
    expect(a2[0]).toMatchObject({
      kind: "approval",
      eventId: "int:dev_1:claude:s1:int_102",
      interactionId: "int_102",
      blocking: true,
    })

    // Non-blocking question arrives while state is `running` -> emits `question`, NOT `approval`
    const q1 = observer.observe(
      [
        makeSession({
          state: "running",
          pending_interactions: [
            { id: "q_nonblock_1", role: "question", blocking: false, title: "Prefer Yarn or pnpm?", created_at: "2026-12-19T12:00:05Z" },
          ],
        }),
      ],
      { accountId: "acc_1", nowMs: 5_005_000 }
    )
    expect(q1).toHaveLength(1)
    expect(q1[0]).toMatchObject({
      kind: "question",
      eventId: "int:dev_1:claude:s1:q_nonblock_1",
      interactionId: "q_nonblock_1",
      blocking: false,
    })

    // Verify default channel policy makes question silent by default, loud only if explicitly opted in
    const defaultPolicy = evaluateClientChannelPolicy({
      prefs: resolveNotificationPrefs(undefined),
      kind: "question",
      isWindowFocused: false,
      isViewingTarget: false,
    })
    expect(defaultPolicy).toEqual({
      showBanner: true,
      playSound: false,
      allowSilentStatusUpdate: true,
    })

    const loudQuestionPolicy = evaluateClientChannelPolicy({
      prefs: resolveNotificationPrefs({ notifyQuestionSound: true }),
      kind: "question",
      isWindowFocused: false,
      isViewingTarget: false,
    })
    expect(loudQuestionPolicy).toEqual({
      showBanner: true,
      playSound: true,
      allowSilentStatusUpdate: true,
    })
  })

  it("verifies all client-applicable channel_policy_vectors directly from the contract", () => {
    const clientVectors = CONTRACT.channel_policy_vectors.filter(
      (v) => v.input.app_in_foreground !== undefined
    )
    expect(clientVectors.length).toBeGreaterThanOrEqual(5)

    for (const vec of clientVectors) {
      const kind = canonicalEventTypeToClientKind(vec.input.event_type)
      expect(kind, `${vec.id} event_type`).not.toBeNull()

      const prefs = resolveNotificationPrefs({
        notificationsEnabled: vec.input.notifications_enabled ?? true,
        notifyOnlyWhenBackground: vec.input.only_when_background ?? false,
        notifySound: vec.input.sound_enabled ?? true,
        notifyQuestionSound: vec.input.question_sound_enabled ?? false,
        notifyOnApproval: vec.input.event_type === "approval" ? vec.input.category_enabled : true,
        notifyOnQuestion: vec.input.event_type === "question" ? vec.input.category_enabled : true,
        notifyOnComplete: vec.input.event_type === "activity" ? vec.input.category_enabled : true,
        notifyOnError: vec.input.event_type === "error" ? vec.input.category_enabled : true,
      })

      const res = evaluateClientChannelPolicy({
        prefs,
        kind: kind!,
        isWindowFocused: Boolean(vec.input.app_in_foreground),
        isViewingTarget: Boolean(vec.input.viewing_target_session),
      })

      expect(res.showBanner, `${vec.id} show_banner`).toBe(vec.expected.show_banner)
      expect(res.playSound, `${vec.id} play_sound`).toBe(vec.expected.play_sound)
      expect(res.allowSilentStatusUpdate, `${vec.id} allow_silent_status_update`).toBe(
        vec.expected.allow_silent_status_update
      )
    }
  })

  it("aligns cross-channel Notification.tag (`aa-ev-<event_id>`) between dispatcher.ts and public/sw.js and honors silent/foreground rules", async () => {
    const eventId = "int:dev_1:claude:s1:int_101"
    const expectedTag = `aa-ev-${eventId}`
    expect(buildNotificationTag({ eventId, kind: "approval", route: "/sessions/dev_1/claude%3As1" })).toBe(
      expectedTag
    )

    // Verify Desktop bridge receives exact aligned tag, eventId, and silent flags
    const showDesktop = vi.fn(async () => true)
    const prevWindow = globalThis.window
    ;(globalThis as unknown as { window: Record<string, unknown> }).window = {
      aaDesktop: {
        notifications: {
          show: showDesktop,
          setBadge: vi.fn(async () => undefined),
        },
      },
    }
    try {
      await deliverClientNotification({
        title: "Agent 提问 · Choose DB",
        body: "Codex · Mac",
        route: "/sessions/dev_1/codex%3As1",
        kind: "question",
        playSound: false,
        eventId: "int:dev_1:codex:s1:q_1",
      })
      expect(showDesktop).toHaveBeenCalledWith(
        expect.objectContaining({
          tag: "aa-ev-int:dev_1:codex:s1:q_1",
          eventId: "int:dev_1:codex:s1:q_1",
          silent: true,
          urgent: false,
        })
      )
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as unknown as { window?: unknown }).window
      } else {
        ;(globalThis as unknown as { window: unknown }).window = prevWindow
      }
    }

    // Verify public/sw.js aligns tag, honors silent & question default-silent, guards renotify, skips live-activity-only, and suppresses focused same-session
    const sw = loadServiceWorkerHarness()

    // 1) Approval push with event_id -> exact `aa-ev-${eventId}` tag
    await sw.dispatchPush({
      title: "等待审批 · Refactor auth",
      body: "Claude Code · Mac",
      event_type: "approval",
      event_id: eventId,
      url: "/sessions/dev_1/claude%3As1",
    })
    expect(sw.showNotification).toHaveBeenLastCalledWith(
      "等待审批 · Refactor auth",
      expect.objectContaining({
        tag: expectedTag,
        silent: false,
        renotify: true,
        requireInteraction: true,
      })
    )

    // 2) Question push without explicit silent -> silent: true and renotify: false (Chromium safe!)
    await sw.dispatchPush({
      title: "Agent 提问 · Which branch?",
      body: "Codex · Mac",
      event_type: "question",
      event_id: "int:dev_2:codex:s9:q_nonblock_1",
      url: "/sessions/dev_2/codex%3As9",
    })
    expect(sw.showNotification).toHaveBeenLastCalledWith(
      "Agent 提问 · Which branch?",
      expect.objectContaining({
        tag: "aa-ev-int:dev_2:codex:s9:q_nonblock_1",
        silent: true,
        renotify: false,
        requireInteraction: false,
      })
    )

    // 3) Approval push with explicit silent: true (user muted sound) -> silent: true & renotify: false
    await sw.dispatchPush({
      title: "等待审批 · Muted",
      event_type: "approval",
      event_id: "int:dev_1:claude:s1:int_muted",
      silent: true,
      url: "/sessions/dev_1/claude%3As1",
    })
    expect(sw.showNotification).toHaveBeenLastCalledWith(
      "等待审批 · Muted",
      expect.objectContaining({
        tag: "aa-ev-int:dev_1:claude:s1:int_muted",
        silent: true,
        renotify: false,
      })
    )

    // 4) Live-activity-only events never call showNotification in sw.js
    const countBefore = sw.showNotification.mock.calls.length
    for (const liveOnly of CONTRACT.event_types.live_activity_only) {
      await sw.dispatchPush({
        title: "Silent update",
        event_type: liveOnly,
        url: "/sessions/dev_1/claude%3As1",
      })
    }
    expect(sw.showNotification).toHaveBeenCalledTimes(countBefore)

    // 5) Focused window on target session (even with decoded ':' vs encoded '%3A') suppresses push
    sw.setClients([
      {
        url: "https://aa.example.test/sessions/dev_1/claude:s1",
        focused: true,
        visibilityState: "visible",
        focus: sw.focus,
        postMessage: sw.postMessage,
      },
    ])
    await sw.dispatchPush({
      title: "等待审批 · Same session",
      event_type: "approval",
      event_id: "int:dev_1:claude:s1:int_same",
      url: "/sessions/dev_1/claude%3As1",
    })
    expect(sw.showNotification).toHaveBeenCalledTimes(countBefore)

    // 6) Focused window on a DIFFERENT session still shows push
    await sw.dispatchPush({
      title: "等待审批 · Other session",
      event_type: "approval",
      event_id: "int:dev_1:claude:s2:int_other",
      url: "/sessions/dev_1/claude%3As2",
    })
    expect(sw.showNotification).toHaveBeenCalledTimes(countBefore + 1)
  })

  it("enforces all E2EE redaction and collaborator isolation vectors from the contract", () => {
    for (const vec of CONTRACT.e2ee_redaction.vectors) {
      if (vec.input && vec.expected) {
        const notice = buildRedactedEncryptedNotice({
          deviceId: vec.input.device_id,
          eventType: vec.input.event_type,
          deviceSalt: vec.input.device_salt,
          rawEventId: vec.input.raw_event_id,
        })
        expect(notice.title, `${vec.id} push_title`).toBe(vec.expected.push_title)
        expect(notice.body, `${vec.id} push_body`).toBe(vec.expected.push_body)
        expect(notice.liveActivityTitle, `${vec.id} live_activity_title`).toBe(
          vec.expected.live_activity_title
        )
        expect(notice.eventId, `${vec.id} event_id`).toBe(vec.expected.event_id)
        expect(notice.deepLinkScope, `${vec.id} deep_link_scope`).toBe(vec.expected.deep_link_scope)
        expect(notice.url).toBe(`/devices/${vec.input.device_id}`)

        const serialized = JSON.stringify(notice)
        for (const forbidden of vec.expected.forbidden_substrings) {
          expect(serialized, `${vec.id} must not leak "${forbidden}"`).not.toContain(forbidden)
        }
      }

      if (vec.cases) {
        for (const c of vec.cases) {
          const isShared = isSharedActivitySession({
            isSharedDevice: false,
            lastActorRole: c.actor_role,
            currentUserId: "owner_1",
          })
          const allowed = evaluateClientChannelPolicy({
            prefs: resolveNotificationPrefs({ notifySharedActivity: c.notify_shared_activity }),
            kind: "approval",
            isWindowFocused: false,
            isViewingTarget: false,
            isSharedActivity: isShared,
          }).showBanner
          expect(allowed, `actor=${String(c.actor_role)} optIn=${String(c.notify_shared_activity)}`).toBe(
            c.expected_allowed
          )
        }
      }
    }
  })

  it("parses additive ext['aa/pending_interactions'] safely, stays backward-compatible with legacy Connectors, and propagates changes through sessionSummaryListEqual", () => {
    const withPending = mapAapSessionSummary(
      {
        id: "claude:s1",
        agent: { id: "claude", title: "Claude Code" },
        title: "Live chat",
        cwd: "/repo",
        status: "running",
        created_at: "2026-12-19T12:00:00Z",
        updated_at: "2026-12-19T12:00:00Z",
        capabilities: {},
        selections: [],
        commands: [],
        actions: [],
        ext: {
          "aa/pending_interactions": [
            {
              id: "q_1",
              role: "question",
              blocking: false,
              title: "Choose format?",
              created_at: "2026-12-19T12:00:05Z",
            },
            { id: "  ", role: "question", blocking: false, title: "invalid empty id" },
          ],
        },
      } as never,
      "dev_1"
    )
    expect(withPending.pending_interactions).toEqual([
      {
        id: "q_1",
        role: "question",
        blocking: false,
        title: "Choose format?",
        created_at: "2026-12-19T12:00:05Z",
      },
    ])

    // Legacy Connector omitting ext["aa/pending_interactions"]
    const legacy = mapAapSessionSummary(
      {
        id: "claude:s1",
        agent: { id: "claude", title: "Claude Code" },
        title: "Live chat",
        cwd: "/repo",
        status: "running",
        created_at: "2026-12-19T12:00:00Z",
        updated_at: "2026-12-19T12:00:00Z",
        capabilities: {},
        selections: [],
        commands: [],
        actions: [],
        ext: {},
      } as never,
      "dev_1"
    )
    expect(legacy.pending_interactions).toBeUndefined()

    // Session list equality MUST detect pending_interactions updates even when state & updated_at match
    expect(sessionSummaryListEqual(legacy, withPending)).toBe(false)
    expect(sessionSummaryListEqual(withPending, { ...withPending })).toBe(true)

    // Legacy Connector status-only `waiting` transition still emits fallback approval without eventId
    const observer = new SessionNotificationObserver()
    expect(observer.observe([legacy], { accountId: "acc_1", nowMs: 9_000_000 })).toHaveLength(0)
    const legacyApproval = observer.observe([{ ...legacy, state: "waiting" }], {
      accountId: "acc_1",
      nowMs: 9_001_000,
    })
    expect(legacyApproval).toHaveLength(1)
    expect(legacyApproval[0]!.kind).toBe("approval")
    expect(legacyApproval[0]!.eventId).toBeUndefined()
  })

  it("syncs all 6 push preferences bidirectionally and downgrades gracefully on legacy 422 / 404 servers", async () => {
    expect(getPushPreferences).toBe(fetchPushPreferences)
    expect(putPushPreferences).toBe(updatePushPreferences)

    // Partial legacy GET response preserves local defaults/overrides without clobbering
    expect(pushPreferencesToLocalPatch({ notify_shared_activity: true })).toEqual({
      notifySharedActivity: true,
    })
    expect(
      pushPreferencesToLocalPatch({
        notify_shared_activity: true,
        notify_on_approval: false,
        notify_on_question: false,
        notify_on_complete: true,
        notify_on_error: true,
        notify_sound: false,
      })
    ).toEqual({
      notifySharedActivity: true,
      notifyOnApproval: false,
      notifyOnQuestion: false,
      notifyOnComplete: true,
      notifyOnError: true,
      notifySound: false,
    })

    const fullPayload = notificationPrefsToPushPayload(
      resolveNotificationPrefs({
        notifySharedActivity: true,
        notifyOnQuestion: false,
        notifySound: false,
      })
    )
    expect(fullPayload).toEqual({
      notify_shared_activity: true,
      notify_on_approval: true,
      notify_on_question: false,
      notify_on_complete: true,
      notify_on_error: true,
      notify_sound: false,
    })

    // Legacy server rejecting extended fields with 422 retries once with notify_shared_activity only
    const bodies: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      bodies.push(body)
      if ("notify_on_question" in body) {
        return new Response(JSON.stringify({ detail: "Extra inputs are not permitted" }), {
          status: 422,
          headers: { "content-type": "application/json" },
        })
      }
      return new Response(JSON.stringify({ notify_shared_activity: Boolean(body.notify_shared_activity) }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    })
    vi.stubGlobal("fetch", fetchMock)

    const downgraded = await updatePushPreferences("https://aa.example.test/api/control", "tok", fullPayload)
    expect(downgraded).toEqual({ notify_shared_activity: true })
    expect(bodies).toHaveLength(2)
    expect(bodies[0]).toEqual(fullPayload)
    expect(bodies[1]).toEqual({ notify_shared_activity: true })

    // When only extended fields are sent without notify_shared_activity and legacy server returns 422 -> returns null cleanly
    bodies.length = 0
    const onlyExtended = await updatePushPreferences("https://aa.example.test/api/control", "tok", {
      notify_on_question: false,
    })
    expect(onlyExtended).toBeNull()
    expect(bodies).toHaveLength(1)

    // 404 endpoint returns null cleanly
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ detail: "Not found" }), { status: 404 }))
    )
    expect(await fetchPushPreferences("https://aa.example.test/api/control", "tok")).toBeNull()
  })

  it("types chrome.prefs mobile-embed notification fields and indexes new Help Center notification topics", () => {
    const samplePrefs: ChromePrefsMessage = {
      v: 3,
      type: "chrome.prefs",
      notifications_enabled: true,
      notify_only_when_background: true,
      notify_sound: true,
      notify_question_sound: false,
      notify_on_approval: true,
      notify_on_question: true,
      notify_on_complete: true,
      notify_on_error: true,
      notify_shared_activity: false,
    }
    expect(samplePrefs.notify_on_question).toBe(true)
    expect(samplePrefs.notify_shared_activity).toBe(false)

    expect(searchHelpContent("zh-CN", "Agent 提问").some((h) => h.href.includes("/help/mobile"))).toBe(true)
    expect(searchHelpContent("zh-CN", "自动上岛").some((h) => h.href.includes("/help/mobile"))).toBe(true)
    expect(searchHelpContent("en", "Agent questions").some((h) => h.href.includes("/help/mobile"))).toBe(true)
    expect(searchHelpContent("en", "Push-to-Start").some((h) => h.href.includes("/help/mobile"))).toBe(true)
  })

  it("emits alerts for same-ID non-blocking questions and approvals across independent sessions on the same device (P2-4)", () => {
    const observer = new SessionNotificationObserver()
    const sessA = makeSession({ id: "claude:A", device_id: "d", title: "Session A", state: "running" })
    const sessB = makeSession({ id: "claude:B", device_id: "d", title: "Session B", state: "running" })

    // Seed both running sessions on device `d`.
    expect(observer.observe([sessA, sessB], { accountId: "acc_1", nowMs: 10_000_000 })).toHaveLength(0)

    const q1: PendingInteractionSummary = {
      id: "q1",
      role: "question",
      blocking: false,
      title: "Which schema?",
      created_at: "2026-12-21T00:00:01Z",
    }

    // Both independent sessions emit non-blocking question `q1` -> BOTH must alert with distinct session-scoped eventIds.
    const alertsSameBatch = observer.observe(
      [
        { ...sessA, pending_interactions: [q1] },
        { ...sessB, pending_interactions: [q1] },
      ],
      { accountId: "acc_1", nowMs: 10_001_000 }
    )
    expect(alertsSameBatch.map((a) => ({ kind: a.kind, eventId: a.eventId }))).toEqual([
      { kind: "question", eventId: "int:d:claude:A:q1" },
      { kind: "question", eventId: "int:d:claude:B:q1" },
    ])

    // Re-observing the same pair does not re-fire.
    expect(
      observer.observe(
        [
          { ...sessA, pending_interactions: [q1] },
          { ...sessB, pending_interactions: [q1] },
        ],
        { accountId: "acc_1", nowMs: 10_002_000 }
      )
    ).toHaveLength(0)

    // Consecutive ticks: session A gets approval `p1`, then session B gets approval `p1` -> BOTH fire.
    const p1: PendingInteractionSummary = {
      id: "p1",
      role: "permission",
      blocking: true,
      title: "Run test?",
      created_at: "2026-12-21T00:00:03Z",
    }
    const tickA = observer.observe(
      [
        { ...sessA, state: "waiting", pending_interactions: [q1, p1] },
        { ...sessB, pending_interactions: [q1] },
      ],
      { accountId: "acc_1", nowMs: 10_003_000 }
    )
    expect(tickA.map((a) => a.eventId)).toEqual(["int:d:claude:A:p1"])

    const tickB = observer.observe(
      [
        { ...sessA, state: "waiting", pending_interactions: [q1, p1] },
        { ...sessB, state: "waiting", pending_interactions: [q1, p1] },
      ],
      { accountId: "acc_1", nowMs: 10_004_000 }
    )
    expect(tickB.map((a) => a.eventId)).toEqual(["int:d:claude:B:p1"])

    // mapAapSessionSummary propagates optional forked_from while remaining backward-compatible when omitted.
    const mappedFork = mapAapSessionSummary(
      {
        id: "claude:B_fork",
        agent: { id: "claude", title: "Claude Code" },
        title: "Forked B",
        cwd: "/repo",
        status: "running",
        created_at: "2026-12-21T00:00:00Z",
        updated_at: "2026-12-21T00:00:00Z",
        forked_from: { session_id: "claude:B", turn_id: "t1" },
        capabilities: {},
        selections: [],
        commands: [],
        actions: [],
        ext: {},
      } as never,
      "d"
    )
    expect(mappedFork.forked_from).toBe("claude:B")
  })
})
