"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { usePathname, useRouter } from "next/navigation"
import {
  ArrowUpIcon,
  LockIcon,
  PanelRightCloseIcon,
  PlusIcon,
  RefreshCwIcon,
  SlidersHorizontalIcon,
  SquareIcon,
  WrenchIcon,
  XIcon,
} from "lucide-react"
import { toast } from "sonner"

import { ThreadEnvContext, useThreadEnv, type ThreadEnv } from "@/components/conversation/env"
import { Markdown } from "@/components/conversation/markdown"
import { useI18n } from "@/components/i18n-provider"
import { Spinner } from "@/components/spinner"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@/components/ui/input-group"
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller"
import { OrchesIcon } from "@/components/workbench/orches-icon"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { useIsMobile } from "@/hooks/use-mobile"
import { driveRefHref } from "@/lib/drive/refs"
import { extractChatEntries, useAssistant } from "@/lib/state/assistant-context"
import { useWorkbench } from "@/lib/state/workbench-context"
import { cn } from "@/lib/utils"

/**
 * Orches conversation workspace (single-sidebar design):
 * Works online (with cloud sync & Tokens Anywhere) AND 100% offline on Local-First Desktop (BYOK + local VFS).
 */
export function AssistantPanel({
  compact = false,
  onClose,
  conversationId,
}: {
  compact?: boolean
  onClose?: () => void
  /** Route conversation id from `/orches/[conversationId]` when present. */
  conversationId?: string
}) {
  const { t } = useI18n()
  const isMobile = useIsMobile()
  const router = useRouter()
  const pathname = usePathname()
  const { openSettings } = useWorkbenchUi()
  const { activeAccount } = useWorkbench()
  const {
    activeConversation,
    activeConversationId,
    selectConversation,
    startNewConversation,
    running,
    streamingText,
    streamingThinking,
    sendMessage,
    stopRun,
    syncing,
    syncNow,
    encryptionEnabled,
    encryptionUnlocked,
    unlockEncryption,
    activeModel,
    tokensStatus,
  } = useAssistant()

  useEffect(() => {
    if (conversationId && conversationId !== activeConversationId) {
      selectConversation(conversationId)
    }
  }, [activeConversationId, conversationId, selectConversation])

  const [input, setInput] = useState("")
  const [unlockPass, setUnlockPass] = useState("")
  const [unlocking, setUnlocking] = useState(false)
  const formRef = useRef<HTMLFormElement>(null)

  const entries = useMemo(
    () => extractChatEntries(activeConversation?.messages ?? []),
    [activeConversation?.messages]
  )

  const baseEnv = useThreadEnv()
  const threadEnv = useMemo<ThreadEnv>(
    () => ({
      ...baseEnv,
      open: (target) => {
        if (target.kind === "drive") router.push(driveRefHref(target.ref))
        else if (target.kind === "url" && /^https?:/i.test(target.url))
          window.open(target.url, "_blank", "noopener,noreferrer")
      },
    }),
    [baseEnv, router]
  )

  const hasModel =
    Boolean(activeModel) &&
    Boolean(activeModel?.source === "tokens" ? activeAccount && tokensStatus?.key : activeModel?.apiKey)

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!unlockPass) return
    setUnlocking(true)
    try {
      await unlockEncryption(unlockPass)
      setUnlockPass("")
      toast.success(t("assistant.e2eeUnlock"))
    } catch {
      toast.error(t("assistant.wrongPassword"))
    } finally {
      setUnlocking(false)
    }
  }

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!input.trim() || running) return
    const text = input
    setInput("")
    try {
      await sendMessage(text)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
      setInput(text)
    }
  }

  const handleNewChat = async () => {
    const created = await startNewConversation()
    if (created && (pathname === "/orches" || pathname.startsWith("/orches/"))) {
      router.push(`/orches/${encodeURIComponent(created.id)}`)
    }
  }

  const offlineLocal = !activeAccount

  return (
    <ThreadEnvContext.Provider value={threadEnv}>
      <div className="flex h-full min-h-0 flex-col">
        {/* Clean single header strip (no duplicate tabs or inner sidebar) */}
        <div
          className={cn(
            "desktop-drag flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border",
            compact ? "px-3" : "px-5"
          )}
        >
          <div className="flex min-w-0 items-center gap-2">
            <OrchesIcon className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate text-sm font-medium text-foreground">
              {activeConversation?.title ?? t("assistant.title")}
            </span>
            {offlineLocal && (
              <Badge variant="secondary" className="text-xs text-muted-foreground">
                {t("assistant.offlineLocalOnly")}
              </Badge>
            )}
            {encryptionEnabled && (
              <Badge variant="secondary" className="gap-1 text-xs text-muted-foreground">
                <LockIcon className="size-3" />
                {encryptionUnlocked ? "E2EE" : t("assistant.e2eeLock")}
              </Badge>
            )}
          </div>
          <div className="flex items-center gap-1">
            {!offlineLocal && (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t("assistant.syncNow")}
                title={t("assistant.syncNow")}
                onClick={() => void syncNow()}
                disabled={syncing}
              >
                <RefreshCwIcon className={cn("size-4", syncing && "animate-spin")} />
              </Button>
            )}
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t("assistant.configureModel")}
              title={t("assistant.configureModel")}
              onClick={() => openSettings("orches")}
            >
              <SlidersHorizontalIcon className="size-4" />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t("assistant.newChat")}
              title={t("assistant.newChat")}
              onClick={() => void handleNewChat()}
            >
              <PlusIcon className="size-4" />
            </Button>
            {onClose && (
              <Button variant="ghost" size="icon-sm" aria-label={t("shell.closeOrches")} onClick={onClose}>
                {isMobile ? <XIcon className="size-4" /> : <PanelRightCloseIcon className="size-4" />}
              </Button>
            )}
          </div>
        </div>

        {/* Locked E2EE unlock banner */}
        {encryptionEnabled && !encryptionUnlocked && (
          <form
            onSubmit={handleUnlock}
            className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-card px-4 py-3"
          >
            <LockIcon className="size-4 shrink-0 text-muted-foreground" />
            <span className="text-xs text-muted-foreground">{t("assistant.e2eeLockedBanner")}</span>
            <div className="ml-auto flex items-center gap-2">
              <Input
                type="password"
                autoComplete="current-password"
                value={unlockPass}
                onChange={(e) => setUnlockPass(e.target.value)}
                placeholder={t("signIn.passwordPlaceholder")}
                className="h-8 w-44 text-xs"
              />
              <Button type="submit" size="sm" disabled={!unlockPass || unlocking}>
                {unlocking ? t("common.loading") : t("assistant.e2eeUnlock")}
              </Button>
            </div>
          </form>
        )}

        {/* Messages area with MessageScroller scroll anchoring */}
        <MessageScroller className="min-h-0 flex-1">
          <MessageScrollerViewport className="px-4 py-5">
            <MessageScrollerContent className={cn("mx-auto flex flex-col gap-5", compact ? "max-w-none" : "max-w-3xl")}>
              {!hasModel ? (
                <div className="mx-auto my-12 w-full max-w-md space-y-3 rounded-card bg-card p-6 text-center">
                  <OrchesIcon className="mx-auto size-7 stroke-[1.5] text-muted-foreground" />
                  <h3 className="text-base font-semibold text-foreground">{t("assistant.noModelTitle")}</h3>
                  <p className="text-sm text-muted-foreground">{t("assistant.noModelDesc")}</p>
                  <div className="pt-1">
                    <Button size="sm" onClick={() => openSettings("orches")}>
                      {t("assistant.configureModel")}
                    </Button>
                  </div>
                </div>
              ) : entries.length === 0 && !running ? (
                <div className="space-y-2 py-20 text-center">
                  <OrchesIcon className="mx-auto size-8 stroke-[1.5] text-muted-foreground" />
                  <p className="font-heading text-lg font-semibold text-foreground">{t("assistant.title")}</p>
                  <p className="mx-auto max-w-md text-sm text-muted-foreground">{t("assistant.subtitle")}</p>
                </div>
              ) : (
                <>
                  {entries.map((entry, idx) => (
                    <MessageScrollerItem
                      key={`${entry.timestamp}-${idx}`}
                      scrollAnchor={entry.role === "user"}
                      className={cn("flex flex-col gap-1.5", entry.role === "user" && "items-end")}
                    >
                      {entry.role === "user" ? (
                        <div className="max-w-[85%] rounded-2xl bg-secondary px-4 py-2.5 text-reading whitespace-pre-wrap text-foreground">
                          {entry.text}
                        </div>
                      ) : entry.role === "tool" ? (
                        <div className="rounded-xl bg-card px-3.5 py-2 text-xs text-muted-foreground">
                          <div className="mb-1 flex items-center gap-1.5 font-medium text-foreground-secondary">
                            <WrenchIcon className="size-3.5" />
                            <span>{entry.toolName}</span>
                          </div>
                          <pre className="max-h-40 overflow-auto font-mono text-xs whitespace-pre-wrap">
                            {entry.text}
                          </pre>
                        </div>
                      ) : (
                        <div className="space-y-2 text-reading">
                          {entry.thinking && (
                            <details className="rounded-xl bg-card px-3.5 py-2 text-xs text-muted-foreground">
                              <summary className="cursor-pointer font-medium">{t("assistant.reasoning")}</summary>
                              <div className="mt-2 whitespace-pre-wrap">{entry.thinking}</div>
                            </details>
                          )}
                          {entry.text && <Markdown>{entry.text}</Markdown>}
                        </div>
                      )}
                    </MessageScrollerItem>
                  ))}

                  {running && (
                    <MessageScrollerItem className="space-y-2 text-reading">
                      {streamingThinking && (
                        <div className="rounded-xl bg-card px-3.5 py-2 text-xs whitespace-pre-wrap text-muted-foreground">
                          {streamingThinking}
                        </div>
                      )}
                      {streamingText ? (
                        <Markdown streaming>{streamingText}</Markdown>
                      ) : (
                        <div className="flex items-center gap-2 text-xs text-muted-foreground">
                          <Spinner className="size-3.5" />
                          <span>{t("common.loading")}</span>
                        </div>
                      )}
                    </MessageScrollerItem>
                  )}
                </>
              )}
            </MessageScrollerContent>
          </MessageScrollerViewport>
          <MessageScrollerButton />
        </MessageScroller>

        {/* Composer + Spec §2.4 runtime disclosure */}
        <div className="shrink-0 border-t border-border px-4 pt-3 pb-2.5">
          <form
            ref={formRef}
            onSubmit={handleSend}
            className={cn("mx-auto space-y-1.5", compact ? "max-w-none" : "max-w-3xl")}
          >
            <InputGroup className="bg-card">
              <InputGroupTextarea
                value={input}
                onChange={(e) => setInput(e.target.value)}
                disabled={!hasModel}
                placeholder={t("assistant.placeholder")}
                className="max-h-40 p-3 text-sm"
                onKeyDown={(e) => {
                  if (
                    e.key === "Enter" &&
                    !e.shiftKey &&
                    !e.nativeEvent.isComposing &&
                    e.nativeEvent.keyCode !== 229
                  ) {
                    e.preventDefault()
                    formRef.current?.requestSubmit()
                  }
                }}
              />
              <InputGroupAddon align="block-end">
                {activeModel && (
                  <button
                    type="button"
                    onClick={() => openSettings("orches")}
                    className="truncate rounded-full px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
                  >
                    {activeModel.modelName ?? activeModel.model}
                  </button>
                )}
                {running ? (
                  <InputGroupButton
                    type="button"
                    size="icon-sm"
                    variant="outline"
                    className="ml-auto rounded-full"
                    aria-label={t("assistant.stopLabel")}
                    onClick={stopRun}
                  >
                    <SquareIcon className="fill-current" />
                  </InputGroupButton>
                ) : (
                  <InputGroupButton
                    type="submit"
                    size="icon-sm"
                    variant="default"
                    className="ml-auto rounded-full aria-disabled:pointer-events-none aria-disabled:opacity-50"
                    aria-disabled={!hasModel || !input.trim()}
                    aria-label={t("assistant.sendLabel")}
                  >
                    <ArrowUpIcon />
                  </InputGroupButton>
                )}
              </InputGroupAddon>
            </InputGroup>
            <p className="text-center text-xs text-muted-foreground/80">{t("assistant.tabRuntimeNote")}</p>
          </form>
        </div>
      </div>
    </ThreadEnvContext.Provider>
  )
}
