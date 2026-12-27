// @vitest-environment happy-dom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const routerPushMock = vi.fn()
const routerReplaceMock = vi.fn()
let mockedSearchParams = new URLSearchParams()
let mockedIsMobile = false

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: routerPushMock,
    replace: routerReplaceMock,
    back: vi.fn(),
  }),
  usePathname: () => "/groups/rm_01",
  useSearchParams: () => mockedSearchParams,
}))

vi.mock("@/lib/auth/oidc", () => ({
  tryDirectOidcRedirect: vi.fn(async () => false),
}))

vi.mock("@/components/ui/sidebar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/sidebar")>()
  return {
    ...actual,
    useSidebar: () => ({
      state: "expanded" as const,
      open: true,
      setOpen: vi.fn(),
      openMobile: false,
      setOpenMobile: vi.fn(),
      isMobile: mockedIsMobile,
      toggleSidebar: vi.fn(),
    }),
  }
})

import GroupAcceptPage from "@/app/groups/accept/page"
import { GroupComposer } from "@/components/groups/group-composer"
import { toAbsoluteInviteUrl } from "@/components/groups/group-invite-dialog"
import { GroupMessageBubble } from "@/components/groups/group-message-bubble"
import { GroupMessageList } from "@/components/groups/group-message-list"
import { GroupNoticeRow } from "@/components/groups/group-notice-row"
import { GroupRoomView } from "@/components/groups/group-room-view"
import { setLocale } from "@/components/i18n-provider"
import { ChatPlaneClient, type ChatRpcTransport } from "@/lib/chat/chat-client"
import { ChatProvider, useChatRoom, useChatRooms } from "@/lib/chat/chat-context"
import { projectHumanTimeline } from "@/lib/chat/chat-projector"
import type { RoomState } from "@/lib/chat/chat-reducer"
import type { ChatEvent, Delivery, Participant, Room, RoomSummary } from "@/lib/chat/chat-types"
import { WorkbenchContext, type WorkbenchContextValue } from "@/lib/state/workbench-context"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeRoom(overrides: Partial<Room> = {}): Room {
  return {
    id: "rm_01",
    kind: "group",
    title: "AA 架构协同",
    encryption: "none",
    owner_user_id: "u_alice",
    has_external_humans: true,
    epoch: 1,
    roster_version: 2,
    next_seq: 10,
    created_at: "2026-12-27T10:00:00Z",
    updated_at: "2026-12-27T12:00:00Z",
    archived_at: null,
    orchestration: {
      leader_participant_id: "pt_mac",
      busy_delivery_policy: "queue",
      paused: false,
      pause_reason: null,
      max_auto_hops: 20,
      current_auto_hops: 0,
    },
    ...overrides,
  }
}

function makeParticipants(roomId = "rm_01"): Participant[] {
  return [
    {
      id: "pt_alice",
      room_id: roomId,
      kind: "human",
      handle: "alice",
      display_name: "Alice",
      role: "owner",
      subject: {
        type: "user",
        user: { user_id: "u_alice", email: "alice@example.com", avatar_url: null },
      },
      activity: "idle",
      joined_at: "2026-12-27T10:00:00Z",
      removed_at: null,
    },
    {
      id: "pt_mac",
      room_id: roomId,
      kind: "agent",
      handle: "aa-fullstack",
      display_name: "aa 全站",
      role: "member",
      subject: {
        type: "aap_session",
        aap_session: {
          device_id: "dev_mac",
          device_name: "MacBook",
          device_color: "sky",
          session_id: "agy:s1",
          agent_id: "antigravity",
          agent_name: "Antigravity",
          cwd: "/repo",
          owner_user_id: "u_alice",
        },
      },
      activity: "idle",
      joined_at: "2026-12-27T10:01:00Z",
      removed_at: null,
    },
    {
      id: "pt_linux",
      room_id: roomId,
      kind: "agent",
      handle: "aa-review",
      display_name: "aa 交叉评审",
      role: "member",
      subject: {
        type: "aap_session",
        aap_session: {
          device_id: "dev_linux",
          device_name: "Colleague Linux",
          device_color: "emerald",
          session_id: "codex:r1",
          agent_id: "codex",
          agent_name: "Codex",
          cwd: "/srv/repo",
          owner_user_id: "u_bob",
        },
      },
      activity: "idle",
      joined_at: "2026-12-27T10:02:00Z",
      removed_at: null,
    },
  ]
}

function makeRoomState(overrides: Partial<RoomState> = {}): RoomState {
  const room = overrides.room ?? makeRoom()
  return {
    room,
    participants: makeParticipants(room.id),
    events: [],
    deliveries: [],
    read_cursor: {
      room_id: room.id,
      user_id: "u_alice",
      last_read_seq: 0,
      updated_at: "2026-12-27T12:00:00Z",
    },
    viewer_capabilities: {
      room_id: room.id,
      user_id: "u_alice",
      can_manage_room: true,
      can_toggle_pause: true,
      accessible_device_ids: ["dev_mac"],
      removable_participant_ids: ["pt_mac", "pt_linux"],
    },
    has_more_before: false,
    ...overrides,
  }
}

function makeWorkbenchValue(
  accountId: string,
  userId: string,
  displayName: string
): WorkbenchContextValue {
  const account = {
    accountId,
    serverUrl: "https://alpha.agents-anywhere.com/api/control",
    authMode: "local" as const,
    accessToken: `tok_${accountId}`,
    refreshToken: null,
    expiresAt: Date.now() + 3_600_000,
    lastUsedAt: Date.now(),
    user: {
      id: userId,
      email: `${userId}@example.com`,
      display_name: displayName,
      avatar: null,
      role: "user" as const,
      created_at: "2026-01-01T00:00:00Z",
      plan: "free",
      entitlements: {} as WorkbenchContextValue["accounts"][number]["user"]["entitlements"],
      active_context: null,
    },
  }
  return {
    ready: true,
    accounts: [account],
    activeAccount: account,
    clientIdentity: null,
    preferences: {} as WorkbenchContextValue["preferences"],
    desktopState: null,
    isLocalDevice: () => false,
    refreshDesktopState: async () => undefined,
    lanPeers: [],
    refreshLanPeers: async () => undefined,
    refreshCloudRelayedPeers: async () => undefined,
    devices: [],
    devicesLoaded: true,
    deviceTrusts: {},
    encryptedMeshStates: {},
    activateEncryptedDevice: async () => undefined,
    retryEncryptedDevice: async () => undefined,
    mergeState: {} as WorkbenchContextValue["mergeState"],
    sessions: [],
    projects: [],
    deviceProjectsMap: {},
    controlClient: null,
    tunnelManager: null,
    meshConnected: true,
    meshReconnecting: false,
    meshReconnectAttempt: 0,
    meshError: null,
    retryMesh: () => undefined,
    getFreshAccessToken: async () => `tok_${accountId}`,
    refreshAccountProfile: async () => null,
    signInLocal: async () => undefined,
    registerLocal: async () => undefined,
    saveOidcAccount: async () => undefined,
    switchAccount: async () => undefined,
    signOutAccount: async () => undefined,
    signOutAllAccounts: async () => undefined,
    refreshDevices: async () => undefined,
    refreshSessions: async () => undefined,
    prependLocalSession: () => undefined,
    patchLocalSessionMeta: () => undefined,
    refreshDeviceProjects: async () => undefined,
    ensureDeviceProject: async () => ({}) as never,
    updateDeviceProject: async () => ({}) as never,
    reorderDeviceProject: async () => ({}) as never,
    deleteDeviceProject: async () => undefined,
    reorderDeviceSession: async () => undefined,
    setDeviceSessionHidden: async () => ({}),
    startSasPairing: async () => ({}) as never,
    pollSasPairingStatus: async () => ({}) as never,
    completeSasPairing: async () => ({ deviceId: "dev_mac" }),
    removeLocalDeviceTrust: async () => undefined,
    revokedRepairDevice: null,
    clearRevokedRepairDevice: () => undefined,
    remoteLogoutPromptSeq: 0,
    normalModeDowngradeDevices: [],
    confirmNormalModeFallback: async () => undefined,
    setOrchesEnabled: async () => undefined,
    updatePreferences: async () => ({}) as never,
    updateDeviceAppearance: async () => undefined,
    resetBrowserVault: async () => undefined,
  }
}

beforeEach(() => {
  setLocale("zh-CN")
  routerPushMock.mockReset()
  routerReplaceMock.mockReset()
  mockedSearchParams = new URLSearchParams()
  mockedIsMobile = false
})

afterEach(() => {
  cleanup()
})

describe("P1-1: ChatProvider & useChatRoom drop out-of-order stale RPC responses across switches", () => {
  it("ignores slow refreshRooms/refreshRoomRoster responses from previous account after account switch", async () => {
    const staleListDeferred = deferred<{ rooms: RoomSummary[] }>()
    const freshRoom = makeRoom({ id: "rm_b", title: "账号 B 群组" })
    const staleRoom = makeRoom({ id: "rm_a", title: "账号 A 旧群组" })

    const makeTransport = (which: "A" | "B"): ChatRpcTransport => ({
      callServiceUnary: (async (_s: string, method: string) => {
        if (method === "list_rooms") {
          return which === "A"
            ? staleListDeferred.promise
            : {
                rooms: [
                  {
                    room: freshRoom,
                    unread_count: 0,
                    last_event_seq: 1,
                    participant_count: 2,
                    active_agent_count: 0,
                    pending_interaction_count: 0,
                    read_cursor: makeRoomState({ room: freshRoom }).read_cursor!,
                  },
                ],
              }
        }
        return {
          room: which === "A" ? staleRoom : freshRoom,
          participants: makeParticipants(which === "A" ? "rm_a" : "rm_b"),
          read_cursor: makeRoomState({ room: which === "A" ? staleRoom : freshRoom }).read_cursor!,
          viewer_capabilities: makeRoomState({ room: which === "A" ? staleRoom : freshRoom })
            .viewer_capabilities!,
        }
      }) as ChatRpcTransport["callServiceUnary"],
      streamService: (async function* () {
        if (which === "B") {
          yield {
            type: "snapshot",
            snapshot: {
              rooms: [
                {
                  room: freshRoom,
                  unread_count: 0,
                  last_event_seq: 1,
                  participant_count: 2,
                  active_agent_count: 0,
                  pending_interaction_count: 0,
                  read_cursor: makeRoomState({ room: freshRoom }).read_cursor!,
                },
              ],
            },
          }
        }
      }) as ChatRpcTransport["streamService"],
    })

    const clientA = new ChatPlaneClient(makeTransport("A"))
    const clientB = new ChatPlaneClient(makeTransport("B"))
    let triggerRefreshRooms: (() => Promise<void>) | null = null

    function Probe() {
      const { rooms, refreshRooms } = useChatRooms()
      triggerRefreshRooms = refreshRooms
      return <div data-rooms={rooms.map((r) => r.room.id).join(",")} />
    }

    const { rerender, container } = render(
      <ChatProvider clientOverride={clientA} userId="u_a" accountId="acc_a">
        <Probe />
      </ChatProvider>
    )

    // Kick off slow `refreshRooms` on Account A.
    const inFlightA = triggerRefreshRooms!()

    // Immediately switch to Account B before Account A resolves.
    rerender(
      <ChatProvider clientOverride={clientB} userId="u_b" accountId="acc_b">
        <Probe />
      </ChatProvider>
    )

    await waitFor(() => {
      expect(container.querySelector("[data-rooms]")?.getAttribute("data-rooms")).toBe("rm_b")
    })

    // Now resolve Account A's slow RPC — it MUST NOT overwrite Account B's room list!
    await act(async () => {
      staleListDeferred.resolve({
        rooms: [
          {
            room: staleRoom,
            unread_count: 5,
            last_event_seq: 9,
            participant_count: 2,
            active_agent_count: 0,
            pending_interaction_count: 0,
            read_cursor: makeRoomState({ room: staleRoom }).read_cursor!,
          },
        ],
      })
      await inFlightA
    })

    expect(container.querySelector("[data-rooms]")?.getAttribute("data-rooms")).toBe("rm_b")
  })

  it("ignores slow sendMessage response from Room A after switching to Room B", async () => {
    const roomA = makeRoom({ id: "rm_a", title: "房间 A" })
    const roomB = makeRoom({ id: "rm_b", title: "房间 B" })
    const slowSendA = deferred<{ event: ChatEvent; deliveries: Delivery[] }>()

    const fakeTransport: ChatRpcTransport = {
      callServiceUnary: (async (_s: string, method: string, req: unknown) => {
        if (method === "send_message") {
          return slowSendA.promise
        }
        const rid = (req as { room_id?: string })?.room_id ?? "rm_b"
        const target = rid === "rm_a" ? roomA : roomB
        return {
          room: target,
          participants: makeParticipants(rid),
          read_cursor: makeRoomState({ room: target }).read_cursor!,
          viewer_capabilities: makeRoomState({ room: target }).viewer_capabilities!,
        }
      }) as ChatRpcTransport["callServiceUnary"],
      streamService: (async function* (_s: string, method: string, req: unknown) {
        if (method === "watch_rooms") {
          yield { type: "snapshot", snapshot: { rooms: [] } }
          return
        }
        const rid = (req as { room_id?: string })?.room_id ?? "rm_a"
        const target = rid === "rm_a" ? roomA : roomB
        yield {
          type: "snapshot",
          snapshot: {
            room: target,
            participants: makeParticipants(rid),
            events: [
              {
                id: `ev_${rid}_1`,
                room_id: rid,
                epoch: 1,
                seq: 1,
                kind: "message",
                created_at: "2026-12-27T12:00:00Z",
                message: {
                  sender_participant_id: "pt_alice",
                  sender_kind: "human",
                  parts: [{ type: "text", text: { text: `Hello ${rid}` } }],
                  preview_text: `Hello ${rid}`,
                },
              },
            ],
            deliveries: [],
            read_cursor: makeRoomState({ room: target }).read_cursor!,
            viewer_capabilities: makeRoomState({ room: target }).viewer_capabilities!,
            has_more_before: false,
          },
        }
      }) as ChatRpcTransport["streamService"],
    }

    const client = new ChatPlaneClient(fakeTransport)
    let sendFromActiveRoom: ReturnType<typeof useChatRoom>["sendMessage"] | null = null

    function RoomProbe({ roomId }: { roomId: string }) {
      const hook = useChatRoom(roomId)
      sendFromActiveRoom = hook.sendMessage
      return (
        <div
          data-room-id={hook.state.room?.id ?? ""}
          data-event-ids={hook.state.events.map((e) => e.id).join(",")}
        />
      )
    }

    const { rerender, container } = render(
      <ChatProvider clientOverride={client} userId="u_alice" accountId="acc_alice">
        <RoomProbe roomId="rm_a" />
      </ChatProvider>
    )

    await waitFor(() => {
      expect(container.querySelector("[data-room-id]")?.getAttribute("data-room-id")).toBe("rm_a")
    })

    // Fire slow sendMessage for Room A, then immediately switch to Room B.
    const inFlightSend = sendFromActiveRoom!({
      parts: [{ type: "text", text: { text: "Stale message from A" } }],
      clientMsgId: "msg_stale_a",
    })

    rerender(
      <ChatProvider clientOverride={client} userId="u_alice" accountId="acc_alice">
        <RoomProbe roomId="rm_b" />
      </ChatProvider>
    )

    await waitFor(() => {
      expect(container.querySelector("[data-room-id]")?.getAttribute("data-room-id")).toBe("rm_b")
      expect(container.querySelector("[data-event-ids]")?.getAttribute("data-event-ids")).toBe(
        "ev_rm_b_1"
      )
    })

    // Resolve Room A's slow sendMessage — MUST NOT pollute or overwrite Room B!
    await act(async () => {
      slowSendA.resolve({
        event: {
          id: "ev_rm_a_stale",
          room_id: "rm_a",
          epoch: 1,
          seq: 2,
          kind: "message",
          created_at: "2026-12-27T12:01:00Z",
          message: {
            sender_participant_id: "pt_alice",
            sender_kind: "human",
            parts: [{ type: "text", text: { text: "Stale message from A" } }],
            preview_text: "Stale message from A",
          },
        },
        deliveries: [],
      })
      await inFlightSend
    })

    expect(container.querySelector("[data-room-id]")?.getAttribute("data-room-id")).toBe("rm_b")
    expect(container.querySelector("[data-event-ids]")?.getAttribute("data-event-ids")).toBe(
      "ev_rm_b_1"
    )
  })
})

describe("P1-2 & P2-3: Per-target interrupt permissions, pause toggle guard & mobile sheet hydration", () => {
  it("enforces per-target device access vs owner role for interrupt-and-retry on deferred deliveries", () => {
    const participants = makeParticipants()
    const participantById = new Map(participants.map((p) => [p.id, p]))
    const event: ChatEvent = {
      id: "ev_1",
      room_id: "rm_01",
      epoch: 1,
      seq: 1,
      kind: "message",
      created_at: "2026-12-27T12:00:00Z",
      message: {
        sender_participant_id: "pt_alice",
        sender_kind: "human",
        parts: [{ type: "text", text: { text: "Ping both agents" } }],
        preview_text: "Ping both agents",
      },
    }
    const deliveries: Delivery[] = [
      {
        id: "dlv_mac",
        room_id: "rm_01",
        event_id: "ev_1",
        event_seq: 1,
        target_participant_id: "pt_mac",
        role: "primary",
        requested_policy: "defer",
        status: "deferred",
        updated_at: "2026-12-27T12:00:01Z",
      },
      {
        id: "dlv_linux",
        room_id: "rm_01",
        event_id: "ev_1",
        event_seq: 1,
        target_participant_id: "pt_linux",
        role: "primary",
        requested_policy: "defer",
        status: "deferred",
        updated_at: "2026-12-27T12:00:02Z",
      },
    ]

    // 1. Non-owner with access ONLY to `dev_mac` sees interrupt button ONLY for `pt_mac`, NOT `pt_linux`.
    const { container } = render(
      <GroupMessageBubble
        event={event}
        groupPosition="single"
        isSelf={true}
        sender={participants[0]}
        isLeader={false}
        deliveries={deliveries}
        participantById={participantById}
        canManageRoom={false}
        accessibleDeviceIds={["dev_mac"]}
        onOpenAgentSession={vi.fn()}
        onRetryDelivery={async () => undefined}
        onCancelDelivery={async () => undefined}
      />
    )
    fireEvent.click(container.querySelector('[data-slot="group-delivery-summary"]')!)
    expect(screen.getAllByRole("button", { name: "打断并重试" })).toHaveLength(1)

    cleanup()

    // 2. Owner (`canManageRoom: true`, even with empty `accessibleDeviceIds`) sees interrupt for BOTH targets.
    const { container: ownerContainer } = render(
      <GroupMessageBubble
        event={event}
        groupPosition="single"
        isSelf={true}
        sender={participants[0]}
        isLeader={false}
        deliveries={deliveries}
        participantById={participantById}
        canManageRoom={true}
        accessibleDeviceIds={[]}
        onOpenAgentSession={vi.fn()}
        onRetryDelivery={async () => undefined}
        onCancelDelivery={async () => undefined}
      />
    )
    fireEvent.click(ownerContainer.querySelector('[data-slot="group-delivery-summary"]')!)
    expect(screen.getAllByRole("button", { name: "打断并重试" })).toHaveLength(2)
  })

  it("hides auto-hop continue CTA when viewer lacks can_toggle_pause", () => {
    const state = makeRoomState({
      room: makeRoom({
        orchestration: {
          leader_participant_id: "pt_mac",
          busy_delivery_policy: "queue",
          paused: true,
          pause_reason: "auto_hop_limit",
          max_auto_hops: 20,
          current_auto_hops: 20,
        },
      }),
      viewer_capabilities: {
        room_id: "rm_01",
        user_id: "u_bob",
        can_manage_room: false,
        can_toggle_pause: false,
        accessible_device_ids: [],
        removable_participant_ids: [],
      },
      events: [
        {
          id: "ev_sys_hop",
          room_id: "rm_01",
          epoch: 1,
          seq: 1,
          kind: "system",
          created_at: "2026-12-27T12:10:00Z",
          system: {
            system_type: "auto_hop_limit_reached",
            text: "已达到自动接力上限",
          },
        },
      ],
    })

    render(
      <GroupMessageList
        roomState={state}
        viewerUserId="u_bob"
        loadingOlder={false}
        busyUpdating={false}
        onLoadOlder={async () => undefined}
        onOpenAgentSession={vi.fn()}
        onRetryDelivery={async () => undefined}
        onCancelDelivery={async () => undefined}
        onAnswerInteraction={async () => undefined}
        onContinueAutoHops={async () => undefined}
        onMarkRead={vi.fn()}
      />
    )

    expect(screen.getByText("已达到自动接力上限")).toBeTruthy()
    expect(screen.queryByRole("button", { name: /继续协作/ })).toBeNull()
  })

  it("keeps mobile member Sheet closed after SSR-to-mobile hydration transition", async () => {
    const room = makeRoom()
    const fakeTransport: ChatRpcTransport = {
      callServiceUnary: (async () => ({
        room,
        participants: makeParticipants(),
        read_cursor: makeRoomState({ room }).read_cursor!,
        viewer_capabilities: makeRoomState({ room }).viewer_capabilities!,
      })) as ChatRpcTransport["callServiceUnary"],
      streamService: (async function* (_s: string, method: string) {
        if (method === "watch_rooms") {
          yield { type: "snapshot", snapshot: { rooms: [] } }
          return
        }
        yield {
          type: "snapshot",
          snapshot: {
            room,
            participants: makeParticipants(),
            events: [],
            deliveries: [],
            read_cursor: makeRoomState({ room }).read_cursor!,
            viewer_capabilities: makeRoomState({ room }).viewer_capabilities!,
            has_more_before: false,
          },
        }
      }) as ChatRpcTransport["streamService"],
    }

    const client = new ChatPlaneClient(fakeTransport)
    const wb = makeWorkbenchValue("acc_alice", "u_alice", "Alice")

    // Initial render mimics SSR where `useSidebar().isMobile` starts false.
    mockedIsMobile = false
    const { rerender } = render(
      <WorkbenchContext.Provider value={wb}>
        <ChatProvider clientOverride={client} userId="u_alice" accountId="acc_alice">
          <GroupRoomView roomId="rm_01" />
        </ChatProvider>
      </WorkbenchContext.Provider>
    )

    await waitFor(() => {
      expect(document.querySelector('[data-slot="group-room-view"]')).toBeTruthy()
    })
    // Desktop dock renders open by default.
    expect(document.querySelector('[data-slot="group-member-panel"]')).toBeTruthy()

    // Hydrate into mobile viewport: mobile Sheet MUST stay closed so it never covers the chat!
    mockedIsMobile = true
    rerender(
      <WorkbenchContext.Provider value={wb}>
        <ChatProvider clientOverride={client} userId="u_alice" accountId="acc_alice">
          <GroupRoomView roomId="rm_01" />
        </ChatProvider>
      </WorkbenchContext.Provider>
    )

    await waitFor(() => {
      expect(document.querySelector('[data-slot="group-member-panel"]')).toBeNull()
    })
  })
})

describe("P1-3: Chinese private-chat notice typography (no extra space after CJK actor, space after Latin actor)", () => {
  it("formats 你向… without extra CJK space while preserving Alice 向… spacing", () => {
    const state = makeRoomState()
    const participantById = new Map(state.participants.map((p) => [p.id, p]))
    const events: ChatEvent[] = [
      {
        id: "ev_n1",
        room_id: "rm_01",
        epoch: 1,
        seq: 1,
        kind: "notice",
        created_at: "2026-12-27T12:00:00Z",
        notice: {
          notice_type: "private_chat",
          actor_user_id: "u_alice",
          actor_display_name: "Alice",
          actor_participant_id: "pt_alice",
          target_participant_id: "pt_mac",
          target_handle: "aa-fullstack",
          target_display_name: "aa 全站",
        },
      },
      {
        id: "ev_n2",
        room_id: "rm_01",
        epoch: 1,
        seq: 2,
        kind: "notice",
        created_at: "2026-12-27T12:05:00Z",
        notice: {
          notice_type: "private_chat",
          actor_user_id: "u_bob",
          actor_display_name: "Bob",
          actor_participant_id: null,
          target_participant_id: "pt_mac",
          target_handle: "aa-fullstack",
          target_display_name: "aa 全站",
        },
      },
    ]

    const rows = projectHumanTimeline(events, "u_alice")
    const collapsed = rows[0]
    expect(collapsed?.kind).toBe("collapsed_private_chat_notice")
    if (!collapsed || collapsed.kind !== "collapsed_private_chat_notice") return

    render(
      <GroupNoticeRow
        row={collapsed}
        roomState={state}
        participantById={participantById}
        onOpenAgentSession={vi.fn()}
      />
    )

    const summaryButton = screen.getByRole("button")
    expect(summaryButton.textContent).toContain("你向 aa 全站发送了若干消息")
    expect(summaryButton.textContent).toContain("Bob 向 aa 全站发送了若干消息")
    expect(summaryButton.textContent).not.toContain("你 向")

    fireEvent.click(summaryButton)
    expect(screen.getByText("你在私聊中向 aa 全站发送了消息")).toBeTruthy()
    expect(screen.getByText("Bob 在私聊中向 aa 全站发送了消息")).toBeTruthy()
  })
})

describe("P1-4 & P2-4: Desktop app:// invite URL fallback, /groups/accept URL scrub & stale preview guard, composer caret", () => {
  it("falls back to activeAccount.serverUrl origin when running under Desktop app://aa", () => {
    expect(
      toAbsoluteInviteUrl(
        "/groups/accept?token=tok_xyz",
        "tok_xyz",
        "https://alpha.agents-anywhere.com/api/control",
        "app://aa"
      )
    ).toBe("https://alpha.agents-anywhere.com/groups/accept?token=tok_xyz")

    expect(
      toAbsoluteInviteUrl(
        "/groups/accept?token=tok_xyz",
        "tok_xyz",
        "https://alpha.agents-anywhere.com/api/control",
        "https://web.example.com"
      )
    ).toBe("https://web.example.com/groups/accept?token=tok_xyz")
  })

  it("scrubs URL token via history.replaceState and ignores stale preview responses across account switch", async () => {
    window.history.replaceState(null, "", "/groups/accept?token=inv_secret_1")
    const replaceSpy = vi.spyOn(window.history, "replaceState")
    mockedSearchParams = new URLSearchParams("token=inv_secret_1")

    const slowPreviewA = deferred<{
      invite_id: string
      room_id: string
      room_title: string
      owner_display_name: string
      participant_count: number
      encryption: "none"
      invitee_email: null
      expires_at: string
      already_member: boolean
    }>()

    const makeClient = (which: "A" | "B") =>
      new ChatPlaneClient({
        callServiceUnary: (async (_s: string, method: string) => {
          if (method === "preview_invite") {
            return which === "A"
              ? slowPreviewA.promise
              : {
                  invite_id: "inv_b",
                  room_id: "rm_b",
                  room_title: "新账号目标群",
                  owner_display_name: "Bob",
                  participant_count: 3,
                  encryption: "none" as const,
                  invitee_email: null,
                  expires_at: "2026-12-30T00:00:00Z",
                  already_member: false,
                }
          }
          return { rooms: [] }
        }) as ChatRpcTransport["callServiceUnary"],
        streamService: (async function* () {
          yield { type: "snapshot", snapshot: { rooms: [] } }
        }) as ChatRpcTransport["streamService"],
      })

    const wbA = makeWorkbenchValue("acc_a", "u_a", "Alice A")
    const wbB = makeWorkbenchValue("acc_b", "u_b", "Bob B")
    const clientA = makeClient("A")
    const clientB = makeClient("B")

    const { rerender } = render(
      <WorkbenchContext.Provider value={wbA}>
        <ChatProvider clientOverride={clientA} userId="u_a" accountId="acc_a">
          <GroupAcceptPage />
        </ChatProvider>
      </WorkbenchContext.Provider>
    )

    // URL token scrubbed from address bar once signed in.
    await waitFor(() => {
      expect(replaceSpy).toHaveBeenCalledWith(null, "", "/groups/accept")
    })

    // Switch to Account B while Account A's previewInvite is still pending.
    rerender(
      <WorkbenchContext.Provider value={wbB}>
        <ChatProvider clientOverride={clientB} userId="u_b" accountId="acc_b">
          <GroupAcceptPage />
        </ChatProvider>
      </WorkbenchContext.Provider>
    )

    expect(await screen.findByText("加入「新账号目标群」")).toBeTruthy()

    // Now resolve Account A's slow preview — MUST NOT overwrite Account B's preview!
    await act(async () => {
      slowPreviewA.resolve({
        invite_id: "inv_a",
        room_id: "rm_a",
        room_title: "旧账号慢响应群",
        owner_display_name: "Old",
        participant_count: 2,
        encryption: "none",
        invitee_email: null,
        expires_at: "2026-12-30T00:00:00Z",
        already_member: false,
      })
    })

    expect(screen.getByText("加入「新账号目标群」")).toBeTruthy()
    expect(screen.queryByText("加入「旧账号慢响应群」")).toBeNull()
    replaceSpy.mockRestore()
  })

  it("places caret immediately after inserted @handle in the middle of GroupComposer text", async () => {
    const rafCallbacks: FrameRequestCallback[] = []
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb: FrameRequestCallback) => {
        rafCallbacks.push(cb)
        return rafCallbacks.length
      })

    render(
      <GroupComposer
        room={makeRoom()}
        participants={makeParticipants()}
        capabilities={{
          room_id: "rm_01",
          user_id: "u_alice",
          can_manage_room: true,
          can_toggle_pause: true,
          accessible_device_ids: [],
          removable_participant_ids: [],
        }}
        viewerUserId="u_alice"
        onSend={async () => undefined}
      />
    )

    const textarea = document.querySelector("textarea")!
    const setSelectionSpy = vi.spyOn(textarea, "setSelectionRange")

    // User types `@aa` in the middle of existing text `"请 @aa 帮我看看"` (caret at index 5).
    fireEvent.change(textarea, { target: { value: "请 @aa 帮我看看", selectionStart: 5 } })

    const optionBtn = await screen.findByRole("option", { name: /aa 全站/ })
    fireEvent.click(optionBtn)

    expect(textarea.value).toBe("请 @aa-fullstack 帮我看看")
    for (const cb of rafCallbacks) cb(0)

    const expectedCaret = "请 @aa-fullstack ".length
    expect(setSelectionSpy).toHaveBeenCalledWith(expectedCaret, expectedCaret)
    rafSpy.mockRestore()
  })
})
