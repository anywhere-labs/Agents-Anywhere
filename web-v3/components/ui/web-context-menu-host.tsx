"use client"

/**
 * Global Web-browser fallback context menu host (Desktop uses genuine OS-native `Electron.Menu.popup`).
 *
 * Follows Modern Web Guidance (`context-menu`):
 * - Uses native HTML Popover API (`popover="manual"`) for top-layer promotion when supported, with
 *   graceful `fixed z-50` fallback on older browsers.
 * - Matches `DropdownMenuContent` semantic tokens (`bg-popover`, `rounded-3xl`, `shadow-2xl`, zero hex colors).
 * - Clamps to viewport edges with 8px margin and supports Arrow / Home / End / Enter / Escape keyboard navigation.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  BanIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClipboardPasteIcon,
  Code2Icon,
  CopyIcon,
  DownloadIcon,
  EraserIcon,
  ExternalLinkIcon,
  FileTextIcon,
  FolderIcon,
  FolderInputIcon,
  FolderOpenIcon,
  GitForkIcon,
  GlobeIcon,
  ImageIcon,
  InfoIcon,
  LaptopIcon,
  LinkIcon,
  LockIcon,
  MessageSquareIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  PowerIcon,
  Redo2Icon,
  RefreshCwIcon,
  ScissorsIcon,
  SendIcon,
  SettingsIcon,
  ShieldIcon,
  ShrinkIcon,
  SquareCheckIcon,
  SquarePenIcon,
  SquareTerminalIcon,
  Trash2Icon,
  Undo2Icon,
  Unlink2Icon,
  WrenchIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react"

import {
  closeWebContextMenu,
  getWebContextMenuState,
  normalizeContextMenuEntries,
  subscribeWebContextMenu,
  type ContextMenuActionEntry,
  type ContextMenuEntry,
  type NativeContextMenuIcon,
  type WebContextMenuState,
} from "@/lib/platform/context-menu"
import { cn } from "@/lib/utils"

const WEB_MENU_ICONS: Record<NativeContextMenuIcon, LucideIcon> = {
  pin: PinIcon,
  "pin-off": PinOffIcon,
  "arrow-up": ArrowUpIcon,
  "arrow-down": ArrowDownIcon,
  "arrow-left": ArrowLeftIcon,
  "arrow-right": ArrowRightIcon,
  pencil: PencilIcon,
  copy: CopyIcon,
  laptop: LaptopIcon,
  trash: Trash2Icon,
  archive: ArchiveIcon,
  "archive-restore": ArchiveRestoreIcon,
  plus: PlusIcon,
  "square-pen": SquarePenIcon,
  folder: FolderIcon,
  "folder-open": FolderOpenIcon,
  "folder-input": FolderInputIcon,
  file: FileTextIcon,
  download: DownloadIcon,
  link: LinkIcon,
  unlink: Unlink2Icon,
  "external-link": ExternalLinkIcon,
  globe: GlobeIcon,
  lock: LockIcon,
  refresh: RefreshCwIcon,
  x: XIcon,
  terminal: SquareTerminalIcon,
  code: Code2Icon,
  "git-fork": GitForkIcon,
  shrink: ShrinkIcon,
  info: InfoIcon,
  settings: SettingsIcon,
  undo: Undo2Icon,
  redo: Redo2Icon,
  scissors: ScissorsIcon,
  "clipboard-paste": ClipboardPasteIcon,
  "check-square": SquareCheckIcon,
  eraser: EraserIcon,
  send: SendIcon,
  shield: ShieldIcon,
  ban: BanIcon,
  "check-circle": CheckCircle2Icon,
  image: ImageIcon,
  power: PowerIcon,
  "chevron-down": ChevronDownIcon,
  "chevron-right": ChevronRightIcon,
  "message-square": MessageSquareIcon,
  wrench: WrenchIcon,
}

function MenuEntryIcon({ icon, destructive }: { icon?: NativeContextMenuIcon; destructive?: boolean }) {
  if (!icon) return null
  const Icon = WEB_MENU_ICONS[icon]
  if (!Icon) return null
  return <Icon className={cn("size-4 shrink-0", destructive && "text-destructive")} aria-hidden />
}

const SERVER_STATE: WebContextMenuState = { open: false, x: 0, y: 0, entries: [] }
const VIEWPORT_MARGIN = 8

function supportsPopover(): boolean {
  return typeof HTMLElement !== "undefined" && "popover" in HTMLElement.prototype
}

function isSeparator(entry: ContextMenuEntry): entry is { type: "separator" } {
  return entry.type === "separator"
}

export function WebContextMenuHost() {
  const state = useSyncExternalStore(
    subscribeWebContextMenu,
    getWebContextMenuState,
    () => SERVER_STATE,
  )
  const menuRef = useRef<HTMLDivElement>(null)
  const [openSubmenuId, setOpenSubmenuId] = useState<string | null>(null)

  const dismiss = useCallback(() => {
    setOpenSubmenuId(null)
    closeWebContextMenu()
  }, [])

  // Promote to top-layer via Popover API when supported and clamp within viewport bounds.
  useLayoutEffect(() => {
    const el = menuRef.current
    if (!state.open || !el) return

    const hasPopover = supportsPopover()
    if (hasPopover) {
      try {
        if (!el.matches(":popover-open")) el.showPopover()
      } catch {
        // Ignore if already open or unsupported in test DOM.
      }
    }

    const rect = el.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    const left = Math.max(
      VIEWPORT_MARGIN,
      state.x + rect.width + VIEWPORT_MARGIN > vw ? Math.max(VIEWPORT_MARGIN, state.x - rect.width) : state.x,
    )
    const top = Math.max(
      VIEWPORT_MARGIN,
      state.y + rect.height + VIEWPORT_MARGIN > vh ? Math.max(VIEWPORT_MARGIN, state.y - rect.height) : state.y,
    )
    el.style.left = `${left}px`
    el.style.top = `${top}px`

    // Move focus to the menu container so arrow keys & Escape work immediately.
    el.focus({ preventScroll: true })

    return () => {
      if (hasPopover) {
        try {
          if (el.matches(":popover-open")) el.hidePopover()
        } catch {
          // Ignore.
        }
      }
    }
  }, [state.open, state.x, state.y, state.entries])

  // Dismiss on outside click, right-click outside, scroll, resize, blur, or Escape.
  useEffect(() => {
    if (!state.open) return
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (menuRef.current && target && menuRef.current.contains(target)) return
      dismiss()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        dismiss()
      }
    }
    const onScrollOrResize = () => dismiss()

    window.addEventListener("pointerdown", onPointerDown, true)
    window.addEventListener("keydown", onKeyDown, true)
    window.addEventListener("resize", onScrollOrResize)
    window.addEventListener("blur", onScrollOrResize)
    window.addEventListener("scroll", onScrollOrResize, true)
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true)
      window.removeEventListener("keydown", onKeyDown, true)
      window.removeEventListener("resize", onScrollOrResize)
      window.removeEventListener("blur", onScrollOrResize)
      window.removeEventListener("scroll", onScrollOrResize, true)
    }
  }, [dismiss, state.open])

  const triggerItem = (item: ContextMenuActionEntry) => {
    if (item.disabled) return
    dismiss()
    if (item.onSelect) {
      void item.onSelect()
      return
    }
    if (item.role === "copy") {
      const selected = window.getSelection()?.toString() ?? ""
      if (selected) void navigator.clipboard?.writeText(selected).catch(() => undefined)
    }
  }

  const handleMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const el = menuRef.current
    if (!el) return
    const items = [...el.querySelectorAll<HTMLButtonElement>(':scope > div > [role^="menuitem"]:not(:disabled)')]
    if (items.length === 0) return
    const idx = items.indexOf(document.activeElement as HTMLButtonElement)
    if (e.key === "ArrowDown") {
      e.preventDefault()
      items[(idx + 1) % items.length]?.focus()
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      items[(idx - 1 + items.length) % items.length]?.focus()
    } else if (e.key === "Home") {
      e.preventDefault()
      items[0]?.focus()
    } else if (e.key === "End") {
      e.preventDefault()
      items[items.length - 1]?.focus()
    }
  }

  if (!state.open) return null

  return (
    <div
      ref={menuRef}
      popover="manual"
      role="menu"
      tabIndex={-1}
      data-slot="web-context-menu"
      onKeyDown={handleMenuKeyDown}
      onContextMenu={(e) => e.preventDefault()}
      style={{ left: state.x, top: state.y }}
      className={cn(
        "fixed inset-auto z-50 m-0 max-h-[min(80dvh,28rem)] min-w-48 overflow-visible rounded-3xl border-0 bg-popover p-1.5 text-popover-foreground shadow-2xl ring-1 ring-foreground/5 outline-none supports-backdrop-filter:bg-popover/82 supports-backdrop-filter:backdrop-blur-xl supports-backdrop-filter:backdrop-saturate-150 dark:ring-foreground/10 dark:supports-backdrop-filter:bg-popover/78",
        "animate-in fade-in-0 zoom-in-95 duration-100 motion-reduce:animate-none",
      )}
    >
      {state.entries.map((entry, index) => {
        if (isSeparator(entry)) {
          return (
            <div
              key={`sep-${index}`}
              role="separator"
              className="-mx-1 my-1 h-px bg-border/50"
            />
          )
        }
        const subEntries = entry.submenu ? normalizeContextMenuEntries(entry.submenu) : null
        const hasSubmenu = Boolean(subEntries && subEntries.length > 0)
        return (
          <div
            key={entry.id}
            className="relative"
            onMouseEnter={() => setOpenSubmenuId(hasSubmenu ? entry.id : null)}
          >
            <button
              type="button"
              role={entry.type === "checkbox" ? "menuitemcheckbox" : entry.type === "radio" ? "menuitemradio" : "menuitem"}
              aria-checked={entry.type === "checkbox" || entry.type === "radio" ? Boolean(entry.checked) : undefined}
              disabled={entry.disabled}
              data-variant={entry.destructive ? "destructive" : "default"}
              onClick={() => {
                if (hasSubmenu) {
                  setOpenSubmenuId((prev) => (prev === entry.id ? null : entry.id))
                } else {
                  triggerItem(entry)
                }
              }}
              className={cn(
                "flex w-full cursor-default items-center gap-2.5 rounded-[18px] px-3.5 py-2 text-left text-sm outline-hidden select-none transition-colors",
                "hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground",
                entry.destructive &&
                  "text-destructive hover:bg-destructive/10 hover:text-destructive focus-visible:bg-destructive/10 focus-visible:text-destructive dark:hover:bg-destructive/20 dark:focus-visible:bg-destructive/20",
                entry.disabled && "pointer-events-none opacity-50",
              )}
            >
              <MenuEntryIcon icon={entry.icon} destructive={entry.destructive} />
              <span className="min-w-0 flex-1 truncate">{entry.label}</span>
              {entry.checked && <CheckIcon className="size-3.5 shrink-0" />}
              {entry.shortcut && !hasSubmenu && (
                <span className="ml-auto pl-3 text-xs tracking-widest text-muted-foreground">
                  {entry.shortcut}
                </span>
              )}
              {hasSubmenu && <ChevronRightIcon className="ml-auto size-3.5 shrink-0 text-muted-foreground" />}
            </button>
            {hasSubmenu && openSubmenuId === entry.id && subEntries && (
              <div
                role="menu"
                className="absolute top-0 left-full z-50 ml-1 min-w-44 rounded-3xl bg-popover p-1.5 text-popover-foreground shadow-2xl ring-1 ring-foreground/5 supports-backdrop-filter:bg-popover/82 supports-backdrop-filter:backdrop-blur-xl supports-backdrop-filter:backdrop-saturate-150 dark:ring-foreground/10 dark:supports-backdrop-filter:bg-popover/78"
              >
                {subEntries.map((sub, subIdx) =>
                  isSeparator(sub) ? (
                    <div key={`subsep-${subIdx}`} role="separator" className="-mx-1 my-1 h-px bg-border/50" />
                  ) : (
                    <button
                      key={sub.id}
                      type="button"
                      role="menuitem"
                      disabled={sub.disabled}
                      onClick={() => triggerItem(sub)}
                      className={cn(
                        "flex w-full cursor-default items-center gap-2.5 rounded-[18px] px-3.5 py-2 text-left text-sm outline-hidden select-none transition-colors",
                        "hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground",
                        sub.destructive &&
                          "text-destructive hover:bg-destructive/10 hover:text-destructive focus-visible:bg-destructive/10 focus-visible:text-destructive",
                        sub.disabled && "pointer-events-none opacity-50",
                      )}
                    >
                      <MenuEntryIcon icon={sub.icon} destructive={sub.destructive} />
                      <span className="min-w-0 flex-1 truncate">{sub.label}</span>
                      {sub.checked && <CheckIcon className="size-3.5 shrink-0" />}
                    </button>
                  ),
                )}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
