/**
 * `AgentsPluginsController`: Owner-only plugin management RPCs (`list_plugins`, `install_plugin`,
 * `uninstall_plugin`, `enable_plugin`, `disable_plugin`, `reload_plugin`, `exit_safe_mode`),
 * declarative `invoke_agent_action`, and on-demand `get_agent_icons` (owner + collaborator).
 *
 * ZERO hardcoded Agent IDs.
 */

import { MeshCallError } from "meshcall";

import {
  installPluginPackage,
  uninstallPluginPackage,
  type PluginRuntimeBridge,
} from "../../plugin-host/index.js";
import {
  validateAgentMark,
  type LocalizedString,
  type PluginActionDescriptor,
  type PluginAddonStatus,
} from "../../plugin-sdk/index.js";
import type { CacheDb } from "../../storage/cache-db.js";
import type { MultiAgentAapHub } from "../../runtime/agents/multi-agent-aap-hub.js";
import type { AgentServiceHubAccessor } from "./hub-accessor.js";
import { invalid, toMeshError } from "./schemas.js";

export const MAX_AGENT_ICONS_BATCH = 64;

function toWireLocalized(value: LocalizedString): string | { default: string; i18n?: Record<string, string> } {
  if (typeof value === "string") return value;
  return {
    default: value.default,
    ...(value.i18n ? { i18n: { ...value.i18n } } : {}),
  };
}

function toWireAction(action: PluginActionDescriptor) {
  return {
    id: action.id,
    label: toWireLocalized(action.label),
    ...(action.description !== undefined ? { description: toWireLocalized(action.description) } : {}),
    ...(action.destructive !== undefined ? { destructive: action.destructive } : {}),
    ...(action.confirmPrompt !== undefined ? { confirmPrompt: toWireLocalized(action.confirmPrompt) } : {}),
    ...(action.platforms ? { platforms: [...action.platforms] } : {}),
  };
}

function toWireAddonStatus(addon: PluginAddonStatus | null | undefined) {
  if (!addon) return undefined;
  return {
    ...(addon.summary !== undefined ? { summary: toWireLocalized(addon.summary) } : {}),
    rows: addon.rows.map((row) => ({
      key: row.key,
      label: toWireLocalized(row.label),
      value: toWireLocalized(row.value),
      ...(row.tone !== undefined ? { tone: row.tone } : {}),
    })),
    ...(addon.actions ? { actions: addon.actions.map(toWireAction) } : {}),
  };
}

function toWireHostStatus(bridge: PluginRuntimeBridge) {
  const snap = bridge.getHostSnapshot();
  return {
    state: snap.state,
    safe_mode: snap.safeMode,
    last_error: snap.lastError,
  };
}

function normalizePluginError(err: unknown, pluginId?: string): MeshCallError {
  if (err instanceof MeshCallError) {
    if (err.code === "aa.plugin.v1.not_found") {
      return new MeshCallError("not_found", err.message, {
        retryable: false,
        details: { reason: "plugin_not_found", ...(pluginId ? { plugin_id: pluginId } : {}) },
      });
    }
    return err;
  }
  return toMeshError(err);
}

export interface AgentsPluginsControllerOptions {
  readonly dataDir: string;
  readonly hub: MultiAgentAapHub;
  readonly hubAccess: AgentServiceHubAccessor;
  readonly cacheDb: CacheDb;
  readonly getBridge: () => PluginRuntimeBridge;
}

export class AgentsPluginsController {
  private readonly dataDir: string;
  private readonly hub: MultiAgentAapHub;
  private readonly hubAccess: AgentServiceHubAccessor;
  private readonly cacheDb: CacheDb;
  private readonly getBridge: () => PluginRuntimeBridge;

  constructor(options: AgentsPluginsControllerOptions) {
    this.dataDir = options.dataDir;
    this.hub = options.hub;
    this.hubAccess = options.hubAccess;
    this.cacheDb = options.cacheDb;
    this.getBridge = options.getBridge;
  }

  getAgentIcons(agentIds: readonly string[]) {
    if (agentIds.length > MAX_AGENT_ICONS_BATCH) {
      throw invalid(
        `get_agent_icons accepts at most ${MAX_AGENT_ICONS_BATCH} agent IDs per call`,
        "too_many_agent_ids",
      );
    }
    const icons: Record<
      string,
      {
        icon_hash: string;
        mark: {
          viewBox: string;
          shapes: Array<string | { d: string; evenOdd?: true; stroke?: number; opacity?: number }>;
        };
      }
    > = {};
    const seen = new Set<string>();
    for (const rawId of agentIds) {
      const id = rawId.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const manifest = this.hubAccess.manifestOf(id);
      if (!manifest?.icon) continue;
      try {
        const compiled = validateAgentMark(manifest.icon);
        icons[id] = {
          icon_hash: manifest.iconHash ?? compiled.hash,
          mark: {
            viewBox: compiled.mark.viewBox,
            shapes: compiled.mark.shapes.map((s) => (typeof s === "string" ? s : { ...s })),
          },
        };
      } catch {
        // Skip invalid marks defensively rather than failing the whole batch.
      }
    }
    return { icons };
  }

  async invokeAgentAction(
    agentId: string,
    actionId: string,
    input: Record<string, unknown> | undefined,
    signal?: AbortSignal,
  ) {
    return this.hub.withAgentWrite(agentId, () => this.runAction(agentId, actionId, input, signal));
  }

  private async runAction(agentId: string, actionId: string, input?: Record<string, unknown>, signal?: AbortSignal) {
    try {
      const bridge = this.getBridge();
      const expectedEpoch = this.hub.runtimes.get(agentId)?.activeRuntimeEpoch ?? null;
      const env = await this.hubAccess.resolveAgentRuntimeEnv(agentId);
      const settings = this.hubAccess.effectivePluginSettings(agentId);
      const res = await bridge.invokeAction(agentId, actionId, {
        expectedEpoch,
        ...(input ? { input } : {}),
        env,
        settings,
        ...(signal ? { signal } : {}),
      });
      // Actions have no restart_if_running permission. Surface the pending change without stopping work.
      if (res.ok && res.restartRequired) {
        await this.hub.onAgentSettingsChanged(agentId, {
          change: { keys: ["action:" + actionId], activation: "restart" },
        });
      }
      const wireStatus = toWireAddonStatus(res.status);
      return {
        ok: Boolean(res.ok),
        ...(res.message !== undefined ? { message: toWireLocalized(res.message) } : {}),
        ...(wireStatus !== undefined ? { status: wireStatus } : {}),
        ...(res.restartRequired !== undefined ? { restart_required: res.restartRequired } : {}),
        ...(res.data !== undefined ? { data: res.data } : {}),
      };
    } catch (err) {
      throw toMeshError(err);
    }
  }

  async listPlugins() {
    try {
      const bridge = this.getBridge();
      await bridge.ready;
      const plugins = await bridge.listPlugins();
      return {
        plugins: [...plugins],
        plugin_host: toWireHostStatus(bridge),
      };
    } catch (err) {
      throw normalizePluginError(err);
    }
  }

  async installPlugin(input: {
    readonly source_path?: string | undefined;
    readonly archive_base64?: string | undefined;
    readonly filename?: string | undefined;
    readonly overwrite?: boolean | undefined;
  }) {
    try {
      const bridge = this.getBridge();
      await bridge.ready;
      const currentPlugins = await bridge.listPlugins();
      const builtinPluginIds = new Set(
        currentPlugins.filter((p) => p.source === "builtin").map((p) => p.id),
      );
      const installed = installPluginPackage({
        dataDir: this.dataDir,
        ...(input.source_path !== undefined ? { sourcePath: input.source_path } : {}),
        ...(input.archive_base64 !== undefined ? { archiveBase64: input.archive_base64 } : {}),
        ...(input.filename !== undefined ? { filename: input.filename } : {}),
        ...(input.overwrite !== undefined ? { overwrite: input.overwrite } : {}),
        builtinPluginIds,
      });
      const updatedPlugins = await bridge.rescanPlugins({ reloadPluginId: installed.pluginId });
      await this.syncCatalogAfterPluginMutation();
      const summary = updatedPlugins.find((p) => p.id === installed.pluginId);
      if (!summary) {
        throw new MeshCallError(
          "internal",
          `Plugin "${installed.pluginId}" was installed on disk but not reported by Plugin Host`,
          { retryable: false, details: { reason: "plugin_rescan_missing", plugin_id: installed.pluginId } },
        );
      }
      return { plugin: summary };
    } catch (err) {
      throw normalizePluginError(err);
    }
  }

  async uninstallPlugin(pluginId: string) {
    const id = pluginId.trim().toLowerCase();
    try {
      const bridge = this.getBridge();
      await bridge.ready;
      const currentPlugins = await bridge.listPlugins();
      const builtinPluginIds = new Set(
        currentPlugins.filter((p) => p.source === "builtin").map((p) => p.id),
      );
      if (id.startsWith("builtin-") || builtinPluginIds.has(id)) {
        throw invalid(`Built-in plugin "${id}" cannot be uninstalled`, "builtin_plugin");
      }
      // Dispose the live plugin Fiber and stop its agents before removing files from disk.
      await bridge.rescanPlugins({ removePluginId: id });
      const { removed } = uninstallPluginPackage({
        dataDir: this.dataDir,
        pluginId: id,
        builtinPluginIds,
      });
      await bridge.rescanPlugins({ removePluginId: id });
      await this.syncCatalogAfterPluginMutation();
      return { removed };
    } catch (err) {
      throw normalizePluginError(err, id);
    }
  }

  async enablePlugin(pluginId: string) {
    const id = pluginId.trim().toLowerCase();
    try {
      const bridge = this.getBridge();
      await bridge.ready;
      const plugin = await bridge.enablePlugin(id);
      await this.syncCatalogAfterPluginMutation();
      return { plugin };
    } catch (err) {
      throw normalizePluginError(err, id);
    }
  }

  async disablePlugin(pluginId: string) {
    const id = pluginId.trim().toLowerCase();
    try {
      const bridge = this.getBridge();
      await bridge.ready;
      const plugin = await bridge.disablePlugin(id);
      await this.syncCatalogAfterPluginMutation();
      return { plugin };
    } catch (err) {
      throw normalizePluginError(err, id);
    }
  }

  async reloadPlugin(pluginId: string) {
    const id = pluginId.trim().toLowerCase();
    try {
      const bridge = this.getBridge();
      await bridge.ready;
      const plugin = await bridge.reloadPlugin(id);
      await this.syncCatalogAfterPluginMutation();
      return { plugin };
    } catch (err) {
      throw normalizePluginError(err, id);
    }
  }

  async exitSafeMode() {
    try {
      const bridge = this.getBridge();
      await bridge.ready;
      const snap = await bridge.exitSafeMode();
      await this.syncCatalogAfterPluginMutation();
      return {
        plugin_host: {
          state: snap.state,
          safe_mode: snap.safeMode,
          last_error: snap.lastError,
        },
      };
    } catch (err) {
      throw normalizePluginError(err);
    }
  }

  private async syncCatalogAfterPluginMutation(): Promise<void> {
    if (typeof (this.hub as { refreshPluginCatalog?: () => Promise<unknown> }).refreshPluginCatalog === "function") {
      await this.hub.refreshPluginCatalog();
    }
    this.cacheDb.invalidateAgentsScan();
    await this.hub.scan(true).catch(() => undefined);
    if (typeof (this.hub as { notifyCatalogChanged?: () => void }).notifyCatalogChanged === "function") {
      this.hub.notifyCatalogChanged();
    }
  }
}
