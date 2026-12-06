/**
 * Pure (Electron-free) sanitization and template planning helpers for native OS context menus.
 * Tested directly under Node without launching Electron.
 */

import type { NativeContextMenuIcon, NativeContextMenuItem, NativeContextMenuRole } from "../shared/bridge.js";
import { MENU_ICON_NAMES } from "./menu-icons-data.js";

const ALLOWED_MENU_ICONS: ReadonlySet<string> = new Set(MENU_ICON_NAMES);

export function isValidMenuIconName(raw: unknown): raw is NativeContextMenuIcon {
  return typeof raw === "string" && ALLOWED_MENU_ICONS.has(raw);
}

export const ALLOWED_NATIVE_MENU_ROLES: ReadonlySet<NativeContextMenuRole> = new Set([
  "undo",
  "redo",
  "cut",
  "copy",
  "paste",
  "pasteAndMatchStyle",
  "selectAll",
]);

const MAX_ITEMS_PER_LEVEL = 64;
const MAX_MENU_DEPTH = 3;
const MAX_LABEL_LEN = 160;
const MAX_ID_LEN = 128;

export function isSafeExternalHttpUrl(raw: string | null | undefined): boolean {
  if (!raw || typeof raw !== "string") return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isSeparator(item: NativeContextMenuItem): item is { type: "separator" } {
  return item.type === "separator";
}

function normalizeSeparators(items: NativeContextMenuItem[]): NativeContextMenuItem[] {
  const out: NativeContextMenuItem[] = [];
  for (const item of items) {
    if (isSeparator(item)) {
      if (out.length === 0 || isSeparator(out[out.length - 1]!)) continue;
      out.push({ type: "separator" });
    } else {
      out.push(item);
    }
  }
  while (out.length > 0 && isSeparator(out[out.length - 1]!)) {
    out.pop();
  }
  return out;
}

/**
 * Validate and sanitize renderer-provided context menu descriptors before handing them to
 * Electron's `Menu.buildFromTemplate`. Strips duplicate/dangling separators, caps size & depth,
 * and allows only a strict subset of safe editing roles.
 */
export function sanitizeNativeContextMenuItems(
  raw: unknown,
  depth = 0,
): NativeContextMenuItem[] {
  if (!Array.isArray(raw) || depth > MAX_MENU_DEPTH) return [];
  const collected: NativeContextMenuItem[] = [];

  for (const entry of raw) {
    if (collected.length >= MAX_ITEMS_PER_LEVEL) break;
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;

    if (obj.type === "separator") {
      collected.push({ type: "separator" });
      continue;
    }

    const id = typeof obj.id === "string" ? obj.id.trim().slice(0, MAX_ID_LEN) : "";
    const label = typeof obj.label === "string" ? obj.label.trim().slice(0, MAX_LABEL_LEN) : "";
    if (!id || !label) continue;

    const itemType =
      obj.type === "checkbox" || obj.type === "radio" || obj.type === "normal"
        ? obj.type
        : undefined;
    const role =
      typeof obj.role === "string" && ALLOWED_NATIVE_MENU_ROLES.has(obj.role as NativeContextMenuRole)
        ? (obj.role as NativeContextMenuRole)
        : undefined;
    const icon = isValidMenuIconName(obj.icon) ? obj.icon : undefined;
    const destructive = typeof obj.destructive === "boolean" && obj.destructive ? true : undefined;
    const enabled = typeof obj.enabled === "boolean" ? obj.enabled : true;
    const checked =
      (itemType === "checkbox" || itemType === "radio") && typeof obj.checked === "boolean"
        ? obj.checked
        : undefined;
    const accelerator =
      typeof obj.accelerator === "string" && obj.accelerator.trim().length <= 40
        ? obj.accelerator.trim()
        : undefined;

    let submenu: NativeContextMenuItem[] | undefined;
    if (Array.isArray(obj.submenu)) {
      if (depth >= MAX_MENU_DEPTH) continue;
      submenu = sanitizeNativeContextMenuItems(obj.submenu, depth + 1);
      if (submenu.length === 0) continue;
    }

    collected.push({
      ...(itemType ? { type: itemType } : {}),
      id,
      label,
      ...(icon ? { icon } : {}),
      ...(destructive ? { destructive } : {}),
      enabled,
      ...(checked !== undefined ? { checked } : {}),
      ...(accelerator ? { accelerator } : {}),
      ...(role && !submenu ? { role } : {}),
      ...(submenu ? { submenu } : {}),
    });
  }

  return normalizeSeparators(collected);
}

export interface DefaultContextParams {
  x: number;
  y: number;
  isEditable: boolean;
  selectionText: string;
  linkURL: string;
  mediaType: string;
  srcURL: string;
  dictionarySuggestions?: readonly string[];
  editFlags: {
    canUndo?: boolean;
    canRedo?: boolean;
    canCut?: boolean;
    canCopy?: boolean;
    canPaste?: boolean;
    canSelectAll?: boolean;
  };
}

export type DefaultMenuActionSpec =
  | { type: "separator" }
  | { type: "role"; role: NativeContextMenuRole; label: string; enabled: boolean }
  | { type: "replaceMisspelling"; label: string; suggestion: string }
  | { type: "openExternal"; label: string; url: string }
  | { type: "copyText"; label: string; text: string }
  | { type: "copyImageAt"; label: string; x: number; y: number };

/**
 * Plan the default native OS context menu for Electron's main renderer window (inputs, text
 * selections, external links, and images).
 */
export function buildDefaultContextMenuSpec(
  params: DefaultContextParams,
  opts: {
    tr: (zh: string, en: string) => string;
  },
): DefaultMenuActionSpec[] {
  const { tr } = opts;
  const raw: DefaultMenuActionSpec[] = [];

  if (params.isEditable) {
    const suggestions = (params.dictionarySuggestions ?? []).slice(0, 5);
    if (suggestions.length > 0) {
      for (const word of suggestions) {
        raw.push({ type: "replaceMisspelling", label: word, suggestion: word });
      }
      raw.push({ type: "separator" });
    }
    raw.push(
      { type: "role", role: "undo", label: tr("撤销", "Undo"), enabled: params.editFlags.canUndo !== false },
      { type: "role", role: "redo", label: tr("重做", "Redo"), enabled: params.editFlags.canRedo !== false },
      { type: "separator" },
      { type: "role", role: "cut", label: tr("剪切", "Cut"), enabled: Boolean(params.editFlags.canCut) },
      { type: "role", role: "copy", label: tr("复制", "Copy"), enabled: Boolean(params.editFlags.canCopy) },
      { type: "role", role: "paste", label: tr("粘贴", "Paste"), enabled: Boolean(params.editFlags.canPaste) },
      {
        type: "role",
        role: "pasteAndMatchStyle",
        label: tr("粘贴并匹配样式", "Paste and Match Style"),
        enabled: Boolean(params.editFlags.canPaste),
      },
      { type: "separator" },
      {
        type: "role",
        role: "selectAll",
        label: tr("全选", "Select All"),
        enabled: params.editFlags.canSelectAll !== false,
      },
    );
  } else {
    if (isSafeExternalHttpUrl(params.linkURL)) {
      raw.push(
        {
          type: "openExternal",
          label: tr("在系统浏览器中打开链接", "Open Link in System Browser"),
          url: params.linkURL,
        },
        {
          type: "copyText",
          label: tr("复制链接地址", "Copy Link Address"),
          text: params.linkURL,
        },
        { type: "separator" },
      );
    }

    if (params.mediaType === "image") {
      raw.push({
        type: "copyImageAt",
        label: tr("复制图片", "Copy Image"),
        x: params.x,
        y: params.y,
      });
      if (isSafeExternalHttpUrl(params.srcURL)) {
        raw.push(
          {
            type: "copyText",
            label: tr("复制图片地址", "Copy Image Address"),
            text: params.srcURL,
          },
          {
            type: "openExternal",
            label: tr("在系统浏览器中打开图片", "Open Image in System Browser"),
            url: params.srcURL,
          },
        );
      }
      raw.push({ type: "separator" });
    }

    if (params.selectionText.trim().length > 0) {
      raw.push({
        type: "role",
        role: "copy",
        label: tr("复制", "Copy"),
        enabled: true,
      });
    }
  }

  // Strip leading, trailing, and consecutive separators.
  const clean: DefaultMenuActionSpec[] = [];
  for (const item of raw) {
    if (item.type === "separator") {
      if (clean.length === 0 || clean[clean.length - 1]!.type === "separator") continue;
      clean.push(item);
    } else {
      clean.push(item);
    }
  }
  while (clean.length > 0 && clean[clean.length - 1]!.type === "separator") {
    clean.pop();
  }
  return clean;
}
