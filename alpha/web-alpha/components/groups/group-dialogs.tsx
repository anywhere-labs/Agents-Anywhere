"use client"

import { useState } from "react"
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  LockKeyholeIcon,
  MessageSquarePlusIcon,
  SearchIcon,
  UserRoundPlusIcon,
  XIcon,
} from "lucide-react"
import { toast } from "sonner"
import { DropdownSelect } from "@/components/dropdown-select"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { AgentIcon } from "@/components/workbench/agent-icon"
import type { AgentDraft, GroupActions, GroupDirectory, JoinChoice, RoomView } from "@/lib/groups/model"
import { commonGroupDevice } from "@/lib/groups/projects"
import { GroupOverlay } from "./group-details"
import { GroupProjectPicker, useGroupProjects, useGroupProjectDialog } from "./group-project-picker"

const rowStyle = "h-12 w-full justify-start gap-3 px-3"
const fieldStyle = "grid gap-2 font-medium"

export function GroupSettings({
  room,
  actions,
  close,
  add,
}: {
  room: RoomView
  actions: GroupActions
  close: () => void
  add: () => void
}) {
  const { t } = useI18n()
  const [settings, set] = useState(room.orchestration)
  const [saving, setSaving] = useState(false)
  const [inviting, setInviting] = useState(false)
  const [email, setEmail] = useState("")
  const [link, setLink] = useState("")
  async function submit() {
    setSaving(true)
    try {
      if (inviting && actions.invite) setLink(await actions.invite(email.trim()))
      else if (actions.configure) {
        await actions.configure(settings)
        close()
      }
    } catch {
      toast.error(t("group.failed"))
    } finally {
      setSaving(false)
    }
  }
  return (
    <GroupOverlay title={t(inviting ? "group.invite" : "group.settings")} close={close}>
      {inviting ? (
        <>
          <p className="leading-relaxed text-muted-foreground">{t("group.inviteInfo")}</p>
          {link ? (
            <Input
              readOnly
              aria-label={t("group.link")}
              value={link}
              onFocus={(e) => e.currentTarget.select()}
            />
          ) : (
            <Input
              type="email"
              aria-label={t("group.email")}
              placeholder={t("group.email")}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          )}
        </>
      ) : (
        <>
          <div className="flex items-center justify-between gap-3 px-2">
            <span className="truncate text-base font-medium">{room.title}</span>
            <span className="shrink-0 text-muted-foreground">
              {t("group.memberCount", { count: room.members.length })}
            </span>
          </div>
          {(actions.add || actions.invite) && (
            <div className="rounded-3xl bg-card p-1">
              {actions.add && (
                <Button variant="ghost" className={rowStyle} onClick={add}>
                  <MessageSquarePlusIcon />
                  {t("group.addConversation")}
                  <ChevronRightIcon className="ml-auto" />
                </Button>
              )}
              {actions.invite && (
                <Button variant="ghost" className={rowStyle} onClick={() => setInviting(true)}>
                  <UserRoundPlusIcon />
                  {t("group.invite")}
                  <ChevronRightIcon className="ml-auto" />
                </Button>
              )}
            </div>
          )}
          {actions.configure && (
            <div className="space-y-3 rounded-3xl bg-card px-4 py-3">
              <div className="flex items-center justify-between">
                {t("group.leader")}
                <DropdownSelect
                  label={t("group.leader")}
                  value={settings.leader_participant_id ?? ""}
                  options={[
                    { value: "", label: t("group.none") },
                    ...room.members
                      .filter((m) => m.kind === "agent")
                      .map((m) => ({ value: m.id, label: m.display_name })),
                  ]}
                  onChange={(v) => set({ ...settings, leader_participant_id: v || undefined })}
                />
              </div>
              {settings.busy_delivery_policy !== "interrupt" && (
                <div className="flex items-center justify-between">
                  {t("group.busy")}
                  <DropdownSelect<"queue" | "defer">
                    label={t("group.busy")}
                    value={settings.busy_delivery_policy}
                    options={[
                      { value: "queue", label: t("group.auto") },
                      { value: "defer", label: t("group.defer") },
                    ]}
                    onChange={(v) => set({ ...settings, busy_delivery_policy: v })}
                  />
                </div>
              )}
              <label className="flex h-8 items-center justify-between">
                {t("group.pause")}
                <Switch
                  checked={settings.paused}
                  onCheckedChange={(paused) => set({ ...settings, paused })}
                />
              </label>
            </div>
          )}
        </>
      )}
      {(inviting || actions.configure) && !link && (
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={close}>
            {t("group.cancel")}
          </Button>
          <Button disabled={saving || (inviting && !email.trim())} onClick={submit}>
            {t(inviting ? "group.link" : "group.save")}
          </Button>
        </div>
      )}
    </GroupOverlay>
  )
}

export function CreateGroupDialog({
  directory,
  initial = [],
  close,
  onSubmit,
  addingTo,
}: {
  directory: GroupDirectory
  initial?: JoinChoice[]
  close: () => void
  onSubmit: (title: string, choices: JoinChoice[]) => Promise<void>
  addingTo?: Pick<RoomView, "title" | "members">
}) {
  const adding = !!addingTo
  const { t } = useI18n()
  const [step, setStep] = useState<"start" | "existing" | "newAgent">("start")
  const [title, setTitle] = useState("")
  const [selected, setSelected] = useState(initial)
  const [query, setQuery] = useState("")
  const [saving, setSaving] = useState(false)
  const [draftInput, setDraft] = useState<AgentDraft>()
  const preferred = draftInput?.device_id ?? commonGroupDevice(addingTo?.members, selected)
  const device = directory.devices.find((d) => d.id === preferred) ?? directory.devices[0]
  const draft =
    draftInput && draftInput.device_id === device?.id
      ? draftInput
      : {
          agent: device?.engines[0]?.id ?? "",
          device_id: device?.id ?? "",
          display_name: "",
        }
  // An explicit "No project" (null) must win over a later recommendation, including after a device switch.
  const [picks, setPicks] = useState(() => new Map<string, string | null>())
  const pick = picks.get(draft.device_id)
  const projects = useGroupProjects(
    step === "newAgent" ? device?.id : undefined,
    addingTo?.members,
    selected,
    pick
  )
  const cwd = pick === undefined ? projects.defaultCwd : (pick ?? undefined)
  const choices = directory.sessions.filter((s) =>
    [s.agent, s.title, s.device].join(" ").toLowerCase().includes(query.trim().toLowerCase())
  )
  const [limit, setLimit] = useState(30)
  const choiceIndex = (session: GroupDirectory["sessions"][number]) =>
    selected.findIndex(
      (c) => "session" in c && c.session.device_id === session.device_id && c.session.id === session.id
    )
  const remove = (idx: number) => setSelected(selected.filter((_, i) => i !== idx))
  async function finish() {
    setSaving(true)
    try {
      await onSubmit(title.trim(), selected)
      close()
    } catch {
      toast.error(t("group.failed"))
      setSaving(false)
    }
  }
  const pickProject = (cwd?: string) =>
    setPicks((current) => new Map(current).set(draft.device_id, cwd ?? null))
  const projectDialog = useGroupProjectDialog(draft.device_id, addingTo?.title ?? title, cwd, pickProject)
  if (projectDialog.content) return projectDialog.content

  const heading =
    step === "start" ? (
      t(adding ? "group.add" : "group.create")
    ) : (
      <>
        <Button size="icon-sm" variant="ghost" aria-label={t("group.back")} onClick={() => setStep("start")}>
          <ChevronLeftIcon />
        </Button>
        {t(step === "newAgent" ? "group.newAgent" : "group.existing")}
      </>
    )
  return (
    <GroupOverlay title={heading} close={close}>
      {step === "start" ? (
        <>
          {!adding && (
            <label className={fieldStyle}>
              {t("group.name")}
              <Input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t("group.nameHint")}
              />
            </label>
          )}
          {!!selected.length && (
            <div className="flex flex-wrap gap-2" aria-label={t("group.selected")}>
              {selected.map((c, i) => {
                const name = "session" in c ? c.session.title : c.create.display_name
                return (
                  <Button
                    key={i}
                    size="sm"
                    variant="secondary"
                    className="max-w-full gap-2 px-3"
                    aria-label={t("group.remove", { name })}
                    onClick={() => remove(i)}
                  >
                    <AgentIcon agent={"session" in c ? c.session.agent : c.create.agent} />
                    <span className="truncate">{name}</span>
                    <XIcon className="size-3.5" />
                  </Button>
                )
              })}
            </div>
          )}
          <div className="rounded-3xl bg-card p-1">
            <Button
              variant="ghost"
              className={rowStyle}
              disabled={!device}
              onClick={() => setStep("newAgent")}
            >
              <MessageSquarePlusIcon />
              {t("group.newAgent")}
              <ChevronRightIcon className="ml-auto text-muted-foreground" />
            </Button>
            <Button variant="ghost" className={rowStyle} onClick={() => setStep("existing")}>
              <SearchIcon />
              {t("group.existing")}
              <ChevronRightIcon className="ml-auto text-muted-foreground" />
            </Button>
          </div>
          <p className="flex items-start gap-2 px-1 leading-relaxed text-muted-foreground">
            <LockKeyholeIcon className="mt-1 size-4 shrink-0" />
            {t("group.protection")}
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={close}>
              {t("group.cancel")}
            </Button>
            <Button disabled={saving || !selected.length || (!adding && !title.trim())} onClick={finish}>
              {t(adding ? "group.add" : "group.create")}
            </Button>
          </div>
        </>
      ) : step === "existing" ? (
        <>
          <Input
            aria-label={t("group.search")}
            placeholder={t("group.search")}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setLimit(30)
            }}
          />
          <div
            className="max-h-[45dvh] overflow-auto"
            onScroll={({ currentTarget: n }) => {
              if (n.scrollTop + n.clientHeight >= n.scrollHeight - 40) setLimit((v) => v + 30)
            }}
          >
            {!choices.length && <p className="px-3 py-4 text-muted-foreground">{t("group.noResults")}</p>}
            {choices.slice(0, limit).map((s) => {
              const index = choiceIndex(s)
              return (
                <Button
                  key={JSON.stringify([s.device_id, s.id])}
                  variant="ghost"
                  className="h-14 w-full justify-start gap-3"
                  aria-pressed={index >= 0}
                  onClick={() => (index >= 0 ? remove(index) : setSelected([...selected, { session: s }]))}
                >
                  <AgentIcon agent={s.agent} className="size-5" />
                  <span className="flex min-w-0 flex-col text-left">
                    <span className="truncate">{s.title}</span>
                    <span className="truncate text-xs font-normal text-muted-foreground">{s.device}</span>
                  </span>
                  {index >= 0 && <CheckIcon className="ml-auto" />}
                </Button>
              )
            })}
          </div>
          <div className="flex justify-end">
            <Button onClick={() => setStep("start")}>
              {t("group.addCount", { count: selected.length })}
            </Button>
          </div>
        </>
      ) : (
        device && (
          <>
            <div className={fieldStyle}>
              {t("group.device")}
              <DropdownSelect
                label={t("group.device")}
                size="default"
                className="justify-between"
                value={device.id}
                options={directory.devices.map((d) => ({ value: d.id, label: d.name }))}
                onChange={(id) => {
                  const next = directory.devices.find((d) => d.id === id)
                  if (next)
                    setDraft({
                      ...draft,
                      device_id: id,
                      agent: next.engines[0]?.id ?? "",
                    })
                }}
              />
            </div>
            <div className={fieldStyle}>
              {t("group.engine")}
              <DropdownSelect
                label={t("group.engine")}
                size="default"
                className="justify-between"
                value={draft.agent}
                options={device.engines.map((a) => ({
                  value: a.id,
                  label: (
                    <span className="flex items-center gap-2">
                      <AgentIcon agent={a.id} />
                      {a.name}
                    </span>
                  ),
                }))}
                onChange={(agent) => setDraft({ ...draft, agent })}
              />
            </div>
            <div className={fieldStyle}>
              {t("group.project")}
              <GroupProjectPicker
                key={device.id}
                projects={projects}
                cwd={cwd}
                onChange={pickProject}
                onAction={projectDialog.open}
              />
            </div>
            <label className={fieldStyle}>
              {t("group.nick")}
              <Input
                value={draft.display_name}
                onChange={(e) => setDraft({ ...draft, display_name: e.target.value })}
              />
            </label>
            <div className="flex justify-end">
              <Button
                disabled={
                  !draft.agent ||
                  !draft.display_name.trim() ||
                  Array.from(draft.display_name.trim()).length > 32
                }
                onClick={() => {
                  setSelected([
                    ...selected,
                    {
                      create: { ...draft, ...(cwd ? { cwd } : {}), display_name: draft.display_name.trim() },
                    },
                  ])
                  setPicks(new Map())
                  setDraft(undefined)
                  setStep("start")
                }}
              >
                {t("group.addConversation")}
              </Button>
            </div>
          </>
        )
      )}
    </GroupOverlay>
  )
}
