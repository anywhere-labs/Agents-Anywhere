"use client"

import { useCallback, useEffect, useId, useRef, useState } from "react"
import {
  AlertCircleIcon,
  CheckIcon,
  LoaderCircleIcon,
  SearchIcon,
  ShieldIcon,
  UserIcon,
  XIcon,
} from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { searchAdminUsers, type AdminUserSearchHit } from "@/lib/api/control-http"
import { useWorkbench } from "@/lib/state/workbench-context"
import { cn } from "@/lib/utils"

export interface AdminUserPickerProps {
  /** Currently selected user ID (`""` when cleared). */
  value: string
  /** Optional pre-populated metadata for the selected user. */
  selectedUser?: Pick<AdminUserSearchHit, "id" | "email" | "display_name" | "role" | "disabled"> | null
  onChange: (user: AdminUserSearchHit | null) => void
  placeholder?: string
  includeDisabled?: boolean
  disabled?: boolean
  className?: string
  id?: string
}

export function AdminUserPicker({
  value,
  selectedUser,
  onChange,
  placeholder,
  includeDisabled = true,
  disabled = false,
  className,
  id,
}: AdminUserPickerProps) {
  const { t } = useI18n()
  const { activeAccount, getFreshAccessToken } = useWorkbench()
  const serverUrl = activeAccount?.serverUrl

  const listboxId = useId()
  const containerRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const abortRef = useRef<AbortController | null>(null)

  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [hits, setHits] = useState<AdminUserSearchHit[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)
  const [resolvedUser, setResolvedUser] = useState<Pick<
    AdminUserSearchHit,
    "id" | "email" | "display_name" | "role" | "disabled"
  > | null>(selectedUser ?? null)

  // Keep resolved label synchronized when parent passes a pre-populated user or clears value.
  useEffect(() => {
    if (!value) {
      setResolvedUser(null)
      return
    }
    if (selectedUser && selectedUser.id === value) {
      setResolvedUser(selectedUser)
      return
    }
    if (resolvedUser?.id === value) return
    if (!serverUrl) return
    const ctrl = new AbortController()
    void getFreshAccessToken()
      .then((tok) =>
        searchAdminUsers(serverUrl, tok, { q: value, limit: 1, include_disabled: true }, ctrl.signal)
      )
      .then((res) => {
        const exact = res.users.find((u) => u.id === value)
        if (exact) setResolvedUser(exact)
      })
      .catch(() => {
        // Fallback cleanly to showing raw user_id when lookup fails or aborts.
      })
    return () => ctrl.abort()
  }, [value, selectedUser, resolvedUser?.id, serverUrl, getFreshAccessToken])

  const runSearch = useCallback(
    async (term: string) => {
      if (!serverUrl) return
      abortRef.current?.abort()
      const ctrl = new AbortController()
      abortRef.current = ctrl
      setLoading(true)
      setError(null)
      try {
        const tok = await getFreshAccessToken()
        const res = await searchAdminUsers(
          serverUrl,
          tok,
          { q: term.trim() || undefined, limit: 10, include_disabled: includeDisabled },
          ctrl.signal
        )
        if (ctrl.signal.aborted) return
        setHits(res.users)
        setActiveIndex(0)
      } catch (err) {
        if (ctrl.signal.aborted) return
        setError(err instanceof Error ? err.message : t("admin.userPicker.failed"))
        setHits([])
      } finally {
        if (!ctrl.signal.aborted) setLoading(false)
      }
    },
    [serverUrl, getFreshAccessToken, includeDisabled, t]
  )

  useEffect(() => {
    if (!open) return
    const timer = window.setTimeout(() => {
      void runSearch(query)
    }, query.trim() ? 180 : 0)
    return () => window.clearTimeout(timer)
  }, [open, query, runSearch])

  useEffect(() => {
    return () => {
      abortRef.current?.abort()
    }
  }, [])

  // Dismiss dropdown on outside pointer down.
  useEffect(() => {
    if (!open) return
    const handlePointerDown = (ev: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(ev.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener("pointerdown", handlePointerDown)
    return () => document.removeEventListener("pointerdown", handlePointerDown)
  }, [open])

  const selectHit = useCallback(
    (hit: AdminUserSearchHit) => {
      setResolvedUser(hit)
      setQuery("")
      setOpen(false)
      onChange(hit)
    },
    [onChange]
  )

  const clearSelection = useCallback(() => {
    setResolvedUser(null)
    setQuery("")
    onChange(null)
    requestAnimationFrame(() => inputRef.current?.focus())
  }, [onChange])

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault()
      if (!open) {
        setOpen(true)
        return
      }
      setActiveIndex((idx) => (hits.length > 0 ? (idx + 1) % hits.length : 0))
      return
    }
    if (e.key === "ArrowUp") {
      e.preventDefault()
      if (!open) {
        setOpen(true)
        return
      }
      setActiveIndex((idx) => (hits.length > 0 ? (idx - 1 + hits.length) % hits.length : 0))
      return
    }
    if (e.key === "Escape") {
      if (open) {
        e.preventDefault()
        setOpen(false)
      }
      return
    }
    if (e.key === "Enter") {
      // IME-safe Enter guard (native isComposing + Safari keyCode 229 fallback).
      if (e.nativeEvent.isComposing || e.keyCode === 229) {
        return
      }
      if (open && hits.length > 0) {
        e.preventDefault()
        const target = hits[Math.min(activeIndex, hits.length - 1)]
        if (target) selectHit(target)
      }
    }
  }

  const displayLabel = resolvedUser
    ? resolvedUser.display_name || resolvedUser.email || resolvedUser.id
    : value

  return (
    <div ref={containerRef} className={cn("relative min-w-0", className)}>
      {value && !open ? (
        <div
          className={cn(
            "flex h-9 w-full items-center gap-2 rounded-full border border-input bg-background px-3 text-sm transition-colors",
            disabled ? "opacity-60" : "hover:border-foreground/25"
          )}
        >
          <UserIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <button
            type="button"
            id={id}
            disabled={disabled}
            onClick={() => {
              setOpen(true)
              requestAnimationFrame(() => inputRef.current?.focus())
            }}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left outline-none"
          >
            <span className="truncate font-medium text-foreground">{displayLabel}</span>
            {resolvedUser?.email && resolvedUser.display_name && (
              <span className="hidden truncate text-xs text-muted-foreground sm:inline">
                {resolvedUser.email}
              </span>
            )}
            <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
              {value.length > 14 ? `${value.slice(0, 12)}…` : value}
            </span>
          </button>
          {!disabled && (
            <button
              type="button"
              onClick={clearSelection}
              aria-label={t("admin.userPicker.clear")}
              title={t("admin.userPicker.clear")}
              className="flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <XIcon className="size-3" />
            </button>
          )}
        </div>
      ) : (
        <div className="relative flex items-center">
          <SearchIcon className="pointer-events-none absolute left-3 size-3.5 text-muted-foreground" />
          <input
            ref={inputRef}
            id={id}
            type="text"
            role="combobox"
            aria-expanded={open}
            aria-controls={listboxId}
            aria-autocomplete="list"
            aria-activedescendant={
              open && hits[activeIndex] ? `${listboxId}-opt-${hits[activeIndex].id}` : undefined
            }
            disabled={disabled}
            value={query}
            placeholder={placeholder ?? t("admin.userPicker.placeholder")}
            onFocus={() => setOpen(true)}
            onChange={(e) => {
              setQuery(e.target.value)
              if (!open) setOpen(true)
            }}
            onKeyDown={handleKeyDown}
            className={cn(
              "flex h-9 w-full rounded-full border border-input bg-background pr-8 pl-8.5 text-sm text-foreground placeholder:text-muted-foreground transition-colors outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/20 disabled:cursor-not-allowed disabled:opacity-50"
            )}
          />
          {loading ? (
            <LoaderCircleIcon className="pointer-events-none absolute right-3 size-3.5 animate-spin text-muted-foreground" />
          ) : query || value ? (
            <button
              type="button"
              onClick={() => {
                if (query) {
                  setQuery("")
                  inputRef.current?.focus()
                } else {
                  clearSelection()
                }
              }}
              aria-label={t("admin.userPicker.clear")}
              className="absolute right-2 flex size-5 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <XIcon className="size-3" />
            </button>
          ) : null}
        </div>
      )}

      {open && (
        <div
          id={listboxId}
          role="listbox"
          className="absolute left-0 z-50 mt-1.5 w-full min-w-[290px] overflow-hidden rounded-2xl border border-border bg-popover text-popover-foreground shadow-xl ring-1 ring-foreground/5 dark:ring-foreground/10"
        >
          {loading && hits.length === 0 ? (
            <div className="flex items-center gap-2 px-3.5 py-4 text-xs text-muted-foreground">
              <LoaderCircleIcon className="size-3.5 animate-spin" />
              <span>{t("admin.userPicker.loading")}</span>
            </div>
          ) : error ? (
            <div className="flex items-center justify-between gap-2 px-3.5 py-3 text-xs text-destructive">
              <span className="flex items-center gap-1.5 truncate">
                <AlertCircleIcon className="size-3.5 shrink-0" />
                {error}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => void runSearch(query)}
              >
                {t("admin.retry")}
              </Button>
            </div>
          ) : hits.length === 0 ? (
            <div className="px-3.5 py-4 text-center text-xs text-muted-foreground">
              {t("admin.userPicker.empty")}
            </div>
          ) : (
            <div className="max-h-68 overflow-y-auto p-1">
              {!query.trim() && (
                <div className="px-2.5 py-1 text-[11px] font-medium text-muted-foreground">
                  {t("admin.userPicker.recentHint")}
                </div>
              )}
              {hits.map((hit, idx) => {
                const isActive = idx === activeIndex
                const isSelected = hit.id === value
                return (
                  <button
                    key={hit.id}
                    id={`${listboxId}-opt-${hit.id}`}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onMouseDown={(e) => {
                      // Prevent input blur before click finishes.
                      e.preventDefault()
                      selectHit(hit)
                    }}
                    className={cn(
                      "flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs transition-colors",
                      isActive ? "bg-accent text-accent-foreground" : "hover:bg-accent/60"
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-medium text-foreground">
                          {hit.display_name || hit.email || hit.id}
                        </span>
                        {hit.role === "admin" && (
                          <Badge variant="outline" className="h-4 gap-0.5 px-1 text-[10px]">
                            <ShieldIcon className="size-2.5" />
                            Admin
                          </Badge>
                        )}
                        {hit.disabled && (
                          <Badge variant="destructive" className="h-4 px-1 text-[10px]">
                            {t("admin.userPicker.disabledBadge")}
                          </Badge>
                        )}
                        {hit.matched_via === "oauth_email" && (
                          <Badge variant="secondary" className="h-4 px-1 text-[10px]">
                            {t("admin.userPicker.matchedOAuth")}
                          </Badge>
                        )}
                      </div>
                      <div className="mt-0.5 flex items-center gap-2 text-[11px] text-muted-foreground">
                        {hit.email && <span className="truncate">{hit.email}</span>}
                        <span className="shrink-0 font-mono opacity-80">{hit.id}</span>
                      </div>
                    </div>
                    {isSelected && <CheckIcon className="size-3.5 shrink-0 text-primary" />}
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
