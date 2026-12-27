"use client"

/**
 * Lightweight React Context & hooks for `aa.chat.v1.Chat`.
 *
 * Architectural boundary:
 * - Zero direct imports of `WorkbenchContext` or `useWorkbench()` so shared conversation components
 *   (e.g. `Composer`, `ConversationHeader`) can safely read `useSessionGroupMembership` inside both
 *   Web/Desktop and `AA_MOBILE_EMBED=1` bundles without pulling in Workbench state.
 * - Gracefully degrades (`available: false`) when offline, signed out, or talking to an older
 *   control server that has not deployed `aa.chat.v1.Chat`.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect

import { jitteredBackoffMs, sleepAbortableWithWake } from "@/lib/platform/network-wake"
import {
  ChatPlaneClient,
  extractChatErrorCode,
  isChatServiceUnavailableError,
  type ChatRpcTransport,
} from "./chat-client"
import {
  createEmptyRoomsListState,
  createEmptyRoomState,
  prependOlderEvents,
  reduceRoomsList,
  reduceRoomState,
  type RoomsListState,
  type RoomState,
} from "./chat-reducer"
import {
  ERR_ROOM_NOT_FOUND,
  type BusyDeliveryPolicy,
  type MessagePart,
  type Participant,
  type RoomSummary,
} from "./chat-types"

export interface SessionGroupMembership {
  roomId: string
  roomTitle: string
  selfParticipantId: string
  selfHandle: string
  leaderParticipantId: string | null
  participants: Participant[]
}

export interface RoomRosterCacheEntry {
  roomId: string
  roomTitle: string
  rosterVersion: number
  leaderParticipantId: string | null
  participants: Participant[]
}

export interface ChatContextValue {
  client: ChatPlaneClient | null
  userId: string | null
  accountId: string | null
  rooms: RoomSummary[]
  loading: boolean
  available: boolean
  error: string | null
  boundSessionKeys: ReadonlySet<string>
  refreshRooms: () => Promise<void>
  refreshRoomRoster: (roomId: string) => Promise<void>
  recordRoomRoster: (entry: RoomRosterCacheEntry) => void
  getSessionMembership: (deviceId: string | null | undefined, sessionId: string | null | undefined) => SessionGroupMembership | null
}

export function sessionBindingKey(deviceId: string, sessionId: string): string {
  return `${deviceId}\0${sessionId}`
}

const ChatContext = createContext<ChatContextValue | null>(null)

export interface ChatProviderProps {
  /** Shared `ControlPlaneClient` (or custom `ChatRpcTransport` in tests). */
  transport?: ChatRpcTransport | null
  /** Optional pre-built `ChatPlaneClient` (primarily for tests). */
  clientOverride?: ChatPlaneClient | null
  userId?: string | null
  accountId?: string | null
  children: ReactNode
}

const EMPTY_ROOMS_LIST: RoomsListState = createEmptyRoomsListState()
const EMPTY_ROSTERS: Record<string, RoomRosterCacheEntry> = {}
const EMPTY_ROOM_STATE: RoomState = createEmptyRoomState()

interface RoomsProviderSession {
  client: ChatPlaneClient | null
  accountId: string | null
  listState: RoomsListState
  loading: boolean
  available: boolean
  error: string | null
  rostersByRoomId: Record<string, RoomRosterCacheEntry>
}

interface RoomHookSession {
  client: ChatPlaneClient | null
  roomId: string
  retryNonce: number
  state: RoomState
  loading: boolean
  reconnecting: boolean
  notFound: boolean
  unavailable: boolean
  error: string | null
}

function pruneRosters(
  rosters: Record<string, RoomRosterCacheEntry>,
  rooms: readonly RoomSummary[]
): Record<string, RoomRosterCacheEntry> {
  const activeIds = new Set<string>()
  for (const summary of rooms) {
    if (!summary.room.archived_at) activeIds.add(summary.room.id)
  }
  let changed = false
  const next: Record<string, RoomRosterCacheEntry> = {}
  for (const [rid, entry] of Object.entries(rosters)) {
    if (activeIds.has(rid)) next[rid] = entry
    else changed = true
  }
  return changed ? next : rosters
}

export function ChatProvider({
  transport,
  clientOverride,
  userId = null,
  accountId = null,
  children,
}: ChatProviderProps) {
  const client = useMemo(() => {
    if (clientOverride) return clientOverride
    return transport ? new ChatPlaneClient(transport) : null
  }, [clientOverride, transport])

  const [session, setSession] = useState<RoomsProviderSession>(() => ({
    client,
    accountId,
    listState: EMPTY_ROOMS_LIST,
    loading: Boolean(client && accountId),
    available: true,
    error: null,
    rostersByRoomId: EMPTY_ROSTERS,
  }))
  const activeScopeRef = useRef<{ client: ChatPlaneClient | null; accountId: string | null }>({
    client,
    accountId,
  })
  const rosterFetchInFlightRef = useRef<Set<string>>(new Set())

  useIsomorphicLayoutEffect(() => {
    activeScopeRef.current = { client, accountId }
    rosterFetchInFlightRef.current = new Set()
  }, [accountId, client])

  const sessionMatches = session.client === client && session.accountId === accountId
  const listState = sessionMatches ? session.listState : EMPTY_ROOMS_LIST
  const loading = !client || !accountId ? false : sessionMatches ? session.loading : true
  const available = sessionMatches ? session.available : true
  const error = sessionMatches ? session.error : null
  const rostersByRoomId = sessionMatches ? session.rostersByRoomId : EMPTY_ROSTERS

  const updateSession = useCallback(
    (updater: (prev: RoomsProviderSession) => RoomsProviderSession) => {
      if (
        activeScopeRef.current.client !== client ||
        activeScopeRef.current.accountId !== accountId
      ) {
        return
      }
      setSession((prev) => {
        if (
          activeScopeRef.current.client !== client ||
          activeScopeRef.current.accountId !== accountId
        ) {
          return prev
        }
        const base: RoomsProviderSession =
          prev.client === client && prev.accountId === accountId
            ? prev
            : {
                client,
                accountId,
                listState: EMPTY_ROOMS_LIST,
                loading: Boolean(client && accountId),
                available: true,
                error: null,
                rostersByRoomId: EMPTY_ROSTERS,
              }
        return updater(base)
      })
    },
    [accountId, client]
  )

  const recordRoomRoster = useCallback(
    (entry: RoomRosterCacheEntry) => {
      updateSession((prev) => {
        const cur = prev.rostersByRoomId[entry.roomId]
        if (
          cur &&
          cur.rosterVersion === entry.rosterVersion &&
          cur.roomTitle === entry.roomTitle &&
          cur.leaderParticipantId === entry.leaderParticipantId &&
          cur.participants.length === entry.participants.length
        ) {
          return prev
        }
        return {
          ...prev,
          rostersByRoomId: { ...prev.rostersByRoomId, [entry.roomId]: entry },
        }
      })
    },
    [updateSession]
  )

  const refreshRoomRoster = useCallback(
    async (roomId: string) => {
      if (!client || !roomId) return
      const capturedClient = client
      const capturedAccountId = accountId
      const inFlight = rosterFetchInFlightRef.current
      if (inFlight.has(roomId)) return
      inFlight.add(roomId)
      try {
        const detail = await capturedClient.getRoom(roomId)
        if (
          activeScopeRef.current.client !== capturedClient ||
          activeScopeRef.current.accountId !== capturedAccountId
        ) {
          return
        }
        recordRoomRoster({
          roomId: detail.room.id,
          roomTitle: detail.room.title,
          rosterVersion: detail.room.roster_version,
          leaderParticipantId: detail.room.orchestration?.leader_participant_id ?? null,
          participants: detail.participants.filter((p) => p.removed_at == null),
        })
      } catch {
        // Ignore transient or deleted-room roster fetch failures.
      } finally {
        inFlight.delete(roomId)
      }
    },
    [accountId, client, recordRoomRoster]
  )

  const refreshRooms = useCallback(async () => {
    if (!client) return
    const capturedClient = client
    const capturedAccountId = accountId
    try {
      const res = await capturedClient.listRooms({ includeArchived: false })
      if (
        activeScopeRef.current.client !== capturedClient ||
        activeScopeRef.current.accountId !== capturedAccountId
      ) {
        return
      }
      updateSession((prev) => {
        const nextList = reduceRoomsList(prev.listState, {
          type: "snapshot",
          snapshot: { rooms: res.rooms ?? [] },
        })
        return {
          ...prev,
          available: true,
          error: null,
          loading: false,
          listState: nextList,
          rostersByRoomId: pruneRosters(prev.rostersByRoomId, nextList.rooms),
        }
      })
    } catch (err) {
      if (
        activeScopeRef.current.client !== capturedClient ||
        activeScopeRef.current.accountId !== capturedAccountId
      ) {
        return
      }
      if (isChatServiceUnavailableError(err)) {
        updateSession((prev) => ({ ...prev, available: false, error: null, loading: false }))
        return
      }
      updateSession((prev) => ({
        ...prev,
        error: err instanceof Error ? err.message : String(err),
        loading: false,
      }))
    }
  }, [accountId, client, updateSession])

  // Global `watchRooms` stream lifecycle keyed on `(client, accountId)`.
  useEffect(() => {
    if (!client || !accountId) return

    const ac = new AbortController()
    let alive = true

    const run = async () => {
      let attempt = 0
      while (alive && !ac.signal.aborted) {
        try {
          for await (const frame of client.watchRooms({ includeArchived: false }, ac.signal)) {
            if (!alive || ac.signal.aborted) return
            attempt = 0
            updateSession((prev) => {
              const nextList = reduceRoomsList(prev.listState, frame)
              let nextRosters = prev.rostersByRoomId
              if (frame.type === "snapshot") {
                nextRosters = pruneRosters(nextRosters, nextList.rooms)
              } else if (frame.type === "room_removed" && frame.room_id) {
                if (frame.room_id in nextRosters) {
                  nextRosters = { ...nextRosters }
                  delete nextRosters[frame.room_id]
                }
              }
              return {
                ...prev,
                available: true,
                error: null,
                loading: false,
                listState: nextList,
                rostersByRoomId: nextRosters,
              }
            })
          }
        } catch (err) {
          if (!alive || ac.signal.aborted) return
          if (isChatServiceUnavailableError(err)) {
            updateSession((prev) => ({ ...prev, available: false, loading: false, error: null }))
            return
          }
          updateSession((prev) => ({
            ...prev,
            loading: false,
            error: err instanceof Error ? err.message : String(err),
          }))
        }

        if (!alive || ac.signal.aborted) return
        attempt += 1
        const delay = jitteredBackoffMs(attempt, 1_000, 20_000)
        await sleepAbortableWithWake(delay, ac.signal)
      }
    }

    void run()
    return () => {
      alive = false
      ac.abort()
    }
  }, [accountId, client, updateSession])

  // Keep lightweight roster cache synchronized for active rooms (drives bound-session graying & 1v1 return pill / @this-group tab).
  const activeRoomsSignature = useMemo(
    () =>
      listState.rooms
        .filter((r) => !r.room.archived_at)
        .map((r) => `${r.room.id}:${r.room.roster_version}:${r.room.title}:${r.room.orchestration?.leader_participant_id ?? ""}`)
        .join("|"),
    [listState.rooms]
  )

  useEffect(() => {
    if (!client || !available || !listState.hydrated) return
    for (const summary of listState.rooms) {
      if (summary.room.archived_at) continue
      const cached = rostersByRoomId[summary.room.id]
      if (!cached || cached.rosterVersion !== summary.room.roster_version) {
        void refreshRoomRoster(summary.room.id)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeRoomsSignature, available, client, listState.hydrated, refreshRoomRoster])

  const { membershipMap, boundSessionKeys } = useMemo(() => {
    const map = new Map<string, SessionGroupMembership>()
    const bound = new Set<string>()
    const summaryById = new Map<string, RoomSummary>()
    for (const s of listState.rooms) summaryById.set(s.room.id, s)

    for (const entry of Object.values(rostersByRoomId)) {
      const summary = summaryById.get(entry.roomId)
      const roomTitle = summary?.room.title ?? entry.roomTitle
      const leaderParticipantId =
        summary?.room.orchestration?.leader_participant_id ?? entry.leaderParticipantId
      for (const p of entry.participants) {
        if (p.removed_at != null) continue
        if (p.kind !== "agent" || p.subject.type !== "aap_session" || !p.subject.aap_session) continue
        const key = sessionBindingKey(p.subject.aap_session.device_id, p.subject.aap_session.session_id)
        bound.add(key)
        map.set(key, {
          roomId: entry.roomId,
          roomTitle,
          selfParticipantId: p.id,
          selfHandle: p.handle,
          leaderParticipantId,
          participants: entry.participants,
        })
      }
    }
    return { membershipMap: map, boundSessionKeys: bound }
  }, [listState.rooms, rostersByRoomId])

  const getSessionMembership = useCallback(
    (deviceId: string | null | undefined, sessionId: string | null | undefined) => {
      if (!deviceId || !sessionId) return null
      return membershipMap.get(sessionBindingKey(deviceId, sessionId)) ?? null
    },
    [membershipMap]
  )

  const value = useMemo<ChatContextValue>(
    () => ({
      client,
      userId,
      accountId,
      rooms: listState.rooms,
      loading,
      available,
      error,
      boundSessionKeys,
      refreshRooms,
      refreshRoomRoster,
      recordRoomRoster,
      getSessionMembership,
    }),
    [
      accountId,
      available,
      boundSessionKeys,
      client,
      error,
      getSessionMembership,
      listState.rooms,
      loading,
      recordRoomRoster,
      refreshRoomRoster,
      refreshRooms,
      userId,
    ]
  )

  return <ChatContext.Provider value={value}>{children}</ChatContext.Provider>
}

export function useOptionalChatContext(): ChatContextValue | null {
  return useContext(ChatContext)
}

export function useChatRooms(): ChatContextValue {
  const ctx = useContext(ChatContext)
  if (!ctx) {
    return {
      client: null,
      userId: null,
      accountId: null,
      rooms: [],
      loading: false,
      available: false,
      error: null,
      boundSessionKeys: new Set<string>(),
      refreshRooms: async () => undefined,
      refreshRoomRoster: async () => undefined,
      recordRoomRoster: () => undefined,
      getSessionMembership: () => null,
    }
  }
  return ctx
}

export function useSessionGroupMembership(
  deviceId: string | null | undefined,
  sessionId: string | null | undefined
): SessionGroupMembership | null {
  const ctx = useContext(ChatContext)
  return useMemo(() => {
    if (!ctx) return null
    return ctx.getSessionMembership(deviceId, sessionId)
  }, [ctx, deviceId, sessionId])
}

export interface UseChatRoomResult {
  state: RoomState
  loading: boolean
  reconnecting: boolean
  loadingOlder: boolean
  notFound: boolean
  unavailable: boolean
  error: string | null
  retry: () => void
  loadOlderEvents: () => Promise<void>
  sendMessage: (params: {
    parts: MessagePart[]
    clientMsgId: string
    busyPolicyOverride?: BusyDeliveryPolicy | null
    replyToSeq?: number | null
  }) => Promise<void>
  updateRoom: (patch: { title?: string | null; archived?: boolean | null }) => Promise<void>
  updateOrchestration: (patch: {
    leaderParticipantId?: string | null
    clearLeader?: boolean
    busyDeliveryPolicy?: BusyDeliveryPolicy | null
    paused?: boolean | null
    maxAutoHops?: number | null
    resetAutoHops?: boolean
  }) => Promise<void>
  addAgentParticipant: (params: {
    deviceId: string
    sessionId: string
    handle?: string | null
    displayName?: string | null
  }) => Promise<void>
  removeParticipant: (participantId: string) => Promise<void>
  leaveRoom: () => Promise<void>
  deleteRoom: () => Promise<void>
  retryDelivery: (deliveryId: string, busyPolicyOverride?: BusyDeliveryPolicy | null) => Promise<void>
  cancelDelivery: (deliveryId: string) => Promise<void>
  answerInteraction: (eventId: string, optionId: string, reason?: string | null) => Promise<void>
  setReadCursor: (lastReadSeq: number) => Promise<void>
}

export function useChatRoom(roomId: string): UseChatRoomResult {
  const ctx = useOptionalChatContext()
  const client = ctx?.client ?? null
  const recordRoomRoster = ctx?.recordRoomRoster

  const [retryNonce, setRetryNonce] = useState(0)
  const [loadingOlderKey, setLoadingOlderKey] = useState<{
    client: ChatPlaneClient | null
    roomId: string
    retryNonce: number
  } | null>(null)
  const [roomSession, setRoomSession] = useState<RoomHookSession>(() => ({
    client,
    roomId,
    retryNonce: 0,
    state: EMPTY_ROOM_STATE,
    loading: Boolean(client && roomId),
    reconnecting: false,
    notFound: false,
    unavailable: false,
    error: null,
  }))

  const activeRoomKeyRef = useRef<{
    client: ChatPlaneClient | null
    roomId: string
    retryNonce: number
  }>({ client, roomId, retryNonce })

  useIsomorphicLayoutEffect(() => {
    activeRoomKeyRef.current = { client, roomId, retryNonce }
  }, [client, retryNonce, roomId])

  const matches =
    roomSession.client === client &&
    roomSession.roomId === roomId &&
    roomSession.retryNonce === retryNonce
  const state = matches ? roomSession.state : EMPTY_ROOM_STATE
  const loading = !client || !roomId ? false : matches ? roomSession.loading : true
  const reconnecting = matches ? roomSession.reconnecting : false
  const notFound = matches ? roomSession.notFound : false
  const unavailable = matches ? roomSession.unavailable : false
  const error = matches ? roomSession.error : null
  const loadingOlder =
    loadingOlderKey !== null &&
    loadingOlderKey.client === client &&
    loadingOlderKey.roomId === roomId &&
    loadingOlderKey.retryNonce === retryNonce

  const stateRef = useRef(state)
  useEffect(() => {
    stateRef.current = state
  }, [state])

  useEffect(() => {
    if (!recordRoomRoster || !state.room || state.room.id !== roomId) return
    const snapshot: RoomRosterCacheEntry = {
      roomId: state.room.id,
      roomTitle: state.room.title,
      rosterVersion: state.room.roster_version,
      leaderParticipantId: state.room.orchestration?.leader_participant_id ?? null,
      participants: state.participants,
    }
    let alive = true
    queueMicrotask(() => {
      if (alive) recordRoomRoster(snapshot)
    })
    return () => {
      alive = false
    }
  }, [recordRoomRoster, roomId, state.participants, state.room])

  const updateRoomSession = useCallback(
    (updater: (prev: RoomHookSession) => RoomHookSession) => {
      const active = activeRoomKeyRef.current
      if (
        active.client !== client ||
        active.roomId !== roomId ||
        active.retryNonce !== retryNonce
      ) {
        return
      }
      setRoomSession((prev) => {
        const cur = activeRoomKeyRef.current
        if (cur.client !== client || cur.roomId !== roomId || cur.retryNonce !== retryNonce) {
          return prev
        }
        const base: RoomHookSession =
          prev.client === client && prev.roomId === roomId && prev.retryNonce === retryNonce
            ? prev
            : {
                client,
                roomId,
                retryNonce,
                state: EMPTY_ROOM_STATE,
                loading: Boolean(client && roomId),
                reconnecting: false,
                notFound: false,
                unavailable: false,
                error: null,
              }
        return updater(base)
      })
    },
    [client, retryNonce, roomId]
  )

  const setState = useCallback(
    (updater: (prev: RoomState) => RoomState) => {
      updateRoomSession((prev) => ({ ...prev, state: updater(prev.state) }))
    },
    [updateRoomSession]
  )

  const retry = useCallback(() => setRetryNonce((n) => n + 1), [])

  const isCapturedRoomActive = useCallback(
    (
      capturedClient: ChatPlaneClient | null,
      capturedRoomId: string,
      capturedNonce: number
    ): boolean => {
      const cur = activeRoomKeyRef.current
      return (
        cur.client === capturedClient &&
        cur.roomId === capturedRoomId &&
        cur.retryNonce === capturedNonce
      )
    },
    []
  )

  useEffect(() => {
    if (!client || !roomId) return

    const ac = new AbortController()
    let alive = true
    let hasReceivedSnapshot = false

    const run = async () => {
      let attempt = 0
      while (alive && !ac.signal.aborted) {
        try {
          for await (const frame of client.watchRoom({ roomId, maxEvents: 50 }, ac.signal)) {
            if (!alive || ac.signal.aborted) return
            attempt = 0
            if (frame.type === "snapshot") {
              hasReceivedSnapshot = true
            }
            updateRoomSession((prev) => ({
              ...prev,
              state: reduceRoomState(prev.state, frame),
              loading: false,
              reconnecting: false,
              error: null,
              notFound: false,
            }))
          }
        } catch (err) {
          if (!alive || ac.signal.aborted) return
          if (isChatServiceUnavailableError(err)) {
            updateRoomSession((prev) => ({
              ...prev,
              unavailable: true,
              loading: false,
              reconnecting: false,
            }))
            return
          }
          const code = extractChatErrorCode(err)
          if (code === ERR_ROOM_NOT_FOUND) {
            updateRoomSession((prev) => ({
              ...prev,
              notFound: true,
              loading: false,
              reconnecting: false,
              error: err instanceof Error ? err.message : String(err),
            }))
            return
          }
          updateRoomSession((prev) => ({
            ...prev,
            loading: false,
            reconnecting: true,
            error: err instanceof Error ? err.message : String(err),
          }))
        }

        if (!alive || ac.signal.aborted) return
        if (hasReceivedSnapshot) {
          updateRoomSession((prev) => ({ ...prev, reconnecting: true }))
        }
        attempt += 1
        const delay = jitteredBackoffMs(attempt, 1_000, 15_000)
        await sleepAbortableWithWake(delay, ac.signal)
      }
    }

    void run()
    return () => {
      alive = false
      ac.abort()
    }
  }, [client, retryNonce, roomId, updateRoomSession])

  const loadOlderEvents = useCallback(async () => {
    if (!client || !roomId || loadingOlder) return
    const current = stateRef.current
    if (!current.has_more_before || current.events.length === 0) return
    const firstSeq = current.events[0]?.seq
    if (firstSeq === undefined || firstSeq <= 1) return
    const key = { client, roomId, retryNonce }
    setLoadingOlderKey(key)
    try {
      const page = await client.listEvents({ roomId, beforeSeq: firstSeq, limit: 50 })
      if (!isCapturedRoomActive(key.client, key.roomId, key.retryNonce)) return
      setState((prev) => prependOlderEvents(prev, page))
    } finally {
      setLoadingOlderKey((cur) => (cur === key ? null : cur))
    }
  }, [client, isCapturedRoomActive, loadingOlder, retryNonce, roomId, setState])

  const sendMessage = useCallback(
    async (params: {
      parts: MessagePart[]
      clientMsgId: string
      busyPolicyOverride?: BusyDeliveryPolicy | null
      replyToSeq?: number | null
    }) => {
      if (!client) throw new Error("Chat client is not connected")
      const capturedClient = client
      const capturedRoomId = roomId
      const capturedNonce = retryNonce
      const res = await capturedClient.sendMessage({ roomId: capturedRoomId, ...params })
      if (!isCapturedRoomActive(capturedClient, capturedRoomId, capturedNonce)) return
      setState((prev) => {
        let next = reduceRoomState(prev, { type: "event_upsert", event: res.event })
        for (const dlv of res.deliveries ?? []) {
          next = reduceRoomState(next, { type: "delivery_upsert", delivery: dlv })
        }
        return next
      })
    },
    [client, isCapturedRoomActive, retryNonce, roomId, setState]
  )

  const updateRoom = useCallback(
    async (patch: { title?: string | null; archived?: boolean | null }) => {
      if (!client) throw new Error("Chat client is not connected")
      const capturedClient = client
      const capturedRoomId = roomId
      const capturedNonce = retryNonce
      const res = await capturedClient.updateRoom({ roomId: capturedRoomId, ...patch })
      if (!isCapturedRoomActive(capturedClient, capturedRoomId, capturedNonce)) return
      setState((prev) => reduceRoomState(prev, { type: "room_upsert", room: res.room }))
    },
    [client, isCapturedRoomActive, retryNonce, roomId, setState]
  )

  const updateOrchestration = useCallback(
    async (patch: {
      leaderParticipantId?: string | null
      clearLeader?: boolean
      busyDeliveryPolicy?: BusyDeliveryPolicy | null
      paused?: boolean | null
      maxAutoHops?: number | null
      resetAutoHops?: boolean
    }) => {
      if (!client) throw new Error("Chat client is not connected")
      const capturedClient = client
      const capturedRoomId = roomId
      const capturedNonce = retryNonce
      const res = await capturedClient.updateOrchestration({ roomId: capturedRoomId, ...patch })
      if (!isCapturedRoomActive(capturedClient, capturedRoomId, capturedNonce)) return
      setState((prev) => reduceRoomState(prev, { type: "room_upsert", room: res.room }))
    },
    [client, isCapturedRoomActive, retryNonce, roomId, setState]
  )

  const addAgentParticipant = useCallback(
    async (params: {
      deviceId: string
      sessionId: string
      handle?: string | null
      displayName?: string | null
    }) => {
      if (!client) throw new Error("Chat client is not connected")
      const capturedClient = client
      const capturedRoomId = roomId
      const capturedNonce = retryNonce
      const res = await capturedClient.addAgentParticipant({ roomId: capturedRoomId, ...params })
      if (!isCapturedRoomActive(capturedClient, capturedRoomId, capturedNonce)) return
      setState((prev) => {
        let next = reduceRoomState(prev, { type: "room_upsert", room: res.room })
        next = reduceRoomState(next, { type: "participant_upsert", participant: res.participant })
        return next
      })
    },
    [client, isCapturedRoomActive, retryNonce, roomId, setState]
  )

  const removeParticipant = useCallback(
    async (participantId: string) => {
      if (!client) throw new Error("Chat client is not connected")
      const capturedClient = client
      const capturedRoomId = roomId
      const capturedNonce = retryNonce
      await capturedClient.removeParticipant(capturedRoomId, participantId)
      if (!isCapturedRoomActive(capturedClient, capturedRoomId, capturedNonce)) return
      setState((prev) =>
        reduceRoomState(prev, { type: "participant_removed", participant_id: participantId })
      )
    },
    [client, isCapturedRoomActive, retryNonce, roomId, setState]
  )

  const leaveRoom = useCallback(async () => {
    if (!client) throw new Error("Chat client is not connected")
    await client.leaveRoom(roomId)
  }, [client, roomId])

  const deleteRoom = useCallback(async () => {
    if (!client) throw new Error("Chat client is not connected")
    await client.deleteRoom(roomId)
  }, [client, roomId])

  const retryDelivery = useCallback(
    async (deliveryId: string, busyPolicyOverride?: BusyDeliveryPolicy | null) => {
      if (!client) throw new Error("Chat client is not connected")
      const capturedClient = client
      const capturedRoomId = roomId
      const capturedNonce = retryNonce
      const res = await capturedClient.retryDelivery({
        roomId: capturedRoomId,
        deliveryId,
        busyPolicyOverride,
      })
      if (!isCapturedRoomActive(capturedClient, capturedRoomId, capturedNonce)) return
      setState((prev) => reduceRoomState(prev, { type: "delivery_upsert", delivery: res.delivery }))
    },
    [client, isCapturedRoomActive, retryNonce, roomId, setState]
  )

  const cancelDelivery = useCallback(
    async (deliveryId: string) => {
      if (!client) throw new Error("Chat client is not connected")
      const capturedClient = client
      const capturedRoomId = roomId
      const capturedNonce = retryNonce
      const res = await capturedClient.cancelDelivery(capturedRoomId, deliveryId)
      if (!isCapturedRoomActive(capturedClient, capturedRoomId, capturedNonce)) return
      setState((prev) => reduceRoomState(prev, { type: "delivery_upsert", delivery: res.delivery }))
    },
    [client, isCapturedRoomActive, retryNonce, roomId, setState]
  )

  const answerInteraction = useCallback(
    async (eventId: string, optionId: string, reason?: string | null) => {
      if (!client) throw new Error("Chat client is not connected")
      const capturedClient = client
      const capturedRoomId = roomId
      const capturedNonce = retryNonce
      const res = await capturedClient.answerInteraction({
        roomId: capturedRoomId,
        eventId,
        optionId,
        reason,
      })
      if (!isCapturedRoomActive(capturedClient, capturedRoomId, capturedNonce)) return
      setState((prev) => reduceRoomState(prev, { type: "event_upsert", event: res.event }))
    },
    [client, isCapturedRoomActive, retryNonce, roomId, setState]
  )

  const setReadCursor = useCallback(
    async (lastReadSeq: number) => {
      if (!client) return
      const cur = stateRef.current.read_cursor?.last_read_seq ?? 0
      if (lastReadSeq <= cur) return
      const capturedClient = client
      const capturedRoomId = roomId
      const capturedNonce = retryNonce
      const res = await capturedClient.setReadCursor(capturedRoomId, lastReadSeq)
      if (!isCapturedRoomActive(capturedClient, capturedRoomId, capturedNonce)) return
      setState((prev) => reduceRoomState(prev, { type: "cursor_upsert", read_cursor: res.read_cursor }))
    },
    [client, isCapturedRoomActive, retryNonce, roomId, setState]
  )

  return {
    state,
    loading,
    reconnecting,
    loadingOlder,
    notFound,
    unavailable,
    error,
    retry,
    loadOlderEvents,
    sendMessage,
    updateRoom,
    updateOrchestration,
    addAgentParticipant,
    removeParticipant,
    leaveRoom,
    deleteRoom,
    retryDelivery,
    cancelDelivery,
    answerInteraction,
    setReadCursor,
  }
}
