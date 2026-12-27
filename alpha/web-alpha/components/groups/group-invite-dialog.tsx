"use client"

/**
 * Multi-human invitation dialog (`GroupInviteDialog`, owner-only).
 *
 * Generates signed invite links (`/groups/accept?token=...`), lists & revokes active invites,
 * and communicates the honest auto-approve & cloud non-encryption boundaries clearly.
 */

import { useCallback, useEffect, useState } from "react"
import { CheckIcon, CloudIcon, CopyIcon, ShieldAlertIcon, Trash2Icon } from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Spinner } from "@/components/spinner"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { useChatRooms } from "@/lib/chat/chat-context"
import type { RoomInviteView } from "@/lib/chat/chat-types"
import { intlLocale } from "@/lib/i18n"
import { useOptionalWorkbench } from "@/lib/state/workbench-context"
import { cn } from "@/lib/utils"
import { formatChatError } from "./group-status-helpers"

export interface GroupInviteDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  roomId: string
}

const EXPIRY_OPTIONS = [24, 72, 168] as const

/**
 * Resolves a shareable `https://...` invite link for Web and Desktop (`app://aa`).
 * When the browser origin is non-HTTP (e.g. Electron Desktop `app://aa`), falls back to the active
 * account's control-plane `serverUrl` with any trailing `/api/control` stripped.
 */
export function toAbsoluteInviteUrl(
  inviteUrl: string,
  token: string,
  serverUrl?: string | null,
  browserOrigin?: string | null
): string {
  if (/^https?:\/\//i.test(inviteUrl)) return inviteUrl
  const path = inviteUrl.startsWith("/")
    ? inviteUrl
    : `/groups/accept?token=${encodeURIComponent(token)}`
  const origin =
    browserOrigin !== undefined
      ? (browserOrigin ?? "")
      : typeof window !== "undefined"
        ? window.location.origin
        : ""
  if (/^https?:\/\//i.test(origin)) {
    return `${origin.replace(/\/+$/, "")}${path}`
  }
  const trimmedServer = (serverUrl ?? "").trim()
  if (/^https?:\/\//i.test(trimmedServer)) {
    const base = trimmedServer.replace(/\/api\/control\/?$/i, "").replace(/\/+$/, "")
    if (/^https?:\/\//i.test(base)) {
      return `${base}${path}`
    }
  }
  return path
}

function formatInviteExpiry(iso: string, locale: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso
  return new Intl.DateTimeFormat(intlLocale(locale as "en" | "zh-CN"), {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ms))
}

export function GroupInviteDialog({ open, onOpenChange, roomId }: GroupInviteDialogProps) {
  const { t, locale } = useI18n()
  const { client } = useChatRooms()
  const workbench = useOptionalWorkbench()
  const serverUrl = workbench?.activeAccount?.serverUrl ?? null

  const [email, setEmail] = useState("")
  const [expiresInHours, setExpiresInHours] = useState<number>(72)
  const [creating, setCreating] = useState(false)
  const [createdUrl, setCreatedUrl] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [invites, setInvites] = useState<RoomInviteView[]>([])
  const [loadingInvites, setLoadingInvites] = useState(false)
  const [revokingId, setRevokingId] = useState<string | null>(null)

  const loadInvites = useCallback(async () => {
    if (!client || !roomId) return
    setLoadingInvites(true)
    try {
      const res = await client.listInvites(roomId)
      setInvites((res.invites ?? []).filter((inv) => !inv.revoked_at && !inv.accepted_at))
    } catch {
      setInvites([])
    } finally {
      setLoadingInvites(false)
    }
  }, [client, roomId])

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        setCreatedUrl(null)
        setCopied(false)
      }
      onOpenChange(nextOpen)
    },
    [onOpenChange]
  )

  useEffect(() => {
    if (!open) return
    let alive = true
    queueMicrotask(() => {
      if (alive) void loadInvites()
    })
    return () => {
      alive = false
    }
  }, [loadInvites, open])

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!client || creating) return
    setCreating(true)
    try {
      const res = await client.createInvite({
        roomId,
        inviteeEmail: email.trim() || undefined,
        expiresInHours,
      })
      const absUrl = toAbsoluteInviteUrl(res.invite_url, res.token, serverUrl)
      setCreatedUrl(absUrl)
      setEmail("")
      await loadInvites()
    } catch (err) {
      toast.error(formatChatError(err, t))
    } finally {
      setCreating(false)
    }
  }

  const handleCopy = async () => {
    if (!createdUrl) return
    try {
      await navigator.clipboard.writeText(createdUrl)
      setCopied(true)
      toast.success(t("groups.inviteCopied"))
      window.setTimeout(() => setCopied(false), 1800)
    } catch {
      toast.error(t("groups.errorGeneric"))
    }
  }

  const handleRevoke = async (inviteId: string) => {
    if (!client || revokingId) return
    setRevokingId(inviteId)
    try {
      await client.revokeInvite(roomId, inviteId)
      setInvites((prev) => prev.filter((item) => item.invite_id !== inviteId))
      toast.success(t("groups.inviteRevoked"))
    } catch (err) {
      toast.error(formatChatError(err, t))
    } finally {
      setRevokingId(null)
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("groups.inviteTitle")}</DialogTitle>
          <DialogDescription>{t("groups.inviteSubtitle")}</DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4">
          <div className="space-y-2 rounded-xl bg-card px-3.5 py-3 text-xs leading-relaxed text-muted-foreground">
            <p className="flex items-start gap-2 text-foreground-secondary">
              <ShieldAlertIcon className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
              <span>{t("groups.inviteAutoApproveNotice")}</span>
            </p>
            <p className="flex items-start gap-2">
              <CloudIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span>{t("groups.inviteCloudNotice")}</span>
            </p>
          </div>

          <form onSubmit={(e) => void handleCreate(e)} className="flex flex-col gap-3">
            <div className="space-y-1.5">
              <label htmlFor="group-invite-email" className="text-sm font-medium text-foreground">
                {t("groups.inviteEmailLabel")}
              </label>
              <Input
                id="group-invite-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder={t("groups.inviteEmailPlaceholder")}
                disabled={creating}
              />
            </div>

            <div className="space-y-1.5">
              <span className="text-sm font-medium text-foreground">
                {t("groups.inviteExpiresLabel")}
              </span>
              <div className="grid grid-cols-3 gap-1.5">
                {EXPIRY_OPTIONS.map((hours) => {
                  const active = expiresInHours === hours
                  const label =
                    hours === 24
                      ? t("groups.inviteExpires24h")
                      : hours === 72
                        ? t("groups.inviteExpires72h")
                        : t("groups.inviteExpires7d")
                  return (
                    <button
                      key={hours}
                      type="button"
                      disabled={creating}
                      onClick={() => setExpiresInHours(hours)}
                      className={cn(
                        "rounded-xl border px-3 py-1.5 text-xs font-medium transition-colors",
                        active
                          ? "border-foreground/30 bg-secondary text-foreground"
                          : "border-border/70 bg-card text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                      )}
                    >
                      {label}
                    </button>
                  )
                })}
              </div>
            </div>

            <Button type="submit" disabled={!client || creating}>
              {creating ? (
                <>
                  <Spinner className="size-4 text-primary-foreground" />
                  <span>{t("groups.inviteCreating")}</span>
                </>
              ) : (
                t("groups.inviteCreateAction")
              )}
            </Button>
          </form>

          {createdUrl && (
            <div className="space-y-2 rounded-xl border border-border/80 bg-card p-3">
              <p className="truncate font-mono text-xs text-foreground">{createdUrl}</p>
              <Button type="button" size="sm" variant="secondary" onClick={() => void handleCopy()}>
                {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
                <span>{t("groups.inviteCopyLink")}</span>
              </Button>
            </div>
          )}

          <div className="space-y-1.5">
            <p className="text-xs font-medium text-muted-foreground">
              {t("groups.inviteActiveList")}
            </p>
            {loadingInvites ? (
              <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
                <Spinner className="size-3.5" />
                <span>{t("common.loading")}</span>
              </div>
            ) : invites.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t("groups.inviteEmptyList")}</p>
            ) : (
              <div className="max-h-36 space-y-1 overflow-y-auto overscroll-contain">
                {invites.map((inv) => (
                  <div
                    key={inv.invite_id}
                    className="flex items-center justify-between gap-2 rounded-lg bg-card px-3 py-2 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium text-foreground">
                        {inv.invitee_email || t("groups.inviteAnyAccount")}
                      </p>
                      <p className="truncate text-muted-foreground tabular-nums">
                        {formatInviteExpiry(inv.expires_at, locale)}
                      </p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={revokingId === inv.invite_id}
                      onClick={() => void handleRevoke(inv.invite_id)}
                      className="h-7 shrink-0 text-xs text-muted-foreground hover:text-destructive"
                    >
                      <Trash2Icon className="size-3.5" />
                      <span>{t("groups.inviteRevoke")}</span>
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
