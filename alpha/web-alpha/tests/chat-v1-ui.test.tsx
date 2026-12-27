// @vitest-environment happy-dom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const routerPushMock = vi.fn()
const routerReplaceMock = vi.fn()
let mockedSearchParams = new URLSearchParams()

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

vi.mock("@/lib/state/account-providers-context", async () => {
  const React = await import("react")
  const ctx = React.createContext({ encryptionEnabled: true })
  return {
    useAccountProviders: () => React.useContext(ctx),
    __TestEncryptionCtx: ctx,
  }
})

import GroupAcceptPage from "@/app/groups/accept/page"
import { MentionPicker, useMentionCandidates } from "@/components/conversation/mention-picker"
import { AddGroupAgentDialog } from "@/components/groups/add-group-agent-dialog"
import { CreateGroupDialog } from "@/components/groups/create-group-dialog"
import { GroupApprovalCard } from "@/components/groups/group-approval-card"
import { tokenizeGroupComposerParts } from "@/components/groups/group-composer"
import { GroupMemberPanel } from "@/components/groups/group-member-panel"
import { GroupMessageList } from "@/components/groups/group-message-list"
import { SessionGroupReturnPill } from "@/components/groups/session-group-return-pill"
import { setLocale } from "@/components/i18n-provider"
import { ChatPlaneClient, type ChatRpcTransport } from "@/lib/chat/chat-client"
import { ChatProvider } from "@/lib/chat/chat-context"
import type { RoomState } from "@/lib/chat/chat-reducer"
import type { ChatEvent, Delivery, Participant, Room } from "@/lib/chat/chat-types"
import { WorkbenchContext, type WorkbenchContextValue } from "@/lib/state/workbench-context"
import type { DeviceRecord, SessionSummary } from "@/lib/types/v3"
import {
  compileComposerPrompt,
  parseCompiledComposerPrompt,
  type ComposerGroupContext,
  type GroupMemberMention,
  type SessionMention,
} from "@/lib/workbench/composer-mentions"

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
    updated_at: "2026-12-27T10:05:00Z",
    orchestration: {
      leader_participant_id: "pt_fullstack",
      busy_delivery_policy: "queue",
      paused: false,
      pause_reason: null,
      max_auto_hops: 20,
      current_auto_hops: 0,
    },
    ...overrides,
  }
}

function makeParticipants(): Participant[] {
  return [
    {
      id: "pt_alice",
      room_id: "rm_01",
      kind: "human",
      handle: "alice",
      display_name: "Alice",
      role: "owner",
      subject: {
        type: "user",
        user: { user_id: "u_alice", email: "alice@example.com", avatar_url: null },
        aap_session: null,
      },
      activity: "idle",
      joined_at: "2026-12-27T10:00:00Z",
    },
    {
      id: "pt_fullstack",
      room_id: "rm_01",
      kind: "agent",
      handle: "aa-fullstack",
      display_name: "aa 全站",
      role: "member",
      subject: {
        type: "aap_session",
        user: null,
        aap_session: {
          device_id: "dev_mac",
          device_name: "MacBook",
          device_color: "blue",
          session_id: "agy:s1",
          agent_id: "antigravity",
          agent_name: "Antigravity",
          cwd: "/repo/app",
          owner_user_id: "u_alice",
        },
      },
      activity: "running",
      joined_at: "2026-12-27T10:00:00Z",
    },
    {
      id: "pt_review",
      room_id: "rm_01",
      kind: "agent",
      handle: "aa-review",
      display_name: "aa 交叉评审",
      role: "member",
      subject: {
        type: "aap_session",
        user: null,
        aap_session: {
          device_id: "dev_other",
          device_name: "Colleague Linux",
          device_color: "emerald",
          session_id: "codex:s2",
          agent_id: "codex",
          agent_name: "Codex",
          cwd: "/srv/review",
          owner_user_id: "u_bob",
        },
      },
      activity: "waiting",
      joined_at: "2026-12-27T10:00:00Z",
    },
  ]
}

function makeRoomState(overrides: Partial<RoomState> = {}): RoomState {
  return {
    room: makeRoom(),
    participants: makeParticipants(),
    events: [],
    deliveries: [],
    read_cursor: {
      room_id: "rm_01",
      user_id: "u_alice",
      last_read_seq: 0,
      updated_at: "2026-12-27T10:00:00Z",
    },
    viewer_capabilities: {
      room_id: "rm_01",
      user_id: "u_alice",
      can_manage_room: true,
      can_toggle_pause: true,
      accessible_device_ids: ["dev_mac"],
      removable_participant_ids: ["pt_fullstack", "pt_review"],
    },
    has_more_before: false,
    ...overrides,
  }
}

function makeWorkbenchValue(overrides: Partial<WorkbenchContextValue> = {}): WorkbenchContextValue {
  const normalDevice: DeviceRecord = {
    id: "dev_mac",
    name: "MacBook",
    platform: "macos",
    mode_hint: "normal",
    presence: "online",
    created_at: "2026-12-27T00:00:00Z",
  } as DeviceRecord
  const e2eeDevice: DeviceRecord = {
    id: "dev_e2ee",
    name: "Encrypted Mac",
    platform: "macos",
    mode_hint: "encrypted",
    presence: "online",
    created_at: "2026-12-27T00:00:00Z",
  } as DeviceRecord

  const sessions: SessionSummary[] = [
    {
      id: "agy:free",
      device_id: "dev_mac",
      agent: "antigravity",
      title: "Available Agent",
      cwd: "/repo/app",
      state: "idle",
      updated_at: "2026-12-27T10:05:00Z",
    } as SessionSummary,
    {
      id: "agy:bound",
      device_id: "dev_mac",
      agent: "antigravity",
      title: "Already In Group",
      cwd: "/repo/app",
      state: "idle",
      updated_at: "2026-12-27T10:04:00Z",
    } as SessionSummary,
    {
      id: "claude:secret",
      device_id: "dev_e2ee",
      agent: "claude",
      title: "Encrypted Chat",
      cwd: "/secret",
      state: "idle",
      updated_at: "2026-12-27T10:03:00Z",
    } as SessionSummary,
  ]

  return {
    ready: true,
    accounts: [
      {
        accountId: "acc_alice",
        serverUrl: "https://alpha.agents-anywhere.test",
        user: { id: "u_alice", email: "alice@example.com", display_name: "Alice" },
      } as WorkbenchContextValue["accounts"][number],
    ],
    activeAccount: {
      accountId: "acc_alice",
      serverUrl: "https://alpha.agents-anywhere.test",
      user: { id: "u_alice", email: "alice@example.com", display_name: "Alice" },
    } as WorkbenchContextValue["activeAccount"],
    clientIdentity: null,
    preferences: {} as WorkbenchContextValue["preferences"],
    desktopState: null,
    isLocalDevice: () => false,
    refreshDesktopState: async () => undefined,
    lanPeers: [],
    refreshLanPeers: async () => undefined,
    refreshCloudRelayedPeers: async () => undefined,
    devices: [normalDevice, e2eeDevice],
    devicesLoaded: true,
    deviceTrusts: {},
    encryptedMeshStates: {},
    activateEncryptedDevice: async () => undefined,
    retryEncryptedDevice: async () => undefined,
    mergeState: {} as WorkbenchContextValue["mergeState"],
    sessions,
    projects: [],
    deviceProjectsMap: {},
    controlClient: null,
    tunnelManager: null,
    meshConnected: true,
    meshReconnecting: false,
    meshReconnectAttempt: 0,
    meshError: null,
    retryMesh: () => undefined,
    getFreshAccessToken: async () => "tok_test",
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
    ...overrides,
  }
}

beforeEach(() => {
  setLocale("zh-CN")
  routerPushMock.mockReset()
  routerReplaceMock.mockReset()
  mockedSearchParams = new URLSearchParams()
  // happy-dom stub for scrollIntoView
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  cleanup()
})

describe("Phase 2 IM Group Timeline, Collapsed Private Notice & Delivery Receipts", () => {
  it("groups consecutive sender bubbles, aligns self right, collapses private-chat notices with in-place expand, and expands delivery retry/cancel controls", async () => {
    const events: ChatEvent[] = [
      {
        id: "ev_n1",
        room_id: "rm_01",
        epoch: 1,
        seq: 1,
        kind: "notice",
        created_at: "2026-12-27T09:00:00Z",
        notice: {
          notice_type: "private_chat",
          actor_user_id: "u_alice",
          actor_display_name: "Alice",
          actor_participant_id: "pt_alice",
          target_participant_id: "pt_fullstack",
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
        created_at: "2026-12-27T12:30:00Z",
        notice: {
          notice_type: "private_chat",
          actor_user_id: "u_alice",
          actor_display_name: "Alice",
          actor_participant_id: "pt_alice",
          target_participant_id: "pt_review",
          target_handle: "aa-review",
          target_display_name: "aa 交叉评审",
        },
      },
      {
        id: "ev_m1",
        room_id: "rm_01",
        epoch: 1,
        seq: 3,
        kind: "message",
        created_at: "2026-12-27T12:31:00Z",
        message: {
          sender_participant_id: "pt_fullstack",
          sender_kind: "agent",
          parts: [{ type: "text", text: { text: "PR 修复已完成" } }],
          preview_text: "PR 修复已完成",
        },
      },
      {
        id: "ev_m2",
        room_id: "rm_01",
        epoch: 1,
        seq: 4,
        kind: "message",
        created_at: "2026-12-27T12:31:10Z",
        message: {
          sender_participant_id: "pt_fullstack",
          sender_kind: "agent",
          parts: [
            { type: "mention", mention: { participant_id: "pt_review", handle: "aa-review", display_name: "aa 交叉评审", kind: "agent" } },
            { type: "text", text: { text: " 请复核" } },
          ],
          preview_text: "@aa-review 请复核",
        },
      },
      {
        id: "ev_m3",
        room_id: "rm_01",
        epoch: 1,
        seq: 5,
        kind: "message",
        created_at: "2026-12-27T12:32:00Z",
        message: {
          sender_participant_id: "pt_alice",
          sender_kind: "human",
          parts: [{ type: "text", text: { text: "收到，辛苦！" } }],
          preview_text: "收到，辛苦！",
        },
      },
      {
        id: "ev_sys",
        room_id: "rm_01",
        epoch: 1,
        seq: 6,
        kind: "system",
        created_at: "2026-12-27T12:33:00Z",
        system: {
          system_type: "auto_hop_limit_reached",
          text: "AI 已连续协作 20 轮",
        },
      },
    ]

    const deliveries: Delivery[] = [
      {
        id: "dlv_1",
        room_id: "rm_01",
        event_id: "ev_m3",
        event_seq: 5,
        target_participant_id: "pt_fullstack",
        role: "primary",
        requested_policy: "queue",
        status: "deferred",
        updated_at: "2026-12-27T12:32:01Z",
      },
    ]

    const onRetryDelivery = vi.fn(async () => undefined)
    const onCancelDelivery = vi.fn(async () => undefined)
    const onContinueAutoHops = vi.fn(async () => undefined)
    const onOpenAgentSession = vi.fn()
    const onMarkRead = vi.fn()

    const state = makeRoomState({
      room: makeRoom({
        orchestration: {
          leader_participant_id: "pt_fullstack",
          busy_delivery_policy: "queue",
          paused: true,
          pause_reason: "auto_hop_limit",
          max_auto_hops: 20,
          current_auto_hops: 20,
        },
      }),
      events,
      deliveries,
    })

    const { container } = render(
      <GroupMessageList
        roomState={state}
        viewerUserId="u_alice"
        loadingOlder={false}
        busyUpdating={false}
        onLoadOlder={async () => undefined}
        onOpenAgentSession={onOpenAgentSession}
        onRetryDelivery={onRetryDelivery}
        onCancelDelivery={onCancelDelivery}
        onAnswerInteraction={async () => undefined}
        onContinueAutoHops={onContinueAutoHops}
        onMarkRead={onMarkRead}
      />
    )

    // 1. Collapsed private-chat notice combines both targets across 3.5 hours into 1 strip & expands in-place (no extra CJK space after 你)
    const noticeBtn = screen.getByText(/你向 aa 全站、aa 交叉评审发送了若干消息/)
    fireEvent.click(noticeBtn)
    expect(screen.getByText(/你在私聊中向 aa 全站发送了消息/)).toBeTruthy()

    // 2. Message grouping & alignment: first/last for consecutive Agent messages, end-aligned for self
    const messageRows = container.querySelectorAll('[data-slot="group-message-row"]')
    expect(messageRows.length).toBe(3)
    expect(messageRows[0]?.getAttribute("data-group-position")).toBe("first")
    expect(messageRows[0]?.getAttribute("data-align")).toBe("start")
    expect(messageRows[1]?.getAttribute("data-group-position")).toBe("last")
    expect(messageRows[2]?.getAttribute("data-group-position")).toBe("single")
    expect(messageRows[2]?.getAttribute("data-align")).toBe("end")

    // 3. Expand delivery footer & invoke retry + cancel
    const summaryBtn = container.querySelector('[data-slot="group-delivery-summary"]')!
    fireEvent.click(summaryBtn)
    fireEvent.click(screen.getByRole("button", { name: "重试" }))
    await waitFor(() => expect(onRetryDelivery).toHaveBeenCalledWith("dlv_1", undefined))
    fireEvent.click(screen.getByRole("button", { name: "取消" }))
    await waitFor(() => expect(onCancelDelivery).toHaveBeenCalledWith("dlv_1"))

    // 4. Auto-hop limit CTA invokes continue
    fireEvent.click(screen.getByRole("button", { name: /继续协作（\+20 轮）/ }))
    await waitFor(() => expect(onContinueAutoHops).toHaveBeenCalledTimes(1))

    // 5. Live activity strip displays running & waiting agents
    expect(screen.getByText(/aa 全站 正在处理…/)).toBeTruthy()
    expect(screen.getByText(/aa 交叉评审 等待审批/)).toBeTruthy()

    // 6. Read cursor advanced to latest seq
    expect(onMarkRead).toHaveBeenCalledWith(6)
  })
})

describe("GroupApprovalCard viewer capability enforcement", () => {
  const makeApprovalEvent = (canInline: boolean): ChatEvent => ({
    id: "ev_ix_1",
    room_id: "rm_01",
    epoch: 1,
    seq: 8,
    kind: "interaction",
    created_at: "2026-12-27T12:40:00Z",
    interaction: {
      source_participant_id: "pt_fullstack",
      device_id: "dev_mac",
      session_id: "agy:s1",
      interaction_id: "int_42",
      role: "approval",
      blocking: true,
      title: "Run production deploy",
      summary: "yarn deploy --prod",
      can_answer_inline: canInline,
      options: [
        { id: "allow", label: "允许执行", style: "primary" },
        { id: "deny", label: "拒绝", style: "danger" },
      ],
      status: "pending",
    },
  })

  it("renders clickable buttons when authorized + can_answer_inline=true", async () => {
    const onAnswer = vi.fn(async () => undefined)
    const state = makeRoomState()
    const pMap = new Map(state.participants.map((p) => [p.id, p]))

    render(
      <GroupApprovalCard
        event={makeApprovalEvent(true)}
        roomState={state}
        participantById={pMap}
        onAnswer={onAnswer}
      />
    )

    fireEvent.click(screen.getByRole("button", { name: "允许执行" }))
    await waitFor(() => expect(onAnswer).toHaveBeenCalledWith("ev_ix_1", "allow"))
  })

  it("renders read-only waiting text without buttons when viewer lacks device access", () => {
    const state = makeRoomState({
      viewer_capabilities: {
        room_id: "rm_01",
        user_id: "u_bob",
        can_manage_room: false,
        can_toggle_pause: true,
        accessible_device_ids: [],
        removable_participant_ids: [],
      },
    })
    const pMap = new Map(state.participants.map((p) => [p.id, p]))

    render(
      <GroupApprovalCard
        event={makeApprovalEvent(true)}
        roomState={state}
        participantById={pMap}
        onAnswer={async () => undefined}
      />
    )

    expect(screen.queryByRole("button", { name: "允许执行" })).toBeNull()
    expect(screen.getByText("等待设备持有者审批…")).toBeTruthy()
  })

  it("renders 1-click native session link when authorized + can_answer_inline=false", () => {
    const state = makeRoomState()
    const pMap = new Map(state.participants.map((p) => [p.id, p]))

    render(
      <GroupApprovalCard
        event={makeApprovalEvent(false)}
        roomState={state}
        participantById={pMap}
        onAnswer={async () => undefined}
      />
    )

    const link = screen.getByRole("link", { name: /前往原生对话处理/ })
    expect(link.getAttribute("href")).toBe("/sessions/dev_mac/agy%3As1")
  })
})

describe("GroupMemberPanel, CreateGroupDialog & AddGroupAgentDialog guards", () => {
  it("renders People and Agent Conversations with live statuses and triggers 1v1 jump handler", () => {
    const state = makeRoomState()
    const onOpenAgentSession = vi.fn()
    const onToggleLeader = vi.fn()

    render(
      <GroupMemberPanel
        roomState={state}
        viewerUserId="u_alice"
        busyUpdating={false}
        onOpenInvite={vi.fn()}
        onOpenAddAgent={vi.fn()}
        onOpenAgentSession={onOpenAgentSession}
        onToggleLeader={onToggleLeader}
        onRequestRemoveParticipant={vi.fn()}
      />
    )

    expect(screen.getByText("人类成员（1）")).toBeTruthy()
    expect(screen.getByText("Agent 对话（2）")).toBeTruthy()
    expect(screen.getByText(/运行中 · MacBook/)).toBeTruthy()
    expect(screen.getByText(/等待审批 · Colleague Linux/)).toBeTruthy()

    const jumpBtn = document.querySelector('[data-open-native-session="pt_review"]')!
    fireEvent.click(jumpBtn)
    expect(onOpenAgentSession).toHaveBeenCalledWith(state.participants[2])
  })

  it("grays out E2EE and already-bound sessions in CreateGroupDialog and AddGroupAgentDialog, and displays Sync PIN notice", async () => {
    const wb = makeWorkbenchValue()
    const fakeTransport: ChatRpcTransport = {
      callServiceUnary: (async (_s: string, method: string) => {
        if (method === "get_room") {
          return {
            room: makeRoom(),
            participants: [
              {
                ...makeParticipants()[1]!,
                subject: {
                  type: "aap_session",
                  user: null,
                  aap_session: {
                    ...makeParticipants()[1]!.subject.aap_session!,
                    device_id: "dev_mac",
                    session_id: "agy:bound",
                  },
                },
              },
            ],
            read_cursor: makeRoomState().read_cursor!,
            viewer_capabilities: makeRoomState().viewer_capabilities!,
          }
        }
        return { rooms: [] }
      }) as ChatRpcTransport["callServiceUnary"],
      streamService: (async function* () {
        yield {
          type: "snapshot",
          snapshot: {
            rooms: [
              {
                room: makeRoom(),
                unread_count: 0,
                last_event_seq: 1,
                participant_count: 2,
                active_agent_count: 0,
                pending_interaction_count: 0,
                read_cursor: makeRoomState().read_cursor!,
              },
            ],
          },
        }
      }) as ChatRpcTransport["streamService"],
    }

    const client = new ChatPlaneClient(fakeTransport)

    render(
      <WorkbenchContext.Provider value={wb}>
        <ChatProvider clientOverride={client} userId="u_alice" accountId="acc_alice">
          <CreateGroupDialog open={true} onOpenChange={vi.fn()} />
        </ChatProvider>
      </WorkbenchContext.Provider>
    )

    // Wait for background roster hydration so `agy:bound` is marked already-bound.
    await waitFor(() => {
      const boundBtn = document.querySelector<HTMLButtonElement>('[data-session-choice="dev_mac\0agy:bound"]')
      expect(boundBtn?.disabled).toBe(true)
    })

    const e2eeBtn = document.querySelector<HTMLButtonElement>('[data-session-choice="dev_e2ee\0claude:secret"]')
    const freeBtn = document.querySelector<HTMLButtonElement>('[data-session-choice="dev_mac\0agy:free"]')
    expect(e2eeBtn?.disabled).toBe(true)
    expect(freeBtn?.disabled).toBe(false)
    expect(screen.getByText(/同步加密（PIN）/)).toBeTruthy()

    cleanup()

    render(
      <WorkbenchContext.Provider value={wb}>
        <ChatProvider clientOverride={client} userId="u_alice" accountId="acc_alice">
          <AddGroupAgentDialog
            open={true}
            onOpenChange={vi.fn()}
            participants={makeParticipants()}
            onAdd={async () => undefined}
          />
        </ChatProvider>
      </WorkbenchContext.Provider>
    )

    await waitFor(() => {
      const boundBtn = document.querySelector<HTMLButtonElement>('[data-add-agent-choice="dev_mac\0agy:bound"]')
      expect(boundBtn?.disabled).toBe(true)
    })
    const e2eeAddBtn = document.querySelector<HTMLButtonElement>('[data-add-agent-choice="dev_e2ee\0claude:secret"]')
    expect(e2eeAddBtn?.disabled).toBe(true)
  })
})

describe("Same-group @mention Tab, Group Prompt Template & 1v1 Return Pill", () => {
  const groupContext: ComposerGroupContext = {
    roomId: "rm_arch_9",
    roomTitle: "AA 架构协同",
    selfParticipantId: "pt_fullstack",
    selfHandle: "aa-fullstack",
    members: [
      {
        participantId: "pt_review",
        handle: "aa-review",
        displayName: "aa 交叉评审",
        kind: "agent",
        isLeader: false,
        deviceId: "dev_mac",
        deviceName: "MacBook",
        sessionId: "codex:rev1",
        agent: "codex",
        agentName: "Codex",
      },
      {
        participantId: "pt_alice",
        handle: "alice",
        displayName: "Alice",
        kind: "human",
        deviceId: "group",
        deviceName: "AA 架构协同",
      },
    ],
  }

  it("compiles same-group @mentions to `orches group post` template and round-trips losslessly", () => {
    const peerMention: GroupMemberMention = {
      kind: "group_member",
      key: "group_member:rm_arch_9:pt_review",
      label: "aa 交叉评审",
      deviceId: "dev_mac",
      deviceName: "MacBook",
      roomId: "rm_arch_9",
      roomTitle: "AA 架构协同",
      participantId: "pt_review",
      handle: "aa-review",
      memberKind: "agent",
      sessionId: "codex:rev1",
      agent: "codex",
      agentName: "Codex",
    }

    const compiled = compileComposerPrompt(
      [
        { type: "text", text: "请 " },
        { type: "mention", mention: peerMention },
        { type: "text", text: " 帮我做二审" },
      ],
      { currentDeviceId: "dev_mac", groupContext, locale: "zh-CN" }
    )

    expect(compiled).toContain("orches group post rm_arch_9 --as aa-fullstack - &lt;&lt;'EOF' @aa-review ... EOF")
    expect(compiled).not.toContain("orches sessions send")
    expect(compiled).toContain('kind="group_member"')

    const parsed = parseCompiledComposerPrompt(compiled)
    expect(parsed).not.toBeNull()
    expect(parsed!.mentions[0]?.kind).toBe("group_member")
    expect(parsed!.displayText).toBe("请 @aa 交叉评审 帮我做二审")

    // Even picking the same teammate via normal `session` mention upgrades automatically to group template!
    const sessionMention: SessionMention = {
      kind: "session",
      key: "session:dev_mac:codex:rev1",
      label: "aa 交叉评审",
      deviceId: "dev_mac",
      deviceName: "MacBook",
      sessionId: "codex:rev1",
      agent: "codex",
      agentName: "Codex",
    }
    const compiledFromSession = compileComposerPrompt(
      [
        { type: "mention", mention: sessionMention },
        { type: "text", text: " 看下 PR" },
      ],
      { currentDeviceId: "dev_mac", groupContext, locale: "zh-CN" }
    )
    expect(compiledFromSession).toContain("orches group post rm_arch_9 --as aa-fullstack")
    expect(compiledFromSession).not.toContain("orches sessions send")
  })

  it("shows leftmost '本群成员' tab in MentionPicker when session is in a group, and renders 1v1 return pill", async () => {
    const wb = makeWorkbenchValue()

    function PickerHarness() {
      const candidates = useMentionCandidates({
        open: true,
        query: "",
        category: "group_member",
        fileDeviceId: null,
        context: { deviceId: "dev_mac", sessionId: "agy:s1", groupContext },
      })
      return (
        <MentionPicker
          open={true}
          query=""
          category="group_member"
          onCategoryChange={vi.fn()}
          candidates={candidates}
          activeIndex={0}
          onActiveIndexChange={vi.fn()}
          onPick={vi.fn()}
          onSelectFileDevice={vi.fn()}
        />
      )
    }

    const { container } = render(
      <WorkbenchContext.Provider value={wb}>
        <PickerHarness />
      </WorkbenchContext.Provider>
    )

    const tabs = container.querySelectorAll('[role="tab"]')
    expect(tabs[0]?.getAttribute("data-mention-tab")).toBe("group_member")
    expect(tabs[0]?.textContent).toBe("本群成员")
    expect(screen.getByText("aa 交叉评审")).toBeTruthy()
    expect(screen.getByText("Alice")).toBeTruthy()

    cleanup()

    // 1v1 Return Pill via live ChatProvider
    const fakeTransport: ChatRpcTransport = {
      callServiceUnary: (async () => ({
        room: makeRoom(),
        participants: makeParticipants(),
        read_cursor: makeRoomState().read_cursor!,
        viewer_capabilities: makeRoomState().viewer_capabilities!,
      })) as ChatRpcTransport["callServiceUnary"],
      streamService: (async function* () {
        yield {
          type: "snapshot",
          snapshot: {
            rooms: [
              {
                room: makeRoom(),
                unread_count: 0,
                last_event_seq: 1,
                participant_count: 3,
                active_agent_count: 1,
                pending_interaction_count: 0,
                read_cursor: makeRoomState().read_cursor!,
              },
            ],
          },
        }
      }) as ChatRpcTransport["streamService"],
    }

    render(
      <ChatProvider clientOverride={new ChatPlaneClient(fakeTransport)} userId="u_alice" accountId="acc_alice">
        <SessionGroupReturnPill deviceId="dev_mac" sessionId="agy:s1" />
      </ChatProvider>
    )

    const link = await screen.findByRole("link", { name: /返回群组「AA 架构协同」/ })
    expect(link.getAttribute("href")).toBe("/groups/rm_01")
  })

  it("tokenizes inline @handle mentions in GroupComposer without duplicating raw @handle text", () => {
    const parts = tokenizeGroupComposerParts(
      "@aa-fullstack 收到，请交给 @aa-review 复审。",
      makeParticipants(),
      []
    )
    expect(parts).toEqual([
      {
        type: "mention",
        mention: {
          participant_id: "pt_fullstack",
          handle: "aa-fullstack",
          display_name: "aa 全站",
          kind: "agent",
        },
      },
      { type: "text", text: { text: " 收到，请交给 " } },
      {
        type: "mention",
        mention: {
          participant_id: "pt_review",
          handle: "aa-review",
          display_name: "aa 交叉评审",
          kind: "agent",
        },
      },
      { type: "text", text: { text: " 复审。" } },
    ])
  })
})

describe("/groups/accept multi-human invite acceptance flow", () => {
  it("previews group invite with cloud encryption notice, accepts via RPC, and navigates to /groups/<roomId>", async () => {
    mockedSearchParams = new URLSearchParams("token=inv_tok_1")
    const wb = makeWorkbenchValue()
    const acceptedTokens: string[] = []

    const fakeTransport: ChatRpcTransport = {
      callServiceUnary: async <Req, Res>(_s: string, method: string, req: Req): Promise<Res> => {
        if (method === "preview_invite") {
          return {
            invite_id: "inv_1",
            room_id: "rm_shared_99",
            room_title: "发布冲刺群",
            owner_display_name: "Alice",
            participant_count: 4,
            encryption: "none",
            invitee_email: null,
            expires_at: "2026-12-30T00:00:00Z",
            already_member: false,
          } as Res
        }
        if (method === "accept_invite") {
          acceptedTokens.push((req as { token: string }).token)
          return {
            room: makeRoom({ id: "rm_shared_99", title: "发布冲刺群" }),
            participants: makeParticipants(),
            read_cursor: makeRoomState().read_cursor!,
            viewer_capabilities: makeRoomState().viewer_capabilities!,
          } as Res
        }
        return { rooms: [] } as Res
      },
      streamService: (async function* () {
        yield { type: "snapshot", snapshot: { rooms: [] } }
      }) as ChatRpcTransport["streamService"],
    }

    render(
      <WorkbenchContext.Provider value={wb}>
        <ChatProvider clientOverride={new ChatPlaneClient(fakeTransport)} userId="u_alice" accountId="acc_alice">
          <GroupAcceptPage />
        </ChatProvider>
      </WorkbenchContext.Provider>
    )

    expect(await screen.findByText("加入「发布冲刺群」")).toBeTruthy()
    expect(screen.getByText(/群主：Alice · 4 位成员/)).toBeTruthy()
    expect(screen.getByText(/群组消息与协作记录保存在云端，不支持设备端到端加密与同步加密（PIN）/)).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "加入群组" }))
    })

    await waitFor(() => {
      expect(acceptedTokens).toEqual(["inv_tok_1"])
      expect(routerReplaceMock).toHaveBeenCalledWith("/groups/rm_shared_99")
    })
  })
})
