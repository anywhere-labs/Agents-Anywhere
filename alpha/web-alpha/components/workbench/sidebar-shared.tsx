"use client"

/**
 * Shared UI primitives for Left Sidebar home view and drill-down panes.
 */

import Link from "next/link"
import { Fragment, memo, useCallback, useMemo, type ReactNode } from "react"
import {
  ChevronRightIcon,
  CircleAlertIcon,
  LoaderCircleIcon,
  PlusIcon,
} from "lucide-react"

import { VirtualChunkList } from "@/components/conversation/virtual"
import { useI18n } from "@/components/i18n-provider"
import { CollapsibleTrigger } from "@/components/ui/collapsible"
import {
  SidebarGroupLabel,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"
import { isMacPlatform } from "@/components/workbench/shortcuts-dialog"
import { KeyedSlotList, SlotErrorBoundary, useKeyedSlotMap } from "@/lib/kernel"
import type { SidebarItemSlotProps } from "@/lib/plugins/slot-contracts"
import type { SessionSummary } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { sessionKey } from "@/lib/workbench/tree"

export const PROJECT_SESSION_PREVIEW = 8
export const RECENT_SESSION_PREVIEW = 8
export const PROJECT_PREVIEW = 10

/** Which calendar-day heading a recent conversation falls under, like a chat history list. */
export function recentDayBucket(
  iso: string | undefined,
  now: Date,
): "today" | "yesterday" | "week" | "older" {
  const t = iso ? Date.parse(iso) : NaN
  if (!Number.isFinite(t)) return "older"
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const day = 86_400_000
  if (t >= startOfToday) return "today"
  if (t >= startOfToday - day) return "yesterday"
  if (t >= startOfToday - 7 * day) return "week"
  return "older"
}

export const SessionStatus = memo(function SessionStatus({
  state,
  unread,
}: {
  state: SessionSummary["state"]
  unread: boolean
}) {
  if (state === "running") {
    return <LoaderCircleIcon className="size-3.5 animate-spin text-muted-foreground" />
  }
  if (state === "waiting") return <span className="size-2 rounded-full bg-warning" />
  if (state === "error") return <CircleAlertIcon className="size-3.5 text-destructive" />
  if (unread) return <span className="size-2 rounded-full bg-foreground" />
  return null
})

export const SectionHeader = memo(function SectionHeader({
  label,
  open,
  leftExtra,
  actions,
}: {
  label: string
  open: boolean
  leftExtra?: ReactNode
  actions?: ReactNode
}) {
  return (
    <SidebarGroupLabel className="flex items-center justify-between gap-1 pr-1">
      <div className="flex min-w-0 items-center gap-1">
        <CollapsibleTrigger
          render={
            <button
              type="button"
              className="flex min-w-0 items-center rounded-md text-left outline-none transition-colors hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring"
            />
          }
        >
          <span className="truncate">{label}</span>
        </CollapsibleTrigger>
        {leftExtra}
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        {actions}
        <CollapsibleTrigger
          render={
            <button
              type="button"
              aria-label={label}
              data-slot="section-collapse-toggle"
              className="flex size-5 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
            />
          }
        >
          <ChevronRightIcon
            className={cn(
              "size-3.5 shrink-0 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
              open && "rotate-90",
            )}
          />
        </CollapsibleTrigger>
      </div>
    </SidebarGroupLabel>
  )
})

export const SidebarNewConversationRow = memo(function SidebarNewConversationRow({
  pathname,
  deviceId,
  closeOnMobile,
}: {
  pathname: string
  deviceId?: string
  closeOnMobile: () => void
}) {
  const { t } = useI18n()
  const href = deviceId ? `/new?device=${encodeURIComponent(deviceId)}` : "/"
  const active = deviceId ? pathname === "/new" : pathname === "/" || pathname === "/new"
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={active}
        render={<Link href={href} scroll={false} onClick={closeOnMobile} />}
        className="border border-sidebar-border font-medium text-sidebar-foreground shadow-xs hover:bg-sidebar-accent"
      >
        <PlusIcon />
        <span className="min-w-0 flex-1 truncate">{t("wb.newConversation")}</span>
        {!deviceId && (
          <kbd className="shrink-0 font-sans text-xs font-normal text-muted-foreground">
            {isMacPlatform() ? "⌘⇧O" : "Ctrl+Shift+O"}
          </kbd>
        )}
      </SidebarMenuButton>
    </SidebarMenuItem>
  )
})

/** Recent conversations under day headings (today / yesterday / past week / older), rendered via `sidebar.item`. */
export const SidebarRecentGroups = memo(function SidebarRecentGroups({
  visible,
  activeSessionKey,
  hideDeviceDot = false,
}: {
  visible: readonly SessionSummary[]
  activeSessionKey: string | null
  hideDeviceDot?: boolean
}) {
  const { t } = useI18n()
  const { entriesByKey, maxSeq } = useKeyedSlotMap("sidebar.item")

  const buckets = useMemo(() => {
    const now = new Date()
    const map = new Map<string, SessionSummary[]>()
    for (const s of visible) {
      const key = recentDayBucket(s.updated_at, now)
      const list = map.get(key)
      if (list) list.push(s)
      else map.set(key, [s])
    }
    return map
  }, [visible])

  const headings = [
    ["today", t("shell.dateToday")],
    ["yesterday", t("shell.dateYesterday")],
    ["week", t("shell.dateWeek")],
    ["older", t("shell.dateOlder")],
  ] as const

  const getEntryKey = useCallback(() => "session" as const, [])
  const getItemKey = useCallback((s: SessionSummary) => sessionKey(s), [])
  const getProps = useCallback(
    (s: SessionSummary): SidebarItemSlotProps => ({
      item: { kind: "session", session: s, showAge: true, hideDeviceDot },
    }),
    [hideDeviceDot],
  )

  const SessionComponent = entriesByKey.get("session")?.component
  const renderChunk = useCallback(
    (chunk: readonly SessionSummary[]) => {
      if (!SessionComponent) return null
      return chunk.map((s) => <SessionComponent key={sessionKey(s)} {...getProps(s)} />)
    },
    [SessionComponent, getProps],
  )
  const isItemPinned = useCallback(
    (s: SessionSummary) =>
      sessionKey(s) === activeSessionKey || s.state === "running" || s.state === "waiting",
    [activeSessionKey],
  )

  return (
    <>
      {headings.map(([key, label]) => {
        const rows = buckets.get(key)
        if (!rows || rows.length === 0) return null
        return (
          <Fragment key={key}>
            <SidebarMenuItem>
              <p className="px-3 pt-2 pb-1 text-[11px] font-medium text-muted-foreground/70">{label}</p>
            </SidebarMenuItem>
            {rows.length <= 20 ? (
              <KeyedSlotList
                name="sidebar.item"
                items={rows}
                getEntryKey={getEntryKey}
                getItemKey={getItemKey}
                getProps={getProps}
              />
            ) : (
              <li role="presentation">
                <SlotErrorBoundary
                  slotName="sidebar.item"
                  entryId={`recent:${key}`}
                  entrySeq={maxSeq}
                >
                  <VirtualChunkList
                    items={rows}
                    scopeKey={`sidebar-recent:${key}`}
                    chunkSize={16}
                    threshold={20}
                    itemEstimatePx={36}
                    listElement="ul"
                    className="flex w-full min-w-0 flex-col gap-1"
                    chunkClassName="flex w-full min-w-0 flex-col gap-1"
                    isItemPinned={isItemPinned}
                    renderChunk={renderChunk}
                  />
                </SlotErrorBoundary>
              </li>
            )}
          </Fragment>
        )
      })}
    </>
  )
})
