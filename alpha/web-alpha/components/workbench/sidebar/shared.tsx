"use client"

import type { ReactNode } from "react"
import { ChevronRightIcon, CircleAlertIcon, LoaderCircleIcon } from "lucide-react"

import { CollapsibleTrigger } from "@/components/ui/collapsible"
import { SidebarGroupLabel } from "@/components/ui/sidebar"
import type { SessionSummary } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

export const PROJECT_SESSION_PREVIEW = 8
export const RECENT_SESSION_PREVIEW = 8
export const PROJECT_PREVIEW = 10
export const OFFLINE_PREFS_KEY = "local::offline"

/** The sidebar's width, owned by the shell (it sets `--sidebar-width` on the sidebar's wrapper). */
export interface SidebarResize {
  width: number
  min: number
  max: number
  preview: (width: number) => void
  commit: (width: number) => void
  reset: () => void
  onResizing: (resizing: boolean) => void
}

export type DrillTarget =
  | { kind: "device"; id: string }
  | { kind: "orches" }
  | { kind: "admin" }

export type SidebarDragState =
  | { kind: "device"; deviceId: string }
  | { kind: "project"; deviceId: string; projectKey: string; projectId?: string; cwd: string; name: string }
  | { kind: "session"; deviceId: string; projectKey: string; sessionId: string; sessionKey: string }
  | null

export interface SessionOrderCtx {
  projectKey: string
  list: SessionSummary[]
  index: number
  online: boolean
  pinnedSection?: boolean
  isolatedDeviceId?: string
}

/** Derive the user-facing Web App URL from an account's control-plane URL (e.g. `https://host/api/control` -> `https://host`). */
export function webAppUrlForServer(serverUrl: string | undefined): string | null {
  const raw = (serverUrl ?? "").trim()
  if (!raw || !/^https?:\/\//i.test(raw)) return null
  try {
    const parsed = new URL(raw)
    const strippedPath = parsed.pathname.replace(/\/+$/, "").replace(/\/api\/control$/i, "")
    return `${parsed.origin}${strippedPath || ""}`
  } catch {
    return null
  }
}

/** Which calendar-day heading a recent conversation falls under, like a chat history list. */
export function recentDayBucket(iso: string | undefined, now: Date): "today" | "yesterday" | "week" | "older" {
  const t = iso ? Date.parse(iso) : NaN
  if (!Number.isFinite(t)) return "older"
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const day = 86_400_000
  if (t >= startOfToday) return "today"
  if (t >= startOfToday - day) return "yesterday"
  if (t >= startOfToday - 7 * day) return "week"
  return "older"
}

export function hasSessionIndicator(s: SessionSummary): boolean {
  return s.state === "running" || s.state === "waiting" || s.state === "error" || s.unread
}

export function SessionStatus({ state, unread }: { state: SessionSummary["state"]; unread: boolean }) {
  if (state === "running") return <LoaderCircleIcon className="size-3.5 animate-spin text-muted-foreground" />
  if (state === "waiting") return <span className="size-2 rounded-full bg-warning" />
  if (state === "error") return <CircleAlertIcon className="size-3.5 text-destructive" />
  if (unread) return <span className="size-2 rounded-full bg-foreground" />
  return null
}

export function SectionHeader({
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
              open && "rotate-90"
            )}
          />
        </CollapsibleTrigger>
      </div>
    </SidebarGroupLabel>
  )
}
