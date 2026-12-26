/**
 * Tab-opening helpers (`openView`, `addBlankTab`, `openBrowserUrl`, `openPath`, `openSubagent`)
 * for `createSessionPanelSync`. Kept separate so every kernel module stays concise (`<= 350L`).
 */

import { randomUuid } from "@/lib/crypto/webcrypto"
import type { WorkbenchSessionMeta } from "@/lib/generated/device"
import {
  addBrowserTab,
  addFileTab,
  addPanelTab,
  addSubagentTab,
  navigatePanelTab,
  toSessionLayoutTab,
  type PanelTabSpec,
  type PanelViewKind,
} from "@/lib/workbench/panel-tabs"
import { pushRecentFile } from "@/lib/workbench/recent-files"
import { stripEphemeralPreviewAuth } from "@/lib/workbench/side-browser-url"
import { canonicalFileTabPathKey, resolveDevicePath } from "@/lib/workbench/tree"
import type { SessionPanelSyncApi, SessionRuntimePorts } from "./session-runtime-types"

const newPanelTabId = () => `tab:${randomUuid()}`

export interface PanelSyncInternals {
  readonly deviceId: string
  readonly sessionId: string
  readonly signal: AbortSignal
  readonly ports: SessionRuntimePorts
  getTabs(): PanelTabSpec[]
  getActiveId(): string | null
  setLocalFocus: SessionPanelSyncApi["setLocalFocus"]
  runTabMutation(
    optimistic: { tabs: PanelTabSpec[]; active: string | null; open?: boolean },
    rpc: () => Promise<WorkbenchSessionMeta>,
    opts?: { preferredActiveOnResolve?: (remoteTabs: PanelTabSpec[]) => string | null },
  ): void
}

export function createSessionPanelOpeners(
  host: PanelSyncInternals,
): Pick<SessionPanelSyncApi, "openView" | "addBlankTab" | "openBrowserUrl" | "openPath" | "openSubagent"> {
  const { deviceId, sessionId, signal, ports } = host

  return {
    openView(kind: PanelViewKind) {
      if (signal.aborted) return
      const tabs = host.getTabs()
      const activeId = host.getActiveId()
      if (kind === "files" || kind === "diff") {
        const existing = tabs.find((t) => t.kind === kind)
        if (existing) {
          host.setLocalFocus(existing.id)
          return
        }
      }
      const active = tabs.find((t) => t.id === activeId)
      if (active && active.kind === "blank") {
        const next = navigatePanelTab(tabs, active.id, kind)
        const targetTab = next.tabs.find((t) => t.id === next.active)
        if (!targetTab) return
        host.runTabMutation(
          { tabs: next.tabs, active: next.active },
          () =>
            ports.openSessionTab(toSessionLayoutTab(targetTab), {
              replaceTabId: active.id,
              fallbackTabs: next.tabs,
            }),
          {
            preferredActiveOnResolve: (remoteTabs) =>
              remoteTabs.find(
                (t) => t.id === targetTab.id || ((kind === "files" || kind === "diff") && t.kind === kind),
              )?.id ?? null,
          },
        )
        return
      }
      const next = addPanelTab(tabs, activeId, kind, newPanelTabId)
      const created = next.tabs.find((t) => t.id === next.active)
      if (!created) return
      host.runTabMutation(
        { tabs: next.tabs, active: next.active },
        () => ports.openSessionTab(toSessionLayoutTab(created), { fallbackTabs: next.tabs }),
        {
          preferredActiveOnResolve: (remoteTabs) =>
            remoteTabs.find(
              (t) => t.id === created.id || ((kind === "files" || kind === "diff") && t.kind === kind),
            )?.id ?? null,
        },
      )
    },

    addBlankTab() {
      if (signal.aborted) return
      const next = addPanelTab(host.getTabs(), host.getActiveId(), "blank", newPanelTabId)
      const created = next.tabs.find((t) => t.id === next.active)
      if (!created) return
      host.runTabMutation(
        { tabs: next.tabs, active: next.active },
        () => ports.openSessionTab(toSessionLayoutTab(created), { fallbackTabs: next.tabs }),
        { preferredActiveOnResolve: (remoteTabs) => remoteTabs.find((t) => t.id === created.id)?.id ?? null },
      )
    },

    openBrowserUrl(url) {
      if (signal.aborted) return
      const tabs = host.getTabs()
      const activeId = host.getActiveId()
      const cleanUrl = stripEphemeralPreviewAuth(url) ?? (url.trim() || undefined)
      const activeBlank = tabs.find((t) => t.id === activeId && t.kind === "blank")
      const next = addBrowserTab(tabs, activeId, cleanUrl, undefined, newPanelTabId)
      const created = next.tabs.find((t) => t.id === next.active)
      if (!created) return
      host.runTabMutation(
        { tabs: next.tabs, active: next.active, open: true },
        () =>
          ports.openSessionTab(toSessionLayoutTab(created), {
            ...(activeBlank ? { replaceTabId: activeBlank.id } : {}),
            fallbackTabs: next.tabs,
          }),
        { preferredActiveOnResolve: (remoteTabs) => remoteTabs.find((t) => t.id === created.id)?.id ?? null },
      )
    },

    openPath(path, line, cwd) {
      if (signal.aborted) return
      const resolved = resolveDevicePath(path, cwd)
      if (!resolved) return
      pushRecentFile(deviceId, sessionId, resolved)
      const tabs = host.getTabs()
      const targetKey = canonicalFileTabPathKey(resolved)
      const existing = tabs.find(
        (t) => t.kind === "file" && t.path && canonicalFileTabPathKey(t.path) === targetKey,
      )
      const next = addFileTab(tabs, host.getActiveId(), resolved, newPanelTabId, line)
      if (existing) {
        host.setLocalFocus(next.active, { open: true, tabs: next.tabs })
        return
      }
      const created = next.tabs.find((t) => t.id === next.active)
      if (!created) return
      host.runTabMutation(
        { tabs: next.tabs, active: next.active, open: true },
        () => ports.openSessionTab(toSessionLayoutTab(created), { fallbackTabs: next.tabs }),
        {
          preferredActiveOnResolve: (remoteTabs) =>
            remoteTabs.find(
              (t) => t.kind === "file" && t.path && canonicalFileTabPathKey(t.path) === targetKey,
            )?.id ?? null,
        },
      )
    },

    openSubagent(subagentId, title) {
      if (signal.aborted) return
      const tabs = host.getTabs()
      const existing = tabs.find((t) => t.kind === "subagent" && t.subagentId === subagentId)
      const next = addSubagentTab(tabs, host.getActiveId(), subagentId, title, newPanelTabId)
      if (existing) {
        const cleanTitle = title?.trim() || undefined
        if (cleanTitle && !existing.title) {
          host.runTabMutation({ tabs: next.tabs, active: next.active, open: true }, () =>
            ports.updateSessionTab(existing.id, { title: cleanTitle }, { fallbackTabs: next.tabs }),
          )
        } else {
          host.setLocalFocus(existing.id, { open: true })
        }
        return
      }
      const created = next.tabs.find((t) => t.id === next.active)
      if (!created) return
      host.runTabMutation(
        { tabs: next.tabs, active: next.active, open: true },
        () => ports.openSessionTab(toSessionLayoutTab(created), { fallbackTabs: next.tabs }),
        {
          preferredActiveOnResolve: (remoteTabs) =>
            remoteTabs.find((t) => t.kind === "subagent" && t.subagentId === subagentId)?.id ?? null,
        },
      )
    },
  }
}
