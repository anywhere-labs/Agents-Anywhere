"use client"

import { createContext, useContext } from "react"

import type { RegisterDeviceMethod } from "@/components/workbench/register-device-dialog"
import type { SettingsSection } from "@/components/workbench/settings-dialog"
import type { AppNavRoute } from "@/lib/nav-links"

export interface TopbarFullscreenExitAction {
  label: string
  onExit: () => void
}

/** Shell-level actions any page or the sidebar can trigger (the ⌘K palette, Orches sheet, device dialogs, settings, sign-in). */
export interface WorkbenchUi {
  openPalette: () => void
  openRegisterDevice: (method?: RegisterDeviceMethod) => void
  openAddLanDevice: () => void
  openSettings: (section?: SettingsSection) => void
  /** Navigate to a validated in-app `aa://` / allowlisted route (opens Settings in-place or routes via Next router). */
  navigateAppRoute: (route: AppNavRoute) => void
  openSignIn: (opts?: { addAccount?: boolean }) => void
  openMobileLoginQr: () => void
  openOnboarding: () => void
  requestNormalFallbackConfirm: (deviceId: string) => void
  /** Optional page-scoped "exit fullscreen" action rendered inside the top-right GlassPillGroup. */
  setFullscreenExit: (action: TopbarFullscreenExitAction | null) => void
  orchesEnabled: boolean
  orchesAssistantEnabled: boolean
  orchesSheetOpen: boolean
  /** Whether top overlay headers apply progressive backdrop blur (false: opacity scrim only). */
  headerBlur: boolean
  toggleOrches: () => void
  closeOrchesSheet: () => void
}

const noop = () => {}

export const WorkbenchUiContext = createContext<WorkbenchUi>({
  openPalette: noop,
  openRegisterDevice: noop,
  openAddLanDevice: noop,
  openSettings: noop,
  navigateAppRoute: noop,
  openSignIn: noop,
  openMobileLoginQr: noop,
  openOnboarding: noop,
  requestNormalFallbackConfirm: noop,
  setFullscreenExit: noop,
  orchesEnabled: true,
  orchesAssistantEnabled: false,
  orchesSheetOpen: false,
  headerBlur: true,
  toggleOrches: noop,
  closeOrchesSheet: noop,
})

export const useWorkbenchUi = () => useContext(WorkbenchUiContext)
