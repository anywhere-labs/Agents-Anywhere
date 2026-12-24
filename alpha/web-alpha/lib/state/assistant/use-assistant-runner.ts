"use client"

/**
 * Per-conversation Orches run execution: draft promotion, Pi Lite tool-calling turns,
 * tool confirmation handshakes, retry/rewind, and abort handling.
 */

import {
  useCallback,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react"
import { toast } from "sonner"

import { computeConversationHash } from "@/lib/assistant/crypto"
import { isOrchesLocalMcpEnabled, resolveOrchesLocalMcpServer } from "@/lib/assistant/local-mcp"
import {
  clearMatchedPendingConfirm,
  commitOrchesTurnResult,
  matchPendingToolConfirm,
  type OrchesRunController,
} from "@/lib/assistant/run-lifecycle"
import type { AssistantApprovalMode, AssistantModelChoice } from "@/lib/assistant/runtime"
import { newConversationId } from "@/lib/assistant/sync"
import { buildOrchesSystemPrompt } from "@/lib/assistant/system-prompt"
import {
  classifyAndSanitizeTurn,
  extractAssistantSummary,
  hasMeaningfulTurnOutput,
  upsertConversationConnection,
} from "@/lib/assistant/timeline-adapter"
import type { AssistantVfsManager } from "@/lib/assistant/vfs"
import {
  clearOrchesRunInterrupted,
  markOrchesRunInterrupted,
} from "@/lib/notifications/dispatcher"
import { getDesktopBridge, type DesktopStateSnapshot } from "@/lib/platform/desktop"
import type { OrchesSelectableModel } from "@/lib/providers/gateway"
import {
  vault,
  type AssistantMcpServerConfig,
  type LocalAssistantConversation,
  type OrchesConversationSettings,
  type StoredAccountSession,
  type UserPreferences,
} from "@/lib/storage/idb"
import type { AssistantTokensView } from "@/lib/types/v3"
import { titleFromMessage } from "@/lib/workbench/title"

import {
  DRAFT_RUN_ID,
  readUserMessageText,
  type AssistantTranslate,
  type ConversationRunState,
  type SendMessageOptions,
  type SendMessageResult,
} from "./types"

export interface UseAssistantRunnerOptions {
  activeAccount: StoredAccountSession | null
  effectiveAccountId: string | null
  desktopState: DesktopStateSnapshot | null
  preferences: UserPreferences
  approvalMode: AssistantApprovalMode
  tokensStatus: AssistantTokensView | null
  orchesSelectableModels: OrchesSelectableModel[]
  conversationsRef: MutableRefObject<LocalAssistantConversation[]>
  setConversations: Dispatch<SetStateAction<LocalAssistantConversation[]>>
  activeConvIdRef: MutableRefObject<string | null>
  setActiveConversationId: Dispatch<SetStateAction<string | null>>
  runsById: Record<string, ConversationRunState>
  setRunsById: Dispatch<SetStateAction<Record<string, ConversationRunState>>>
  runsRef: MutableRefObject<Record<string, ConversationRunState>>
  runControllerRef: MutableRefObject<OrchesRunController>
  setDraftError: Dispatch<SetStateAction<string | null>>
  encryptionEnabledRef: MutableRefObject<boolean>
  makeVfs: () => AssistantVfsManager | null
  refreshVfs: () => Promise<void>
  ensureBuiltInCloudMcp: (servers: AssistantMcpServerConfig[]) => Promise<AssistantMcpServerConfig[]>
  pushNonBlocking: (conv: LocalAssistantConversation) => void
  maybeGenerateAutoTitle: (
    conversationId: string,
    choice: AssistantModelChoice,
    userMessage: string,
    assistantSummary: string
  ) => void
  deleteConversation: (id: string) => Promise<void>
  refreshTokens: () => Promise<void>
  t: AssistantTranslate
}

export function useAssistantRunner({
  activeAccount,
  effectiveAccountId,
  desktopState,
  preferences,
  approvalMode,
  tokensStatus,
  orchesSelectableModels,
  conversationsRef,
  setConversations,
  activeConvIdRef,
  setActiveConversationId,
  runsById,
  setRunsById,
  runsRef,
  runControllerRef,
  setDraftError,
  encryptionEnabledRef,
  makeVfs,
  refreshVfs,
  ensureBuiltInCloudMcp,
  pushNonBlocking,
  maybeGenerateAutoTitle,
  deleteConversation,
  refreshTokens,
  t,
}: UseAssistantRunnerOptions) {
  const stopRun = useCallback(
    (conversationId?: string | null) => {
      const key =
        conversationId === undefined
          ? (activeConvIdRef.current ?? DRAFT_RUN_ID)
          : (conversationId ?? DRAFT_RUN_ID)
      markOrchesRunInterrupted(key)
      const pending = runsRef.current[key]?.pendingConfirm
      if (pending) {
        pending.resolve(false)
      }
      runControllerRef.current.stopRun(key)
    },
    [activeConvIdRef, runControllerRef, runsRef]
  )

  const answerToolConfirm = useCallback(
    (
      allowed: boolean,
      conversationId?: string | null,
      requestId?: string | null,
      runId?: string | null
    ) => {
      const targetConvId = conversationId !== undefined ? conversationId : activeConvIdRef.current
      const confirm = matchPendingToolConfirm(runsRef.current, {
        conversationId: targetConvId,
        requestId,
        runId,
      })
      if (!confirm) return
      confirm.resolve(allowed)
      setRunsById((prev) => clearMatchedPendingConfirm(prev, confirm))
    },
    [activeConvIdRef, runsRef, setRunsById]
  )

  const sendMessage = useCallback(
    async (text: string, options?: SendMessageOptions): Promise<SendMessageResult> => {
      const trimmed = text.trim()
      if (!trimmed || !effectiveAccountId) {
        return { outcome: "aborted", conversationId: options?.conversationId ?? null }
      }

      const modelPref = preferences.assistantModel
      const liveProfileMatch =
        modelPref?.source === "byok"
          ? (orchesSelectableModels.find(
              (m) =>
                (modelPref.byokId && m.profileId === modelPref.byokId && m.id === modelPref.model) ||
                (m.baseUrl === modelPref.baseUrl.replace(/\/+$/, "") && m.id === modelPref.model)
            ) ?? null)
          : null
      const effectiveFormat = liveProfileMatch?.format ?? modelPref?.format
      const effectiveBaseUrl = liveProfileMatch?.baseUrl ?? modelPref?.baseUrl
      const apiKey =
        modelPref?.source === "tokens"
          ? (tokensStatus?.key ?? "")
          : (liveProfileMatch?.apiKey || modelPref?.apiKey || "")
      if (!modelPref || !effectiveFormat || !effectiveBaseUrl || !apiKey) {
        const msg = t("assistant.noModelTitle")
        return {
          outcome: "error",
          conversationId: options?.conversationId ?? null,
          error: msg,
          restoredInput: trimmed,
        }
      }

      const explicitId =
        options && "conversationId" in options ? (options.conversationId ?? null) : activeConvIdRef.current
      const existingConv = explicitId ? (conversationsRef.current.find((c) => c.id === explicitId) ?? null) : null
      const initialRunKey = existingConv ? existingConv.id : DRAFT_RUN_ID
      if (runsRef.current[initialRunKey]?.running) {
        return { outcome: "aborted", conversationId: existingConv?.id ?? null }
      }

      if (!existingConv) setDraftError(null)

      const priorMessages = existingConv ? existingConv.messages.filter((m) => m && m.role !== "system") : []
      const priorCount = priorMessages.length
      const isFirstTurn = priorCount === 0
      const userMsg: Record<string, unknown> = {
        role: "user",
        content: [{ type: "text", text: trimmed }],
        timestamp: Date.now(),
      }
      const initialLiveMessages = [...priorMessages, userMsg]
      let activeTitle = existingConv
        ? existingConv.title
        : (titleFromMessage(trimmed) ?? t("wb.untitled"))
      let toolSetTitle = false

      const runHandle = runControllerRef.current.beginRun(effectiveAccountId, initialRunKey)
      const abort = runHandle.abort
      let currentKey = initialRunKey
      const promo: {
        conv: LocalAssistantConversation | null
        promise: Promise<void> | null
      } = { conv: existingConv, promise: null }
      let pendingSettings: Record<string, unknown> = {
        ...(existingConv?.settings ?? {}),
        model: modelPref.model,
        format: modelPref.format,
        thinking: modelPref.thinking,
        ...(!existingConv ? { titleSource: "placeholder" as const } : {}),
      }

      const clearOwnRunSlot = (key: string) => {
        if (!runControllerRef.current.isCurrentAccountEpoch(runHandle.accountId, runHandle.accountEpoch)) {
          return
        }
        setRunsById((prev) => {
          if (prev[key]?.runId !== runHandle.runId) return prev
          const next = { ...prev }
          delete next[key]
          return next
        })
      }

      clearOrchesRunInterrupted(currentKey)
      options?.onAccepted?.()
      setRunsById((prev) => ({
        ...prev,
        [currentKey]: {
          runId: runHandle.runId,
          running: true,
          liveMessages: initialLiveMessages,
          streamingMessage: null,
          pendingToolCalls: new Set(),
          pendingConfirm: null,
          error: null,
        },
      }))

      const promoteDraftIfNeeded = (snapshotMessages: Record<string, unknown>[]) => {
        if (promo.conv) return
        if (!runControllerRef.current.canCommitRun(runHandle)) return
        const newId = newConversationId()
        if (!runControllerRef.current.promoteRun(runHandle, newId)) return
        const created: LocalAssistantConversation = {
          key: `${effectiveAccountId}::${newId}`,
          accountId: effectiveAccountId,
          id: newId,
          title: activeTitle,
          updatedAt: Date.now(),
          hash: `pending_${newId}`,
          syncedHash: null,
          encrypted: Boolean(activeAccount) && encryptionEnabledRef.current,
          messages: snapshotMessages,
          settings: pendingSettings,
        }
        promo.conv = created
        const oldKey = currentKey
        currentKey = newId
        clearOrchesRunInterrupted(newId)

        setConversations((prev) => [created, ...prev.filter((c) => c.id !== newId)])
        setActiveConversationId(newId)
        setRunsById((prev) => {
          const next = { ...prev }
          const existingRun = next[oldKey]
          delete next[oldKey]
          if (existingRun && existingRun.runId === runHandle.runId) {
            next[newId] = {
              ...existingRun,
              pendingConfirm: existingRun.pendingConfirm
                ? { ...existingRun.pendingConfirm, conversationId: newId }
                : null,
            }
          }
          return next
        })
        options?.onPromoted?.(newId)

        promo.promise = (async () => {
          if (!runControllerRef.current.canCommitRun(runHandle, newId)) return
          const hash = await computeConversationHash(created.title, created.messages, created.settings)
          if (!runControllerRef.current.canCommitRun(runHandle, newId)) return
          const withHash: LocalAssistantConversation = { ...created, hash }
          promo.conv = withHash
          await vault.saveAssistantConversation(withHash, {
            shouldWrite: () => runControllerRef.current.canCommitRun(runHandle, newId),
          })
        })()
      }

      const choice: AssistantModelChoice = {
        format: effectiveFormat,
        baseUrl: effectiveBaseUrl,
        model: modelPref.model,
        apiKey,
        name: liveProfileMatch?.name ?? modelPref.modelName,
        thinking: modelPref.thinking,
        webSearch: modelPref.webSearch,
      }

      let rawMessages: Record<string, unknown>[] = initialLiveMessages
      let agentErrorMessage: string | null = null
      let thrownError: string | null = null

      try {
        // Dynamically lazy-load Pi Lite runtime only when actually chatting!
        const { createPiLiteAgent } = await import("@/lib/assistant/runtime")
        const vfs = makeVfs() ?? undefined
        const isSignedIn = Boolean(activeAccount || desktopState?.status?.logged_in)
        let effectiveMcpServers = [...preferences.assistantMcpServers]
        let localDeviceName: string | null = null
        if (isSignedIn) {
          effectiveMcpServers = await ensureBuiltInCloudMcp(effectiveMcpServers)
        } else if (isOrchesLocalMcpEnabled(preferences, desktopState?.status, false)) {
          const resolvedLocalDeviceName = desktopState?.status?.device_name || t("desktop.thisComputer")
          localDeviceName = resolvedLocalDeviceName
          const localSrv = await resolveOrchesLocalMcpServer(getDesktopBridge(), resolvedLocalDeviceName)
          if (localSrv) {
            effectiveMcpServers.unshift(localSrv)
          }
        }
        const systemPrompt = buildOrchesSystemPrompt({
          mcpServers: effectiveMcpServers,
          hasVfs: Boolean(vfs),
          hasJsRun: Boolean(vfs && preferences.assistantExperimental.jsExecution),
          approvalMode,
          localDeviceName,
        })
        const { agent, mcpErrors } = await createPiLiteAgent({
          choice,
          systemPrompt,
          messages: priorMessages as never,
          vfs,
          mcpServers: effectiveMcpServers,
          approvalMode,
          experimental: { jsExecution: preferences.assistantExperimental.jsExecution },
          onWorkspaceChanged: () => void refreshVfs(),
          onSetTitle: isFirstTurn
            ? (nextTitle) => {
                if (!runControllerRef.current.canCommitRun(runHandle, promo.conv?.id)) return
                // Respect manual rename if the user already edited the title mid-turn.
                const curInState = promo.conv
                  ? conversationsRef.current.find((c) => c.id === promo.conv!.id)
                  : null
                if (
                  curInState?.settings &&
                  (curInState.settings as OrchesConversationSettings).titleSource === "user"
                ) {
                  return
                }
                activeTitle = nextTitle
                toolSetTitle = true
                pendingSettings = { ...pendingSettings, titleSource: "auto" }
                if (promo.conv) {
                  const targetId = promo.conv.id
                  promo.conv = { ...promo.conv, title: nextTitle, settings: pendingSettings }
                  setConversations((prev) =>
                    prev.map((c) => (c.id === targetId ? { ...c, title: nextTitle, settings: pendingSettings } : c))
                  )
                }
              }
            : undefined,
          onAaDeviceSession: (hit) => {
            if (!runControllerRef.current.canCommitRun(runHandle, promo.conv?.id)) return
            pendingSettings = upsertConversationConnection(pendingSettings, {
              device_id: hit.deviceId,
              session_id: hit.sessionId,
              title: hit.title,
              created_by: "auto",
            })
            if (promo.conv) {
              const targetId = promo.conv.id
              setConversations((prev) =>
                prev.map((c) => (c.id === targetId ? { ...c, settings: pendingSettings } : c))
              )
            }
          },
          confirm: (call) =>
            new Promise<boolean>((resolve) => {
              if (abort.signal.aborted || !runControllerRef.current.canCommitRun(runHandle, promo.conv?.id)) {
                resolve(false)
                return
              }
              let settled = false
              const settle = (allowed: boolean) => {
                if (settled) return
                settled = true
                abort.signal.removeEventListener("abort", onAbort)
                resolve(allowed)
              }
              const onAbort = () => settle(false)
              abort.signal.addEventListener("abort", onAbort, { once: true })
              const keyAtConfirm = currentKey
              setRunsById((prev) => {
                const cur = prev[keyAtConfirm]
                if (!cur || cur.runId !== runHandle.runId) {
                  settle(false)
                  return prev
                }
                return {
                  ...prev,
                  [keyAtConfirm]: {
                    ...cur,
                    pendingConfirm: {
                      ...call,
                      conversationId: keyAtConfirm,
                      runId: runHandle.runId,
                      resolve: settle,
                    },
                  },
                }
              })
            }),
        })
        for (const failure of mcpErrors) {
          toast.warning(t("assistant.mcpUnavailable", { name: failure.server, message: failure.message }))
        }

        const syncLiveSnapshot = () => {
          if (!runControllerRef.current.canCommitRun(runHandle, promo.conv?.id)) return
          const nonSystem = (agent.state.messages as unknown as Record<string, unknown>[]).filter(
            (m) => m && m.role !== "system"
          )
          const streaming = (agent.state.streamingMessage as unknown as Record<string, unknown> | undefined) ?? null
          const pendingTools = new Set(agent.state.pendingToolCalls)

          // Promote draft conversation on first meaningful assistant output (text, thinking, or tool call).
          if (!promo.conv && hasMeaningfulTurnOutput(nonSystem, priorCount, streaming)) {
            promoteDraftIfNeeded(nonSystem)
          }

          if (!runControllerRef.current.canCommitRun(runHandle, promo.conv?.id)) return
          const liveKey = currentKey
          setRunsById((prev) => {
            const cur = prev[liveKey]
            if (!cur || cur.runId !== runHandle.runId) return prev
            return {
              ...prev,
              [liveKey]: {
                ...cur,
                running: true,
                liveMessages: nonSystem,
                streamingMessage: streaming,
                pendingToolCalls: pendingTools,
              },
            }
          })
        }

        agent.subscribe(() => {
          syncLiveSnapshot()
        })

        if (abort.signal.aborted) {
          agent.abort()
        } else {
          abort.signal.addEventListener("abort", () => agent.abort(), { once: true })
          await agent.prompt(trimmed)
        }

        rawMessages = (agent.state.messages as unknown as Record<string, unknown>[]) ?? initialLiveMessages
        agentErrorMessage = agent.state.errorMessage ?? null
      } catch (err) {
        if (!abort.signal.aborted) {
          thrownError = err instanceof Error ? err.message : String(err)
        }
      } finally {
        runControllerRef.current.finishRun(runHandle)
        if (promo.promise) await promo.promise.catch(() => undefined)
      }

      // If the conversation was deleted OR the user left/switched accounts during this run,
      // forbid ALL commits: never persist to IDB, never re-insert into React state, never cloud-sync.
      if (!runControllerRef.current.canCommitRun(runHandle, promo.conv?.id)) {
        clearOwnRunSlot(currentKey)
        return { outcome: "aborted", conversationId: null }
      }

      const outcome = classifyAndSanitizeTurn(
        rawMessages,
        priorCount,
        thrownError ?? agentErrorMessage,
        abort.signal.aborted
      )

      // Auto-refresh Tokens status when a Tokens-backed request hits 401/403.
      if (
        outcome.status === "error" &&
        modelPref.source === "tokens" &&
        outcome.errorMessage &&
        /\b401\b|\b403\b|unauthoriz|invalid.*key|revoked/i.test(outcome.errorMessage)
      ) {
        void refreshTokens()
      }

      // Case 1: Brand-new draft never produced any real output (failed or aborted early) -> zero DB/sidebar pollution!
      if (!promo.conv && !outcome.hasOutput) {
        clearOwnRunSlot(currentKey)
        if (outcome.status === "error") {
          const errMsg = outcome.errorMessage ?? t("conv.turnFailed")
          setDraftError(errMsg)
          return { outcome: "error", conversationId: null, error: errMsg, restoredInput: trimmed }
        }
        return { outcome: "aborted", conversationId: null, restoredInput: trimmed }
      }

      // Case 2: Existing conversation aborted before producing any output -> cleanly restore input without dangling user message.
      if (existingConv && outcome.status === "aborted" && !outcome.hasOutput) {
        clearOwnRunSlot(existingConv.id)
        return { outcome: "aborted", conversationId: existingConv.id, restoredInput: trimmed }
      }

      // Case 3: Ensure draft with output is promoted (e.g., instant non-streaming response).
      if (!promo.conv) {
        promoteDraftIfNeeded(outcome.persistedMessages)
        if (promo.promise) await promo.promise.catch(() => undefined)
      }

      if (!promo.conv || !runControllerRef.current.canCommitRun(runHandle, promo.conv.id)) {
        clearOwnRunSlot(currentKey)
        return { outcome: "aborted", conversationId: null }
      }

      const targetConv = promo.conv
      let finalMergedSettings: Record<string, unknown> = pendingSettings

      const commitResult = await commitOrchesTurnResult({
        controller: runControllerRef.current,
        handle: runHandle,
        conversationId: targetConv.id,
        buildConversation: async () => {
          const latestInState = conversationsRef.current.find((c) => c.id === targetConv.id) ?? targetConv
          const userRenamed =
            latestInState.settings &&
            (latestInState.settings as OrchesConversationSettings).titleSource === "user"
          const finalTitle = userRenamed
            ? latestInState.title
            : toolSetTitle
              ? activeTitle
              : latestInState.title || activeTitle
          const mergedSettings: Record<string, unknown> = {
            ...(latestInState.settings ?? {}),
            ...pendingSettings,
            // Keep manual rename titleSource if the user renamed mid-turn!
            ...(userRenamed ? { titleSource: "user" } : {}),
          }
          finalMergedSettings = mergedSettings
          const finalHash = await computeConversationHash(finalTitle, outcome.persistedMessages, mergedSettings)
          return {
            ...latestInState,
            title: finalTitle,
            updatedAt: Date.now(),
            hash: finalHash,
            messages: outcome.persistedMessages,
            settings: mergedSettings,
          }
        },
        saveConversation: (conv, opts) => vault.saveAssistantConversation(conv, opts),
        commitToState: (completed) => {
          setConversations((prev) => [completed, ...prev.filter((c) => c.id !== completed.id)])
        },
        onAfterSave: async (completed) => {
          await refreshVfs()
          if (!runControllerRef.current.canCommitRun(runHandle, completed.id)) return
          setRunsById((prev) => {
            if (prev[completed.id] && prev[completed.id]!.runId !== runHandle.runId) return prev
            if (outcome.status === "error") {
              return {
                ...prev,
                [completed.id]: {
                  runId: runHandle.runId,
                  running: false,
                  liveMessages: undefined,
                  streamingMessage: null,
                  pendingToolCalls: new Set(),
                  pendingConfirm: null,
                  error: outcome.errorMessage ?? t("conv.turnFailed"),
                },
              }
            }
            const next = { ...prev }
            delete next[completed.id]
            return next
          })
        },
        // Decoupled non-blocking cloud sync — never turns a completed local turn into a send failure.
        pushCloud: (completed) => {
          pushNonBlocking(completed)
        },
      })

      if (!commitResult.committed) {
        clearOwnRunSlot(currentKey)
        return { outcome: "aborted", conversationId: null }
      }

      const completed = commitResult.conversation

      // Stage 2 async LLM auto-title after first successful turn.
      if (
        outcome.status === "ok" &&
        isFirstTurn &&
        (finalMergedSettings as OrchesConversationSettings).titleSource === "placeholder" &&
        runControllerRef.current.canCommitRun(runHandle, completed.id)
      ) {
        const assistantSummary = extractAssistantSummary(outcome.persistedMessages, priorCount)
        maybeGenerateAutoTitle(completed.id, choice, trimmed, assistantSummary)
      }

      if (outcome.status === "error") {
        return {
          outcome: "error",
          conversationId: completed.id,
          error: outcome.errorMessage ?? t("conv.turnFailed"),
        }
      }
      if (outcome.status === "aborted") {
        return { outcome: "aborted", conversationId: completed.id }
      }
      return { outcome: "completed", conversationId: completed.id }
    },
    [
      activeAccount,
      activeConvIdRef,
      approvalMode,
      conversationsRef,
      desktopState?.status,
      effectiveAccountId,
      encryptionEnabledRef,
      ensureBuiltInCloudMcp,
      makeVfs,
      maybeGenerateAutoTitle,
      orchesSelectableModels,
      preferences,
      pushNonBlocking,
      refreshTokens,
      refreshVfs,
      runControllerRef,
      runsRef,
      setActiveConversationId,
      setConversations,
      setDraftError,
      setRunsById,
      t,
      tokensStatus?.key,
    ]
  )

  const retryLastTurn = useCallback(
    async (conversationId: string): Promise<SendMessageResult> => {
      const conv = conversationsRef.current.find((c) => c.id === conversationId)
      if (!conv || runsRef.current[conversationId]?.running) {
        return { outcome: "aborted", conversationId }
      }
      const msgs = conv.messages.filter((m) => m && m.role !== "system")
      let lastUserIdx = -1
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i]?.role === "user") {
          lastUserIdx = i
          break
        }
      }
      if (lastUserIdx < 0) return { outcome: "aborted", conversationId }
      const promptText = readUserMessageText(msgs[lastUserIdx]!)
      if (!promptText.trim()) return { outcome: "aborted", conversationId }

      const { accountEpoch } = runControllerRef.current.getAccountScope()
      const truncated = msgs.slice(0, lastUserIdx)
      const nextHash = await computeConversationHash(conv.title, truncated, conv.settings)
      if (!runControllerRef.current.canCommitConversation(conv.accountId, accountEpoch, conversationId)) {
        return { outcome: "aborted", conversationId: null }
      }
      const updated: LocalAssistantConversation = {
        ...conv,
        messages: truncated,
        updatedAt: Date.now(),
        hash: nextHash,
      }
      const written = await vault.saveAssistantConversation(updated, {
        shouldWrite: () =>
          runControllerRef.current.canCommitConversation(conv.accountId, accountEpoch, conversationId),
      })
      if (
        !written ||
        !runControllerRef.current.canCommitConversation(conv.accountId, accountEpoch, conversationId)
      ) {
        return { outcome: "aborted", conversationId: null }
      }
      conversationsRef.current = conversationsRef.current.map((c) => (c.id === conversationId ? updated : c))
      setConversations((prev) => prev.map((c) => (c.id === conversationId ? updated : c)))

      return sendMessage(promptText, { conversationId })
    },
    [conversationsRef, runControllerRef, runsRef, sendMessage, setConversations]
  )

  const rewindBeforeMessage = useCallback(
    async (conversationId: string, userMessageIndex: number): Promise<string | null> => {
      const conv = conversationsRef.current.find((c) => c.id === conversationId)
      if (!conv || runsRef.current[conversationId]?.running) return null
      const msgs = conv.messages.filter((m) => m && m.role !== "system")
      const target = msgs[userMessageIndex]
      if (!target || target.role !== "user") return null
      const restored = readUserMessageText(target)
      const truncated = msgs.slice(0, userMessageIndex)
      if (truncated.length === 0) {
        // Rewinding before the very first message returns to clean draft state with no empty shell!
        await deleteConversation(conversationId)
        return restored
      }
      const { accountEpoch } = runControllerRef.current.getAccountScope()
      const nextHash = await computeConversationHash(conv.title, truncated, conv.settings)
      if (!runControllerRef.current.canCommitConversation(conv.accountId, accountEpoch, conversationId)) {
        return null
      }
      const updated: LocalAssistantConversation = {
        ...conv,
        messages: truncated,
        updatedAt: Date.now(),
        hash: nextHash,
      }
      const written = await vault.saveAssistantConversation(updated, {
        shouldWrite: () =>
          runControllerRef.current.canCommitConversation(conv.accountId, accountEpoch, conversationId),
      })
      if (
        !written ||
        !runControllerRef.current.canCommitConversation(conv.accountId, accountEpoch, conversationId)
      ) {
        return null
      }
      setConversations((prev) => prev.map((c) => (c.id === conversationId ? updated : c)))
      setRunsById((prev) => {
        if (!(conversationId in prev)) return prev
        const next = { ...prev }
        delete next[conversationId]
        return next
      })
      pushNonBlocking(updated)
      return restored
    },
    [conversationsRef, deleteConversation, pushNonBlocking, runControllerRef, runsRef, setConversations, setRunsById]
  )

  const getRunState = useCallback(
    (conversationId: string | null | undefined): ConversationRunState | null => {
      const key = conversationId ?? DRAFT_RUN_ID
      return runsById[key] ?? null
    },
    [runsById]
  )

  const clearDraftError = useCallback(() => setDraftError(null), [setDraftError])

  return {
    getRunState,
    clearDraftError,
    stopRun,
    answerToolConfirm,
    sendMessage,
    retryLastTurn,
    rewindBeforeMessage,
  }
}
