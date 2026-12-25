"use client"

/**
 * Left Sidebar Orches drill-down pane (`sidebar.drill.pane` key `"orches"`) and reusable
 * `OrchesConversationList` shared with assistant-first home mode.
 */

import { memo } from "react"
import {
  ArrowLeftIcon,
  EllipsisIcon,
  LockIcon,
  PencilIcon,
  SquarePenIcon,
  Trash2Icon,
} from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"
import { isMacPlatform } from "@/components/workbench/shortcuts-dialog"
import { useSidebarActions, useSidebarStore } from "@/components/workbench/sidebar-context"
import { SessionStatus } from "@/components/workbench/sidebar-shared"
import { openContextMenu } from "@/lib/platform/context-menu"
import type { SidebarDrillPaneSlotProps } from "@/lib/plugins/slot-contracts"
import { useAssistant } from "@/lib/state/assistant-context"
import type { SessionSummary } from "@/lib/types/v3"
import { shortAgo } from "@/lib/workbench/time"

export const OrchesConversationList = memo(function OrchesConversationList() {
  const { t, locale } = useI18n()
  const { go, copyText, openRenameOrches, openDeleteOrches } = useSidebarActions()
  const pathname = useSidebarStore((st) => st.pathname)
  const {
    conversations,
    activeConversationId,
    selectConversation,
    runsById,
    encryptionEnabled,
  } = useAssistant()

  return (
    <SidebarMenu>
      {conversations.length === 0 && (
        <SidebarMenuItem>
          <p className="px-3 py-1.5 text-xs text-muted-foreground">{t("wb.assistantEmpty")}</p>
        </SidebarMenuItem>
      )}
      {conversations.slice(0, 30).map((conv) => {
        const href = `/orches/${encodeURIComponent(conv.id)}`
        const isActive =
          pathname === href || (pathname.startsWith("/orches/") && conv.id === activeConversationId)
        const run = runsById[conv.id]
        const runStatus: SessionSummary["state"] = run?.pendingConfirm
          ? "waiting"
          : run?.running
            ? "running"
            : run?.error
              ? "error"
              : "idle"
        return (
          <SidebarMenuItem
            key={conv.id}
            onContextMenu={(e) =>
              openContextMenu(e, [
                {
                  id: "open",
                  label: t("contextMenu.openConversation"),
                  icon: "message-square",
                  onSelect: () => {
                    selectConversation(conv.id)
                    go(href)
                  },
                },
                {
                  id: "rename",
                  label: t("conv.rename"),
                  icon: "pencil",
                  onSelect: () => openRenameOrches({ id: conv.id, title: conv.title }),
                },
                {
                  id: "copy-id",
                  label: t("conv.copyId"),
                  icon: "copy",
                  onSelect: () => copyText(conv.id),
                },
                { type: "separator" },
                {
                  id: "delete",
                  label: t("common.delete"),
                  icon: "trash",
                  destructive: true,
                  onSelect: () =>
                    openDeleteOrches({ id: conv.id, title: conv.title || t("wb.untitled") }),
                },
              ])
            }
          >
            <SidebarMenuButton
              isActive={isActive}
              onClick={() => {
                selectConversation(conv.id)
                go(href)
              }}
              className="pr-8! md:pr-3! md:group-focus-within/menu-item:pr-8! md:group-hover/menu-item:pr-8!"
            >
              {encryptionEnabled && <LockIcon className="size-3.5 shrink-0 text-muted-foreground" />}
              <span className="min-w-0 flex-1 truncate">{conv.title || t("wb.untitled")}</span>
              {runStatus !== "idle" ? (
                <span className="flex shrink-0 items-center md:group-focus-within/menu-item:hidden md:group-hover/menu-item:hidden">
                  <SessionStatus state={runStatus} unread={false} />
                </span>
              ) : (
                <span className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground md:group-focus-within/menu-item:hidden md:group-hover/menu-item:hidden">
                  {shortAgo(conv.updatedAt, locale)}
                </span>
              )}
            </SidebarMenuButton>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <SidebarMenuAction
                    showOnHover
                    className="top-1/2! right-1.5! -translate-y-1/2"
                    aria-label={t("conv.more")}
                  />
                }
              >
                <EllipsisIcon />
              </DropdownMenuTrigger>
              <DropdownMenuContent side="right" align="start" className="w-44">
                <DropdownMenuItem onClick={() => openRenameOrches({ id: conv.id, title: conv.title })}>
                  <PencilIcon />
                  {t("conv.rename")}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  onClick={() =>
                    openDeleteOrches({ id: conv.id, title: conv.title || t("wb.untitled") })
                  }
                >
                  <Trash2Icon />
                  {t("common.delete")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </SidebarMenuItem>
        )
      })}
    </SidebarMenu>
  )
})

export const SidebarOrchesDrillPane = memo(function SidebarOrchesDrillPane({
  pathname,
  closeDrill,
}: SidebarDrillPaneSlotProps) {
  const { t } = useI18n()
  const { go } = useSidebarActions()
  const onOrchesRoute = useSidebarStore((st) => st.onOrchesRoute)
  const { startNewConversation } = useAssistant()

  return (
    <>
      <SidebarGroup className="pt-0 pb-0">
        <SidebarGroupContent>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                className="text-muted-foreground"
                onClick={() => closeDrill(onOrchesRoute)}
              >
                <ArrowLeftIcon />
                <span>{t("shell.backToWorkbench")}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
            <SidebarMenuItem>
              <SidebarMenuButton
                isActive={pathname === "/orches"}
                onClick={async () => {
                  await startNewConversation()
                  go("/orches")
                }}
                className="border border-sidebar-border font-medium text-sidebar-foreground shadow-xs hover:bg-sidebar-accent"
              >
                <SquarePenIcon />
                <span className="min-w-0 flex-1 truncate">{t("assistant.newChat")}</span>
                <kbd className="shrink-0 font-sans text-xs font-normal text-muted-foreground">
                  {isMacPlatform() ? "⌘⇧O" : "Ctrl+Shift+O"}
                </kbd>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>
      <SidebarGroup>
        <SidebarGroupLabel>{t("assistant.title")}</SidebarGroupLabel>
        <SidebarGroupContent>
          <OrchesConversationList />
        </SidebarGroupContent>
      </SidebarGroup>
    </>
  )
})
