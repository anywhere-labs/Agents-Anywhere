"use client"

// Owner-side Device Sharing management panel (`DeviceSettingsDialog › 分享`):
//   - Create invite links (open or restricted to an email, selectable expiry & max uses) with 1-click copy.
//   - Manage active collaborators with immediate revocation (Control Plane + live tunnel kill + Connector E2EE key cleanup).
//   - Inspect and revoke pending invite links.

import { useCallback, useEffect, useState } from "react"
import { Link2Icon, LoaderCircleIcon, LockIcon, Trash2Icon, UsersIcon } from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { CopyableValue } from "@/components/console/copyable-value"
import { UserAvatar } from "@/components/console/user-avatar"
import { DropdownSelect } from "@/components/dropdown-select"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Card, Group, Note, Row } from "@/components/workbench/settings-parts"
import {
  createDeviceShareInvite,
  listDeviceShares,
  revokeDeviceShare,
  revokeDeviceShareInvite,
} from "@/lib/api/control-http"
import { intlLocale } from "@/lib/i18n"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { DeviceShareInviteView, DeviceShareMemberView } from "@/lib/types/v3"
import { isImeComposing } from "@/lib/ui/ime"

function formatShortDate(iso: string, locale: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso
  return new Intl.DateTimeFormat(intlLocale(locale as "en" | "zh-CN"), {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(new Date(ms))
}

function formatExpiry(iso: string, locale: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso
  return new Intl.DateTimeFormat(intlLocale(locale as "en" | "zh-CN"), {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ms))
}

export function DeviceSharePanel({
  deviceId,
  encrypted,
  onRevokedMember,
}: {
  deviceId: string
  encrypted: boolean
  onRevokedMember?: () => void
}) {
  const { t, locale } = useI18n()
  const { activeAccount, getFreshAccessToken } = useWorkbench()

  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [shares, setShares] = useState<DeviceShareMemberView[]>([])
  const [invites, setInvites] = useState<DeviceShareInviteView[]>([])

  const [emailInput, setEmailInput] = useState("")
  const [expiryHours, setExpiryHours] = useState("168")
  const [maxUses, setMaxUses] = useState("1")
  const [creating, setCreating] = useState(false)
  const [latestShareUrl, setLatestShareUrl] = useState<string | null>(null)

  const [removeTarget, setRemoveTarget] = useState<DeviceShareMemberView | null>(null)
  const [removing, setRemoving] = useState(false)
  const [revokingInviteId, setRevokingInviteId] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!activeAccount) {
      setLoading(false)
      return
    }
    setLoading(true)
    setLoadError(null)
    try {
      const token = await getFreshAccessToken()
      const res = await listDeviceShares(activeAccount.serverUrl, token, deviceId)
      setShares(res.shares)
      setInvites(res.invites)
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [activeAccount, deviceId, getFreshAccessToken])

  useEffect(() => {
    setLatestShareUrl(null)
    void load()
  }, [load])

  const handleCreateInvite = async () => {
    if (!activeAccount || creating) return
    setCreating(true)
    try {
      const token = await getFreshAccessToken()
      const trimmedEmail = emailInput.trim()
      const res = await createDeviceShareInvite(activeAccount.serverUrl, token, deviceId, {
        ...(trimmedEmail ? { invitee_email: trimmedEmail } : {}),
        expires_in_hours: Number(expiryHours) || 168,
        max_uses: Number(maxUses) || 1,
      })
      setLatestShareUrl(res.share_url)
      setEmailInput("")
      setInvites((prev) => [res.invite, ...prev.filter((i) => i.invite_id !== res.invite.invite_id)])
      toast.success(t("sharing.linkCreated"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setCreating(false)
    }
  }

  const handleRevokeInvite = async (inviteId: string) => {
    if (!activeAccount || revokingInviteId) return
    setRevokingInviteId(inviteId)
    try {
      const token = await getFreshAccessToken()
      await revokeDeviceShareInvite(activeAccount.serverUrl, token, deviceId, inviteId)
      setInvites((prev) => prev.filter((i) => i.invite_id !== inviteId))
      toast.success(t("sharing.inviteRevoked"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setRevokingInviteId(null)
    }
  }

  const handleRemoveMember = async () => {
    if (!activeAccount || !removeTarget || removing) return
    const target = removeTarget
    const displayName = target.guest_display_name || target.guest_email || target.guest_user_id
    setRemoving(true)
    try {
      const token = await getFreshAccessToken()
      const res = await revokeDeviceShare(activeAccount.serverUrl, token, deviceId, target.share_id)
      setShares((prev) => prev.filter((s) => s.share_id !== target.share_id))
      setRemoveTarget(null)
      if (encrypted && !res.device_notified) {
        toast.message(t("sharing.memberRemovedOfflineNote", { name: displayName }))
      } else {
        toast.success(t("sharing.memberRemoved", { name: displayName }))
      }
      onRevokedMember?.()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setRemoving(false)
    }
  }

  if (!activeAccount) {
    return (
      <Group title={t("sharing.title")} description={t("sharing.desc")}>
        <Card>
          <Note>{t("sharing.signInRequired")}</Note>
        </Card>
      </Group>
    )
  }

  return (
    <>
      <Group title={t("sharing.createSectionTitle")} description={t("sharing.desc")}>
        {encrypted && (
          <div className="flex items-start gap-2.5 rounded-2xl bg-card px-4 py-3 text-xs leading-relaxed text-muted-foreground">
            <LockIcon className="mt-0.5 size-3.5 shrink-0 text-success" aria-hidden="true" />
            <span>{t("sharing.encryptedNote")}</span>
          </div>
        )}
        <Card>
          <div className="space-y-2 py-3">
            <label htmlFor="share-invite-email" className="block text-sm text-foreground">
              {t("sharing.emailLabel")}
            </label>
            <Input
              id="share-invite-email"
              type="email"
              value={emailInput}
              disabled={creating}
              placeholder={t("sharing.emailPlaceholder")}
              autoComplete="off"
              onChange={(e) => setEmailInput(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return
                if (e.key === "Enter") {
                  e.preventDefault()
                  void handleCreateInvite()
                }
              }}
            />
          </div>
          <Row label={t("sharing.expiryLabel")}>
            <DropdownSelect
              value={expiryHours}
              label={t("sharing.expiryLabel")}
              align="end"
              disabled={creating}
              options={[
                { value: "1", label: t("sharing.expiry1h") },
                { value: "24", label: t("sharing.expiry24h") },
                { value: "168", label: t("sharing.expiry7d") },
                { value: "720", label: t("sharing.expiry30d") },
              ]}
              onChange={setExpiryHours}
            />
          </Row>
          <Row label={t("sharing.maxUsesLabel")}>
            <DropdownSelect
              value={maxUses}
              label={t("sharing.maxUsesLabel")}
              align="end"
              disabled={creating}
              options={[
                { value: "1", label: t("sharing.maxUses1") },
                { value: "5", label: t("sharing.maxUses5") },
                { value: "10", label: t("sharing.maxUses10") },
              ]}
              onChange={setMaxUses}
            />
          </Row>
          <div className="flex items-center justify-end py-3">
            <Button type="button" size="sm" disabled={creating} onClick={() => void handleCreateInvite()}>
              {creating ? (
                <LoaderCircleIcon className="size-3.5 animate-spin" />
              ) : (
                <Link2Icon className="size-3.5" />
              )}
              {creating ? t("sharing.creating") : t("sharing.createAction")}
            </Button>
          </div>
        </Card>
        {latestShareUrl && (
          <div className="rounded-2xl bg-card p-1.5">
            <CopyableValue
              label={t("sharing.latestLinkLabel")}
              value={latestShareUrl}
              copyLabel={t("common.copy")}
              copyFailedLabel={t("common.copyFailed")}
            />
          </div>
        )}
      </Group>

      <Group title={t("sharing.membersTitle")}>
        <Card>
          {loading && shares.length === 0 ? (
            <Note>{t("common.loading")}</Note>
          ) : loadError && shares.length === 0 ? (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
              <span className="min-w-0 flex-1 text-destructive">{t("sharing.loadFailed")}</span>
              <Button type="button" variant="outline" size="xs" onClick={() => void load()}>
                {t("wb.retry")}
              </Button>
            </div>
          ) : shares.length === 0 ? (
            <Note>{t("sharing.membersEmpty")}</Note>
          ) : (
            shares.map((member) => {
              const name = member.guest_display_name || member.guest_email || member.guest_user_id
              const joined = formatShortDate(member.created_at, locale)
              const hintParts = [member.guest_email, t("sharing.memberSince", { date: joined })].filter(Boolean)
              return (
                <Row
                  key={member.share_id}
                  label={
                    <span className="inline-flex min-w-0 items-center gap-2.5">
                      <UserAvatar
                        user={{
                          display_name: name,
                          email: member.guest_email,
                          avatar: member.guest_avatar,
                        }}
                        className="size-6 shrink-0 text-[11px]"
                      />
                      <span className="truncate">{name}</span>
                      <Badge variant="secondary">
                        <UsersIcon className="size-3" />
                        {t("sharing.memberRoleCollaborator")}
                      </Badge>
                    </span>
                  }
                  hint={hintParts.join(" · ")}
                >
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="text-destructive hover:text-destructive"
                    onClick={() => setRemoveTarget(member)}
                  >
                    {t("sharing.removeMember")}
                  </Button>
                </Row>
              )
            })
          )}
        </Card>
      </Group>

      <Group title={t("sharing.invitesTitle")}>
        <Card>
          {loading && invites.length === 0 ? (
            <Note>{t("common.loading")}</Note>
          ) : invites.length === 0 ? (
            <Note>{t("sharing.invitesEmpty")}</Note>
          ) : (
            invites.map((invite) => {
              const busy = revokingInviteId === invite.invite_id
              const label = invite.invitee_email
                ? t("sharing.inviteRestrictedTo", { email: invite.invitee_email })
                : t("sharing.inviteAnyAccount")
              const hint = `${t("sharing.inviteUsage", {
                used: invite.use_count,
                max: invite.max_uses,
              })} · ${t("sharing.inviteExpires", { time: formatExpiry(invite.expires_at, locale) })}`
              return (
                <Row key={invite.invite_id} label={label} hint={hint}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    className="text-muted-foreground hover:text-destructive"
                    onClick={() => void handleRevokeInvite(invite.invite_id)}
                  >
                    {busy ? (
                      <LoaderCircleIcon className="size-3.5 animate-spin" />
                    ) : (
                      <Trash2Icon className="size-3.5" />
                    )}
                    {t("sharing.revokeInvite")}
                  </Button>
                </Row>
              )
            })
          )}
        </Card>
      </Group>

      <ConfirmDialog
        open={Boolean(removeTarget)}
        onOpenChange={(next) => {
          if (!next && !removing) setRemoveTarget(null)
        }}
        title={t("sharing.removeConfirmTitle", {
          name: removeTarget?.guest_display_name || removeTarget?.guest_email || "",
        })}
        description={t("sharing.removeConfirmDesc")}
        confirmLabel={t("sharing.removeConfirmAction")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={removing}
        onConfirm={handleRemoveMember}
      />
    </>
  )
}
