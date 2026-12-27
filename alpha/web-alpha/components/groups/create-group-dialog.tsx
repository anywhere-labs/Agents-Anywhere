"use client"

/**
 * Create Group modal (`CreateGroupDialog`).
 *
 * - Lets the user name the room, pick a default busy-delivery policy, and optionally select initial
 *   Agent sessions across their devices.
 * - Automatically grays out end-to-end encrypted (E2EE) device sessions and sessions already bound
 *   to another active group with plain-language explanations.
 * - Shows an honest non-Sync-PIN disclosure whenever the account has Sync PIN enabled.
 */

import { useMemo, useState } from "react"
import { useRouter } from "next/navigation"
import { CheckIcon, CloudIcon, LockIcon, ShieldAlertIcon } from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Spinner } from "@/components/spinner"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { isDeviceEncrypted, resolveDeviceColor } from "@/components/workbench/device-status"
import { sessionBindingKey, useChatRooms } from "@/lib/chat/chat-context"
import type { AgentSessionRef, BusyDeliveryPolicy } from "@/lib/chat/chat-types"
import { useAccountProviders } from "@/lib/state/account-providers-context"
import { useWorkbench } from "@/lib/state/workbench-context"
import { cn } from "@/lib/utils"
import { formatChatError, groupHref } from "./group-status-helpers"

export interface CreateGroupDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated?: (roomId: string) => void
}

const POLICIES: readonly BusyDeliveryPolicy[] = ["queue", "defer", "interrupt"]

export function CreateGroupDialog({ open, onOpenChange, onCreated }: CreateGroupDialogProps) {
  const { t } = useI18n()
  const router = useRouter()
  const { client, boundSessionKeys, refreshRooms, refreshRoomRoster } = useChatRooms()
  const { devices, deviceTrusts, sessions } = useWorkbench()
  const { encryptionEnabled } = useAccountProviders()

  const [title, setTitle] = useState("")
  const [policy, setPolicy] = useState<BusyDeliveryPolicy>("queue")
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set())
  const [submitting, setSubmitting] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)

  const deviceById = useMemo(() => {
    const map = new Map(devices.map((d) => [d.id, d]))
    return map
  }, [devices])

  const candidateSessions = useMemo(() => {
    return sessions
      .filter((s) => !s.archived)
      .map((s) => {
        const dev = deviceById.get(s.device_id)
        const encrypted = dev ? isDeviceEncrypted(dev, deviceTrusts[dev.id]) : false
        const key = sessionBindingKey(s.device_id, s.id)
        const alreadyBound = boundSessionKeys.has(key)
        const disabledReason = encrypted
          ? t("groups.sessionDisabledE2ee")
          : alreadyBound
            ? t("groups.sessionDisabledBound")
            : null
        return {
          key,
          session: s,
          deviceName: dev?.name ?? s.device_id,
          deviceColor: dev?.color ?? null,
          encrypted,
          alreadyBound,
          disabledReason,
        }
      })
      .sort((a, b) => {
        const aDisabled = a.disabledReason ? 1 : 0
        const bDisabled = b.disabledReason ? 1 : 0
        if (aDisabled !== bDisabled) return aDisabled - bDisabled
        return b.session.updated_at.localeCompare(a.session.updated_at)
      })
  }, [boundSessionKeys, deviceById, deviceTrusts, sessions, t])

  const toggleSelection = (key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const resetForm = () => {
    setTitle("")
    setPolicy("queue")
    setSelectedKeys(new Set())
    setErrorText(null)
  }

  const handleOpenChange = (next: boolean) => {
    if (!next && !submitting) resetForm()
    onOpenChange(next)
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const trimmed = title.trim()
    if (!trimmed || !client || submitting) return

    const initialAgentSessions: AgentSessionRef[] = []
    for (const item of candidateSessions) {
      if (selectedKeys.has(item.key) && !item.disabledReason) {
        initialAgentSessions.push({
          device_id: item.session.device_id,
          session_id: item.session.id,
          display_name: item.session.title || undefined,
        })
      }
    }

    setSubmitting(true)
    setErrorText(null)
    try {
      const detail = await client.createRoom({
        title: trimmed,
        busyDeliveryPolicy: policy,
        initialAgentSessions,
      })
      await Promise.all([
        refreshRooms().catch(() => undefined),
        refreshRoomRoster(detail.room.id).catch(() => undefined),
      ])
      resetForm()
      onOpenChange(false)
      if (onCreated) onCreated(detail.room.id)
      else router.push(groupHref(detail.room.id))
    } catch (err) {
      const message = formatChatError(err, t)
      setErrorText(message)
      toast.error(message)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("groups.createTitle")}</DialogTitle>
          <DialogDescription>{t("groups.createSubtitle")}</DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-4">
          <div className="space-y-1.5">
            <label htmlFor="create-group-name" className="text-sm font-medium text-foreground">
              {t("groups.createNameLabel")}
            </label>
            <Input
              id="create-group-name"
              autoFocus
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t("groups.createNamePlaceholder")}
              maxLength={80}
              disabled={submitting}
            />
          </div>

          <div className="space-y-1.5">
            <span className="text-sm font-medium text-foreground">
              {t("groups.createPolicyLabel")}
            </span>
            <div className="grid grid-cols-3 gap-1.5">
              {POLICIES.map((p) => {
                const active = policy === p
                const label =
                  p === "queue"
                    ? t("groups.policyQueue")
                    : p === "defer"
                      ? t("groups.policyDefer")
                      : t("groups.policyInterrupt")
                return (
                  <button
                    key={p}
                    type="button"
                    disabled={submitting}
                    onClick={() => setPolicy(p)}
                    aria-pressed={active}
                    className={cn(
                      "rounded-xl border px-3 py-2 text-left text-xs font-medium transition-colors",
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
            <p className="text-xs text-muted-foreground">
              {policy === "queue"
                ? t("groups.policyQueueDesc")
                : policy === "defer"
                  ? t("groups.policyDeferDesc")
                  : t("groups.policyInterruptDesc")}
            </p>
          </div>

          <div className="space-y-1.5">
            <span className="text-sm font-medium text-foreground">
              {t("groups.createAgentsLabel")}
            </span>
            {candidateSessions.length === 0 ? (
              <p className="rounded-xl bg-card px-3.5 py-3 text-xs text-muted-foreground">
                {t("groups.createAgentsEmpty")}
              </p>
            ) : (
              <div className="max-h-52 space-y-1 overflow-y-auto overscroll-contain rounded-xl border border-border/70 bg-card/60 p-1.5">
                {candidateSessions.map((item) => {
                  const selected = selectedKeys.has(item.key)
                  const disabled = Boolean(item.disabledReason) || submitting
                  const swatch = resolveDeviceColor(item.session.device_id, item.deviceColor)
                  return (
                    <button
                      key={item.key}
                      type="button"
                      disabled={disabled}
                      data-session-choice={item.key}
                      onClick={() => toggleSelection(item.key)}
                      className={cn(
                        "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors",
                        disabled
                          ? "cursor-not-allowed opacity-55"
                          : selected
                            ? "bg-secondary text-foreground"
                            : "hover:bg-surface-hover/70"
                      )}
                    >
                      <span
                        className={cn(
                          "flex size-4 shrink-0 items-center justify-center rounded border",
                          selected
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-border-strong bg-background"
                        )}
                        aria-hidden="true"
                      >
                        {selected && <CheckIcon className="size-3" />}
                      </span>
                      <span className="relative flex size-4 shrink-0 items-center justify-center">
                        <AgentIcon agent={item.session.agent} className="size-4 text-foreground/85" />
                        <span
                          className={cn(
                            "absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-card",
                            swatch.dotClass
                          )}
                        />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium text-foreground">
                          {item.session.title || t("wb.untitled")}
                        </span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {item.disabledReason ? (
                            <span className="inline-flex items-center gap-1">
                              {item.encrypted && <LockIcon className="size-3 shrink-0" />}
                              <span>{item.disabledReason}</span>
                            </span>
                          ) : (
                            item.deviceName
                          )}
                        </span>
                      </span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          <div className="space-y-2 rounded-xl bg-card px-3.5 py-3 text-xs leading-relaxed text-muted-foreground">
            <p className="flex items-start gap-2">
              <CloudIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span>{t("groups.createCloudNotice")}</span>
            </p>
            {encryptionEnabled && (
              <p className="flex items-start gap-2 text-foreground-secondary">
                <ShieldAlertIcon className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
                <span>{t("groups.createSyncPinNotice")}</span>
              </p>
            )}
          </div>

          {errorText && (
            <p role="alert" className="text-xs text-destructive">
              {errorText}
            </p>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={submitting}
              onClick={() => handleOpenChange(false)}
            >
              {t("common.cancel")}
            </Button>
            <Button type="submit" disabled={!title.trim() || !client || submitting}>
              {submitting ? (
                <>
                  <Spinner className="size-4 text-primary-foreground" />
                  <span>{t("groups.creating")}</span>
                </>
              ) : (
                t("groups.createAction")
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
