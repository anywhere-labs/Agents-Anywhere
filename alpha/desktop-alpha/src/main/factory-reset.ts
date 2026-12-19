/**
 * Desktop Factory Reset engine (`desktop-v3`):
 *
 * Completely wipes all local Agents Anywhere & AI state (tokens, OS-keychain sealed secrets,
 * E2EE private keys, device_trust pins, drafts, preferences, caches, logs, side-browser partition,
 * Connector `state.db` / `cache.db`, and Agents Anywhere scratch workspaces) while NEVER touching
 * the user's own project directories or third-party AI CLI home configs.
 *
 * Pre-flight guard: stops local Connector (managed or attached) and verifies `connector.lock` is
 * released BEFORE deleting any files, preventing half-reset states on macOS and Windows.
 */

import { existsSync } from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import * as path from "node:path";

import type {
  DesktopSettings,
  FactoryResetBackupPayload,
  FactoryResetProgressEvent,
  FactoryResetResult,
} from "../shared/bridge.js";
import { resolveScratchWorkspacesDir } from "./paths.js";

const SECRET_KEY_RE =
  /(?:api[_-]?key|token|secret|private[_-]?key|password|credential|dek|device_pub|client_pub_key|e2e[_-]?key|auth_json)/iu;

const RETRYABLE_RM_CODES = new Set(["EBUSY", "EPERM", "ENOTEMPTY", "EACCES"]);

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stripSecretsDeep(value: unknown, depth = 0): unknown {
  if (depth > 24 || value === null || value === undefined) return value;
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripSecretsDeep(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_RE.test(key)) continue;
    out[key] = stripSecretsDeep(entry, depth + 1);
  }
  return out;
}

/**
 * Produces a strictly non-secret JSON document for optional user backup before Factory Reset.
 * Defense-in-depth: strips all private key, token, credential, and pairing key fields recursively.
 */
export function sanitizeBackupPayload(
  payload: FactoryResetBackupPayload,
  desktopSettings: Partial<DesktopSettings>,
): Record<string, unknown> {
  const safeDesktopSettings = stripSecretsDeep({
    controlUrl: desktopSettings.controlUrl ?? "",
    theme: desktopSettings.theme,
    locale: desktopSettings.locale,
    updateAutoDownload: desktopSettings.updateAutoDownload,
    updateAllowPrerelease: desktopSettings.updateAllowPrerelease,
  });
  const safeProjects = Array.isArray(payload.projects)
    ? payload.projects.map((p) => ({
        deviceId: String(p.deviceId ?? ""),
        cwd: String(p.cwd ?? ""),
        name: String(p.name ?? ""),
        ...(typeof p.pinned === "boolean" ? { pinned: p.pinned } : {}),
      }))
    : [];
  const safeConversations = Array.isArray(payload.assistantConversations)
    ? payload.assistantConversations.map((c) => ({
        id: String(c.id ?? ""),
        title: String(c.title ?? ""),
        updatedAt: Number(c.updatedAt ?? 0),
        messages: stripSecretsDeep(Array.isArray(c.messages) ? c.messages : []),
      }))
    : [];
  return {
    format: "agents-anywhere-desktop-backup",
    version: 1,
    excludesSecrets: true,
    exportedAt: payload.exportedAt || new Date().toISOString(),
    desktopSettings: safeDesktopSettings,
    preferences: payload.preferences ? stripSecretsDeep(payload.preferences) : null,
    projects: safeProjects,
    assistantConversations: safeConversations,
  };
}

/**
 * Guards against catastrophic deletions (filesystem root, user home directory, or empty path).
 */
export function assertSafeResetDirectory(
  targetDir: string,
  homeDir: string = os.homedir(),
): string {
  const trimmed = targetDir.trim();
  if (!trimmed) {
    throw new Error("Refusing to delete an empty directory path");
  }
  const resolved = path.resolve(trimmed);
  const parsedRoot = path.parse(resolved).root;
  const resolvedHome = path.resolve(homeDir);
  const norm = (p: string) =>
    (process.platform === "win32" ? p.toLowerCase() : p).replace(/[\\/]+$/u, "");

  if (norm(resolved) === norm(parsedRoot)) {
    throw new Error(`Refusing to delete filesystem root: ${resolved}`);
  }
  if (norm(resolved) === norm(resolvedHome)) {
    throw new Error(`Refusing to delete home directory: ${resolved}`);
  }
  // Never delete a top-level system directory (e.g. /Users, /home, C:\Users).
  const parent = path.dirname(resolved);
  if (norm(parent) === norm(parsedRoot)) {
    throw new Error(`Refusing to delete top-level directory: ${resolved}`);
  }
  return resolved;
}

/**
 * Recursively removes a directory with bounded retry/backoff for transient Windows/macOS file locks.
 */
export async function removeDirWithRetry(
  targetDir: string,
  opts: { maxAttempts?: number; baseDelayMs?: number } = {},
): Promise<boolean> {
  const maxAttempts = opts.maxAttempts ?? 8;
  const baseDelayMs = opts.baseDelayMs ?? 80;
  if (!existsSync(targetDir)) return false;
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await fsPromises.rm(targetDir, { recursive: true, force: true });
      return true;
    } catch (err) {
      lastError = err;
      const code = (err as NodeJS.ErrnoException | null)?.code ?? "";
      if (!RETRYABLE_RM_CODES.has(code) || attempt === maxAttempts - 1) {
        throw err;
      }
      await delay(Math.min(600, baseDelayMs * 2 ** attempt));
    }
  }
  throw lastError;
}

export interface FactoryResetDependencies {
  connectorDataDir: string;
  updatesDir: string;
  homeDir?: string;
  disposeSideBrowser: () => void | Promise<void>;
  stopConnector: () => Promise<void>;
  clearSecrets: () => Promise<void>;
  clearBrowserStorage: () => Promise<void>;
  resetSettings: () => void | Promise<void>;
  restartFresh: () => Promise<void>;
  onProgress?: (event: FactoryResetProgressEvent) => void;
}

export async function executeFactoryReset(
  deps: FactoryResetDependencies,
): Promise<FactoryResetResult> {
  const homeDir = deps.homeDir ?? os.homedir();
  const emit = (event: FactoryResetProgressEvent) => {
    try {
      deps.onProgress?.(event);
    } catch {
      // Isolate UI progress listener errors.
    }
  };

  // Validate every deletion target BEFORE stopping or deleting anything.
  let safeConnectorDir: string;
  let safeScratchDir: string;
  let safeUpdatesDir: string;
  try {
    safeConnectorDir = assertSafeResetDirectory(deps.connectorDataDir, homeDir);
    safeScratchDir = assertSafeResetDirectory(resolveScratchWorkspacesDir(safeConnectorDir), homeDir);
    safeUpdatesDir = assertSafeResetDirectory(deps.updatesDir, homeDir);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    emit({ step: "stopping_services", percent: 0, status: "error", error: message });
    return { ok: false, error: message, clearedPaths: [] };
  }

  const clearedPaths: string[] = [];

  // Stage 1: Stop side browser & local Connector cleanly (must succeed before deleting anything).
  emit({ step: "stopping_services", percent: 15, status: "running" });
  try {
    await deps.disposeSideBrowser();
    await deps.stopConnector();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    emit({ step: "stopping_services", percent: 15, status: "error", error: message });
    return { ok: false, error: message, clearedPaths };
  }

  // Stage 2: Thoroughly destroy OS-keychain sealed secrets & in-memory allowlists.
  emit({ step: "clearing_secrets", percent: 35, status: "running" });
  try {
    await deps.clearSecrets();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    emit({ step: "clearing_secrets", percent: 35, status: "error", error: message });
    return { ok: false, error: message, clearedPaths };
  }

  // Stage 3: Wipe Electron default session (IDB vault, localStorage, cookies, caches) & side browser partition.
  emit({ step: "clearing_browser_data", percent: 60, status: "running" });
  try {
    await deps.clearBrowserStorage();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    emit({ step: "clearing_browser_data", percent: 60, status: "error", error: message });
    return { ok: false, error: message, clearedPaths };
  }

  // Stage 4: Wipe Connector dataDir (state.db, cache.db, keys, logs), scratch workspaces, updates cache, and desktop settings.
  emit({ step: "clearing_connector_data", percent: 85, status: "running" });
  try {
    if (await removeDirWithRetry(safeConnectorDir)) {
      clearedPaths.push(safeConnectorDir);
    }
    if (safeScratchDir !== safeConnectorDir && (await removeDirWithRetry(safeScratchDir))) {
      clearedPaths.push(safeScratchDir);
    }
    if (await removeDirWithRetry(safeUpdatesDir)) {
      clearedPaths.push(safeUpdatesDir);
    }
    await deps.resetSettings();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    emit({ step: "clearing_connector_data", percent: 85, status: "error", error: message });
    return { ok: false, error: message, clearedPaths };
  }

  // Stage 5: Boot a brand-new offline Connector and reload renderer into first-launch onboarding state.
  emit({ step: "restarting", percent: 95, status: "running" });
  try {
    await deps.restartFresh();
    emit({ step: "restarting", percent: 100, status: "done" });
    return { ok: true, clearedPaths };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    emit({ step: "restarting", percent: 95, status: "error", error: message });
    return { ok: false, error: message, clearedPaths };
  }
}
