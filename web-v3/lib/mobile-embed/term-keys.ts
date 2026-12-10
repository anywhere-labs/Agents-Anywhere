// Maps native extra-key bar events (`term.key`) to `TerminalViewHandle` actions,
// using the same key sequence rules as `lib/terminal/keys.ts`.

import { applyCtrl, type ExtraKey, type KeyModifiers } from "@/lib/terminal/keys"

import type { TermKeyMessage } from "./protocol"

const NAMED_KEYS: Record<string, ExtraKey> = {
  escape: "escape",
  esc: "escape",
  tab: "tab",
  up: "up",
  arrowup: "up",
  down: "down",
  arrowdown: "down",
  left: "left",
  arrowleft: "left",
  right: "right",
  arrowright: "right",
  home: "home",
  end: "end",
  pageup: "pageUp",
  pgup: "pageUp",
  pagedown: "pageDown",
  pgdn: "pageDown",
}

const LITERAL_KEYS: Record<string, string> = {
  enter: "\r",
  return: "\r",
  backspace: "\x7f",
  delete: "\x1b[3~",
  space: " ",
}

export type TermKeyAction =
  | { kind: "key"; key: ExtraKey; mods: KeyModifiers }
  | { kind: "text"; data: string }
  | { kind: "toggle_ctrl" }
  | { kind: "none" }

export function resolveTermKeyAction(
  msg: Pick<TermKeyMessage, "key" | "ctrl" | "alt" | "shift">
): TermKeyAction {
  const raw = msg.key ?? ""
  const mods: KeyModifiers = { ctrl: !!msg.ctrl, alt: !!msg.alt, shift: !!msg.shift }
  const normalized = raw.length > 1 ? raw.toLowerCase().replace(/[_\-\s]/g, "") : raw
  if (normalized === "ctrl" || normalized === "control") {
    return { kind: "toggle_ctrl" }
  }
  const named = NAMED_KEYS[normalized]
  if (named) {
    return { kind: "key", key: named, mods }
  }
  let data = LITERAL_KEYS[normalized]
  if (data === undefined) {
    if ([...raw].length !== 1) return { kind: "none" }
    data = raw
  }
  if (mods.ctrl) data = applyCtrl(data)
  if (mods.alt) data = `\x1b${data}`
  return { kind: "text", data }
}
