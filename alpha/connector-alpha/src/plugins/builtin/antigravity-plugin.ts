/**
 * Pre-installed built-in Cordis plugin for Antigravity (`builtin-antigravity`).
 *
 * Supports dual ACP / Native Connect RPC transport, live hot-updating `agy_app_data_dir`
 * without restarting the adapter, Antigravity Desktop Sidecar inspection/installation using
 * host-resolved standalone Node (`ctx.hostRuntime`), AAP `authenticate("logout")` sign-out,
 * Google subscription usage, native config driver, and `stagedBinary` updates.
 */

import os from "node:os";

import type { Context } from "cordis";
import { AapError } from "@anywhere-labs/aap";
import { AgyAgentAdapter } from "@anywhere-labs/aap-adapter-agy";

import {
  defineAgentPlugin,
  PLUGIN_SDK_API_VERSION,
  type AgentHandle,
  type AgentPluginDefinition,
  type LocalizedString,
  type PluginActionDescriptor,
  type PluginAddonStatus,
  type PluginPackageManifest,
  type PluginStatusRow,
} from "../../plugin-sdk/index.js";
import type { BuiltinPluginPackage } from "../../plugin-host/plugin-loader.js";
import { runAgentSignOut } from "../../runtime/agents/agent-auth.js";
import {
  AGENT_CATALOG,
  defaultProbeBinary,
  findProgram,
  mergeBuiltInArgs,
  probeAgentVersion,
} from "../../runtime/agents/agent-catalog.js";
import {
  installAgySidecarPlugin,
  probeAgyNativeStatus,
  resolveAgyPluginDirectory,
  type AgyNativeIntegrationStatus,
  type AgyPluginState,
  type AgyTransportMode,
} from "../../runtime/agents/agy-native-manager.js";
import {
  createExitChannel,
  resolveAgyDesktopIntegration,
  resolveAgyTransport,
} from "../../runtime/agents/drivers/registry.js";
import { createRestartCheck } from "../../runtime/agents/drivers/restart-check.js";
import { managedToolsCatalogFolders } from "../../runtime/agents/managed-npm.js";
import { readSubscriptionUsage } from "../../runtime/agents/subscription-usage.js";
import type { ConfigUtilsPluginService } from "../support/config-utils-plugin.js";
import type { HostRuntimePluginService } from "../support/host-runtime-plugin.js";
import type { UpdateUtilsPluginService } from "../support/update-utils-plugin.js";
import { BUILTIN_AGENT_MARKS } from "./agent-marks.js";
import { AGY_SETTINGS_SCHEMA, BUILTIN_AGENT_ALIASES } from "./static-skill-targets.js";

export { AGY_SETTINGS_SCHEMA };

const AGY_ACTIONS: readonly PluginActionDescriptor[] = [
  {
    id: "install_agy_sidecar",
    label: {
      default: "Install or update Antigravity Desktop Sidecar",
      i18n: { "zh-CN": "安装或更新 Antigravity 桌面端侧车插件" },
    },
    description: {
      default:
        "Install the agents-anywhere sidecar plugin into Antigravity so Native Connect RPC mode can attach to a running Antigravity Desktop instance.",
      i18n: {
        "zh-CN": "向 Antigravity 安装 agents-anywhere 侧车插件，使原生 Connect RPC 模式能够连接正在运行的桌面端。",
      },
    },
    destructive: false,
  },
];

function parseConfiguredTransport(raw: unknown): AgyTransportMode | null {
  if (raw === "acp" || raw === "native") return raw;
  return null;
}

function parseConfiguredBoolean(raw: unknown): boolean | null {
  return typeof raw === "boolean" ? raw : null;
}

function formatAgyTransport(transport: AgyTransportMode): LocalizedString {
  return transport === "native"
    ? { default: "Native Connect RPC", i18n: { "zh-CN": "原生 Connect RPC" } }
    : { default: "ACP (Stable)", i18n: { "zh-CN": "ACP（稳定）" } };
}

function formatAgyPluginState(state: AgyPluginState): LocalizedString {
  switch (state) {
    case "installed":
      return { default: "Installed", i18n: { "zh-CN": "已安装" } };
    case "outdated":
      return { default: "Update available", i18n: { "zh-CN": "有可用更新" } };
    case "disabled":
      return { default: "Disabled", i18n: { "zh-CN": "已停用" } };
    case "agy_missing":
      return { default: "Antigravity not found", i18n: { "zh-CN": "未检测到 Antigravity" } };
    case "error":
      return { default: "Error", i18n: { "zh-CN": "异常" } };
    case "not_installed":
    default:
      return { default: "Not installed", i18n: { "zh-CN": "未安装" } };
  }
}

function formatAgyInstallOutcome(
  outcome: Awaited<ReturnType<typeof installAgySidecarPlugin>>["outcome"],
): LocalizedString {
  switch (outcome) {
    case "installed":
      return { default: "Antigravity Desktop Sidecar installed", i18n: { "zh-CN": "已安装 Antigravity 桌面端侧车插件" } };
    case "updated":
      return { default: "Antigravity Desktop Sidecar updated", i18n: { "zh-CN": "已更新 Antigravity 桌面端侧车插件" } };
    case "disabled":
      return { default: "Antigravity Desktop Sidecar is installed but disabled", i18n: { "zh-CN": "Antigravity 桌面端侧车插件已安装但处于停用状态" } };
    case "current":
    default:
      return { default: "Antigravity Desktop Sidecar is up to date", i18n: { "zh-CN": "Antigravity 桌面端侧车插件已是最新版本" } };
  }
}

export function formatAgyAddonStatus(status: AgyNativeIntegrationStatus): PluginAddonStatus {
  const activelyLinked =
    status.transport === "native" &&
    status.desktop_integration_enabled &&
    status.sidecar_connected;

  const pluginTone: PluginStatusRow["tone"] =
    status.plugin_state === "installed"
      ? "ok"
      : status.plugin_state === "outdated" || status.plugin_state === "disabled"
        ? "warn"
        : status.plugin_state === "error" || status.plugin_state === "agy_missing"
          ? "error"
          : "neutral";

  const sidecarValue: LocalizedString = activelyLinked
    ? { default: "Connected", i18n: { "zh-CN": "已连接" } }
    : status.sidecar_connected && status.transport !== "native"
      ? {
          default: "Ready (requires Native mode)",
          i18n: { "zh-CN": "已就绪（需切至原生模式）" },
        }
      : status.sidecar_connected && !status.desktop_integration_enabled
        ? {
            default: "Ready (integration off)",
            i18n: { "zh-CN": "已就绪（未启用联动）" },
          }
        : { default: "Disconnected", i18n: { "zh-CN": "未连接" } };

  const rows: PluginStatusRow[] = [
    {
      key: "transport",
      label: { default: "Transport", i18n: { "zh-CN": "传输模式" } },
      value: formatAgyTransport(status.transport),
      tone: "neutral",
    },
    {
      key: "desktop_integration_enabled",
      label: { default: "Desktop Integration", i18n: { "zh-CN": "桌面端联动" } },
      value: status.desktop_integration_enabled
        ? { default: "Enabled", i18n: { "zh-CN": "已启用" } }
        : { default: "Disabled", i18n: { "zh-CN": "未启用" } },
      tone: status.desktop_integration_enabled ? "ok" : "neutral",
    },
    {
      key: "plugin_state",
      label: { default: "Sidecar Plugin", i18n: { "zh-CN": "侧车插件状态" } },
      value: formatAgyPluginState(status.plugin_state),
      tone: pluginTone,
    },
    {
      key: "plugin_version",
      label: { default: "Plugin Version", i18n: { "zh-CN": "插件版本" } },
      value: status.plugin_version ?? status.expected_plugin_version,
      tone: status.plugin_state === "outdated" ? "warn" : "neutral",
    },
    {
      key: "desktop_running",
      label: { default: "Antigravity Desktop", i18n: { "zh-CN": "桌面端运行状态" } },
      value: status.desktop_running
        ? { default: "Running", i18n: { "zh-CN": "运行中" } }
        : { default: "Not running", i18n: { "zh-CN": "未运行" } },
      tone: status.desktop_running ? "ok" : "neutral",
    },
    {
      key: "sidecar_connected",
      label: { default: "Sidecar Connected", i18n: { "zh-CN": "侧车连接" } },
      value: sidecarValue,
      tone: activelyLinked ? "ok" : "neutral",
    },
    {
      key: "node_available",
      label: { default: "Standalone Node.js", i18n: { "zh-CN": "独立 Node.js 运行时" } },
      value: status.node_available
        ? { default: "Available", i18n: { "zh-CN": "可用" } }
        : { default: "Missing", i18n: { "zh-CN": "缺失" } },
      tone: status.node_available ? "ok" : "warn",
    },
    {
      key: "language_server_available",
      label: { default: "Language Server", i18n: { "zh-CN": "本地语言服务" } },
      value: status.language_server_available
        ? { default: "Found", i18n: { "zh-CN": "已检测到" } }
        : { default: "Not found", i18n: { "zh-CN": "未检测到" } },
      tone: status.language_server_available ? "ok" : "neutral",
    },
  ];

  const transportLabel = formatAgyTransport(status.transport);
  return {
    summary: activelyLinked
      ? {
          default: "Antigravity Desktop Sidecar connected",
          i18n: { "zh-CN": "Antigravity 桌面端侧车已连接" },
        }
      : {
          default: `Antigravity (${typeof transportLabel === "string" ? transportLabel : transportLabel.default})`,
          i18n: {
            "zh-CN": `Antigravity（${
              typeof transportLabel === "string"
                ? transportLabel
                : (transportLabel.i18n?.["zh-CN"] ?? transportLabel.default)
            }）`,
          },
        },
    rows,
    actions: AGY_ACTIONS,
    raw: status as unknown as Record<string, unknown>,
  };
}

interface LiveAgyHandleState {
  readonly transport: AgyTransportMode;
  readonly desktopIntegration: boolean;
  readonly env: NodeJS.ProcessEnv;
}

export function createBuiltinAntigravityPlugin(): BuiltinPluginPackage {
  const catalogEntry = AGENT_CATALOG.find((a) => a.id === "antigravity")!;
  const mark = BUILTIN_AGENT_MARKS.antigravity!;

  const manifest: PluginPackageManifest = {
    id: "builtin-antigravity",
    name: catalogEntry.name,
    version: "3.0.1",
    apiVersion: PLUGIN_SDK_API_VERSION,
    entry: "builtin:builtin-antigravity",
    description: "Pre-installed plugin for Antigravity (ACP + Native Connect RPC Sidecar)",
  };

  const plugin = defineAgentPlugin<void>(
    "builtin-antigravity",
    (ctx: Context): AgentPluginDefinition => {
      const configFs = (ctx as Context & { configFs: ConfigUtilsPluginService }).configFs;
      const updateUtils = (ctx as Context & { updateUtils: UpdateUtilsPluginService }).updateUtils;
      const hostRuntime = (ctx as Context & { hostRuntime: HostRuntimePluginService }).hostRuntime;

      const liveStateByHandle = new WeakMap<AgentHandle, LiveAgyHandleState>();
      const configDriver = configFs.createConfigFacet("antigravity");

      const resolveAgyCommand = (
        env: NodeJS.ProcessEnv,
        settings?: Readonly<Record<string, unknown>>,
      ): string => {
        const fromSettings =
          typeof settings?.command === "string" && settings.command.trim()
            ? settings.command.trim()
            : undefined;
        if (fromSettings) return fromSettings;
        const folders = [
          ...(catalogEntry.folders ?? []),
          ...managedToolsCatalogFolders(env),
        ];
        return findProgram(catalogEntry.programs, { folders, env }) ?? "agy";
      };

      const ops = updateUtils.createOpsFacet(catalogEntry, {
        beforeUpdate: async () => ({
          stopRunning: true,
          preCommands: [],
          fallbackManagers: [],
          detail: "Stop running Antigravity CLI before atomic staged binary swap",
        }),
      });

      const auth = updateUtils.createAuthFacet(catalogEntry, {
        signOut: async (signOutCtx) => {
          const envRecord: Record<string, string> = {};
          for (const [k, v] of Object.entries(signOutCtx.env)) {
            if (v !== undefined) envRecord[k] = v;
          }
          const res = await runAgentSignOut({
            agentId: "antigravity",
            catalogAgent: catalogEntry,
            program: signOutCtx.program ?? null,
            env: envRecord,
            acpLogout: async (signal) => {
              if (signOutCtx.liveHandler) {
                await signOutCtx.liveHandler.authenticate(
                  { method_id: "logout" },
                  { ...(signal ? { signal } : {}) },
                );
                return;
              }
              // Cold sign-out: temporarily spin up a one-shot Antigravity adapter and invoke
              // `authenticate({ method_id: "logout" })`, tearing it down immediately in `finally`.
              const transport = resolveAgyTransport(
                signOutCtx.env,
                parseConfiguredTransport(signOutCtx.settings?.agy_transport),
              );
              const desktopIntegration = resolveAgyDesktopIntegration(
                signOutCtx.env,
                parseConfiguredBoolean(signOutCtx.settings?.agy_desktop_integration),
              );
              const standaloneNode =
                transport === "native" ? hostRuntime.resolveStandaloneNode(signOutCtx.env) : null;
              const agyCommand =
                signOutCtx.program?.trim() || resolveAgyCommand(signOutCtx.env, signOutCtx.settings);
              const adapter = await AgyAgentAdapter.connect({
                agentId: "antigravity",
                agentTitle: catalogEntry.name,
                agyCommand,
                acpArgs: mergeBuiltInArgs(catalogEntry.args ?? ["acp"], []),
                transport,
                ...(transport === "native"
                  ? {
                      native: {
                        pluginDirectory: resolveAgyPluginDirectory(signOutCtx.env),
                        ...(standaloneNode ? { node: standaloneNode } : {}),
                        desktopIntegration,
                        idleMs: 15_000,
                      },
                    }
                  : {}),
                defaultCwd: os.homedir(),
                env: signOutCtx.env,
                onStderr: () => undefined,
              });
              try {
                await adapter.authenticate(
                  { method_id: "logout" },
                  { ...(signal ? { signal } : {}) },
                );
              } finally {
                await adapter.close().catch(() => undefined);
              }
            },
            ...(signOutCtx.signal ? { signal: signOutCtx.signal } : {}),
          });
          return { ok: true, detail: res.message };
        },
      });

      return {
        manifest: {
          id: "antigravity",
          name: catalogEntry.name,
          website: catalogEntry.website,
          protocol: "acp",
          platforms: ["macos", "linux", "windows"],
          aliases: BUILTIN_AGENT_ALIASES.antigravity!,
          icon: mark,
          programs: catalogEntry.programs,
          ...(catalogEntry.folders ? { folders: catalogEntry.folders } : {}),
          baseArgs: [...(catalogEntry.args ?? [])],
          ...(catalogEntry.scratchDirs ? { scratchDirs: catalogEntry.scratchDirs } : {}),
          skillDirs: ["~/.gemini/skills"],
          skillTargets: [
            {
              id: "gemini",
              label: "Gemini CLI & Antigravity (~/.gemini/skills)",
              dir: "~/.gemini/skills",
              detectDir: "~/.gemini",
            },
          ],
          lifecycleHints: {
            probeDependsOn: ["command", "env"],
          },
          settingsSchema: AGY_SETTINGS_SCHEMA,
          actions: AGY_ACTIONS,
          capabilities: {
            supportsArgs: true,
            supportsLogin: Boolean(catalogEntry.login?.length),
            supportsLogout: true,
            supportsInstall: catalogEntry.install.length > 0,
            supportsUpdate: updateUtils.supportsUpdateCheck("antigravity"),
            supportsConfig: Boolean(configDriver),
            supportsUsage: true,
          },
        },
        async probe(probeCtx) {
          const folders = [
            ...(catalogEntry.folders ?? []),
            ...managedToolsCatalogFolders(probeCtx.env),
          ];
          if (probeCtx.customCommand?.trim()) {
            const nodePlat: NodeJS.Platform =
              probeCtx.platform === "windows"
                ? "win32"
                : probeCtx.platform === "macos"
                  ? "darwin"
                  : "linux";
            const found = findProgram([probeCtx.customCommand.trim()], {
              folders,
              env: probeCtx.env,
              platform: nodePlat,
            });
            if (!found) return { installed: false, program: null, version: null };
            const version = await probeAgentVersion(found, probeCtx.env).catch(() => null);
            return { installed: true, program: found, version };
          }
          const res = await defaultProbeBinary(catalogEntry.programs, {
            folders,
            env: probeCtx.env,
          });
          return {
            installed: Boolean(res.path),
            program: res.path ?? null,
            version: res.version ?? null,
          };
        },
        async createRuntime(launchCtx) {
          const exit = createExitChannel();
          const transport = resolveAgyTransport(
            launchCtx.env,
            parseConfiguredTransport(launchCtx.settings.agy_transport),
          );
          const desktopIntegration = resolveAgyDesktopIntegration(
            launchCtx.env,
            parseConfiguredBoolean(launchCtx.settings.agy_desktop_integration),
          );
          const standaloneNode =
            transport === "native" ? hostRuntime.resolveStandaloneNode(launchCtx.env) : null;
          const createAppDataDir =
            typeof launchCtx.settings.agy_app_data_dir === "string" &&
            launchCtx.settings.agy_app_data_dir.trim()
              ? launchCtx.settings.agy_app_data_dir.trim()
              : undefined;
          const agyCommand =
            launchCtx.command?.trim() ||
            findProgram(catalogEntry.programs, {
              folders: [...(catalogEntry.folders ?? []), ...managedToolsCatalogFolders(launchCtx.env)],
              env: launchCtx.env,
            }) ||
            "agy";

          const adapter = await AgyAgentAdapter.connect({
            agentId: launchCtx.agentId,
            agentTitle: launchCtx.title,
            agyCommand,
            acpArgs: mergeBuiltInArgs(catalogEntry.args ?? ["acp"], launchCtx.args),
            transport,
            ...(transport === "native"
              ? {
                  native: {
                    pluginDirectory: resolveAgyPluginDirectory(launchCtx.env),
                    ...(standaloneNode ? { node: standaloneNode } : {}),
                    desktopIntegration,
                    idleMs: 60_000,
                  },
                }
              : {}),
            defaultCwd: launchCtx.defaultCwd,
            ...(createAppDataDir ? { createAppDataDir } : {}),
            env: launchCtx.env,
            onStderr: launchCtx.onStderr,
            onExit: exit.fire,
          });
          if (launchCtx.signal?.aborted) {
            await adapter.close().catch(() => undefined);
            throw new AapError("cancelled", `agent ${launchCtx.agentId} startup was cancelled`);
          }
          const handle: AgentHandle = {
            handler: adapter,
            canRestart: createRestartCheck(adapter.engine),
            protocolVersion: null,
            setCreateAppDataDir: (dir) => adapter.setCreateAppDataDir(dir),
            close: () => adapter.close(),
            onExit: exit.onExit,
          };
          liveStateByHandle.set(handle, { transport, desktopIntegration, env: launchCtx.env });
          return handle;
        },
        ops,
        auth,
        ...(configDriver ? { configDriver } : {}),
        usage: {
          async readUsage({ env, program }) {
            const agyCommand = program?.trim() || resolveAgyCommand(env);
            const res = await readSubscriptionUsage("antigravity", {
              agyCommand,
              env,
            });
            return {
              available: res.status === "ok",
              plan: res.plan ?? null,
              summary: res.error ?? null,
              windows: res.windows.map((w) => ({
                label: w.name,
                usedPercent: w.usedPercent,
                resetsAt: w.resetsAt ?? null,
              })),
              raw: res as unknown as Record<string, unknown>,
            };
          },
        },
        actions: {
          async getStatus({ env, settings }) {
            const transport = resolveAgyTransport(
              env,
              parseConfiguredTransport(settings.agy_transport),
            );
            const desktopIntegrationEnabled = resolveAgyDesktopIntegration(
              env,
              parseConfiguredBoolean(settings.agy_desktop_integration),
            );
            const agyCommand = resolveAgyCommand(env, settings);
            const status = await probeAgyNativeStatus({
              transport,
              desktopIntegrationEnabled,
              agyCommand,
              env,
              bundledNodeBin: hostRuntime.bundledNodeBin,
            });
            return formatAgyAddonStatus(status);
          },
          async invoke(actionId, _input, { env, settings }) {
            if (actionId !== "install_agy_sidecar") {
              throw new AapError("not_found", `Unknown Antigravity plugin action "${actionId}"`);
            }
            const transport = resolveAgyTransport(
              env,
              parseConfiguredTransport(settings.agy_transport),
            );
            const desktopIntegrationEnabled = resolveAgyDesktopIntegration(
              env,
              parseConfiguredBoolean(settings.agy_desktop_integration),
            );
            const agyCommand = resolveAgyCommand(env, settings);
            const res = await installAgySidecarPlugin({
              transport,
              desktopIntegrationEnabled,
              agyCommand,
              env,
              bundledNodeBin: hostRuntime.bundledNodeBin,
            });
            return {
              ok: true,
              message: formatAgyInstallOutcome(res.outcome),
              status: formatAgyAddonStatus(res.status),
              restartRequired: false,
              data: res as unknown as Record<string, unknown>,
            };
          },
        },
        lifecycle: {
          async onSettingsChanged(handle, nextSettings) {
            const liveState = liveStateByHandle.get(handle);
            if (Object.prototype.hasOwnProperty.call(nextSettings, "agy_app_data_dir")) {
              const rawDir = nextSettings.agy_app_data_dir;
              const nextDir =
                typeof rawDir === "string" && rawDir.trim() ? rawDir.trim() : "antigravity-cli";
              handle.setCreateAppDataDir?.(nextDir);
            }
            let restartRequired = false;
            if (Object.prototype.hasOwnProperty.call(nextSettings, "agy_transport")) {
              const nextTransport = resolveAgyTransport(
                liveState?.env ?? {},
                parseConfiguredTransport(nextSettings.agy_transport),
              );
              if (liveState ? nextTransport !== liveState.transport : true) {
                restartRequired = true;
              }
            }
            if (Object.prototype.hasOwnProperty.call(nextSettings, "agy_desktop_integration")) {
              const nextDesktopIntegration = resolveAgyDesktopIntegration(
                liveState?.env ?? {},
                parseConfiguredBoolean(nextSettings.agy_desktop_integration),
              );
              if (liveState ? nextDesktopIntegration !== liveState.desktopIntegration : true) {
                restartRequired = true;
              }
            }
            return { restartRequired };
          },
        },
      };
    },
    ["configFs", "updateUtils", "hostRuntime"],
  );

  return { manifest, icon: mark, plugin };
}
