"use client"

import { useRouter } from "next/navigation"
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useI18n } from "@/components/i18n-provider"
import { randomUuid } from "@/lib/crypto/webcrypto"
import type { RoomWatchFrame } from "@/lib/generated/chat"
import { loadArtifacts, type Artifact } from "@/lib/groups/artifacts"
import { subscribe } from "@/lib/groups/client"
import { groupError } from "@/lib/groups/membership"
import type { GroupActions, RoomView } from "@/lib/groups/model"
import { authorizedDevice, readReply, loadInteraction } from "@/lib/groups/private"
import { mergeHistory, reduceRoomState, type RoomState } from "@/lib/groups/reducer"
import { replyFor, toRoomView } from "@/lib/groups/view"
import { useWorkbench } from "@/lib/state/workbench-context"
import { sessionHref } from "@/lib/workbench/tree"
import { GroupConversation } from "./group-conversation"
import { useGroups } from "./group-host"

export function GroupRoom({ roomId }: { roomId: string }) {
  const groups = useGroups()
  const { t } = useI18n()
  if (!groups) return <p className="m-auto text-sm text-muted-foreground">{t("group.cloud")}</p>
  return <LiveRoom key={roomId} room_id={roomId} groups={groups} />
}

type Host = NonNullable<ReturnType<typeof useGroups>>
function LiveRoom({ room_id, groups }: { room_id: string; groups: Host }) {
  const { client } = groups
  const { t, locale } = useI18n()
  const [state, setState] = useState<RoomState | null>(null)
  const [error, setError] = useState<unknown>()
  const [now, setNow] = useState(0)
  const generation = useRef(0)
  const [artifacts, setArtifacts] = useState<Artifact[] | null>()
  const [revision, refresh] = useState(0)
  useEffect(() => {
    if (!revision) return
    const controller = new AbortController()
    void loadArtifacts(client, room_id, controller.signal).then(
      (list) => {
        if (!controller.signal.aborted) setArtifacts(list)
      },
      () => {
        if (!controller.signal.aborted) setArtifacts(null)
      }
    )
    return () => controller.abort()
  }, [client, room_id, revision])
  const apply = (frame: RoomWatchFrame) => setState((prev) => reduceRoomState(prev, frame))
  useEffect(
    () =>
      subscribe(
        (signal) => client.watch("watch_room", { room_id, max_events: 100 }, signal),
        (frame) => {
          if (frame.snapshot || frame.viewer_capabilities) generation.current++
          if (frame.snapshot || ("artifacts_changed" in frame && frame.artifacts_changed))
            refresh((v) => v + 1)
          if (frame.snapshot) {
            setNow(Date.now())
            setArtifacts(undefined)
            setError(undefined)
          }
          apply(frame)
        },
        (err) => {
          generation.current++
          setArtifacts(undefined)
          refresh(0)
          setState(null)
          setError(err ?? Error("closed"))
        }
      ),
    [client, room_id]
  )
  const live = state?.participants.some((p) => p.activity === "running" || p.activity === "waiting")
  useEffect(() => {
    if (!live) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [live])
  const room = useMemo(() => {
    if (!state) return null
    const view = toRoomView(state, t, locale, now)
    if (artifacts) view.artifacts = artifacts
    view.artifactLoadFailed = artifacts === null
    return view
  }, [state, t, locale, now, artifacts])
  const last = state?.events.at(-1)?.seq ?? 0
  const read = state?.read_cursor?.last_read_seq ?? 0
  useEffect(() => {
    if (!last || last <= read) return
    const mark = () => {
      if (document.visibilityState === "visible")
        void client.call("set_read_cursor", { room_id, last_read_seq: last }).catch(() => undefined)
    }
    const timer = setTimeout(mark, 350)
    document.addEventListener("visibilitychange", mark)
    return () => {
      clearTimeout(timer)
      document.removeEventListener("visibilitychange", mark)
    }
  }, [client, room_id, last, read])
  if (!room || !state)
    return (
      <p className="m-auto text-sm text-muted-foreground">
        {t(
          !error
            ? "group.loading"
            : groupError(error) === "group.failed"
              ? "group.reconnecting"
              : groupError(error)
        )}
      </p>
    )
  const earlier = async () => {
    const stamp = generation.current
    const page = await client.call("list_events", { room_id, before_seq: state.events[0]?.seq, limit: 100 })
    if (stamp === generation.current) setState((prev) => prev && mergeHistory(prev, page))
  }
  const retryArtifacts = () => {
    setArtifacts(undefined)
    refresh((v) => v + 1)
  }
  return (
    <RoomController
      retryArtifacts={retryArtifacts}
      room={room}
      groups={groups}
      earlier={earlier}
      apply={apply}
    />
  )
}

function RoomController({
  room,
  groups,
  earlier,
  retryArtifacts,
  apply,
}: {
  room: RoomView
  groups: Host
  earlier: GroupActions["earlier"]
  retryArtifacts: GroupActions["retryArtifacts"]
  apply: (frame: RoomWatchFrame) => void
}) {
  const { client, directory, bind } = groups
  const { tunnelManager, devices } = useWorkbench()
  const router = useRouter()
  const room_id = room.id
  const current = useRef<RoomView | null>(room)
  useLayoutEffect(() => {
    current.current = room
    return () => {
      current.current = null
    }
  }, [room])
  const getRoom = () => {
    if (!current.current) throw Error("aa.chat.v1.room_not_found")
    return current.current
  }
  function delivery(id: string) {
    const d = getRoom()
      .rows.flatMap((row) => (row.kind === "message" ? row.receipts : []))
      .find((d) => d.id === id)
    if (!d) throw Error("Unknown delivery")
    const member = getRoom().members.find((p) => p.id === d.target_participant_id)
    return { d, member, reply: replyFor(d, member) }
  }
  const [pending] = useState(() => new Map<string, string>())
  const actions: GroupActions = {
    earlier,
    retryArtifacts,
    send: async (parts, source_delivery_id) => {
      if (
        source_delivery_id &&
        (!delivery(source_delivery_id).reply?.can_forward || parts.some((p) => p.type !== "text"))
      )
        throw Error("aa.chat.v1.device_permission_required")
      // Retrying a forward only needs its unique source, never a copy of private text.
      const key = source_delivery_id ? "forward:" + source_delivery_id : JSON.stringify(parts)
      const client_msg_id = pending.get(key) ?? randomUuid()
      pending.set(key, client_msg_id)
      const sent = await client.call("send_message", { room_id, parts, client_msg_id, source_delivery_id })
      pending.delete(key)
      apply({ type: "event_upsert", event: sent.event })
      for (const d of sent.deliveries ?? []) apply({ type: "delivery_upsert", delivery: d })
    },
    receipt: async (delivery_id, action) => {
      const { d } = delivery(delivery_id)
      if (!d.allowed_actions?.includes(action) || d.version == null) return
      const result = await client.call(action === "retry" ? "retry_delivery" : "cancel_delivery", {
        room_id,
        delivery_id,
        expected_version: d.version,
      })
      apply({ type: "delivery_upsert", delivery: result.delivery })
    },
    interaction: async (target, signal) => {
      if (!tunnelManager) throw Error("aa.chat.v1.device_offline")
      return loadInteraction(
        getRoom,
        tunnelManager,
        authorizedDevice(devices, target.device_id),
        target,
        signal
      )
    },
    reply: async (id, signal) => {
      const { d, member, reply } = delivery(id)
      const subject = member?.subject?.aap_session
      if (!tunnelManager || !subject || !reply?.can_preview)
        throw Error("aa.chat.v1.device_permission_required")
      const text = await readReply(
        tunnelManager,
        authorizedDevice(devices, subject.device_id),
        subject.session_id,
        d,
        () => {
          const next = delivery(id)
          const current = next.member?.subject?.aap_session
          return (
            !!next.reply?.can_preview &&
            current?.device_id === subject.device_id &&
            current.session_id === subject.session_id &&
            next.d.aap_epoch === d.aap_epoch &&
            next.d.aap_turn_id === d.aap_turn_id
          )
        },
        signal
      )
      if (!text) throw Error("Unavailable reply")
      return text
    },
    openSession: (id) => {
      const m = getRoom().members.find((p) => p.id === id && p.can_open_session)
      const s = m?.subject?.aap_session
      if (s) router.push(sessionHref(s.device_id, s.session_id))
    },
    rename: async (title) => {
      await client.call("update_room", { room_id, title })
    },
    configure: async (patch) => {
      await client.call("update_orchestration", {
        room_id,
        ...patch,
        clear_leader: "leader_participant_id" in patch && !patch.leader_participant_id,
      })
    },
    updateMember: async (participant_id, display_name) => {
      await client.call("update_participant", { room_id, participant_id, display_name })
    },
    remove: async (participant_id) => {
      await client.call("remove_participant", { room_id, participant_id })
    },
    leave: async () => {
      await client.call(room.capabilities.can_manage_room ? "delete_room" : "leave_room", { room_id })
      router.replace("/")
    },
    add: (choices) => bind("", choices, room_id),
    invite: room.capabilities.can_manage_room
      ? async (email) =>
          (await client.call("create_invite", { room_id, invitee_email: email || undefined })).invite_url
      : undefined,
    listInvites: async () => (await client.call("list_invites", { room_id })).invites ?? [],
    revoke: async (invite_id) => {
      await client.call("revoke_invite", { room_id, invite_id })
    },
  }
  return <GroupConversation room={room} directory={directory} actions={actions} create={bind} />
}
