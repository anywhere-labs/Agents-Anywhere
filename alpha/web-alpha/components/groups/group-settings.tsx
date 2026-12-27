"use client"

import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react"
import {
  BotIcon,
  CheckIcon,
  ChevronRightIcon,
  CloudIcon,
  CopyIcon,
  CrownIcon,
  LinkIcon,
  LogOutIcon,
  PencilIcon,
  Trash2Icon,
  UserRoundCogIcon,
} from "lucide-react"
import { toast } from "sonner"
import { DropdownSelect } from "@/components/dropdown-select"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import type { RoomInviteView } from "@/lib/generated/chat"
import type { GroupActions, Member, RoomSettings, RoomView } from "@/lib/groups/model"
import { groupError } from "@/lib/groups/membership"
import { MemberIcon } from "./group-thread"

export function OwnerMark() {
  const { t } = useI18n()
  return (
    <span
      title={t("group.owner")}
      role="img"
      aria-label={t("group.owner")}
      className="inline-flex shrink-0 items-center text-foreground/80"
    >
      <CrownIcon className="size-3.5" strokeWidth={1.7} />
    </span>
  )
}

function Section({ title, children, note }: { title?: string; children: ReactNode; note?: string }) {
  return (
    <section className="flex shrink-0 flex-col gap-2">
      {title && <h3 className="px-3 text-xs font-medium text-muted-foreground">{title}</h3>}
      <div className="bg-card rounded-2xl divide-y divide-border/60 px-4">{children}</div>
      {note && <p className="px-3 text-xs text-muted-foreground leading-relaxed">{note}</p>}
    </section>
  )
}
const line = "flex w-full items-center gap-3 text-sm text-left min-h-12"
type Props = { room: RoomView; actions: GroupActions }

function Name({
  name,
  save,
  label,
}: {
  name: string
  save?: (value: string) => Promise<void>
  label: string
}) {
  const { t } = useI18n()
  const [value, edit] = useState<string>()
  if (!save || value === undefined)
    return (
      <button
        disabled={!save}
        onClick={() => edit(name)}
        className="ml-auto flex min-w-0 items-center gap-2.5 py-2"
      >
        <span className="truncate">{name}</span>
        {save && <PencilIcon className="size-3.5 shrink-0 text-muted-foreground" />}
      </button>
    )
  return (
    <form
      className="flex flex-1 gap-1.5 items-center pl-3"
      onSubmit={async (e) => {
        e.preventDefault()
        try {
          await save(value.trim())
          edit(undefined)
        } catch (error) {
          toast.error(t(groupError(error)))
        }
      }}
    >
      <Input
        autoFocus
        value={value}
        onChange={(e) => edit(e.target.value)}
        aria-label={label}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault()
            e.stopPropagation()
            edit(undefined)
          }
        }}
      />
      <Button
        size="icon-sm"
        variant="ghost"
        type="submit"
        disabled={!value.trim()}
        aria-label={t("group.save")}
      >
        <CheckIcon />
      </Button>
    </form>
  )
}
function ManageMember({ member, room, actions }: Props & { member: Member }) {
  const { t } = useI18n()
  const [confirm, set] = useState(false)
  const editable = room.capabilities.editable_participant_ids?.includes(member.id)
  const removable = room.capabilities.removable_participant_ids?.includes(member.id)
  return (
    <div className={line}>
      {confirm ? (
        <>
          <span className="min-w-0 flex-1 wrap-anywhere">
            {t("group.removeConfirm", { name: member.display_name })}
          </span>
          <Button size="sm" variant="ghost" onClick={() => set(false)}>
            {t("group.cancel")}
          </Button>
          <Button
            size="sm"
            onClick={() => actions.remove(member.id).catch((e) => toast.error(t(groupError(e))))}
          >
            {t("group.confirmRemove")}
          </Button>
        </>
      ) : (
        <>
          <MemberIcon member={member} />
          {member.owner && <OwnerMark />}
          {member.is_leader && t("group.leader")}
          <Name
            label={t("group.nick")}
            name={member.display_name}
            save={editable ? (value) => actions.updateMember(member.id, value) : undefined}
          />
          {removable && (
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={t("group.remove", { name: member.display_name })}
              onClick={() => set(true)}
            >
              <Trash2Icon />
            </Button>
          )}
        </>
      )}
    </div>
  )
}

export function GroupSettings({ room, actions, invite }: Props & { invite: boolean }) {
  const { t, locale } = useI18n()
  const { capabilities: caps, orchestration: config } = room
  const manage = caps.can_manage_room
  const owner = room.members.find((m) => m.owner)
  const [sharing, setSharing] = useState(invite)
  const [managing, showMembers] = useState(false)
  const [links, setLinks] = useState<RoomInviteView[]>()
  const [email, address] = useState("")
  const [url, setUrl] = useState("")
  const [busy, saving] = useState(false)
  const [confirm, setConfirm] = useState(false)
  async function run(fn: () => Promise<unknown>) {
    if (busy) return
    saving(true)
    try {
      await fn()
    } catch (error) {
      toast.error(t(groupError(error)))
    } finally {
      saving(false)
    }
  }
  const configure = (patch: Partial<RoomSettings>) => run(() => actions.configure(patch))
  const copy = (text: string) =>
    navigator.clipboard.writeText(text).then(
      () => toast.success(t("group.copied")),
      () => toast.error(t("group.failed"))
    )
  // Creating or revoking a link can overtake the initial request.
  const request = useRef<Promise<RoomInviteView[]> | null>(null)
  const loadLinks = () => {
    const pending = actions.listInvites()
    request.current = pending
    return pending.then(
      (result) => {
        if (request.current !== pending) return
        setLinks(
          result.filter(
            (link) => !link.accepted_at && !link.revoked_at && Date.parse(link.expires_at) > Date.now()
          )
        )
      },
      (error) => {
        if (request.current === pending) toast.error(t(groupError(error)))
      }
    )
  }
  const refreshLinks = useEffectEvent(loadLinks)
  const showLinks = manage && (sharing || managing)
  useEffect(() => {
    if (!showLinks) return
    void refreshLinks()
    return () => {
      request.current = null
    }
  }, [showLinks, room.id])
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-6 px-4 pt-4 pb-6 overflow-y-auto overscroll-contain text-sm">
      <Section title={t("group.profile")}>
        <div className={line}>
          <span className="shrink-0">{t("group.name")}</span>
          <Name label={t("group.name")} name={room.title} save={manage ? actions.rename : undefined} />
        </div>
        {owner && (
          <div className={line}>
            {t("group.owner")}
            <span className="ml-auto flex min-w-0 gap-2 items-center">
              <MemberIcon member={owner} />
              <span className="truncate">{owner.display_name}</span>
              <OwnerMark />
            </span>
          </div>
        )}
        <div className={line}>
          <BotIcon className="size-4" />
          {t("group.leader")}
          <DropdownSelect
            label={t("group.leader")}
            className="ml-auto max-w-2/3"
            variant="ghost"
            align="end"
            disabled={!manage || busy}
            value={config.leader_participant_id ?? ""}
            onChange={(id) => configure({ leader_participant_id: id || undefined })}
            options={[
              { value: "", label: t("group.none") },
              ...room.members
                .filter((m) => m.kind === "agent")
                .map((m) => ({
                  value: m.id,
                  label: (
                    <>
                      <MemberIcon member={m} />
                      <span className="truncate">{m.display_name}</span>
                    </>
                  ),
                })),
            ]}
          />
        </div>
      </Section>
      <Section title={t("group.share")} note={sharing ? t("group.inviteInfo") : undefined}>
        {actions.invite && (
          <button className={line} aria-expanded={sharing} onClick={() => setSharing(!sharing)}>
            <LinkIcon className="size-4" />
            {t("group.shareLink")}
            <ChevronRightIcon className="ml-auto size-4 text-muted-foreground" />
          </button>
        )}
        {sharing && actions.invite && (
          <div className="space-y-2 py-3">
            <Input
              type="email"
              value={email}
              onChange={(e) => address(e.target.value)}
              placeholder={t("group.email")}
              aria-label={t("group.email")}
            />
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  const link = await actions.invite!(email.trim())
                  setUrl(link)
                  await copy(link)
                  await loadLinks()
                })
              }
            >
              {t("group.link")}
            </Button>
            {url && (
              <div className="flex gap-1">
                <Input readOnly value={url} aria-label={t("group.shareLink")} />
                <Button size="icon-sm" variant="ghost" aria-label={t("group.copy")} onClick={() => copy(url)}>
                  <CopyIcon />
                </Button>
              </div>
            )}
          </div>
        )}
        <button className={line} aria-expanded={managing} onClick={() => showMembers(!managing)}>
          <UserRoundCogIcon className="size-4" />
          {t("group.manage")}
          <span className="ml-auto text-muted-foreground">
            {t("group.memberCount", { count: room.members.length })}
          </span>
          <ChevronRightIcon className="size-4 text-muted-foreground" />
        </button>
        {managing &&
          room.members.map((member) => (
            <ManageMember key={member.id} room={room} member={member} actions={actions} />
          ))}
        {showLinks &&
          links?.map((link) => (
            <div className={line} key={link.invite_id}>
              <span className="truncate">
                {link.invitee_email || new Date(link.expires_at).toLocaleDateString(locale)}
              </span>
              <Button
                className="ml-auto"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    await actions.revoke(link.invite_id)
                    setUrl("")
                    await loadLinks()
                  })
                }
              >
                {t("group.revoke")}
              </Button>
            </div>
          ))}
      </Section>
      <Section title={t("group.collab")}>
        <div className={line}>
          {t("group.busy")}
          <DropdownSelect<RoomSettings["busy_delivery_policy"]>
            className="ml-auto"
            variant="ghost"
            align="end"
            label={t("group.busy")}
            disabled={!manage || busy}
            value={config.busy_delivery_policy}
            options={[
              { value: "queue", label: t("group.auto") },
              { value: "defer", label: t("group.defer") },
              ...(config.busy_delivery_policy === "interrupt"
                ? [{ value: "interrupt" as const, label: t("group.interrupt") }]
                : []),
            ]}
            onChange={(busy_delivery_policy) => configure({ busy_delivery_policy })}
          />
        </div>
        <div className={line}>
          {t("group.nudge")}
          <DropdownSelect<"manual" | "once" | "off">
            className="ml-auto"
            variant="ghost"
            align="end"
            label={t("group.nudge")}
            disabled={!manage || busy}
            value={config.nudge_policy ?? "manual"}
            options={(["manual", "once", "off"] as const).map((value) => ({
              value,
              label: t(`group.${value}`),
            }))}
            onChange={(nudge_policy) => configure({ nudge_policy })}
          />
        </div>
        <div className={line}>
          {t("group.pause")}
          <Switch
            disabled={!caps.can_toggle_pause || busy}
            className="ml-auto"
            aria-label={t("group.pause")}
            checked={config.paused}
            onCheckedChange={(paused) => configure({ paused })}
          />
        </div>
      </Section>
      <Section note={t("group.permissionHint")}>
        <div className={line}>
          <CloudIcon className="size-4" />
          {t("group.security")}
        </div>
      </Section>
      <Section>
        {!confirm ? (
          <button className={line} onClick={() => setConfirm(true)}>
            {manage ? <Trash2Icon className="size-4" /> : <LogOutIcon className="size-4" />}
            {t(manage ? "group.disband" : "group.exit")}
          </button>
        ) : (
          <div className="space-y-3 py-3">
            <p>{t(manage ? "group.confirmDelete" : "group.confirmExit")}</p>
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>
                {t("group.cancel")}
              </Button>
              <Button size="sm" variant="destructive" disabled={busy} onClick={() => run(actions.leave)}>
                {t(manage ? "group.disband" : "group.exit")}
              </Button>
            </div>
          </div>
        )}
      </Section>
    </div>
  )
}
