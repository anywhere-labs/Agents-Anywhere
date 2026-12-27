"use client"

// Embedded `providers` view (`chrome.route.kind === "providers"`):
// Fully driven by the native `NavigationStack` via `route.tab` (`providers` | `syncPin` | `new-custom` | `edit`)
// + `route.path` (profile ID when editing). Subpage transitions (`开启同步加密 →`, `新建自定义配置`, `编辑`)
// delegate to `useHostUi().navigate(...)` so iOS/Android owns the push animation, title, back button, edge
// swipe-back, and native Save / Apply toolbar actions without any duplicate Web breadcrumb bar.

import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { useI18n } from "@/components/i18n-provider"
import { useMobileEmbed } from "@/components/mobile-embed/mobile-embed-providers"
import {
  AccountProvidersSettings,
  type ProviderEditorMode,
} from "@/components/workbench/account-providers-settings"
import type {
  ModelProfileEditorActionHandle,
  ModelProfileEditorBarState,
} from "@/components/workbench/model-profile-editor"
import { SettingsSyncPinSection } from "@/components/workbench/settings-sync-pin"
import { useHostUi } from "@/lib/kernel"
import { useModelCredentialsRestricted } from "@/lib/mobile-embed/policy"
import type { BridgeRoute, NativeBarAction } from "@/lib/mobile-embed/protocol"
import { MobileProvidersScope } from "@/lib/state/account-providers-context"

export default function EmbedProvidersView({ route }: { route: BridgeRoute }) {
  const { t } = useI18n()
  const { bridge } = useMobileEmbed()
  const hostUi = useHostUi()
  const editorActionRef = useRef<ModelProfileEditorActionHandle | null>(null)
  const [editorBarState, setEditorBarState] = useState<ModelProfileEditorBarState | null>(null)

  const activeTab = route.tab ?? "providers"
  const isSyncPin = activeTab === "syncPin"
  const hideModelCredentials = useModelCredentialsRestricted()
  const isRestrictedProvidersView = hideModelCredentials && !isSyncPin

  const controlledEditorMode = useMemo<ProviderEditorMode>(() => {
    if (isRestrictedProvidersView) return null
    if (activeTab === "new-custom") return { kind: "new-custom" }
    if (activeTab === "edit" && route.path) return { kind: "edit", profileId: route.path }
    return null
  }, [activeTab, isRestrictedProvidersView, route.path])

  // Publish native nav bar title + actions whenever route or editor bar state updates.
  useEffect(() => {
    if (isSyncPin) {
      bridge.setChromeActions({
        title: t("settings.nav.syncPin"),
        actions: [],
      })
      return
    }
    if (isRestrictedProvidersView) {
      bridge.setChromeActions({
        title: t("providers.unavailableTitle"),
        actions: [],
      })
      return
    }
    if (controlledEditorMode !== null) {
      const actions: NativeBarAction[] = []
      if (editorBarState?.canApply) {
        actions.push({
          id: "profile.apply",
          label: t("providers.editorApply"),
          symbol: "desktopcomputer.and.arrow.down",
          disabled: editorBarState.saving,
        })
      }
      if (editorBarState?.canSave ?? true) {
        actions.push({
          id: "profile.save",
          label: t("providers.editorSave"),
          symbol: "checkmark",
          disabled: editorBarState?.saving ?? false,
        })
      }
      bridge.setChromeActions({
        title: editorBarState?.title || t("providers.editorNewTitle"),
        subtitle: editorBarState?.dirty ? t("providers.editorUnsaved") : undefined,
        actions,
      })
      return
    }
    bridge.setChromeActions({
      title: t("settings.nav.providers"),
      actions: [],
    })
  }, [bridge, controlledEditorMode, editorBarState, isRestrictedProvidersView, isSyncPin, t])

  // Forward native toolbar button taps (`保存` / `应用`) directly to `ModelProfileEditor`.
  useEffect(() => {
    return bridge.on("chrome.action_trigger", (msg) => {
      if (msg.action_id === "profile.save") {
        editorActionRef.current?.save()
      } else if (msg.action_id === "profile.apply") {
        editorActionRef.current?.apply()
      }
    })
  }, [bridge])

  const handleEditorModeChange = useCallback(
    (next: ProviderEditorMode, meta?: { title?: string; replace?: boolean }) => {
      if (next === null) {
        hostUi.navigate({ kind: "back" })
        return
      }
      if (next.kind === "new-custom") {
        hostUi.navigate({ kind: "panel", tab: "new-custom" })
        return
      }
      hostUi.navigate({
        kind: "panel",
        tab: meta?.replace ? "replace_edit" : "edit",
        path: next.profileId,
        slotId: meta?.title,
      })
    },
    [hostUi]
  )

  if (isRestrictedProvidersView) {
    return (
      <main
        data-embed-view="providers"
        data-slot="providers-restricted-notice"
        className="aa-mobile-embed-settings mx-auto min-h-full w-full max-w-2xl min-w-0 px-4 pt-[calc(var(--aa-inset-top,0px)+0.75rem)] pb-[max(2.5rem,var(--aa-inset-bottom,env(safe-area-inset-bottom)))]"
      >
        <div className="space-y-1.5 rounded-2xl bg-card px-5 py-6">
          <h2 className="text-base font-semibold text-foreground">
            {t("providers.unavailableTitle")}
          </h2>
          <p className="text-sm leading-relaxed text-muted-foreground">
            {t("providers.unavailableDesc")}
          </p>
        </div>
      </main>
    )
  }

  return (
    <MobileProvidersScope>
      <main
        data-embed-view="providers"
        className="aa-mobile-embed-settings mx-auto min-h-full w-full max-w-2xl min-w-0 px-4 pt-[calc(var(--aa-inset-top,0px)+0.75rem)] pb-[max(2.5rem,var(--aa-inset-bottom,env(safe-area-inset-bottom)))]"
      >
        {isSyncPin ? (
          <SettingsSyncPinSection onClose={() => hostUi.navigate({ kind: "back" })} />
        ) : (
          <AccountProvidersSettings
            editorMode={controlledEditorMode}
            onEditorModeChange={handleEditorModeChange}
            hideEditorHeader
            onEditorBarStateChange={setEditorBarState}
            editorActionRef={editorActionRef}
            onOpenSyncPin={() => hostUi.navigate({ kind: "panel", tab: "syncPin" })}
          />
        )}
      </main>
    </MobileProvidersScope>
  )
}
