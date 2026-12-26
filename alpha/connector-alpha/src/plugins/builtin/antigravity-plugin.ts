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
  type PluginActionDescriptor,
  type PluginAddonStatus,
  type PluginPackageManifest,
  type PluginSettingField,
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
  type AgyTransportMode,
} from "../../runtime/agents/agy-native-manager.js";
import { createExitChannel, resolveAgyTransport } from "../../runtime/agents/drivers/registry.js";
import { managedToolsCatalogFolders } from "../../runtime/agents/managed-npm.js";
import { readSubscriptionUsage } from "../../runtime/agents/subscription-usage.js";
import type { ConfigUtilsPluginService } from "../support/config-utils-plugin.js";
import type { HostRuntimePluginService } from "../support/host-runtime-plugin.js";
import type { UpdateUtilsPluginService } from "../support/update-utils-plugin.js";
import { BUILTIN_AGENT_MARKS } from "./agent-marks.js";

export const AGY_SETTINGS_SCHEMA: readonly PluginSettingField[] = [
  {
    key: "agy_transport",
    type: "select",
    defaultValue: "auto",
    restartRequired: true,
    label: {
      default: "Transport Mode",
      i18n: { "zh-CN": "传输模式" },
    },
    description: {
      default:
        "Choose between stable ACP mode, experimental Native Connect RPC (Desktop Sidecar), or Automatic (follow AA_AGY_TRANSPORT).",
      i18n: {
        "zh-CN": "选择稳定的 ACP 模式、实验性的原生 Connect RPC（桌面端侧车插件）或自动跟随环境变量。",
      },
    },
    options: [
      {
        value: "auto",
        label: { default: "Automatic", i18n: { "zh-CN": "自动" } },
      },
      {
        value: "acp",
        label: { default: "ACP (Stable)", i18n: { "zh-CN": "ACP（稳定）" } },
      },
      {
        value: "native",
        label: { default: "Native Connect RPC", i18n: { "zh-CN": "原生 Connect RPC" } },
      },
    ],
  },
  {
    key: "agy_app_data_dir",
    type: "text",
    defaultValue: "antigravity-cli",
    restartRequired: false,
    label: {
      default: "New Conversation Storage",
      i18n: { "zh-CN": "新对话存储目录" },
    },
    description: {
      default:
        "Storage directory for newly created Antigravity conversations (e.g. antigravity-cli or antigravity). Takes effect immediately.",
      i18n: {
        "zh-CN": "新建 Antigravity 对话的保存目录（如 antigravity-cli 或 antigravity），修改后立即生效无需重启。",
      },
    },
  },
];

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

function formatAgyAddonStatus(status: AgyNativeIntegrationStatus): PluginAddonStatus {
  const pluginTone: PluginStatusRow["tone"] =
    status.plugin_state === "installed"
      ? "ok"
      : status.plugin_state === "outdated" || status.plugin_state === "disabled"
        ? "warn"
        : status.plugin_state === "error" || status.plugin_state === "agy_missing"
          ? "error"
          : "neutral";

  const rows: PluginStatusRow[] = [
    {
      key: "transport",
      label: { default: "Transport", i18n: { "zh-CN": "传输模式" } },
      value: status.transport,
      tone: "neutral",
    },
    {
      key: "plugin_state",
      label: { default: "Sidecar Plugin", i18n: { "zh-CN": "侧车插件状态" } },
      value: status.plugin_state,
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
      value: status.sidecar_connected
        ? { default: "Connected", i18n: { "zh-CN": "已连接" } }
        : { default: "Disconnected", i18n: { "zh-CN": "未连接" } },
      tone: status.sidecar_connected ? "ok" : "neutral",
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

  return {
    summary: status.sidecar_connected
      ? {
          default: "Antigravity Desktop Sidecar connected",
          i18n: { "zh-CN": "Antigravity 桌面端侧车已连接" },
        }
      : {
          default: `Antigravity (${status.transport})`,
          i18n: { "zh-CN": `Antigravity（${status.transport} 模式）` },
        },
    rows,
    actions: AGY_ACTIONS,
    raw: status as unknown as Record<string, unknown>,
  };
}

interface LiveAgyHandleState {
  readonly transport: AgyTransportMode;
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
          aliases: ["agy"],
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
            protocolVersion: null,
            setCreateAppDataDir: (dir) => adapter.setCreateAppDataDir(dir),
            close: () => adapter.close(),
            onExit: exit.onExit,
          };
          liveStateByHandle.set(handle, { transport, env: launchCtx.env });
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
            const agyCommand = resolveAgyCommand(env, settings);
            const status = await probeAgyNativeStatus({
              transport,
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
            const agyCommand = resolveAgyCommand(env, settings);
            const res = await installAgySidecarPlugin({
              transport,
              agyCommand,
              env,
              bundledNodeBin: hostRuntime.bundledNodeBin,
            });
            return {
              ok: true,
              message: `Antigravity Desktop Sidecar ${res.outcome}`,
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
              restartRequired = liveState ? nextTransport !== liveState.transport : true;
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
