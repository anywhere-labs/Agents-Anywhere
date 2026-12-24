"use client"

/**
 * Bottom sidebar footer: offline Desktop / signed-out entry (with LAN QR shortcut) and signed-in
 * multi-account switcher, Settings/Help/Mobile Login QR/Open Web App/Device Settings/Sign Out menus.
 */

import {
  ArrowRightIcon,
  BookOpenIcon,
  CheckIcon,
  ChevronsUpDownIcon,
  CloudIcon,
  ExternalLinkIcon,
  LaptopIcon,
  LogOutIcon,
  QrCodeIcon,
  SettingsIcon,
  UserPlusIcon,
} from "lucide-react"
import { toast } from "sonner"

import { UserAvatar } from "@/components/console/user-avatar"
import { DesktopUpdateFooterIndicator } from "@/components/desktop/desktop-update-provider"
import { rememberHelpReturnPath } from "@/components/help/help-return"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { SidebarFooter } from "@/components/ui/sidebar"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { buildDeviceSettingsDeepLink } from "@/components/workbench/device-settings-signpost"
import { isMacPlatform } from "@/components/workbench/shortcuts-dialog"
import { getDesktopBridge } from "@/lib/platform/desktop"
import type { StoredAccountSession } from "@/lib/storage/idb"
import { cn } from "@/lib/utils"
import { deviceHref } from "@/lib/workbench/tree"

import { webAppUrlForServer } from "./shared"

export interface SidebarAccountFooterProps {
  accounts: StoredAccountSession[]
  activeAccount: StoredAccountSession | null
  desktopMode: boolean
  localDeviceId: string | null
  pathname: string
  showMobileConnect: boolean
  updateIndicatorVisible: boolean
  closeOnMobile: () => void
  go: (href: string) => void
  openSettings: () => void
  openSignIn: (opts?: { addAccount?: boolean }) => void
  openMobileLoginQr: () => void
  switchAccount: (accountId: string) => Promise<void>
  signOutAccount: (accountId?: string) => Promise<void>
  signOutAllAccounts: () => Promise<void>
}

export function SidebarAccountFooter({
  accounts,
  activeAccount,
  desktopMode,
  localDeviceId,
  pathname,
  showMobileConnect,
  updateIndicatorVisible,
  closeOnMobile,
  go,
  openSettings,
  openSignIn,
  openMobileLoginQr,
  switchAccount,
  signOutAccount,
  signOutAllAccounts,
}: SidebarAccountFooterProps) {
  const { t } = useI18n()

  if (!activeAccount) {
    return (
      <SidebarFooter className="gap-1.5 p-2">
        {desktopMode && (
          <button
            type="button"
            data-sidebar-continue-mobile=""
            onClick={() => {
              closeOnMobile()
              openSignIn()
            }}
            className="group flex w-full items-center gap-2.5 rounded-[16px] bg-sidebar-accent/70 px-3 py-2.5 text-left ring-1 ring-border/60 transition-colors hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
          >
            <div className="flex min-w-0 flex-1 flex-col leading-tight">
              <span className="truncate text-sm font-medium text-sidebar-foreground">
                {t("sidebar.continueOnMobile")}
              </span>
              <span className="mt-0.5 truncate text-xs text-muted-foreground">
                {t("sidebar.continueOnMobileDesc")}
              </span>
            </div>
            <ArrowRightIcon
              className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
              aria-hidden="true"
            />
          </button>
        )}
        <div className="flex items-center gap-1">
          <div className="relative min-w-0 flex-1">
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    data-multiline=""
                    className="h-auto w-full justify-start gap-2.5 rounded-[16px] px-3 py-2 hover:bg-sidebar-accent"
                  />
                }
              >
                {desktopMode ? (
                  <SettingsIcon className="size-4 shrink-0 text-muted-foreground" />
                ) : (
                  <CloudIcon className="size-4 shrink-0 text-muted-foreground" />
                )}
                <div
                  className={cn(
                    "flex min-w-0 flex-1 flex-col text-left leading-tight",
                    updateIndicatorVisible && "pr-8"
                  )}
                >
                  <span className="truncate text-sm font-medium text-sidebar-foreground">
                    {desktopMode ? t("sidebar.settingsAndHelp") : t("signIn.title")}
                  </span>
                  {!desktopMode && (
                    <span className="truncate text-xs text-muted-foreground">{t("desktop.offlineMode")}</span>
                  )}
                </div>
                {desktopMode ? (
                  <kbd className="font-sans text-xs text-muted-foreground">
                    {isMacPlatform() ? "⌘," : "Ctrl+,"}
                  </kbd>
                ) : (
                  <ChevronsUpDownIcon className="size-4 shrink-0 text-muted-foreground" />
                )}
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="start" className="w-64">
                <DropdownMenuItem
                  onClick={() => {
                    closeOnMobile()
                    openSettings()
                  }}
                >
                  <SettingsIcon />
                  <span className="flex-1">{t("shell.navSettings")}</span>
                  <kbd className="font-sans text-xs text-muted-foreground">
                    {isMacPlatform() ? "⌘," : "Ctrl+,"}
                  </kbd>
                </DropdownMenuItem>
                <DropdownMenuItem
                  data-sidebar-help=""
                  onClick={() => {
                    closeOnMobile()
                    rememberHelpReturnPath(pathname || "/")
                    go("/help")
                  }}
                >
                  <BookOpenIcon />
                  <span>{t("shell.navHelp")}</span>
                </DropdownMenuItem>
                {desktopMode && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      data-sidebar-device-settings=""
                      disabled={!localDeviceId}
                      onClick={() => {
                        if (!localDeviceId) return
                        closeOnMobile()
                        go(deviceHref(localDeviceId))
                      }}
                    >
                      <LaptopIcon />
                      <span>{t("shell.openDeviceSettings")}</span>
                    </DropdownMenuItem>
                  </>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  data-sidebar-signin=""
                  onClick={() => {
                    closeOnMobile()
                    openSignIn()
                  }}
                >
                  <CloudIcon />
                  <span>{t("signIn.title")}</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <DesktopUpdateFooterIndicator className="absolute top-1/2 right-9 z-10 -translate-y-1/2" />
          </div>
          {desktopMode && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    data-sidebar-lan-qr=""
                    disabled={!localDeviceId}
                    aria-label={t("sidebar.localDirectQr")}
                    className="size-9 shrink-0 rounded-[16px] text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground"
                    onClick={() => {
                      if (!localDeviceId) return
                      closeOnMobile()
                      go(buildDeviceSettingsDeepLink(localDeviceId, "lan"))
                    }}
                  />
                }
              >
                <QrCodeIcon className="size-4" />
              </TooltipTrigger>
              <TooltipContent side="top" align="end">
                {t("sidebar.localDirectQr")}
              </TooltipContent>
            </Tooltip>
          )}
        </div>
      </SidebarFooter>
    )
  }

  return (
    <SidebarFooter className="p-2">
      <div className="relative flex items-center">
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                data-multiline=""
                className="h-auto w-full justify-start gap-2.5 rounded-[16px] px-3 py-2 hover:bg-sidebar-accent"
              />
            }
          >
            <UserAvatar user={activeAccount.user} className="size-6 text-xs" />
            <div
              className={cn(
                "flex min-w-0 flex-1 flex-col text-left leading-tight",
                updateIndicatorVisible && "pr-8"
              )}
            >
              <span className="truncate text-sm font-medium text-sidebar-foreground">
                {activeAccount.user.display_name || activeAccount.user.email}
              </span>
              <span className="truncate text-xs text-muted-foreground">
                {activeAccount.user.email ?? activeAccount.user.id}
              </span>
            </div>
            <ChevronsUpDownIcon className="size-4 shrink-0 text-muted-foreground" />
          </DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="start" className="w-64">
            <DropdownMenuGroup>
              <DropdownMenuLabel>{t("shell.accountsLabel")}</DropdownMenuLabel>
              {accounts.map((acct) => (
                <DropdownMenuItem
                  key={acct.accountId}
                  className="rounded-xl"
                  onClick={() => void switchAccount(acct.accountId)}
                >
                  <UserAvatar user={acct.user} className="size-7 text-xs" />
                  <div className="flex min-w-0 flex-1 flex-col leading-tight">
                    <span className="truncate text-sm">{acct.user.display_name || acct.user.email}</span>
                    <span className="truncate text-xs text-muted-foreground">
                      {acct.user.email ?? acct.serverUrl}
                    </span>
                  </div>
                  {acct.accountId === activeAccount.accountId && <CheckIcon className="size-4 shrink-0" />}
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onClick={() => {
                closeOnMobile()
                openSettings()
              }}
            >
              <SettingsIcon />
              <span className="flex-1">{t("shell.navSettings")}</span>
              <kbd className="font-sans text-xs text-muted-foreground">
                {isMacPlatform() ? "⌘," : "Ctrl+,"}
              </kbd>
            </DropdownMenuItem>
            <DropdownMenuItem
              data-sidebar-help=""
              onClick={() => {
                closeOnMobile()
                rememberHelpReturnPath(pathname || "/")
                go("/help")
              }}
            >
              <BookOpenIcon />
              <span>{t("shell.navHelp")}</span>
            </DropdownMenuItem>
            {!showMobileConnect && (
              <DropdownMenuItem
                onClick={() => {
                  closeOnMobile()
                  openMobileLoginQr()
                }}
              >
                <QrCodeIcon />
                <span>{t("settings.mobileLoginTitle")}</span>
              </DropdownMenuItem>
            )}
            {(() => {
              const desktopBridge = getDesktopBridge()
              const webUrl = webAppUrlForServer(activeAccount.serverUrl)
              if (!desktopBridge || !webUrl) return null
              return (
                <DropdownMenuItem
                  onClick={() => {
                    closeOnMobile()
                    void desktopBridge.openExternal(webUrl)
                  }}
                >
                  <ExternalLinkIcon />
                  <span>{t("shell.openWebApp")}</span>
                </DropdownMenuItem>
              )
            })()}
            {desktopMode && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  data-sidebar-device-settings=""
                  disabled={!localDeviceId}
                  onClick={() => {
                    if (!localDeviceId) return
                    closeOnMobile()
                    go(deviceHref(localDeviceId))
                  }}
                >
                  <LaptopIcon />
                  <span>{t("shell.openDeviceSettings")}</span>
                </DropdownMenuItem>
              </>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onClick={() => {
                closeOnMobile()
                openSignIn({ addAccount: true })
              }}
            >
              <UserPlusIcon />
              <span>{t("shell.addAccount")}</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => {
                closeOnMobile()
                void (async () => {
                  const wasDesktop = Boolean(getDesktopBridge())
                  try {
                    await signOutAccount()
                    if (wasDesktop) {
                      toast.success(t("desktop.signedOutOffline"))
                    }
                  } catch (err) {
                    toast.error(err instanceof Error ? err.message : String(err))
                  }
                })()
              }}
            >
              <LogOutIcon />
              <span>{t("shell.signOut")}</span>
            </DropdownMenuItem>
            {accounts.length > 1 && (
              <DropdownMenuItem
                variant="destructive"
                onClick={() => {
                  closeOnMobile()
                  void (async () => {
                    try {
                      await signOutAllAccounts()
                    } catch (err) {
                      toast.error(err instanceof Error ? err.message : String(err))
                    }
                  })()
                }}
              >
                <LogOutIcon />
                <span>{t("shell.signOutAll")}</span>
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        <DesktopUpdateFooterIndicator className="absolute top-1/2 right-9 z-10 -translate-y-1/2" />
      </div>
    </SidebarFooter>
  )
}
