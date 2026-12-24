"use client"

/**
 * Sidebar session row (draggable, context menu, dropdown actions, status/age badges) and
 * calendar-day grouped recent sessions list.
 */

import Link from "next/link"
import { Fragment, type Dispatch, type SetStateAction } from "react"
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CopyIcon,
  EllipsisIcon,
  EyeOffIcon,
  LaptopIcon,
  LockIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
} from "lucide-react"
import { toast } from "sonner"

import { VirtualChunkList } from "@/components/conversation/virtual"
import { useI18n } from "@/components/i18n-provider"
import { DropInsertionLine } from "@/components/ui/drop-insertion-line"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { resolveDeviceColor } from "@/components/workbench/device-status"
import { openContextMenu } from "@/lib/platform/context-menu"
import type { DeviceRecord, SessionSummary } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import {
  computeDropEdge,
  isLeavingDragContainer,
  resolveDropTargetIndex,
  type DropTarget,
} from "@/lib/workbench/drag-reorder"
import { shortAgo } from "@/lib/workbench/time"
import { agentLabel, deviceHref, sessionHref, sessionKey } from "@/lib/workbench/tree"

import {
  hasSessionIndicator,
  recentDayBucket,
  SessionStatus,
  type SessionOrderCtx,
  type SidebarDragState,
} from "./shared"

export interface SidebarSessionRowHandlers {
  pathname: string
  isMobile: boolean
  devices: DeviceRecord[]
  deviceColors?: Record<string, string>
  dragState: SidebarDragState
  setDragState: Dispatch<SetStateAction<SidebarDragState>>
  dropTarget: DropTarget | null
  setDropTarget: Dispatch<SetStateAction<DropTarget | null>>
  isPinned: (s: SessionSummary) => boolean
  isEncrypted: (deviceId: string) => boolean
  isSharedDeviceId: (deviceId: string) => boolean
  deviceName: (deviceId: string) => string
  closeOnMobile: () => void
  go: (href: string) => void
  copyText: (value: string) => void
  togglePin: (s: SessionSummary) => void
  hideSession: (s: SessionSummary) => Promise<void>
  movePinnedSession: (
    list: readonly SessionSummary[],
    fromIndex: number,
    toIndex: number,
    opts?: { isolatedDeviceId?: string }
  ) => Promise<void>
  moveSession: (
    deviceId: string,
    list: SessionSummary[],
    fromIndex: number,
    toIndex: number
  ) => Promise<void>
  onStartRename: (session: SessionSummary) => void
}

export interface SidebarSessionRowProps extends SidebarSessionRowHandlers {
  session: SessionSummary
  showAge?: boolean
  orderCtx?: SessionOrderCtx
  hideDeviceDot?: boolean
}

export function SidebarSessionRow({
  session: s,
  showAge = false,
  orderCtx,
  hideDeviceDot,
  pathname,
  isMobile,
  devices,
  deviceColors,
  dragState,
  setDragState,
  dropTarget,
  setDropTarget,
  isPinned,
  isEncrypted,
  isSharedDeviceId,
  deviceName,
  closeOnMobile,
  go,
  copyText,
  togglePin,
  hideSession,
  movePinnedSession,
  moveSession,
  onStartRename,
}: SidebarSessionRowProps) {
  const { t, locale } = useI18n()
  const href = sessionHref(s.device_id, s.id)
  const showDeviceDot = !hideDeviceDot
  const rowKey = sessionKey(s)
  const rowDropKey = orderCtx ? `sess:${orderCtx.projectKey}:${rowKey}` : null
  const rowDropEdge = rowDropKey && dropTarget?.key === rowDropKey ? dropTarget.edge : null
  const devOnline = devices.find((d) => d.id === s.device_id)?.presence === "online"

  const canReorderRow = Boolean(
    orderCtx &&
      orderCtx.list.length > 1 &&
      (orderCtx.pinnedSection
        ? !orderCtx.isolatedDeviceId || (!isSharedDeviceId(s.device_id) && orderCtx.online)
        : orderCtx.online && !isSharedDeviceId(s.device_id))
  )
  const canDragRow = !isMobile && canReorderRow
  const isDraggingRow =
    Boolean(orderCtx) &&
    dragState?.kind === "session" &&
    dragState.projectKey === orderCtx?.projectKey &&
    dragState.sessionKey === rowKey

  const runRowMove = (fromIdx: number, toIdx: number) => {
    if (!orderCtx) return
    if (orderCtx.pinnedSection) {
      void movePinnedSession(orderCtx.list, fromIdx, toIdx, {
        isolatedDeviceId: orderCtx.isolatedDeviceId,
      })
    } else {
      void moveSession(s.device_id, orderCtx.list, fromIdx, toIdx)
    }
  }

  return (
    <SidebarMenuItem
      onContextMenu={(e) => {
        openContextMenu(e, [
          {
            id: "pin",
            label: isPinned(s) ? t("wb.unpin") : t("wb.pin"),
            icon: isPinned(s) ? "pin-off" : "pin",
            onSelect: () => togglePin(s),
          },
          ...(canReorderRow && orderCtx
            ? [
                {
                  id: "move-up",
                  label: t("projects.moveUp"),
                  icon: "arrow-up" as const,
                  disabled: orderCtx.index === 0,
                  onSelect: () => runRowMove(orderCtx.index, orderCtx.index - 1),
                },
                {
                  id: "move-down",
                  label: t("projects.moveDown"),
                  icon: "arrow-down" as const,
                  disabled: orderCtx.index === orderCtx.list.length - 1,
                  onSelect: () => runRowMove(orderCtx.index, orderCtx.index + 1),
                },
              ]
            : []),
          {
            id: "rename",
            label: t("conv.rename"),
            icon: "pencil",
            disabled: !devOnline,
            onSelect: () => onStartRename(s),
          },
          {
            id: "copy-id",
            label: t("conv.copyId"),
            icon: "copy",
            onSelect: () => copyText(s.id),
          },
          {
            id: "open-device",
            label: t("conv.openDevice"),
            icon: "laptop",
            onSelect: () => go(deviceHref(s.device_id)),
          },
          { type: "separator" },
          {
            id: "hide",
            label: t("conv.hide"),
            icon: "eye-off",
            disabled: !devOnline,
            onSelect: () => void hideSession(s),
          },
        ])
      }}
      draggable={canDragRow}
      onDragStart={(e) => {
        if (!canDragRow || !orderCtx) return
        e.stopPropagation()
        setDragState({
          kind: "session",
          deviceId: s.device_id,
          projectKey: orderCtx.projectKey,
          sessionId: s.id,
          sessionKey: rowKey,
        })
        e.dataTransfer.effectAllowed = "move"
      }}
      onDragOver={(e) => {
        if (
          !orderCtx ||
          !rowDropKey ||
          dragState?.kind !== "session" ||
          dragState.projectKey !== orderCtx.projectKey
        ) {
          return
        }
        const samePartition = orderCtx.pinnedSection
          ? orderCtx.list
          : orderCtx.list.filter((item) => isPinned(item) === isPinned(s))
        const fromIdx = samePartition.findIndex((item) => sessionKey(item) === dragState.sessionKey)
        const hoverIdx = samePartition.findIndex((item) => sessionKey(item) === rowKey)
        if (fromIdx < 0 || hoverIdx < 0) {
          setDropTarget((prev) => (prev?.key === rowDropKey ? null : prev))
          return
        }
        e.preventDefault()
        e.stopPropagation()
        e.dataTransfer.dropEffect = "move"
        const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
        if (resolveDropTargetIndex(fromIdx, hoverIdx, edge) === null) {
          setDropTarget((prev) => (prev?.key === rowDropKey ? null : prev))
          return
        }
        setDropTarget((prev) =>
          prev && prev.key === rowDropKey && prev.edge === edge ? prev : { key: rowDropKey, edge }
        )
      }}
      onDragLeave={(e) => {
        if (!rowDropKey || !isLeavingDragContainer(e.currentTarget, e.relatedTarget)) return
        setDropTarget((prev) => (prev?.key === rowDropKey ? null : prev))
      }}
      onDrop={(e) => {
        if (!orderCtx || dragState?.kind !== "session" || dragState.projectKey !== orderCtx.projectKey) return
        const samePartition = orderCtx.pinnedSection
          ? orderCtx.list
          : orderCtx.list.filter((item) => isPinned(item) === isPinned(s))
        const fromIdx = samePartition.findIndex((item) => sessionKey(item) === dragState.sessionKey)
        const hoverIdx = samePartition.findIndex((item) => sessionKey(item) === rowKey)
        const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
        const targetIdx = resolveDropTargetIndex(fromIdx, hoverIdx, edge)
        e.preventDefault()
        e.stopPropagation()
        setDragState(null)
        setDropTarget(null)
        if (targetIdx !== null) {
          if (orderCtx.pinnedSection) {
            void movePinnedSession(samePartition, fromIdx, targetIdx, {
              isolatedDeviceId: orderCtx.isolatedDeviceId,
            })
          } else {
            void moveSession(s.device_id, samePartition, fromIdx, targetIdx)
          }
        }
      }}
      onDragEnd={() => {
        setDragState(null)
        setDropTarget(null)
      }}
      className={cn(isDraggingRow && "opacity-45 transition-opacity motion-reduce:transition-none")}
    >
      <DropInsertionLine edge={rowDropEdge} placement="compact" surface="sidebar" />
      <SidebarMenuButton
        isActive={pathname === href}
        render={<Link href={href} scroll={false} onClick={closeOnMobile} />}
        title={`${agentLabel(s.agent)} · ${deviceName(s.device_id)}`}
        className="pr-8! md:pr-3! md:group-focus-within/menu-item:pr-8! md:group-hover/menu-item:pr-8! md:group-has-data-popup-open/menu-item:pr-8!"
      >
        <span className="relative flex shrink-0 items-center">
          <AgentIcon agent={s.agent} name={agentLabel(s.agent)} className="text-muted-foreground" />
          {showDeviceDot && (
            <span
              aria-hidden
              data-slot="session-device-dot"
              title={deviceName(s.device_id)}
              className={cn(
                "absolute -right-1 -bottom-0.5 size-1.5 rounded-full ring-1 ring-sidebar",
                resolveDeviceColor(
                  s.device_id,
                  devices.find((d) => d.id === s.device_id)?.color ?? deviceColors?.[s.device_id]
                ).dotClass
              )}
            />
          )}
        </span>
        <span className="min-w-0 flex-1 truncate">{s.title || t("wb.untitled")}</span>
        {isEncrypted(s.device_id) && <LockIcon className="size-3! shrink-0 text-muted-foreground" />}
        {hasSessionIndicator(s) ? (
          <span className="flex shrink-0 items-center md:group-focus-within/menu-item:hidden md:group-hover/menu-item:hidden md:group-has-data-popup-open/menu-item:hidden">
            <SessionStatus state={s.state} unread={s.unread} />
          </span>
        ) : (
          showAge && (
            <span className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground md:group-focus-within/menu-item:hidden md:group-hover/menu-item:hidden md:group-has-data-popup-open/menu-item:hidden">
              {shortAgo(s.updated_at, locale)}
            </span>
          )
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
        <DropdownMenuContent side="right" align="start" className="w-52">
          <DropdownMenuItem onClick={() => togglePin(s)}>
            {isPinned(s) ? <PinOffIcon /> : <PinIcon />}
            {isPinned(s) ? t("wb.unpin") : t("wb.pin")}
          </DropdownMenuItem>
          {canReorderRow && orderCtx && (
            <>
              <DropdownMenuItem
                disabled={orderCtx.index === 0}
                onClick={() => runRowMove(orderCtx.index, orderCtx.index - 1)}
              >
                <ArrowUpIcon />
                {t("projects.moveUp")}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={orderCtx.index === orderCtx.list.length - 1}
                onClick={() => runRowMove(orderCtx.index, orderCtx.index + 1)}
              >
                <ArrowDownIcon />
                {t("projects.moveDown")}
              </DropdownMenuItem>
            </>
          )}
          <DropdownMenuItem disabled={!devOnline} onClick={() => onStartRename(s)}>
            <PencilIcon />
            {t("conv.rename")}
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={() =>
              void navigator.clipboard
                ?.writeText(s.id)
                .then(() => toast.success(t("common.copied")))
                .catch(() => toast.error(t("common.copyFailed")))
            }
          >
            <CopyIcon />
            {t("conv.copyId")}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => go(deviceHref(s.device_id))}>
            <LaptopIcon />
            {t("conv.openDevice")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={!devOnline} onClick={() => void hideSession(s)}>
            <EyeOffIcon />
            {t("conv.hide")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </SidebarMenuItem>
  )
}

/** Recent conversations under day headings (today / yesterday / past week / older), like a chat history list. */
export function SidebarRecentGroups({
  visible,
  activeSessionKey,
  hideDeviceDot,
  rowHandlers,
}: {
  visible: readonly SessionSummary[]
  activeSessionKey: string | null
  hideDeviceDot?: boolean
  rowHandlers: SidebarSessionRowHandlers
}) {
  const { t } = useI18n()
  const now = new Date()
  const buckets = new Map<string, SessionSummary[]>()
  for (const s of visible) {
    const key = recentDayBucket(s.updated_at, now)
    const list = buckets.get(key)
    if (list) list.push(s)
    else buckets.set(key, [s])
  }
  const headings = [
    ["today", t("shell.dateToday")],
    ["yesterday", t("shell.dateYesterday")],
    ["week", t("shell.dateWeek")],
    ["older", t("shell.dateOlder")],
  ] as const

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
              rows.map((s) => (
                <SidebarSessionRow
                  key={sessionKey(s)}
                  session={s}
                  showAge
                  hideDeviceDot={hideDeviceDot}
                  {...rowHandlers}
                />
              ))
            ) : (
              <li role="presentation">
                <VirtualChunkList
                  items={rows}
                  scopeKey={`sidebar-recent:${key}`}
                  chunkSize={16}
                  threshold={20}
                  itemEstimatePx={36}
                  listElement="ul"
                  className="flex w-full min-w-0 flex-col gap-1"
                  chunkClassName="flex w-full min-w-0 flex-col gap-1"
                  isItemPinned={(s) =>
                    sessionKey(s) === activeSessionKey || s.state === "running" || s.state === "waiting"
                  }
                  renderChunk={(chunk) =>
                    chunk.map((s) => (
                      <SidebarSessionRow
                        key={sessionKey(s)}
                        session={s}
                        showAge
                        hideDeviceDot={hideDeviceDot}
                        {...rowHandlers}
                      />
                    ))
                  }
                />
              </li>
            )}
          </Fragment>
        )
      })}
    </>
  )
}
