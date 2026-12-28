"use client"

import { useRouter } from "next/navigation"
import {
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useMemo,
  useState,
  type ReactNode,
} from "react"
import { toast } from "sonner"
import { useI18n } from "@/components/i18n-provider"
import type { RoomSummary } from "@/lib/generated/chat"
import { ChatPlaneClient, subscribe } from "@/lib/groups/client"
import { MembershipDraft, groupDirectory, groupError } from "@/lib/groups/membership"
import type { GroupDirectory, JoinChoice, SessionChoice } from "@/lib/groups/model"
import { reduceRooms } from "@/lib/groups/reducer"
import { useWorkbench } from "@/lib/state/workbench-context"
import { CliGuide } from "@/components/orches/cli-guide"
import { Button } from "@/components/ui/button"
import { GroupOverlay } from "./group-details"
import { CreateGroupDialog } from "./group-dialogs"
import type { GroupMemberSummary } from "./group-mark"
import { GroupNavigation } from "./group-navigation"

export const groupHref = (id: string) => `/groups/${encodeURIComponent(id)}`
const GroupContext = createContext<{
  client: ChatPlaneClient
  directory: GroupDirectory
  start: (session?: SessionChoice) => void
  bind: (title: string, choices: JoinChoice[], roomId?: string) => Promise<void>
} | null>(null)
export const useGroups = () => useContext(GroupContext)

export function GroupHost({ children }: { children: ReactNode }) {
  const { activeAccount, controlClient } = useWorkbench()
  const client = useMemo(() => (controlClient ? new ChatPlaneClient(controlClient) : null), [controlClient])
  if (!client || !activeAccount) return children
  return (
    <AccountGroups key={activeAccount.accountId + activeAccount.loginEpoch} client={client}>
      {children}
    </AccountGroups>
  )
}

function AccountGroups({ client, children }: { client: ChatPlaneClient; children: ReactNode }) {
  const { devices, sessions, tunnelManager, refreshSessions } = useWorkbench()
  const router = useRouter()
  const { t } = useI18n()
  const [summaries, setSummaries] = useState<RoomSummary[]>([])
  const [pending, setPending] = useState<SessionChoice>()
  const target = pending && devices.find((d) => d.id === pending.device_id)
  const [selection, setSelection] = useState<JoinChoice[] | null>(null)
  const [draft] = useState(() => new MembershipDraft())
  const [rosters, setRosters] = useState(new Map<string, GroupMemberSummary[]>())
  useEffect(
    () =>
      subscribe(
        (signal) => client.watch("watch_rooms", {}, signal),
        (frame) => setSummaries((prev) => reduceRooms(prev, frame)),
        () => setSummaries([])
      ),
    [client]
  )
  // Summaries carry counts only. Fetch the minimal sidebar projection once per roster revision.
  const cached = useEffectEvent((key: string) => rosters.has(key))
  const rosterKey = JSON.stringify(summaries.map((s) => [s.room.id, s.room.roster_version]).sort())
  useEffect(() => {
    let stale = false
    const keys = JSON.parse(rosterKey) as [string, number][]
    const ids = new Set(keys.map(([id, version]) => id + ":" + version))
    const queue = keys.filter(([id, version]) => !cached(id + ":" + version))
    const worker = async () => {
      while (queue.length && !stale) {
        const [room_id, version] = queue.shift()!
        const detail = await client.call("get_room", { room_id }).catch(() => null)
        if (!detail || stale) continue
        const members = (detail.participants ?? []).flatMap<GroupMemberSummary>((p) =>
          p.kind === "system" || p.removed_at
            ? []
            : [
                {
                  id: p.id,
                  kind: p.kind,
                  display_name: p.display_name,
                  agent: p.subject.aap_session?.agent_id,
                },
              ]
        )
        setRosters((prev) =>
          new Map([...prev].filter(([key]) => ids.has(key))).set(room_id + ":" + version, members)
        )
      }
    }
    void Promise.all([worker(), worker(), worker()])
    return () => {
      stale = true
    }
  }, [client, rosterKey])
  const directory = useMemo(() => groupDirectory(devices, sessions), [devices, sessions])
  const rooms = summaries.map(({ room, unread_count }) => ({
    id: room.id,
    title: room.title,
    unread: unread_count,
    href: groupHref(room.id),
    members: rosters.get(room.id + ":" + (room.roster_version ?? null)) ?? [],
  }))
  async function start(session?: SessionChoice) {
    if (session && directory.blocked?.devices.some((d) => d.id === session.device_id)) {
      setPending(session)
      return
    }
    try {
      const eligibility = await client.call("get_eligibility", {
        device_id: session?.device_id,
        session_id: session?.id,
      })
      if (eligibility.existing_room_id) return router.push(groupHref(eligibility.existing_room_id))
      if (!eligibility.allowed) throw Error(eligibility.reason ?? "")
      setSelection(session ? [{ session }] : [])
    } catch (error) {
      toast.error(t(groupError(error)))
    }
  }
  async function bind(title: string, choices: JoinChoice[], roomId?: string) {
    const id = await draft.submit(client, tunnelManager, devices, choices, title, roomId)
    if (choices.some((c) => "create" in c)) void refreshSessions().catch(() => undefined)
    if (!roomId) router.push(groupHref(id))
  }
  return (
    <GroupContext.Provider value={{ client, directory, start, bind }}>
      <GroupNavigation.Provider value={{ rooms, onCreate: () => void start() }}>
        {children}
        {pending && (
          <GroupOverlay title={t("group.newChatGroup")} close={() => setPending(undefined)}>
            <p className="truncate">{pending.title} · {pending.device}</p>
            {target?.orches_cli_installed && target.presence === "online" ? (
              <Button type="button" onClick={() => { setPending(undefined); void start(pending) }}>
                {t("group.continue")}
              </Button>
            ) : (
              <CliGuide device={target} reason={target?.presence !== "online" ? "offline" : undefined} />
            )}
          </GroupOverlay>
        )}
        {selection && (
          <CreateGroupDialog
            directory={directory}
            initial={selection}
            onSubmit={bind}
            close={() => setSelection(null)}
          />
        )}
      </GroupNavigation.Provider>
    </GroupContext.Provider>
  )
}
