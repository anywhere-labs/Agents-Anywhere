"use client"

/**
 * Add Agent Conversation modal (`AddGroupAgentDialog`).
 *
 * Filters & grays out E2EE device sessions, sessions already in this room, and sessions
 * bound to another active group, with clear plain-language labels.
 */

import { useMemo, useState } from "react"
import { CheckIcon, LockIcon } from "lucide-react"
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
import type { Participant } from "@/lib/chat/chat-types"
import { useWorkbench } from "@/lib/state/workbench-context"
import { cn } from "@/lib/utils"
import { formatChatError } from "./group-status-helpers"

export interface AddGroupAgentDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  participants: readonly Participant[]
  onAdd: (params: {
    deviceId: string
    sessionId: string
    handle?: string | null
    displayName?: string | null
  }) => Promise<void>
}

export function AddGroupAgentDialog({
  open,
  onOpenChange,
  participants,
  onAdd,
}: AddGroupAgentDialogProps) {
  const { t } = useI18n()
  const { boundSessionKeys } = useChatRooms()
  const { devices, deviceTrusts, sessions } = useWorkbench()

  const [query, setQuery] = useState("")
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [handle, setHandle] = useState("")
  const [displayName, setDisplayName] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)

  const inThisRoomKeys = useMemo(() => {
    const set = new Set<string>()
    for (const p of participants) {
      if (p.removed_at == null && p.subject.type === "aap_session" && p.subject.aap_session) {
        set.add(sessionBindingKey(p.subject.aap_session.device_id, p.subject.aap_session.session_id))
      }
    }
    return set
  }, [participants])

  const deviceById = useMemo(() => new Map(devices.map((d) => [d.id, d])), [devices])

  const candidates = useMemo(() => {
    const q = query.trim().toLowerCase()
    return sessions
      .filter((s) => !s.archived)
      .map((s) => {
        const dev = deviceById.get(s.device_id)
        const encrypted = dev ? isDeviceEncrypted(dev, deviceTrusts[dev.id]) : false
        const key = sessionBindingKey(s.device_id, s.id)
        const inThisRoom = inThisRoomKeys.has(key)
        const inOtherRoom = !inThisRoom && boundSessionKeys.has(key)
        const disabledReason = encrypted
          ? t("groups.sessionDisabledE2ee")
          : inThisRoom
            ? t("groups.sessionDisabledInThisRoom")
            : inOtherRoom
              ? t("groups.sessionDisabledBound")
              : null
        return {
          key,
          session: s,
          deviceName: dev?.name ?? s.device_id,
          deviceColor: dev?.color ?? null,
          encrypted,
          disabledReason,
        }
      })
      .filter((item) => {
        if (!q) return true
        const hay = `${item.session.title ?? ""} ${item.deviceName} ${item.session.agent} ${item.session.cwd ?? ""}`.toLowerCase()
        return hay.includes(q)
      })
      .sort((a, b) => {
        const ad = a.disabledReason ? 1 : 0
        const bd = b.disabledReason ? 1 : 0
        if (ad !== bd) return ad - bd
        return b.session.updated_at.localeCompare(a.session.updated_at)
      })
  }, [boundSessionKeys, deviceById, deviceTrusts, inThisRoomKeys, query, sessions, t])

  const selectedCandidate = useMemo(
    () => candidates.find((c) => c.key === selectedKey && !c.disabledReason) ?? null,
    [candidates, selectedKey]
  )

  const reset = () => {
    setQuery("")
    setSelectedKey(null)
    setHandle("")
    setDisplayName("")
    setErrorText(null)
  }

  const handleOpenChange = (next: boolean) => {
    if (!next && !submitting) reset()
    onOpenChange(next)
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!selectedCandidate || submitting) return
    setSubmitting(true)
    setErrorText(null)
    try {
      await onAdd({
        deviceId: selectedCandidate.session.device_id,
        sessionId: selectedCandidate.session.id,
        handle: handle.trim() || undefined,
        displayName: displayName.trim() || selectedCandidate.session.title || undefined,
      })
      reset()
      onOpenChange(false)
    } catch (err) {
      const msg = formatChatError(err, t)
      setErrorText(msg)
      toast.error(msg)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("groups.addAgentTitle")}</DialogTitle>
          <DialogDescription>{t("groups.addAgentSubtitle")}</DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3.5">
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("groups.addAgentSearchPlaceholder")}
            disabled={submitting}
          />

          <div className="max-h-56 space-y-1 overflow-y-auto overscroll-contain rounded-xl border border-border/70 bg-card/60 p-1.5">
            {candidates.length === 0 ? (
              <p className="px-3 py-4 text-center text-xs text-muted-foreground">
                {t("groups.createAgentsEmpty")}
              </p>
            ) : (
              candidates.map((item) => {
                const selected = item.key === selectedKey
                const disabled = Boolean(item.disabledReason) || submitting
                const swatch = resolveDeviceColor(item.session.device_id, item.deviceColor)
                return (
                  <button
                    key={item.key}
                    type="button"
                    disabled={disabled}
                    data-add-agent-choice={item.key}
                    onClick={() => setSelectedKey(item.key)}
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
                        "flex size-4 shrink-0 items-center justify-center rounded-full border",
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
              })
            )}
          </div>

          {selectedCandidate && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label htmlFor="add-agent-handle" className="text-xs font-medium text-foreground">
                  {t("groups.addAgentHandleLabel")}
                </label>
                <Input
                  id="add-agent-handle"
                  value={handle}
                  onChange={(e) => setHandle(e.target.value)}
                  placeholder={t("groups.addAgentHandlePlaceholder")}
                  disabled={submitting}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="add-agent-display-name" className="text-xs font-medium text-foreground">
                  {t("groups.addAgentDisplayNameLabel")}
                </label>
                <Input
                  id="add-agent-display-name"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder={selectedCandidate.session.title || t("wb.untitled")}
                  disabled={submitting}
                />
              </div>
            </div>
          )}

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
            <Button type="submit" disabled={!selectedCandidate || submitting}>
              {submitting ? (
                <>
                  <Spinner className="size-4 text-primary-foreground" />
                  <span>{t("groups.addingAgent")}</span>
                </>
              ) : (
                t("groups.addAgentAction")
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
