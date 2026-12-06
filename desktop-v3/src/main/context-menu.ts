/**
 * Electron native OS context menu host for `desktop-v3`:
 *   1. `popupNativeContextMenu` — called by the renderer via `IPC.showContextMenu` so every
 *      right-click menu across the workbench (sessions, projects, devices, tabs, files, Drive,
 *      terminals, previews, links, code blocks) renders as a genuine OS-native `NSMenu` / Win32 menu.
 *   2. `popupDefaultWebContextMenu` — main window `webContents.on("context-menu")` fallback for
 *      text inputs, selections, external links, and images.
 */

import {
  clipboard,
  Menu,
  type BrowserWindow,
  type ContextMenuParams,
  type MenuItemConstructorOptions,
  type WebContents,
} from "electron";

import type {
  NativeContextMenuIcon,
  NativeContextMenuItem,
  NativeContextMenuPosition,
  NativeContextMenuRole,
} from "../shared/bridge.js";
import {
  buildDefaultContextMenuSpec,
  sanitizeNativeContextMenuItems,
  type DefaultMenuActionSpec,
} from "./context-menu-utils.js";
import { resolveNativeMenuIcon } from "./menu-icons.js";

const ROLE_ICON: Record<NativeContextMenuRole, NativeContextMenuIcon> = {
  undo: "undo",
  redo: "redo",
  cut: "scissors",
  copy: "copy",
  paste: "clipboard-paste",
  pasteAndMatchStyle: "clipboard-paste",
  selectAll: "check-square",
};

function toElectronMenuTemplate(
  items: readonly NativeContextMenuItem[],
  onSelect: (id: string) => void,
): MenuItemConstructorOptions[] {
  return items.map((item): MenuItemConstructorOptions => {
    if (item.type === "separator") {
      return { type: "separator" };
    }
    const icon = resolveNativeMenuIcon(
      item.icon ?? (item.role ? ROLE_ICON[item.role] : undefined),
      { destructive: item.destructive, enabled: item.enabled !== false },
    );
    if (item.submenu && item.submenu.length > 0) {
      return {
        label: item.label,
        ...(icon ? { icon } : {}),
        enabled: item.enabled !== false,
        submenu: toElectronMenuTemplate(item.submenu, onSelect),
      };
    }
    // When a native Electron editing role is specified (e.g. "copy", "paste", "undo"),
    // omit `click` so macOS/Windows dispatches the genuine OS responder action natively.
    if (item.role) {
      return {
        role: item.role,
        label: item.label,
        ...(icon ? { icon } : {}),
        enabled: item.enabled !== false,
      };
    }
    return {
      type: item.type ?? "normal",
      label: item.label,
      ...(icon ? { icon } : {}),
      enabled: item.enabled !== false,
      ...(item.checked !== undefined ? { checked: item.checked } : {}),
      ...(item.accelerator ? { accelerator: item.accelerator } : {}),
      click: () => onSelect(item.id),
    };
  });
}

/**
 * Show a genuine OS-native context menu for `win` and resolve with the chosen item's `id`
 * (or `null` when dismissed without clicking a non-role item).
 */
export function popupNativeContextMenu(
  win: BrowserWindow | null,
  rawItems: unknown,
  pos?: NativeContextMenuPosition,
): Promise<string | null> {
  if (!win || win.isDestroyed()) return Promise.resolve(null);
  const sanitized = sanitizeNativeContextMenuItems(rawItems);
  if (sanitized.length === 0) return Promise.resolve(null);

  return new Promise<string | null>((resolve) => {
    let settled = false;
    let closeTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (id: string | null) => {
      if (settled) return;
      settled = true;
      if (closeTimer) {
        clearTimeout(closeTimer);
        closeTimer = null;
      }
      resolve(id);
    };

    const menu = Menu.buildFromTemplate(toElectronMenuTemplate(sanitized, (id) => finish(id)));

    const useExplicitCoords =
      Boolean(pos?.usePosition) &&
      typeof pos?.x === "number" &&
      Number.isFinite(pos.x) &&
      typeof pos?.y === "number" &&
      Number.isFinite(pos.y);

    // By default, omit `x`/`y` so Electron pops directly at the OS cursor across all DPI scales.
    // On macOS, `callback` (`menuDidClose`) can fire one tick before the item's `click` handler,
    // so defer the null fallback briefly to guarantee `click` always wins.
    menu.popup({
      window: win,
      ...(useExplicitCoords ? { x: Math.round(pos!.x!), y: Math.round(pos!.y!) } : {}),
      callback: () => {
        if (!settled) {
          closeTimer = setTimeout(() => finish(null), 50);
        }
      },
    });
  });
}

function defaultSpecToTemplate(
  specs: readonly DefaultMenuActionSpec[],
  wc: WebContents,
  openExternal: (url: string) => Promise<void>,
): MenuItemConstructorOptions[] {
  return specs.map((spec): MenuItemConstructorOptions => {
    switch (spec.type) {
      case "separator":
        return { type: "separator" };
      case "role": {
        const icon = resolveNativeMenuIcon(ROLE_ICON[spec.role], { enabled: spec.enabled });
        return { role: spec.role, label: spec.label, ...(icon ? { icon } : {}), enabled: spec.enabled };
      }
      case "replaceMisspelling":
        return {
          label: spec.label,
          click: () => {
            if (!wc.isDestroyed()) wc.replaceMisspelling(spec.suggestion);
          },
        };
      case "openExternal": {
        const icon = resolveNativeMenuIcon("external-link");
        return {
          label: spec.label,
          ...(icon ? { icon } : {}),
          click: () => void openExternal(spec.url),
        };
      }
      case "copyText": {
        const icon = resolveNativeMenuIcon("link");
        return {
          label: spec.label,
          ...(icon ? { icon } : {}),
          click: () => clipboard.writeText(spec.text),
        };
      }
      case "copyImageAt": {
        const icon = resolveNativeMenuIcon("image");
        return {
          label: spec.label,
          ...(icon ? { icon } : {}),
          click: () => {
            if (!wc.isDestroyed()) wc.copyImageAt(spec.x, spec.y);
          },
        };
      }
    }
  });
}

export function popupDefaultWebContextMenu(
  win: BrowserWindow,
  wc: WebContents,
  params: ContextMenuParams,
  opts: {
    tr: (zh: string, en: string) => string;
    openExternal: (url: string) => Promise<void>;
  },
): void {
  if (win.isDestroyed() || wc.isDestroyed()) return;
  const specs = buildDefaultContextMenuSpec(
    {
      x: params.x,
      y: params.y,
      isEditable: params.isEditable,
      selectionText: params.selectionText,
      linkURL: params.linkURL,
      mediaType: params.mediaType,
      srcURL: params.srcURL,
      dictionarySuggestions: params.dictionarySuggestions,
      editFlags: params.editFlags,
    },
    { tr: opts.tr },
  );
  if (specs.length === 0) return;
  Menu.buildFromTemplate(defaultSpecToTemplate(specs, wc, opts.openExternal)).popup({ window: win });
}
