"use client"

import { useMemo, useState } from "react"
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  LockKeyholeIcon,
  MessageSquarePlusIcon,
  SearchIcon,
  XIcon,
} from "lucide-react"
import { toast } from "sonner"
import { CliGuide } from "@/components/orches/cli-guide"
import { DropdownSelect } from "@/components/dropdown-select"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { useDevice } from "@/lib/workbench/device-info"
import { availableSessions, groupError } from "@/lib/groups/membership"
import { AgentIcon } from "@/components/workbench/agent-icon"
import type { AgentDraft, GroupDirectory, JoinChoice, RoomView } from "@/lib/groups/model"
import { commonGroupDevice } from "@/lib/groups/projects"
import { GroupOverlay } from "./group-details"
import { GroupProjectPicker, useGroupProjects, useGroupProjectDialog } from "./group-project-picker"

const rowStyle = "h-12 w-full justify-start gap-3 px-3"
const fieldStyle = "grid gap-2 font-medium"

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
  const blocked = directory.blocked?.devices ?? []
  const selectedIds = new Set(selected.map((c) => ("session" in c ? c.session : c.create).device_id))
  const unavailable = [...selectedIds].some((id) => !directory.devices.some((d) => d.id === id))
  const device = directory.devices.find((d) => d.id === preferred) ?? directory.devices[0]
  const { info } = useDevice(step === "newAgent" ? device?.id : undefined)
  const engines = info.status?.runtimes ?? device?.engines ?? []
  const draft =
    draftInput && draftInput.device_id === device?.id && draftInput.agent
      ? draftInput
      : {
          agent: engines[0]?.id ?? "",
          device_id: device?.id ?? "",
          display_name: draftInput?.display_name ?? "",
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
  const sessions = useMemo(() => availableSessions(directory, addingTo?.members, true), [directory, addingTo?.members])
  const choices = sessions.filter((s) =>
    [s.agent, s.title, s.device].join(" ").toLowerCase().includes(query.trim().toLowerCase())
  )
  const [limit, setLimit] = useState(30)
  const choiceIndex = (session: GroupDirectory["sessions"][number]) =>
    selected.findIndex(
      (c) => "session" in c && c.session.device_id === session.device_id && c.session.id === session.id
    )
  const remove = (idx: number) => setSelected(selected.filter((_, i) => i !== idx))
  async function finish() {
    if (unavailable) return
    setSaving(true)
    try {
      await onSubmit(title.trim(), selected)
      close()
    } catch (error) {
      toast.error(t(groupError(error)))
      setSaving(false)
    }
  }
  const pickProject = (cwd?: string) =>
    setPicks((current) => new Map(current).set(draft.device_id, cwd ?? null))
  const projectDialog = useGroupProjectDialog(draft.device_id, addingTo?.title ?? title, cwd, pickProject)
  if (projectDialog.content) return projectDialog.content

  const unavailableDevices = (devices: typeof blocked) =>
    devices.length ? (
      <div className="max-h-40 divide-y divide-border/60 overflow-auto">
        {devices.map((d) => (
          <div key={d.id} className="px-3 py-2">
            <div aria-disabled="true" className="truncate text-sm">{d.name}</div>
            <CliGuide device={d} reason={d.presence === "offline" ? "offline" : undefined} />
          </div>
        ))}
      </div>
    ) : null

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
          {unavailableDevices(blocked.filter((d) => selectedIds.has(d.id)))}
          <div className="rounded-3xl bg-card p-1">
            <Button
              variant="ghost"
              className={rowStyle}
              disabled={!device && !blocked.length}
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
            <Button disabled={saving || unavailable || !selected.length || (!adding && !title.trim())} onClick={finish}>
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
              const locked = blocked.find((d) => d.id === s.device_id)
              if (locked) return (
                <div key={JSON.stringify([s.device_id, s.id])} className="px-3 py-2">
                  <button type="button" disabled className="flex w-full items-center gap-2 text-left text-sm text-muted-foreground">
                    <AgentIcon agent={s.agent} className="size-4 shrink-0" />
                    <span className="truncate">{s.title} · {s.device}</span>
                  </button>
                  <CliGuide device={locked} reason={locked.presence === "offline" ? "offline" : undefined} />
                </div>
              )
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
        !device ? unavailableDevices(blocked) : (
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
            {unavailableDevices(blocked)}
            <div className={fieldStyle}>
              {t("group.engine")}
              {!engines.length && (
                <p className="text-xs text-muted-foreground">
                  {t(info.loading ? "group.loading" : "group.noAgent")}
                </p>
              )}
              <DropdownSelect
                label={t("group.engine")}
                size="default"
                className="justify-between"
                value={draft.agent}
                options={engines.map((a) => ({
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
