/**
 * `PluginLoaderService` (`"pluginLoader"`): symmetric Cordis v4 plugin loader inside
 * the isolated Agent Plugin Host.
 *
 * Pre-installed built-in plugins and third-party user plugins run through the EXACT same
 * manifest parser, path containment check, `icon.svg` sanitizer/compiler, ESM loader,
 * and Cordis child Fiber lifecycle (`enable` / `disable` / `reload`).
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { Context, Service, type Disposable, type Fiber } from "cordis";
import { MeshCallError } from "meshcall";

import {
  compileSvgToAgentMark,
  PLUGIN_SDK_API_VERSION,
  validateAgentMark,
  type AgentMark,
  type CompiledAgentMark,
  type PluginPackageManifest,
} from "../plugin-sdk/index.js";
import "./agent-platform-service.js";
import type { PluginSummary } from "./protocol.js";

/** Pre-packaged Cordis plugin module loaded through the exact same lifecycle as on-disk plugins. */
export interface BuiltinPluginPackage {
  readonly manifest: PluginPackageManifest;
  readonly icon?: AgentMark;
  readonly iconSvg?: string;
  readonly plugin: unknown;
}

export interface PluginLoaderConfig {
  readonly builtinModules?: readonly BuiltinPluginPackage[];
  readonly builtinDirs?: readonly string[];
  readonly userDirs?: readonly string[];
  readonly safeMode?: boolean;
  readonly disabledPluginIds?: readonly string[];
  readonly allowBuiltinOverride?: boolean;
}

interface DiscoveredPlugin {
  readonly manifest: PluginPackageManifest;
  readonly dir: string;
  readonly entryPath: string;
  readonly iconPath: string | null;
  readonly inlinePlugin?: unknown;
  readonly inlineIcon?: AgentMark;
  readonly inlineIconSvg?: string;
  readonly source: "builtin" | "user";
}

interface LoadedPluginRecord {
  readonly discovered: DiscoveredPlugin;
  enabled: boolean;
  status: "loaded" | "disabled" | "error";
  error: string | null;
  fiber: Fiber | null;
  reloadCounter: number;
}

export function resolveContainedFile(pluginDir: string, relativeFile: string, label: string): string {
  const root = path.resolve(pluginDir);
  const resolved = path.resolve(root, relativeFile);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Plugin ${label} path escapes package root: "${relativeFile}"`);
  }
  if (!existsSync(resolved) || !statSync(resolved).isFile()) {
    throw new Error(`Plugin ${label} file not found: "${relativeFile}"`);
  }
  const realRoot = realpathSync(root);
  const realTarget = realpathSync(resolved);
  if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) {
    throw new Error(`Plugin ${label} symlink escapes package root: "${relativeFile}"`);
  }
  return realTarget;
}

export function parsePluginManifest(pluginDir: string): PluginPackageManifest | null {
  const standalonePath = path.join(pluginDir, "aa-plugin.json");
  const pkgPath = path.join(pluginDir, "package.json");

  let raw: Record<string, unknown> | null = null;
  let fallbackName: string | undefined;
  let fallbackVersion: string | undefined;
  let fallbackMain: string | undefined;

  if (existsSync(standalonePath) && statSync(standalonePath).isFile()) {
    raw = JSON.parse(readFileSync(standalonePath, "utf8")) as Record<string, unknown>;
  }
  if (existsSync(pkgPath) && statSync(pkgPath).isFile()) {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
    if (typeof pkg.name === "string") fallbackName = pkg.name;
    if (typeof pkg.version === "string") fallbackVersion = pkg.version;
    if (typeof pkg.main === "string") fallbackMain = pkg.main;
    if (!raw && pkg.agentsAnywhere && typeof pkg.agentsAnywhere === "object") {
      raw = pkg.agentsAnywhere as Record<string, unknown>;
    }
  }

  if (!raw) return null;

  const id = typeof raw.id === "string" ? raw.id.trim().toLowerCase() : "";
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : fallbackName ?? id;
  const version =
    typeof raw.version === "string" && raw.version.trim()
      ? raw.version.trim()
      : fallbackVersion ?? "0.0.0";
  const apiVersion = typeof raw.apiVersion === "number" ? raw.apiVersion : 0;
  const entry =
    typeof raw.entry === "string" && raw.entry.trim() ? raw.entry.trim() : fallbackMain ?? "";

  if (!id || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) {
    throw new Error(`Invalid plugin id "${String(raw.id ?? "")}" in ${pluginDir}`);
  }
  if (apiVersion !== PLUGIN_SDK_API_VERSION) {
    throw new Error(
      `Unsupported plugin apiVersion ${apiVersion} for "${id}" (expected ${PLUGIN_SDK_API_VERSION})`,
    );
  }
  if (!entry) {
    throw new Error(`Plugin "${id}" must specify an entry module`);
  }

  return {
    id,
    name,
    version,
    apiVersion,
    entry,
    ...(typeof raw.description === "string" ? { description: raw.description } : {}),
    ...(typeof raw.icon === "string" && raw.icon.trim() ? { icon: raw.icon.trim() } : {}),
    ...(Array.isArray(raw.capabilities)
      ? { capabilities: raw.capabilities.filter((c): c is string => typeof c === "string") }
      : {}),
  };
}

export class PluginLoaderService extends Service {
  static readonly name = "pluginLoader";
  static readonly inject = ["agentPlatform"] as const;

  private readonly _config: PluginLoaderConfig;
  private readonly _records = new Map<string, LoadedPluginRecord>();
  private readonly _disabledSet: Set<string>;

  constructor(ctx: Context, config: PluginLoaderConfig = {}) {
    super(ctx, "pluginLoader");
    this._config = config;
    this._disabledSet = new Set(
      (config.disabledPluginIds ?? []).map((id) => id.trim().toLowerCase()).filter(Boolean),
    );
  }

  async [Service.init](): Promise<Disposable<Promise<void>>> {
    await this.discoverAndLoadAll();
    return async () => {
      for (const rec of this._records.values()) {
        await rec.fiber?.dispose().catch(() => undefined);
        rec.fiber = null;
      }
      this._records.clear();
    };
  }

  listPlugins(): PluginSummary[] {
    return [...this._records.values()].map((rec) => ({
      id: rec.discovered.manifest.id,
      name: rec.discovered.manifest.name,
      version: rec.discovered.manifest.version,
      source: rec.discovered.source,
      enabled: rec.enabled,
      status: rec.status,
      ...(rec.error ? { error: rec.error } : { error: null }),
    }));
  }

  async discoverAndLoadAll(): Promise<void> {
    const discovered = new Map<string, DiscoveredPlugin>();
    const scanErrors: LoadedPluginRecord[] = [];

    const scanRoot = (rootDir: string, source: "builtin" | "user") => {
      if (!rootDir || !existsSync(rootDir)) return;
      let entries: string[];
      try {
        entries = readdirSync(rootDir).sort();
      } catch {
        return;
      }
      for (const name of entries) {
        if (name.startsWith(".")) continue;
        const candidateDir = path.join(rootDir, name);
        let st;
        try {
          st = statSync(candidateDir);
        } catch {
          continue;
        }
        if (!st.isDirectory()) continue;

        try {
          const manifest = parsePluginManifest(candidateDir);
          if (!manifest) continue;
          const entryPath = resolveContainedFile(candidateDir, manifest.entry, "entry");
          const iconPath = manifest.icon
            ? resolveContainedFile(candidateDir, manifest.icon, "icon")
            : null;
          const item: DiscoveredPlugin = {
            manifest,
            dir: candidateDir,
            entryPath,
            iconPath,
            source,
          };
          if (discovered.has(manifest.id)) {
            if (source === "user" && this._config.allowBuiltinOverride) {
              discovered.set(manifest.id, item);
            }
          } else {
            discovered.set(manifest.id, item);
          }
        } catch (err) {
          const id = name.toLowerCase().replace(/[^a-z0-9._-]/g, "-") || "invalid-plugin";
          scanErrors.push({
            discovered: {
              manifest: {
                id,
                name,
                version: "0.0.0",
                apiVersion: PLUGIN_SDK_API_VERSION,
                entry: "",
              },
              dir: candidateDir,
              entryPath: "",
              iconPath: null,
              source,
            },
            enabled: false,
            status: "error",
            error: err instanceof Error ? err.message : String(err),
            fiber: null,
            reloadCounter: 0,
          });
        }
      }
    };

    for (const mod of this._config.builtinModules ?? []) {
      const id = mod.manifest.id.trim().toLowerCase();
      if (!id) continue;
      discovered.set(id, {
        manifest: { ...mod.manifest, id },
        dir: "",
        entryPath: "",
        iconPath: null,
        inlinePlugin: mod.plugin,
        ...(mod.icon ? { inlineIcon: mod.icon } : {}),
        ...(mod.iconSvg ? { inlineIconSvg: mod.iconSvg } : {}),
        source: "builtin",
      });
    }
    for (const dir of this._config.builtinDirs ?? []) {
      scanRoot(dir, "builtin");
    }
    for (const dir of this._config.userDirs ?? []) {
      scanRoot(dir, "user");
    }

    for (const errRec of scanErrors) {
      if (!this._records.has(errRec.discovered.manifest.id)) {
        this._records.set(errRec.discovered.manifest.id, errRec);
      }
    }

    for (const item of discovered.values()) {
      const id = item.manifest.id;
      const blockedBySafeMode = this._config.safeMode === true && item.source === "user";
      const explicitlyDisabled = this._disabledSet.has(id);

      const rec: LoadedPluginRecord = {
        discovered: item,
        enabled: !explicitlyDisabled,
        status: "disabled",
        error: blockedBySafeMode && !explicitlyDisabled ? "Skipped in Safe Mode" : null,
        fiber: null,
        reloadCounter: 0,
      };
      this._records.set(id, rec);

      if (rec.enabled && !blockedBySafeMode) {
        await this._mountRecord(rec);
      }
    }
  }

  async enablePlugin(rawId: string): Promise<PluginSummary> {
    const id = rawId.trim().toLowerCase();
    const rec = this._records.get(id);
    if (!rec) {
      throw new MeshCallError("aa.plugin.v1.not_found", `Unknown plugin "${rawId}"`, { retryable: false });
    }
    if (this._config.safeMode === true && rec.discovered.source === "user") {
      throw new MeshCallError(
        "permission_denied",
        `Cannot enable user plugin "${id}" while Safe Mode is active`,
        { retryable: false, details: { reason: "safe_mode_active", plugin_id: id } },
      );
    }
    this._disabledSet.delete(id);
    rec.enabled = true;
    if (rec.status !== "loaded") {
      await this._mountRecord(rec);
    }
    return this._toSummary(rec);
  }

  async disablePlugin(rawId: string): Promise<PluginSummary> {
    const id = rawId.trim().toLowerCase();
    const rec = this._records.get(id);
    if (!rec) {
      throw new MeshCallError("aa.plugin.v1.not_found", `Unknown plugin "${rawId}"`, { retryable: false });
    }
    this._disabledSet.add(id);
    rec.enabled = false;
    await this.ctx.agentPlatform.stopAgentsForPlugin(id).catch(() => undefined);
    await rec.fiber?.dispose().catch(() => undefined);
    await this.ctx.agentPlatform.waitForPendingStops().catch(() => undefined);
    rec.fiber = null;
    rec.status = "disabled";
    rec.error = null;
    return this._toSummary(rec);
  }

  async reloadPlugin(rawId: string): Promise<PluginSummary> {
    const id = rawId.trim().toLowerCase();
    const rec = this._records.get(id);
    if (!rec) {
      throw new MeshCallError("aa.plugin.v1.not_found", `Unknown plugin "${rawId}"`, { retryable: false });
    }
    if (this._config.safeMode === true && rec.discovered.source === "user") {
      throw new MeshCallError(
        "permission_denied",
        `Cannot reload user plugin "${id}" while Safe Mode is active`,
        { retryable: false, details: { reason: "safe_mode_active", plugin_id: id } },
      );
    }
    await this.ctx.agentPlatform.stopAgentsForPlugin(id).catch(() => undefined);
    await rec.fiber?.dispose().catch(() => undefined);
    await this.ctx.agentPlatform.waitForPendingStops().catch(() => undefined);
    rec.fiber = null;
    rec.reloadCounter += 1;
    rec.enabled = true;
    this._disabledSet.delete(id);

    if (rec.discovered.dir) {
      try {
        const refreshedManifest = parsePluginManifest(rec.discovered.dir);
        if (!refreshedManifest) {
          throw new Error(`Missing plugin manifest in ${rec.discovered.dir}`);
        }
        const entryPath = resolveContainedFile(rec.discovered.dir, refreshedManifest.entry, "entry");
        const iconPath = refreshedManifest.icon
          ? resolveContainedFile(rec.discovered.dir, refreshedManifest.icon, "icon")
          : null;
        const nextRec: LoadedPluginRecord = {
          discovered: {
            ...rec.discovered,
            manifest: refreshedManifest,
            entryPath,
            iconPath,
          },
          enabled: true,
          status: "disabled",
          error: null,
          fiber: null,
          reloadCounter: rec.reloadCounter,
        };
        this._records.set(id, nextRec);
        await this._mountRecord(nextRec);
        return this._toSummary(nextRec);
      } catch (err) {
        rec.status = "error";
        rec.error = err instanceof Error ? err.message : String(err);
        return this._toSummary(rec);
      }
    }

    await this._mountRecord(rec);
    return this._toSummary(rec);
  }

  async rescanUserPlugins(options?: {
    readonly reloadPluginId?: string;
    readonly removePluginId?: string;
  }): Promise<PluginSummary[]> {
    const removeId = options?.removePluginId?.trim().toLowerCase();
    if (removeId) {
      const existing = this._records.get(removeId);
      if (existing && existing.discovered.source === "user") {
        await this.ctx.agentPlatform.stopAgentsForPlugin(removeId).catch(() => undefined);
        await existing.fiber?.dispose().catch(() => undefined);
        await this.ctx.agentPlatform.waitForPendingStops().catch(() => undefined);
        this._records.delete(removeId);
        this._disabledSet.delete(removeId);
      }
    }

    const discovered = new Map<string, DiscoveredPlugin>();
    const scanErrors = new Map<string, LoadedPluginRecord>();

    for (const rootDir of this._config.userDirs ?? []) {
      if (!rootDir || !existsSync(rootDir)) continue;
      let entries: string[];
      try {
        entries = readdirSync(rootDir).sort();
      } catch {
        continue;
      }
      for (const name of entries) {
        if (name.startsWith(".")) continue;
        const candidateDir = path.join(rootDir, name);
        let st;
        try {
          st = statSync(candidateDir);
        } catch {
          continue;
        }
        if (!st.isDirectory()) continue;

        try {
          const manifest = parsePluginManifest(candidateDir);
          if (!manifest) continue;
          const entryPath = resolveContainedFile(candidateDir, manifest.entry, "entry");
          const iconPath = manifest.icon
            ? resolveContainedFile(candidateDir, manifest.icon, "icon")
            : null;
          discovered.set(manifest.id, {
            manifest,
            dir: candidateDir,
            entryPath,
            iconPath,
            source: "user",
          });
        } catch (err) {
          const id = name.toLowerCase().replace(/[^a-z0-9._-]/g, "-") || "invalid-plugin";
          scanErrors.set(id, {
            discovered: {
              manifest: {
                id,
                name,
                version: "0.0.0",
                apiVersion: PLUGIN_SDK_API_VERSION,
                entry: "",
              },
              dir: candidateDir,
              entryPath: "",
              iconPath: null,
              source: "user",
            },
            enabled: false,
            status: "error",
            error: err instanceof Error ? err.message : String(err),
            fiber: null,
            reloadCounter: 0,
          });
        }
      }
    }

    // Dispose and remove any user plugins that disappeared from disk.
    for (const [id, rec] of [...this._records.entries()]) {
      if (rec.discovered.source !== "user") continue;
      if (!discovered.has(id) && !scanErrors.has(id)) {
        await this.ctx.agentPlatform.stopAgentsForPlugin(id).catch(() => undefined);
        await rec.fiber?.dispose().catch(() => undefined);
        await this.ctx.agentPlatform.waitForPendingStops().catch(() => undefined);
        this._records.delete(id);
      }
    }

    // Record scan errors (unless a built-in plugin owns that ID).
    for (const [id, errRec] of scanErrors.entries()) {
      const existing = this._records.get(id);
      if (existing && existing.discovered.source === "builtin") continue;
      if (existing?.fiber) {
        await this.ctx.agentPlatform.stopAgentsForPlugin(id).catch(() => undefined);
        await existing.fiber.dispose().catch(() => undefined);
        await this.ctx.agentPlatform.waitForPendingStops().catch(() => undefined);
      }
      this._records.set(id, errRec);
    }

    const reloadId = options?.reloadPluginId?.trim().toLowerCase();
    for (const [id, item] of discovered.entries()) {
      const existing = this._records.get(id);
      if (existing && existing.discovered.source === "builtin" && !this._config.allowBuiltinOverride) {
        continue;
      }
      const blockedBySafeMode = this._config.safeMode === true;
      const explicitlyDisabled = this._disabledSet.has(id);

      if (existing && existing.discovered.source === "user" && id !== reloadId) {
        continue;
      }

      const nextCounter = existing ? existing.reloadCounter + 1 : 0;
      if (existing) {
        await this.ctx.agentPlatform.stopAgentsForPlugin(id).catch(() => undefined);
        await existing.fiber?.dispose().catch(() => undefined);
        await this.ctx.agentPlatform.waitForPendingStops().catch(() => undefined);
      }

      const rec: LoadedPluginRecord = {
        discovered: item,
        enabled: !explicitlyDisabled,
        status: "disabled",
        error: blockedBySafeMode && !explicitlyDisabled ? "Skipped in Safe Mode" : null,
        fiber: null,
        reloadCounter: nextCounter,
      };
      this._records.set(id, rec);
      if (rec.enabled && !blockedBySafeMode) {
        await this._mountRecord(rec);
      }
    }

    return this.listPlugins();
  }

  private async _mountRecord(rec: LoadedPluginRecord): Promise<void> {
    const { manifest, entryPath, iconPath, inlinePlugin, inlineIcon, inlineIconSvg } = rec.discovered;
    try {
      let compiledIcon: CompiledAgentMark | null = null;
      if (iconPath) {
        compiledIcon = compileSvgToAgentMark(readFileSync(iconPath, "utf8"));
      } else if (inlineIconSvg) {
        compiledIcon = compileSvgToAgentMark(inlineIconSvg);
      } else if (inlineIcon) {
        compiledIcon = validateAgentMark(inlineIcon);
      }

      let pluginExport: Record<string, unknown>;
      if (inlinePlugin !== undefined) {
        pluginExport = inlinePlugin as Record<string, unknown>;
      } else {
        const modUrl =
          rec.reloadCounter > 0
            ? `${pathToFileURL(entryPath).href}?reload=${rec.reloadCounter}-${Date.now()}`
            : pathToFileURL(entryPath).href;
        const imported = (await import(modUrl)) as Record<string, unknown>;
        pluginExport = (imported.default ?? imported.plugin ?? imported) as Record<string, unknown>;
      }
      if (!pluginExport || (typeof pluginExport !== "function" && typeof pluginExport.apply !== "function")) {
        throw new Error(`Plugin "${manifest.id}" entry must export a Cordis plugin (apply function or default function)`);
      }

      const fiber = this.ctx.agentPlatform.withLoadingContext(manifest.id, compiledIcon, () =>
        this.ctx.use(pluginExport as unknown as Parameters<Context["use"]>[0]),
      );
      await fiber;
      rec.fiber = fiber;
      rec.status = "loaded";
      rec.error = null;
    } catch (err) {
      rec.fiber = null;
      rec.status = "error";
      rec.error = err instanceof Error ? err.message : String(err);
    }
  }

  private _toSummary(rec: LoadedPluginRecord): PluginSummary {
    return {
      id: rec.discovered.manifest.id,
      name: rec.discovered.manifest.name,
      version: rec.discovered.manifest.version,
      source: rec.discovered.source,
      enabled: rec.enabled,
      status: rec.status,
      error: rec.error,
    };
  }
}

declare module "cordis" {
  interface Context {
    pluginLoader: PluginLoaderService;
  }
}
