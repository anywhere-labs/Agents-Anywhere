"use client"

// Owner-side Device Sharing management panel (`DeviceSettingsDialog › 分享`):
//   - Master toggle ("允许分享这台电脑"): starts OFF when the device has no active collaborators or links.
//     Turning OFF removes all active collaborators and revokes all active links (with confirmation when active).
//   - Secondary modal ("生成分享链接"): expiry-only link generator (no email restriction, reusable up to
//     the device's 20-collaborator cap during its validity window; accepted collaborators never auto-expire).
//   - Active collaborators list with per-member removal, and active share links list with revocation.

import { useCallback, useEffect, useRef, useState } from "react"
import { Link2Icon, LoaderCircleIcon, LockIcon, Trash2Icon, UsersIcon } from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { CopyableValue } from "@/components/console/copyable-value"
import { UserAvatar } from "@/components/console/user-avatar"
import { DropdownSelect } from "@/components/dropdown-select"
import { HelpLearnMoreLink } from "@/components/help/help-learn-more-link"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Switch } from "@/components/ui/switch"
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

/** Matches `server-v3`'s `MAX_ACTIVE_SHARES_PER_DEVICE` so links remain reusable throughout their validity window. */
const REUSABLE_INVITE_MAX_USES = 20
/** Silent polling cadence for live collaborator connection badges while the Share panel is visible. */
const SHARE_STATUS_POLL_MS = 10_000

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
  onNavigateHelp,
}: {
  deviceId: string
  encrypted: boolean
  onRevokedMember?: () => void
  onNavigateHelp?: () => void
}) {
  const { t, locale } = useI18n()
  const { activeAccount, getFreshAccessToken } = useWorkbench()

  const [loading, setLoading] = useState(true)
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [shares, setShares] = useState<DeviceShareMemberView[]>([])
  const [invites, setInvites] = useState<DeviceShareInviteView[]>([])
  const [userEnabled, setUserEnabled] = useState(false)

  // Secondary "Create Share Link" dialog state
  const [createModalOpen, setCreateModalOpen] = useState(false)
  const [expiryHours, setExpiryHours] = useState("168")
  const [creating, setCreating] = useState(false)
  const [createdShareUrl, setCreatedShareUrl] = useState<string | null>(null)

  // Disable-all confirmation dialog state
  const [disableConfirmOpen, setDisableConfirmOpen] = useState(false)
  const [disabling, setDisabling] = useState(false)

  // Per-item removal / revocation state
  const [removeTarget, setRemoveTarget] = useState<DeviceShareMemberView | null>(null)
  const [removing, setRemoving] = useState(false)
  const [revokingInviteId, setRevokingInviteId] = useState<string | null>(null)
  const loadSeqRef = useRef(0)

  const load = useCallback(
    async (opts?: { silent?: boolean }) => {
      const silent = opts?.silent === true
      const seq = ++loadSeqRef.current
      if (!activeAccount) {
        if (!silent) {
          setLoading(false)
          setLoaded(true)
        }
        return
      }
      if (!silent) {
        setLoading(true)
        setLoadError(null)
      }
      try {
        const token = await getFreshAccessToken()
        const res = await listDeviceShares(activeAccount.serverUrl, token, deviceId)
        if (seq !== loadSeqRef.current) return
        setShares(res.shares)
        setInvites(res.invites)
        setLoaded(true)
      } catch (err) {
        if (seq !== loadSeqRef.current) return
        if (!silent) {
          setLoadError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (!silent && seq === loadSeqRef.current) {
          setLoading(false)
        }
      }
    },
    [activeAccount, deviceId, getFreshAccessToken]
  )

  useEffect(() => {
    setUserEnabled(false)
    setLoaded(false)
    setCreateModalOpen(false)
    setCreatedShareUrl(null)
    void load()
  }, [load])

  useEffect(() => {
    if (!activeAccount || !loaded) return
    const shouldPoll = () =>
      typeof document !== "undefined" &&
      document.visibilityState === "visible" &&
      !disabling &&
      !removing &&
      !creating &&
      !revokingInviteId
    const timer = window.setInterval(() => {
      if (shouldPoll()) void load({ silent: true })
    }, SHARE_STATUS_POLL_MS)
    const onVisibility = () => {
      if (shouldPoll()) void load({ silent: true })
    }
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [activeAccount, creating, disabling, load, loaded, removing, revokingInviteId])

  const hasActive = shares.length > 0 || invites.length > 0
  const sharingOn = hasActive || userEnabled

  const handleToggleSharing = (checked: boolean) => {
    if (checked) {
      setUserEnabled(true)
      return
    }
    if (!hasActive) {
      setUserEnabled(false)
      return
    }
    setDisableConfirmOpen(true)
  }

  const handleConfirmDisableAll = async () => {
    if (!activeAccount || disabling) return
    setDisabling(true)
    try {
      const token = await getFreshAccessToken()
      const shareTargets = [...shares]
      const inviteTargets = [...invites]
      const shareResults = await Promise.allSettled(
        shareTargets.map((s) =>
          revokeDeviceShare(activeAccount.serverUrl, token, deviceId, s.share_id)
        )
      )
      const inviteResults = await Promise.allSettled(
        inviteTargets.map((inv) =>
          revokeDeviceShareInvite(activeAccount.serverUrl, token, deviceId, inv.invite_id)
        )
      )
      const failedShare = shareResults.find((r) => r.status === "rejected")
      const failedInvite = inviteResults.find((r) => r.status === "rejected")
      if (failedShare || failedInvite) {
        await load()
        const firstErr = (failedShare ?? failedInvite) as PromiseRejectedResult
        toast.error(firstErr.reason instanceof Error ? firstErr.reason.message : String(firstErr.reason))
        return
      }

      const anyDeferredOffline =
        encrypted &&
        shareResults.some(
          (r) => r.status === "fulfilled" && !r.value.device_notified
        )
      setShares([])
      setInvites([])
      setUserEnabled(false)
      setDisableConfirmOpen(false)
      if (anyDeferredOffline) {
        toast.message(t("sharing.disabledOfflineNote"))
      } else {
        toast.success(t("sharing.disabledDone"))
      }
      if (shareTargets.length > 0) {
        onRevokedMember?.()
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setDisabling(false)
    }
  }

  const handleCreateInvite = async () => {
    if (!activeAccount || creating) return
    setCreating(true)
    try {
      const token = await getFreshAccessToken()
      const res = await createDeviceShareInvite(activeAccount.serverUrl, token, deviceId, {
        expires_in_hours: Number(expiryHours) || 168,
        max_uses: REUSABLE_INVITE_MAX_USES,
      })
      setCreatedShareUrl(res.share_url)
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

  const shareDesc = (
    <>
      {t("sharing.desc")}
      <HelpLearnMoreLink href="/help/sharing#device-sharing" onNavigate={onNavigateHelp} />
    </>
  )

  if (!activeAccount) {
    return (
      <Group title={t("sharing.title")} description={shareDesc}>
        <Card>
          <Note>{t("sharing.signInRequired")}</Note>
        </Card>
      </Group>
    )
  }

  return (
    <>
      <Group title={t("sharing.title")} description={shareDesc}>
        {encrypted && (
          <div className="flex items-start gap-2.5 rounded-2xl bg-card px-4 py-3 text-xs leading-relaxed text-muted-foreground">
            <LockIcon className="mt-0.5 size-3.5 shrink-0 text-success" aria-hidden="true" />
            <span>{t("sharing.encryptedNote")}</span>
          </div>
        )}
        <Card>
          {loadError && !loaded ? (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
              <span className="min-w-0 flex-1 text-destructive">{t("sharing.loadFailed")}</span>
              <Button type="button" variant="outline" size="xs" onClick={() => void load()}>
                {t("wb.retry")}
              </Button>
            </div>
          ) : (
            <>
              <Row
                label={t("sharing.toggleLabel")}
                hint={sharingOn ? t("sharing.toggleHint") : undefined}
              >
                <div className="flex items-center gap-2">
                  {loading && !loaded && (
                    <LoaderCircleIcon className="size-3.5 animate-spin text-muted-foreground" aria-hidden="true" />
                  )}
                  <Switch
                    checked={sharingOn}
                    disabled={loading && !loaded}
                    aria-label={t("sharing.toggleLabel")}
                    onCheckedChange={(checked) => handleToggleSharing(Boolean(checked))}
                  />
                </div>
              </Row>
              {sharingOn && (
                <Row
                  label={t("sharing.openCreateModal")}
                  hint={t("sharing.createModalDesc")}
                >
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => {
                      setExpiryHours("168")
                      setCreatedShareUrl(null)
                      setCreateModalOpen(true)
                    }}
                  >
                    <Link2Icon className="size-3.5" />
                    {t("sharing.openCreateModal")}
                  </Button>
                </Row>
              )}
            </>
          )}
        </Card>
      </Group>

      {sharingOn && (
        <>
          <Group title={t("sharing.membersTitle")}>
            <Card>
              {loading && shares.length === 0 ? (
                <Note>{t("common.loading")}</Note>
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
                        <span className="inline-flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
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
                          {typeof member.connected === "boolean" && (
                            <span
                              className={
                                member.connected
                                  ? "inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-foreground"
                                  : "inline-flex shrink-0 items-center gap-1.5 text-xs font-normal text-muted-foreground"
                              }
                            >
                              <span
                                className={
                                  member.connected
                                    ? "size-1.5 rounded-full bg-success"
                                    : "size-1.5 rounded-full bg-muted-foreground/45"
                                }
                                aria-hidden="true"
                              />
                              {member.connected
                                ? (member.active_connections ?? 0) > 1
                                  ? t("sharing.memberConnectedCount", {
                                      count: member.active_connections ?? 0,
                                    })
                                  : t("sharing.memberConnected")
                                : t("sharing.memberDisconnected")}
                            </span>
                          )}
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
                  const expiresLabel = t("sharing.inviteExpires", {
                    time: formatExpiry(invite.expires_at, locale),
                  })
                  const label = invite.invitee_email
                    ? `${expiresLabel} · ${t("sharing.inviteRestrictedTo", { email: invite.invitee_email })}`
                    : expiresLabel
                  const hint =
                    invite.use_count > 0
                      ? t("sharing.inviteAcceptedCount", { count: invite.use_count })
                      : t("sharing.inviteAcceptedNone")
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
        </>
      )}

      {/* Secondary Dialog: Create Share Link (expiry-only) */}
      <Dialog
        open={createModalOpen}
        onOpenChange={(next) => {
          if (!creating) setCreateModalOpen(next)
        }}
      >
        <DialogContent className="sm:max-w-md" data-slot="create-share-link-dialog">
          <DialogHeader>
            <DialogTitle>{t("sharing.createModalTitle")}</DialogTitle>
            <DialogDescription>{t("sharing.createModalDesc")}</DialogDescription>
          </DialogHeader>

          {createdShareUrl ? (
            <div className="min-w-0 space-y-3">
              <CopyableValue
                label={t("sharing.latestLinkLabel")}
                value={createdShareUrl}
                copyLabel={t("common.copy")}
                copyFailedLabel={t("common.copyFailed")}
                className="rounded-2xl bg-card dark:bg-background"
              />
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t("sharing.createModalHint")}
              </p>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setCreatedShareUrl(null)}
                >
                  {t("sharing.createAnother")}
                </Button>
                <Button type="button" onClick={() => setCreateModalOpen(false)}>
                  {t("sharing.createModalDone")}
                </Button>
              </DialogFooter>
            </div>
          ) : (
            <div className="min-w-0 space-y-4">
              <div className="rounded-2xl bg-card px-4 dark:bg-background">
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
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t("sharing.createModalHint")}
              </p>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  disabled={creating}
                  onClick={() => setCreateModalOpen(false)}
                >
                  {t("common.cancel")}
                </Button>
                <Button
                  type="button"
                  disabled={creating}
                  onClick={() => void handleCreateInvite()}
                >
                  {creating ? (
                    <LoaderCircleIcon className="size-3.5 animate-spin" />
                  ) : (
                    <Link2Icon className="size-3.5" />
                  )}
                  {creating ? t("sharing.creating") : t("sharing.createAction")}
                </Button>
              </DialogFooter>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={disableConfirmOpen}
        onOpenChange={(next) => {
          if (!disabling) setDisableConfirmOpen(next)
        }}
        title={t("sharing.disableConfirmTitle")}
        description={t("sharing.disableConfirmDesc")}
        confirmLabel={t("sharing.disableConfirmAction")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={disabling}
        onConfirm={handleConfirmDisableAll}
      />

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
