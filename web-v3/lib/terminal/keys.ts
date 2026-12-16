// Extra-keys row (Esc, Ctrl, Tab, arrows, PgUp/PgDn, Home/End) → bytes the shell expects.
//
// Framework-free so the same mapping serves the Web on-screen row and, later, the native glass key bar on mobile
// (doc §5: native sends the key over the bridge, the terminal component turns it into a sequence).

export type ExtraKey =
  | "escape"
  | "tab"
  | "up"
  | "down"
  | "left"
  | "right"
  | "home"
  | "end"
  | "pageUp"
  | "pageDown"

export interface KeyModifiers {
  ctrl?: boolean
  alt?: boolean
  shift?: boolean
}

export interface KeyContext {
  /** DECCKM (`CSI ? 1 h`, xterm.js `modes.applicationCursorKeysMode`): arrows / Home / End use SS3 form. */
  applicationCursorKeys?: boolean
}

/** Keys shown in the on-screen row, in order. `ctrl` is the sticky modifier toggle, not a sequence. */
export const EXTRA_KEY_ROW: readonly (ExtraKey | "ctrl")[] = [
  "escape",
  "ctrl",
  "tab",
  "left",
  "up",
  "down",
  "right",
  "home",
  "end",
  "pageUp",
  "pageDown",
]

const CURSOR_FINAL: Partial<Record<ExtraKey, string>> = {
  up: "A",
  down: "B",
  right: "C",
  left: "D",
  home: "H",
  end: "F",
}

const TILDE_CODE: Partial<Record<ExtraKey, number>> = {
  pageUp: 5,
  pageDown: 6,
}

/** xterm modifier parameter: 1 + shift(1) + alt(2) + ctrl(4). 1 = no modifier. */
function modifierParam(mods: KeyModifiers): number {
  return 1 + (mods.shift ? 1 : 0) + (mods.alt ? 2 : 0) + (mods.ctrl ? 4 : 0)
}

export function keySequence(key: ExtraKey, mods: KeyModifiers = {}, ctx: KeyContext = {}): string {
  const param = modifierParam(mods)
  switch (key) {
    case "escape":
      return mods.alt ? "\x1b\x1b" : "\x1b"
    case "tab":
      if (mods.shift) return "\x1b[Z"
      return mods.alt ? "\x1b\t" : "\t"
    default:
      break
  }
  const final = CURSOR_FINAL[key]
  if (final) {
    if (param > 1) return `\x1b[1;${param}${final}`
    return ctx.applicationCursorKeys ? `\x1bO${final}` : `\x1b[${final}`
  }
  const code = TILDE_CODE[key]
  if (code != null) return param > 1 ? `\x1b[${code};${param}~` : `\x1b[${code}~`
  return ""
}

/**
 * Apply a latched Ctrl to typed text (soft keyboards cannot hold Ctrl). Only a single character is transformed;
 * anything else (a paste, an IME commit) passes through unchanged.
 */
export function applyCtrl(data: string): string {
  if (data.length !== 1) return data
  const ch = data
  const code = ch.charCodeAt(0)
  if (ch >= "a" && ch <= "z") return String.fromCharCode(code - 96)
  if (ch >= "@" && ch <= "_") return String.fromCharCode(code - 64) // A-Z, @ [ \ ] ^ _
  if (ch === " " || ch === "2") return "\x00"
  if (ch === "?" || ch === "8") return "\x7f"
  if (ch === "3") return "\x1b"
  if (ch === "4") return "\x1c"
  if (ch === "5") return "\x1d"
  if (ch === "6") return "\x1e"
  if (ch === "7" || ch === "/" || ch === "-") return "\x1f"
  return data
}

export type TerminalHostPlatform = "mac" | "windows" | "other"
export type TerminalClipboardShortcut = "paste" | "copy" | null

export interface TerminalKeyEventLike {
  type?: string
  key: string
  code?: string
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
  metaKey: boolean
}

export function detectTerminalHostPlatform(
  desktopPlatform?: string | null,
  navigatorPlatform?: string | null,
  userAgent?: string | null,
): TerminalHostPlatform {
  const dp = desktopPlatform?.trim().toLowerCase() ?? ""
  if (dp === "darwin") return "mac"
  if (dp === "win32") return "windows"
  if (dp) return "other"

  const np = navigatorPlatform?.trim() ?? ""
  if (np) {
    if (/mac|iphone|ipad|ipod/i.test(np)) return "mac"
    if (/win/i.test(np)) return "windows"
    return "other"
  }

  const ua = userAgent?.trim() ?? ""
  if (/mac|iphone|ipad|ipod/i.test(ua)) return "mac"
  if (/win/i.test(ua)) return "windows"
  return "other"
}

export function terminalPasteShortcutLabel(platform: TerminalHostPlatform): string {
  return platform === "mac" ? "⌘V" : "Ctrl+Shift+V"
}

function matchesLetterKey(ev: TerminalKeyEventLike, letter: string, code: string): boolean {
  const key = ev.key.toLowerCase()
  if (key === letter) return true
  // Support IME ("Process") and non-Latin keyboard layouts (e.g. Cyrillic) without misclassifying Latin layouts like Dvorak.
  return ev.code === code && (ev.key === "Process" || !/^[a-z]$/i.test(ev.key))
}

function isInsertKey(ev: TerminalKeyEventLike): boolean {
  return ev.key === "Insert" || ev.code === "Insert"
}

/**
 * Classifies keyboard shortcuts that should be handled as clipboard actions rather than forwarded to the PTY
 * by xterm.js:
 * - Windows & Linux / other non-Mac: `Ctrl+Shift+V` & `Shift+Insert` paste; `Ctrl+Shift+C` & `Ctrl+Insert` copy.
 *   Plain `Ctrl+V` stays passthrough (`\x16`) on every platform so Vim visual-block, readline quoted-insert,
 *   and terminal CLIs never lose `^V`.
 * - macOS: returns `null` (`Cmd+C` / `Cmd+V` are already left to the OS by xterm.js, and `Ctrl+V` stays `\x16`).
 */
export function resolveTerminalClipboardShortcut(
  ev: TerminalKeyEventLike,
  platform: TerminalHostPlatform,
): TerminalClipboardShortcut {
  if (platform === "mac" || ev.altKey || ev.metaKey) return null

  if (ev.ctrlKey && !ev.shiftKey) {
    if (isInsertKey(ev)) return "copy"
    return null
  }

  if (ev.ctrlKey && ev.shiftKey) {
    if (matchesLetterKey(ev, "v", "KeyV")) return "paste"
    if (matchesLetterKey(ev, "c", "KeyC")) return "copy"
    return null
  }

  if (!ev.ctrlKey && ev.shiftKey && isInsertKey(ev)) {
    return "paste"
  }

  return null
}

export type TerminalRightClickAction = "menu" | "copy" | "paste" | "takeover" | "noop"

/**
 * Windows-Terminal-style smart right-click across all desktop & web platforms:
 * - `Shift + right-click` (or mobile native bridge) opens the full context menu (Select All / Clear / Copy / Paste).
 * - Plain right-click with an active selection copies and clears the selection.
 * - Plain right-click on blank terminal pastes immediately when editable, or surfaces the takeover prompt for viewers.
 */
export function resolveTerminalRightClickAction(params: {
  shiftKey: boolean
  isMobileBridge: boolean
  hasSelection: boolean
  canType: boolean
  controlledElsewhere: boolean
}): TerminalRightClickAction {
  if (params.shiftKey || params.isMobileBridge) return "menu"
  if (params.hasSelection) return "copy"
  if (params.canType) return "paste"
  if (params.controlledElsewhere) return "takeover"
  return "noop"
}

/** Whether a keydown counts as typing intent (as opposed to modifiers or viewer copy/select-all shortcuts). */
export function isTerminalTypingKey(ev: TerminalKeyEventLike): boolean {
  if (["Shift", "Control", "Alt", "Meta", "CapsLock"].includes(ev.key)) return false
  if ((ev.metaKey || ev.ctrlKey) && ["c", "C", "a", "A"].includes(ev.key)) return false
  if (ev.ctrlKey && !ev.shiftKey && !ev.altKey && !ev.metaKey && isInsertKey(ev)) return false
  return true
}
