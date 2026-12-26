/**
 * Desktop Alpha SSOT client local configuration contract aligned 1:1 with
 * `alpha/contracts/aa-v3/client-config.json`.
 *
 * Maps Desktop-consumed shared keys (`ui.appearance` <-> `theme`, `connection.server_url` <->
 * `controlUrl`, `updates.auto_download` <-> `updateAutoDownload`, `updates.allow_prerelease` <->
 * `updateAllowPrerelease`), provides enum normalization, sensitive-key / reserved-meta guards,
 * and pins `CLIENT_CONFIG_SCHEMA_VERSION = 1`.
 */

import type { DesktopThemeMode } from "../shared/bridge.js";

export const CLIENT_CONFIG_SCHEMA_VERSION = 1 as const;
export const CLIENT_CONFIG_META_PREFIX = "__config." as const;

/** Runtime denylist matching `alpha/contracts/aa-v3/client-config.json` `sensitive_key_denylist`. */
export const CLIENT_CONFIG_SENSITIVE_KEY_DENYLIST = [
  "token",
  "secret",
  "password",
  "passwd",
  "private_key",
  "privatekey",
  "device_pin",
  "devicepin",
  "credential",
  "refresh_token",
  "access_token",
  "cookie",
  "session_id",
  "api_key",
  "apikey",
] as const;

export class SensitiveConfigKeyError extends Error {
  readonly keyId: string;
  constructor(keyId: string) {
    super(`Refusing to store or read sensitive key '${keyId}' in DesktopSettings; use SecureStore instead`);
    this.name = "SensitiveConfigKeyError";
    this.keyId = keyId;
  }
}

export class ReservedConfigMetaKeyError extends Error {
  readonly keyId: string;
  constructor(keyId: string) {
    super(`Refusing to access reserved internal config meta key '${keyId}' directly`);
    this.name = "ReservedConfigMetaKeyError";
    this.keyId = keyId;
  }
}

export function isReservedConfigMetaKey(keyId: string): boolean {
  const trimmed = keyId.trim();
  return trimmed === "__config" || trimmed.startsWith(CLIENT_CONFIG_META_PREFIX);
}

export function isSensitiveConfigKey(keyId: string): boolean {
  const lower = keyId.trim().toLowerCase();
  if (lower.length === 0) return false;
  return CLIENT_CONFIG_SENSITIVE_KEY_DENYLIST.some((token) => lower.includes(token));
}

export function assertSafeConfigKey(keyId: string): void {
  if (isReservedConfigMetaKey(keyId)) {
    throw new ReservedConfigMetaKeyError(keyId);
  }
  if (isSensitiveConfigKey(keyId)) {
    throw new SensitiveConfigKeyError(keyId);
  }
}

export const UI_APPEARANCE_VALUES = ["system", "light", "dark"] as const satisfies readonly DesktopThemeMode[];
export const DEFAULT_UI_APPEARANCE: DesktopThemeMode = "system";

export const DESKTOP_CLIENT_CONFIG_DEFAULTS = {
  "ui.appearance": DEFAULT_UI_APPEARANCE,
  "connection.server_url": "",
  "updates.auto_download": true,
  "updates.allow_prerelease": null as boolean | null,
} as const;

export type DesktopClientConfigKeyId = keyof typeof DESKTOP_CLIENT_CONFIG_DEFAULTS;

export interface DesktopClientConfigKeySpec {
  readonly id: DesktopClientConfigKeyId;
  readonly settingsField: "theme" | "controlUrl" | "updateAutoDownload" | "updateAllowPrerelease";
  readonly type: "string" | "boolean";
  readonly nullable: boolean;
  readonly scope: "device";
  readonly defaultValue: string | boolean | null;
  readonly allowedValues?: readonly string[];
}

/**
 * Declarative registry of shared keys consumed by Desktop Alpha, checked 1:1 against
 * `alpha/contracts/aa-v3/client-config.json` in `tests/client-config-contract.test.ts`.
 */
export const DESKTOP_CLIENT_CONFIG_SPECS: readonly DesktopClientConfigKeySpec[] = [
  {
    id: "ui.appearance",
    settingsField: "theme",
    type: "string",
    nullable: false,
    scope: "device",
    defaultValue: DESKTOP_CLIENT_CONFIG_DEFAULTS["ui.appearance"],
    allowedValues: UI_APPEARANCE_VALUES,
  },
  {
    id: "connection.server_url",
    settingsField: "controlUrl",
    type: "string",
    nullable: false,
    scope: "device",
    defaultValue: DESKTOP_CLIENT_CONFIG_DEFAULTS["connection.server_url"],
  },
  {
    id: "updates.auto_download",
    settingsField: "updateAutoDownload",
    type: "boolean",
    nullable: false,
    scope: "device",
    defaultValue: DESKTOP_CLIENT_CONFIG_DEFAULTS["updates.auto_download"],
  },
  {
    id: "updates.allow_prerelease",
    settingsField: "updateAllowPrerelease",
    type: "boolean",
    nullable: true,
    scope: "device",
    defaultValue: DESKTOP_CLIENT_CONFIG_DEFAULTS["updates.allow_prerelease"],
  },
] as const;

/** Normalize a raw theme/appearance value against SSOT `ui.appearance` allowed values. */
export function normalizeUiAppearance(
  value: unknown,
  fallback?: DesktopThemeMode,
): DesktopThemeMode | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if ((UI_APPEARANCE_VALUES as readonly string[]).includes(trimmed)) {
      return trimmed as DesktopThemeMode;
    }
  }
  return fallback;
}

/** Normalize a raw `ui.appearance` value falling back to SSOT default (`"system"`). */
export function normalizeUiAppearanceWithDefault(value: unknown): DesktopThemeMode {
  return normalizeUiAppearance(value, DEFAULT_UI_APPEARANCE) ?? DEFAULT_UI_APPEARANCE;
}
