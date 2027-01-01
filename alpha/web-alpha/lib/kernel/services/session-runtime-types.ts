/**
 * Types & initial snapshot factory for the React-free per-session Cordis child Fiber runtime
 * (`mountSessionRuntime`).
 */

import type { Context, Fiber } from "cordis"

import type { CommandDescriptor, SelectionValue } from "@/lib/aap/web-client"
import type { SessionLayout, SessionLayoutTab, WorkbenchSessionMeta } from "@/lib/generated/device"
import type { ObservableStore, ReadonlyObservableStore } from "@/lib/kernel/store"
import type { TimelineStore } from "@/lib/timeline/store"
import type { CommandDescriptorView, Session, SessionState, WatchEvent } from "@/lib/types/v3"
import type { PanelTabSpec, PanelViewKind } from "@/lib/workbench/panel-tabs"

export interface SessionConnectError {
  readonly code: string
  readonly message: string
  readonly terminal?: boolean
}

export interface SessionLazyCommandsState {
  readonly status: "idle" | "loading" | "loaded" | "error"
  readonly commands: readonly CommandDescriptor[]
}

export interface SessionPanelSyncState {
  readonly tabs: readonly PanelTabSpec[]
  readonly activeId: string | null
}

export interface SessionRuntimeSnapshot {
  readonly scopeKey: string
  readonly deviceId: string
  readonly sessionId: string
  readonly connecting: boolean
  readonly reconnecting: boolean
  readonly reconnectAttempt: number
  readonly connectError: SessionConnectError | null
  readonly reloading: boolean
  readonly releasingLock: boolean
  readonly retryingTakeover: boolean
  readonly continuingWithProvider: boolean
  readonly imageRefreshEpoch: number
  readonly missingCwd: string | null
  readonly commandsState: SessionLazyCommandsState
  readonly panel: SessionPanelSyncState
}

export interface SessionWatchTarget {
  readonly transportReady: boolean
  readonly offline: boolean
  readonly paired: boolean
  readonly deviceKey: string
}

export interface SessionSummarySyncInput {
  readonly liveState?: SessionState
  readonly liveTitle?: string
  readonly liveBlockingCount: number
  readonly resolvedTitle: string
  readonly summaryState?: SessionState
  readonly summaryTitle?: string
  readonly hasSummary: boolean
}

export interface SessionReloadResult {
  readonly status: "ok" | "aborted" | "busy" | "error"
  readonly notice?: string
  readonly error?: unknown
}

export interface SessionReleaseLockResult {
  readonly status: "ok" | "aborted" | "busy" | "unsupported" | "error"
  readonly notice?: string
  readonly error?: unknown
}

export interface SessionPollLockedResult {
  readonly status: "unlocked" | "still_locked" | "aborted" | "skipped" | "error"
  readonly error?: unknown
}

export interface SessionContinueProviderResult {
  readonly status: "ok" | "aborted" | "skipped" | "error"
  readonly createdSession?: Session
  readonly error?: unknown
}

export interface SessionRuntimePorts {
  watchSession(signal: AbortSignal): AsyncIterable<WatchEvent>
  setSessionConfig(configId: string, value: SelectionValue): Promise<Session>
  reloadSession(opts?: { silent?: boolean }): Promise<{ session?: Session | null; notice?: string | null }>
  releaseSessionLock?(): Promise<{ session?: Session | null; notice?: string | null }>
  runContinueWithProvider(providerId: string): Promise<{ created_session?: Session | null }>
  getSessionCommands(): Promise<CommandDescriptor[]>
  markSessionRead(unread: boolean): Promise<unknown>
  openSessionTab(
    tab: SessionLayoutTab,
    opts?: { replaceTabId?: string; fallbackTabs?: readonly PanelTabSpec[] },
  ): Promise<WorkbenchSessionMeta>
  updateSessionTab(
    tabId: string,
    patch: { url?: string | null; title?: string | null; terminal_id?: string | null },
    opts?: { fallbackTabs?: readonly PanelTabSpec[] },
  ): Promise<WorkbenchSessionMeta>
  closeSessionTabs(
    tabIds: readonly string[],
    opts?: { fallbackTabs?: readonly PanelTabSpec[] },
  ): Promise<WorkbenchSessionMeta>
  reorderSessionTabs(
    orderedIds: readonly string[],
    opts?: { fallbackTabs?: readonly PanelTabSpec[] },
  ): Promise<WorkbenchSessionMeta>
  closeTerminal(terminalId: string): Promise<unknown>
  closeBrowserView(tabId: string): void
  patchLocalSessionMeta(patch: { unread?: boolean; title?: string; pinned?: boolean }): void
  refreshSessions(): Promise<void>
  invalidateDeviceCaches(): void
  onPanelOpenRequested?: (open: boolean) => void
  onLockedSessionUnlocked?: () => void
  revokeObjectUrl?: (url: string) => void
  /** Overridable timings for deterministic unit testing. */
  readonly timings?: {
    readonly healthyWatchResetMs?: number
    readonly firstEventTimeoutMs?: number
    readonly watchBackoffMs?: (attempt: number) => number
    readonly summaryFallbackMs?: number
    readonly lockedPollMs?: number
    readonly browserMetaDebounceMs?: number
  }
}

export interface SessionRuntimeConfig {
  readonly deviceId: string
  readonly sessionId: string
  readonly initialRemoteLayout: SessionLayout | null
  readonly ports: SessionRuntimePorts
  readonly timeline?: TimelineStore
  readonly store?: ObservableStore<SessionRuntimeSnapshot>
}

export interface SessionPanelSyncApi {
  syncCanSync(canSync: boolean): void
  applyAuthoritativeLayout(
    nextLayout: SessionLayout,
    opts?: { force?: boolean; preferredActive?: (remoteTabs: PanelTabSpec[]) => string | null },
  ): void
  setLocalFocus(nextActive: string | null, opts?: { open?: boolean; tabs?: PanelTabSpec[] }): void
  openView(kind: PanelViewKind): void
  addBlankTab(): void
  closeTab(id: string): void
  closeTabs(ids: readonly string[]): void
  reorderTabs(orderedIds: readonly string[]): void
  openBrowserUrl(url: string): void
  setBrowserMeta(tabId: string, patch: { url?: string; title?: string }): void
  setTerminalId(tabId: string, terminalId: string | null): void
  openPath(path: string, line?: number, cwd?: string): void
  openSubagent(subagentId: string, title?: string): void
}

export interface MountedSessionRuntime {
  readonly scopeKey: string
  readonly deviceId: string
  readonly sessionId: string
  readonly fiber: Fiber
  readonly ctx: Context
  readonly signal: AbortSignal
  /** Resolves once Cordis v4 transitions this child Fiber from PENDING to ACTIVE (or settles on early dispose). */
  readonly ready: Promise<void>
  readonly timeline: TimelineStore
  readonly store: ReadonlyObservableStore<SessionRuntimeSnapshot>
  readonly panel: SessionPanelSyncApi
  /** True immediately from mount until `dispose()` or parent Fiber cascade disposal. */
  isLive(): boolean
  syncWatch(target: SessionWatchTarget): void
  retryWatch(): void
  syncUnread(unread: boolean, canSync: boolean): void
  syncSummaryFallback(input: SessionSummarySyncInput): void
  syncLockedPolling(enabled: boolean): void
  pollLockedSession(manual: boolean): Promise<SessionPollLockedResult>
  setConfig(configId: string, value: SelectionValue): Promise<void>
  loadCommands(
    sessionCommands?: readonly CommandDescriptorView[],
  ): Promise<readonly CommandDescriptorView[]>
  reload(): Promise<SessionReloadResult>
  releaseLock(): Promise<SessionReleaseLockResult>
  continueWithProvider(providerId: string): Promise<SessionContinueProviderResult>
  reportMissingCwd(path: string): void
  scheduleBlobRevoke(url: string, delayMs?: number): void
  dispose(): Promise<void>
}

export function createInitialSessionRuntimeSnapshot(
  deviceId: string,
  sessionId: string,
  initialPanel: SessionPanelSyncState,
): SessionRuntimeSnapshot {
  return {
    scopeKey: `${deviceId}:${sessionId}`,
    deviceId,
    sessionId,
    connecting: true,
    reconnecting: false,
    reconnectAttempt: 0,
    connectError: null,
    reloading: false,
    releasingLock: false,
    retryingTakeover: false,
    continuingWithProvider: false,
    imageRefreshEpoch: 0,
    missingCwd: null,
    commandsState: { status: "idle", commands: [] },
    panel: initialPanel,
  }
}
