/**
 * Small persisted desktop settings (default control server URL), stored atomically in Electron userData.
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";

import type {
  DesktopLocale,
  DesktopProxyMode,
  DesktopSettings,
  DesktopSidebarTranslucencyLevel,
  DesktopSidebarTranslucencyMaterial,
  DesktopThemeMode,
  DesktopWindowBounds,
} from "../shared/bridge.js";
import {
  normalizeDesktopNoProxy,
  normalizeDesktopProxyMode,
  normalizeDesktopProxyUrlSoft,
} from "./network-proxy.js";

export function normalizeControlUrl(raw: string): string {
  const value = raw.trim().replace(/\/+$/u, "");
  if (value === "") return "";
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("the control server URL must be an absolute http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("the control server URL must be an absolute http(s) URL");
  }
  return value;
}

function normalizeTheme(value: unknown, fallback?: DesktopThemeMode): DesktopThemeMode | undefined {
  if (value === "dark" || value === "light" || value === "system") return value;
  return fallback;
}

function normalizeLocale(value: unknown, fallback?: DesktopLocale): DesktopLocale | undefined {
  if (value === "zh-CN" || value === "en") return value;
  return fallback;
}

function normalizeSidebarTranslucencyLevel(
  value: unknown,
  fallback?: DesktopSidebarTranslucencyLevel,
): DesktopSidebarTranslucencyLevel | undefined {
  if (value === 10 || value === 20 || value === 30) return value;
  return fallback;
}

function normalizeSidebarTranslucencyMaterial(
  value: unknown,
  fallback?: DesktopSidebarTranslucencyMaterial,
): DesktopSidebarTranslucencyMaterial | undefined {
  if (value === "mica" || value === "acrylic") return value;
  return fallback;
}

function normalizeBounds(value: unknown): DesktopWindowBounds | undefined {
  if (!value || typeof value !== "object") return undefined;
  const obj = value as Record<string, unknown>;
  const width = typeof obj.width === "number" && Number.isFinite(obj.width) ? Math.max(900, Math.round(obj.width)) : undefined;
  const height = typeof obj.height === "number" && Number.isFinite(obj.height) ? Math.max(600, Math.round(obj.height)) : undefined;
  if (width === undefined || height === undefined) return undefined;
  return {
    ...(typeof obj.x === "number" && Number.isFinite(obj.x) ? { x: Math.round(obj.x) } : {}),
    ...(typeof obj.y === "number" && Number.isFinite(obj.y) ? { y: Math.round(obj.y) } : {}),
    width,
    height,
    ...(typeof obj.maximized === "boolean" ? { maximized: obj.maximized } : {}),
  };
}

function normalizeStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return [...new Set(value.filter((item): item is string => typeof item === "string" && item.trim().length > 0))];
}

export function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function normalizeOriginList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const normalized: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const origin = normalizeOrigin(item);
    if (origin) normalized.push(origin);
  }
  return [...new Set(normalized)];
}

export class SettingsStore {
  readonly file: string;
  readonly #defaults: DesktopSettings;
  #cache: DesktopSettings | undefined;

  constructor(file: string, defaults: DesktopSettings) {
    this.file = file;
    this.#defaults = defaults;
  }

  get(): DesktopSettings {
    if (this.#cache) return this.#cache;
    let stored: Partial<DesktopSettings> = {};
    try {
      stored = JSON.parse(readFileSync(this.file, "utf8")) as Partial<DesktopSettings>;
    } catch {
      stored = {};
    }
    const theme = normalizeTheme(stored.theme, this.#defaults.theme);
    const locale = normalizeLocale(stored.locale, this.#defaults.locale);
    const windowBounds = normalizeBounds(stored.windowBounds ?? this.#defaults.windowBounds);
    const localOnlyProfiles = normalizeStringList(stored.localOnlyProfiles ?? this.#defaults.localOnlyProfiles);
    const trustedUpdateOrigins = normalizeOriginList(
      stored.trustedUpdateOrigins ?? this.#defaults.trustedUpdateOrigins,
    );
    const updateAutoDownload =
      typeof stored.updateAutoDownload === "boolean"
        ? stored.updateAutoDownload
        : this.#defaults.updateAutoDownload;
    const updateAllowPrerelease =
      typeof stored.updateAllowPrerelease === "boolean"
        ? stored.updateAllowPrerelease
        : this.#defaults.updateAllowPrerelease;
    const openAtLogin =
      typeof stored.openAtLogin === "boolean"
        ? stored.openAtLogin
        : this.#defaults.openAtLogin;
    const silentLaunch =
      typeof stored.silentLaunch === "boolean"
        ? stored.silentLaunch
        : this.#defaults.silentLaunch;
    const keychainNoticeAcknowledged =
      typeof stored.keychainNoticeAcknowledged === "boolean"
        ? stored.keychainNoticeAcknowledged
        : this.#defaults.keychainNoticeAcknowledged;
    const allowDevTools =
      typeof stored.allowDevTools === "boolean"
        ? stored.allowDevTools
        : this.#defaults.allowDevTools;
    const sidebarTranslucency =
      typeof stored.sidebarTranslucency === "boolean"
        ? stored.sidebarTranslucency
        : this.#defaults.sidebarTranslucency;
    const sidebarTranslucencyLevel = normalizeSidebarTranslucencyLevel(
      stored.sidebarTranslucencyLevel,
      this.#defaults.sidebarTranslucencyLevel,
    );
    const sidebarTranslucencyMaterial = normalizeSidebarTranslucencyMaterial(
      stored.sidebarTranslucencyMaterial,
      this.#defaults.sidebarTranslucencyMaterial,
    );
    const serviceProxyMode =
      stored.serviceProxyMode !== undefined
        ? normalizeDesktopProxyMode(stored.serviceProxyMode, this.#defaults.serviceProxyMode ?? "system")
        : this.#defaults.serviceProxyMode;
    const serviceProxyUrl =
      stored.serviceProxyUrl !== undefined
        ? normalizeDesktopProxyUrlSoft(stored.serviceProxyUrl)
        : this.#defaults.serviceProxyUrl;
    const serviceProxyNoProxy =
      stored.serviceProxyNoProxy !== undefined
        ? normalizeDesktopNoProxy(stored.serviceProxyNoProxy)
        : this.#defaults.serviceProxyNoProxy;
    this.#cache = {
      controlUrl:
        typeof stored.controlUrl === "string" ? stored.controlUrl : this.#defaults.controlUrl,
      ...(theme !== undefined ? { theme } : {}),
      ...(locale !== undefined ? { locale } : {}),
      ...(windowBounds !== undefined ? { windowBounds } : {}),
      ...(localOnlyProfiles !== undefined ? { localOnlyProfiles } : {}),
      ...(trustedUpdateOrigins !== undefined ? { trustedUpdateOrigins } : {}),
      ...(updateAutoDownload !== undefined ? { updateAutoDownload } : {}),
      ...(updateAllowPrerelease !== undefined ? { updateAllowPrerelease } : {}),
      ...(openAtLogin !== undefined ? { openAtLogin } : {}),
      ...(silentLaunch !== undefined ? { silentLaunch } : {}),
      ...(keychainNoticeAcknowledged !== undefined ? { keychainNoticeAcknowledged } : {}),
      ...(allowDevTools !== undefined ? { allowDevTools } : {}),
      ...(sidebarTranslucency !== undefined ? { sidebarTranslucency } : {}),
      ...(sidebarTranslucencyLevel !== undefined ? { sidebarTranslucencyLevel } : {}),
      ...(sidebarTranslucencyMaterial !== undefined ? { sidebarTranslucencyMaterial } : {}),
      ...(serviceProxyMode !== undefined ? { serviceProxyMode } : {}),
      ...(serviceProxyUrl !== undefined ? { serviceProxyUrl } : {}),
      ...(serviceProxyNoProxy !== undefined ? { serviceProxyNoProxy } : {}),
    };
    return this.#cache;
  }

  update(patch: Partial<DesktopSettings>): DesktopSettings {
    const current = this.get();
    const next: DesktopSettings = { ...current };
    if (patch.controlUrl !== undefined) {
      next.controlUrl = normalizeControlUrl(patch.controlUrl);
    }
    if (patch.theme !== undefined) {
      const t = normalizeTheme(patch.theme);
      if (t) next.theme = t;
    }
    if (patch.locale !== undefined) {
      const l = normalizeLocale(patch.locale);
      if (l) next.locale = l;
    }
    if (patch.windowBounds !== undefined) {
      const b = normalizeBounds(patch.windowBounds);
      if (b) next.windowBounds = b;
    }
    if (patch.localOnlyProfiles !== undefined) {
      next.localOnlyProfiles = normalizeStringList(patch.localOnlyProfiles) ?? [];
    }
    if (patch.trustedUpdateOrigins !== undefined) {
      next.trustedUpdateOrigins = normalizeOriginList(patch.trustedUpdateOrigins) ?? [];
    }
    if (typeof patch.updateAutoDownload === "boolean") {
      next.updateAutoDownload = patch.updateAutoDownload;
    }
    if (typeof patch.updateAllowPrerelease === "boolean") {
      next.updateAllowPrerelease = patch.updateAllowPrerelease;
    }
    if (typeof patch.openAtLogin === "boolean") {
      next.openAtLogin = patch.openAtLogin;
    }
    if (typeof patch.silentLaunch === "boolean") {
      next.silentLaunch = patch.silentLaunch;
    }
    if (typeof patch.keychainNoticeAcknowledged === "boolean") {
      next.keychainNoticeAcknowledged = patch.keychainNoticeAcknowledged;
    }
    if (typeof patch.allowDevTools === "boolean") {
      next.allowDevTools = patch.allowDevTools;
    }
    if (typeof patch.sidebarTranslucency === "boolean") {
      next.sidebarTranslucency = patch.sidebarTranslucency;
    }
    if (patch.sidebarTranslucencyLevel !== undefined) {
      const level = normalizeSidebarTranslucencyLevel(patch.sidebarTranslucencyLevel);
      if (level !== undefined) next.sidebarTranslucencyLevel = level;
    }
    if (patch.sidebarTranslucencyMaterial !== undefined) {
      const material = normalizeSidebarTranslucencyMaterial(patch.sidebarTranslucencyMaterial);
      if (material !== undefined) next.sidebarTranslucencyMaterial = material;
    }
    if (patch.serviceProxyMode !== undefined) {
      next.serviceProxyMode = normalizeDesktopProxyMode(patch.serviceProxyMode, next.serviceProxyMode ?? "system");
    }
    if (patch.serviceProxyUrl !== undefined) {
      next.serviceProxyUrl =
        patch.serviceProxyUrl === null ? null : normalizeDesktopProxyUrlSoft(patch.serviceProxyUrl);
    }
    if (patch.serviceProxyNoProxy !== undefined) {
      next.serviceProxyNoProxy =
        patch.serviceProxyNoProxy === null ? null : normalizeDesktopNoProxy(patch.serviceProxyNoProxy);
    }
    delete next.defaultControlUrl;
    delete next.sidebarTranslucencySupported;
    delete next.loginItemSupported;
    delete next.loginItemRequiresApproval;
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
    this.#cache = next;
    return next;
  }

  /** Clears persisted settings file (and any stale temp files) and returns factory defaults. */
  reset(): DesktopSettings {
    this.#cache = undefined;
    rmSync(this.file, { force: true });
    const dir = path.dirname(this.file);
    const prefix = `${path.basename(this.file)}.`;
    try {
      for (const entry of readdirSync(dir)) {
        if (entry.startsWith(prefix) && entry.endsWith(".tmp")) {
          rmSync(path.join(dir, entry), { force: true });
        }
      }
    } catch {
      // Directory may not exist yet.
    }
    return this.get();
  }
}
