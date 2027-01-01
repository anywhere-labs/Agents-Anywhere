/**
 * Pre-installed built-in Cordis plugin for Codex CLI (`builtin-codex`).
 *
 * Encapsulates native `CodexAdapter` lifecycle, synchronous `SessionHintsMirror` wiring
 * (`shouldAutoTitle` / `getForkParent` / `hasInteractionReceipt`), persistent Codex Desktop
 * Bridge management (persisting config backups via `aa.plugin.v1.Host` KV instead of `StateDb`),
 * ChatGPT subscription usage, auth, native `config.toml` driver, and Windows daemon pre-update hook.
 */

import { execFile } from "node:child_process";

import type { Context } from "cordis";
import { AapError } from "@anywhere-labs/aap";
import { CodexAdapter, DEFAULT_THREAD_IDLE_MS } from "@anywhere-labs/aap-adapter-codex";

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
import {
  AGENT_CATALOG,
  defaultProbeBinary,
  findProgram,
  probeAgentVersion,
} from "../../runtime/agents/agent-catalog.js";
import {
  CodexBridgeManager,
  resolveCodexBridgeBinary,
  type CodexBridgeConfigBackup,
  type CodexBridgeServiceState,
  type CodexDesktopBridgeStatus,
  type InstallCodexBridgeResult,
} from "../../runtime/agents/codex-bridge-manager.js";
import { createExitChannel } from "../../runtime/agents/drivers/registry.js";
import { managedToolsCatalogFolders } from "../../runtime/agents/managed-npm.js";
import { readSubscriptionUsage } from "../../runtime/agents/subscription-usage.js";
import type { ConfigUtilsPluginService } from "../support/config-utils-plugin.js";
import type { HostRuntimePluginService } from "../support/host-runtime-plugin.js";
import type { PluginKvService } from "../support/plugin-kv-plugin.js";
import type { UpdateUtilsPluginService } from "../support/update-utils-plugin.js";
import { BUILTIN_AGENT_MARKS } from "./agent-marks.js";
import { BUILTIN_AGENT_ALIASES, CODEX_SETTINGS_SCHEMA } from "./static-skill-targets.js";

export { CODEX_SETTINGS_SCHEMA };

/**
 * Resolve the Codex per-thread idle release timeout (in ms) from `AA_CODEX_THREAD_IDLE_MS`.
 *
 * - Unset, empty, or invalid values fall back to `DEFAULT_THREAD_IDLE_MS` (15_000 ms).
 * - `0` explicitly disables automatic per-thread idle release.
 */
export function resolveCodexThreadIdleMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.AA_CODEX_THREAD_IDLE_MS?.trim();
  if (!raw) return DEFAULT_THREAD_IDLE_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_THREAD_IDLE_MS;
  const truncated = Math.trunc(parsed);
  return truncated === 0 ? 0 : truncated;
}

const CODEX_ACTIONS: readonly PluginActionDescriptor[] = [
  {
    id: "install_codex_bridge",
    label: {
      default: "Install or update Codex Desktop Bridge",
      i18n: { "zh-CN": "安装或更新 Codex 桌面端桥接服务" },
    },
    description: {
      default:
        "Install the persistent background codex-bridge service and configure ~/.codex/config.toml once with a reversible backup.",
      i18n: {
        "zh-CN": "安装常驻后台 codex-bridge 服务，并在保留可逆备份的前提下配置 ~/.codex/config.toml。",
      },
    },
    destructive: false,
    confirmPrompt: {
      default:
        "Install the Codex Desktop Bridge background service and update ~/.codex/config.toml? A reversible backup of your existing config will be saved first.",
      i18n: {
        "zh-CN":
          "确认安装 Codex 桌面端桥接后台服务并配置 ~/.codex/config.toml 吗？修改前会先保存可恢复的原配置备份。",
      },
    },
  },
  {
    id: "uninstall_codex_bridge",
    label: {
      default: "Uninstall Codex Desktop Bridge",
      i18n: { "zh-CN": "卸载 Codex 桌面端桥接服务" },
    },
    description: {
      default: "Restore ~/.codex/config.toml from backup, stop and remove the background bridge service.",
      i18n: { "zh-CN": "先从备份恢复 ~/.codex/config.toml，再停止并卸载后台桥接服务。" },
    },
    destructive: true,
    confirmPrompt: {
      default: "Restore ~/.codex/config.toml and uninstall the Codex Desktop Bridge background service?",
      i18n: { "zh-CN": "确认恢复 ~/.codex/config.toml 并卸载 Codex 桌面端桥接后台服务吗？" },
    },
  },
  {
    id: "restore_codex_desktop_config",
    label: {
      default: "Restore ~/.codex/config.toml",
      i18n: { "zh-CN": "恢复 ~/.codex/config.toml 原配置" },
    },
    description: {
      default: "Restore ~/.codex/config.toml from backup and stop the bridge service.",
      i18n: { "zh-CN": "从备份恢复 ~/.codex/config.toml 并停止桥接服务。" },
    },
    destructive: true,
    confirmPrompt: {
      default: "Restore ~/.codex/config.toml from the saved bridge backup?",
      i18n: { "zh-CN": "确认从已保存的桥接备份恢复 ~/.codex/config.toml 吗？" },
    },
  },
];

function formatCodexServiceState(state: CodexBridgeServiceState): LocalizedString {
  switch (state) {
    case "installed":
      return { default: "Installed", i18n: { "zh-CN": "已安装" } };
    case "outdated":
      return { default: "Update available", i18n: { "zh-CN": "有可用更新" } };
    case "stopped":
      return { default: "Stopped", i18n: { "zh-CN": "已停止" } };
    case "error":
      return { default: "Error", i18n: { "zh-CN": "异常" } };
    case "not_installed":
    default:
      return { default: "Not installed", i18n: { "zh-CN": "未安装" } };
  }
}

function formatCodexInstallOutcome(outcome: InstallCodexBridgeResult["outcome"]): LocalizedString {
  switch (outcome) {
    case "installed":
      return { default: "Codex Desktop Bridge installed", i18n: { "zh-CN": "已安装 Codex 桌面端桥接服务" } };
    case "updated":
      return { default: "Codex Desktop Bridge updated", i18n: { "zh-CN": "已更新 Codex 桌面端桥接服务" } };
    case "started":
      return { default: "Codex Desktop Bridge started", i18n: { "zh-CN": "已启动 Codex 桌面端桥接服务" } };
    case "current":
    default:
      return { default: "Codex Desktop Bridge is up to date", i18n: { "zh-CN": "Codex 桌面端桥接服务已是最新版本" } };
  }
}

function formatCodexBridgeAddonStatus(status: CodexDesktopBridgeStatus): PluginAddonStatus {
  const effectiveServiceState: CodexBridgeServiceState =
    status.service_state ?? (status.bridge_running ? "installed" : "not_installed");
  const stateTone: PluginStatusRow["tone"] =
    effectiveServiceState === "installed" && status.bridge_running
      ? "ok"
      : effectiveServiceState === "outdated" || status.stale_backup
        ? "warn"
        : effectiveServiceState === "error" || status.last_error
          ? "error"
          : "neutral";

  const rows: PluginStatusRow[] = [
    {
      key: "service_state",
      label: { default: "Bridge Service", i18n: { "zh-CN": "桥接服务状态" } },
      value: formatCodexServiceState(effectiveServiceState),
      tone: stateTone,
    },
    {
      key: "bridge_running",
      label: { default: "Running", i18n: { "zh-CN": "运行状态" } },
      value: status.bridge_running
        ? { default: "Running", i18n: { "zh-CN": "运行中" } }
        : { default: "Stopped", i18n: { "zh-CN": "未运行" } },
      tone: status.bridge_running ? "ok" : "neutral",
    },
    {
      key: "service_version",
      label: { default: "Version", i18n: { "zh-CN": "服务版本" } },
      value:
        status.service_version ??
        status.expected_service_version ?? { default: "Not installed", i18n: { "zh-CN": "未安装" } },
      tone: effectiveServiceState === "outdated" ? "warn" : "neutral",
    },
    {
      key: "config_patched",
      label: { default: "Config Patched", i18n: { "zh-CN": "配置接入状态" } },
      value: status.config_patched
        ? { default: "Configured", i18n: { "zh-CN": "已接入" } }
        : { default: "Not configured", i18n: { "zh-CN": "未接入" } },
      tone: status.stale_backup ? "warn" : status.config_patched ? "ok" : "neutral",
    },
    {
      key: "config_path",
      label: { default: "Config Path", i18n: { "zh-CN": "配置文件路径" } },
      value: status.config_path,
      tone: "neutral",
    },
    {
      key: "has_backup",
      label: { default: "Backup Saved", i18n: { "zh-CN": "配置备份" } },
      value: status.has_backup
        ? { default: "Saved", i18n: { "zh-CN": "已备份" } }
        : { default: "None", i18n: { "zh-CN": "无" } },
      tone: status.has_backup ? "ok" : "neutral",
    },
  ];

  return {
    summary: status.bridge_running
      ? {
          default: "Codex Desktop Bridge is running",
          i18n: { "zh-CN": "Codex 桌面端桥接服务运行中" },
        }
      : {
          default: "Codex Desktop Bridge is not running",
          i18n: { "zh-CN": "Codex 桌面端桥接服务未运行" },
        },
    rows,
    actions: CODEX_ACTIONS,
    raw: status as unknown as Record<string, unknown>,
  };
}

function bestEffortStopWindowsCodexDaemon(
  program: string | null | undefined,
  env: NodeJS.ProcessEnv | undefined,
): Promise<void> {
  if (process.platform !== "win32") return Promise.resolve();
  const exe = program?.trim() || "codex";
  return new Promise((resolve) => {
    try {
      execFile(
        exe,
        ["app-server", "daemon", "stop"],
        { timeout: 5_000, windowsHide: true, ...(env ? { env } : {}) },
        () => resolve(),
      );
    } catch {
      resolve();
    }
  });
}

export function createBuiltinCodexPlugin(): BuiltinPluginPackage {
  const catalogEntry = AGENT_CATALOG.find((a) => a.id === "codex")!;
  const mark = BUILTIN_AGENT_MARKS.codex!;

  const manifest: PluginPackageManifest = {
    id: "builtin-codex",
    name: catalogEntry.name,
    version: "3.0.1",
    apiVersion: PLUGIN_SDK_API_VERSION,
    entry: "builtin:builtin-codex",
    description: "Pre-installed native AAP plugin for OpenAI Codex CLI & Desktop Bridge",
  };

  const plugin = defineAgentPlugin<void>(
    "builtin-codex",
    (ctx: Context): AgentPluginDefinition => {
      const configFs = (ctx as Context & { configFs: ConfigUtilsPluginService }).configFs;
      const updateUtils = (ctx as Context & { updateUtils: UpdateUtilsPluginService }).updateUtils;
      const pluginKv = (ctx as Context & { pluginKv: PluginKvService }).pluginKv;
      const hostRuntime = (ctx as Context & { hostRuntime: HostRuntimePluginService }).hostRuntime;

      const scopedKv = pluginKv.scope("builtin-codex");
      const bridgeManager = new CodexBridgeManager({
        kvStore: {
          getBackup: (key) => scopedKv.getJson<CodexBridgeConfigBackup>(key),
          setBackup: (key, value) => scopedKv.setJson(key, value),
        },
        resolveBinary: (env) => {
          const merged =
            hostRuntime.codexBridgeBin && !env?.AA_CODEX_BRIDGE_BIN
              ? { ...(env ?? {}), AA_CODEX_BRIDGE_BIN: hostRuntime.codexBridgeBin }
              : env;
          return resolveCodexBridgeBinary(merged);
        },
      });
      // Best-effort async recovery of any legacy pre-v0.2 stale backup migrated into Plugin KV.
      void bridgeManager.recoverStaleBackupAsync().catch(() => undefined);

      const handleBridgeFlag = new WeakMap<AgentHandle, boolean>();
      const configDriver = configFs.createConfigFacet("codex");
      const auth = updateUtils.createAuthFacet(catalogEntry);
      const ops = updateUtils.createOpsFacet(catalogEntry, {
        beforeUpdate: async (beforeCtx) => {
          if (beforeCtx.platform === "windows") {
            const stopCommand = updateUtils.buildCodexDaemonStopCommand(
              beforeCtx.program,
              "windows",
            );
            if (beforeCtx.execute === true) {
              await bestEffortStopWindowsCodexDaemon(beforeCtx.program, beforeCtx.env);
            }
            return {
              stopRunning: true,
              preCommands: [stopCommand],
              settleMs: 1_000,
              fallbackManagers: ["pnpm", "bun", "npm"],
              detail: "Stop Codex background app-server daemon before binary replacement on Windows",
            };
          }
          return {
            stopRunning: false,
            preCommands: [],
            fallbackManagers: ["pnpm", "bun", "npm"],
            detail: null,
          };
        },
      });

      return {
        manifest: {
          id: "codex",
          name: catalogEntry.name,
          website: catalogEntry.website,
          protocol: "aap",
          platforms: ["macos", "linux", "windows"],
          aliases: BUILTIN_AGENT_ALIASES.codex!,
          icon: mark,
          programs: catalogEntry.programs,
          ...(catalogEntry.folders ? { folders: catalogEntry.folders } : {}),
          baseArgs: [...(catalogEntry.args ?? [])],
          ...(catalogEntry.programEnv !== undefined ? { programEnv: catalogEntry.programEnv } : {}),
          defaultAutoTitle: true,
          ...(catalogEntry.scratchDirs ? { scratchDirs: catalogEntry.scratchDirs } : {}),
          skillDirs: ["~/.codex/skills"],
          skillTargets: [
            {
              id: "codex",
              label: "Codex CLI (~/.codex/skills)",
              dir: "~/.codex/skills",
              detectDir: "~/.codex",
            },
          ],
          lifecycleHints: {
            probeDependsOn: ["command", "env"],
          },
          settingsSchema: CODEX_SETTINGS_SCHEMA,
          actions: CODEX_ACTIONS,
          capabilities: {
            supportsArgs: true,
            supportsLogin: Boolean(catalogEntry.login?.length),
            supportsLogout: Boolean(catalogEntry.logout?.length),
            supportsInstall: catalogEntry.install.length > 0,
            supportsUpdate: updateUtils.supportsUpdateCheck("codex"),
            supportsConfig: Boolean(configDriver),
            supportsUsage: true,
          },
        },
        async probe(probeCtx) {
          const folders = [
            ...(catalogEntry.folders ?? []),
            ...managedToolsCatalogFolders(probeCtx.env),
          ];
          const explicitCmd = probeCtx.customCommand?.trim() || probeCtx.env.CODEX_PATH?.trim();
          if (explicitCmd) {
            const nodePlat: NodeJS.Platform =
              probeCtx.platform === "windows"
                ? "win32"
                : probeCtx.platform === "macos"
                  ? "darwin"
                  : "linux";
            const found = findProgram([explicitCmd], {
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
          const explicitCmd = launchCtx.command?.trim();
          const codexExecutable =
            launchCtx.env.CODEX_PATH?.trim() ||
            (explicitCmd && explicitCmd !== "codex" ? explicitCmd : undefined);
          const desktopBridgeEnabled = launchCtx.settings.codex_desktop_bridge === true;
          const desktopOptions = desktopBridgeEnabled
            ? {
                endpoint: () => bridgeManager.readLiveEndpoint({ env: launchCtx.env }),
                idleMs: 60_000,
              }
            : undefined;

          const adapter = await CodexAdapter.connect({
            agentId: launchCtx.agentId,
            agentTitle: launchCtx.title,
            forkParent: (sessionId) => launchCtx.sessionHints?.getForkParent(sessionId),
            hasInteractionReceipt: (sessionId, interactionId) =>
              launchCtx.sessionHints?.hasInteractionReceipt(sessionId, interactionId) ?? false,
            shouldAutoTitle: (sessionId) =>
              launchCtx.sessionHints?.shouldAutoTitle(sessionId) ?? false,
            ...(codexExecutable ? { codexExecutable } : {}),
            ...(launchCtx.args.length > 0 ? { codexArgs: [...launchCtx.args] } : {}),
            ...(desktopOptions ? { desktop: desktopOptions } : {}),
            threadIdleMs: resolveCodexThreadIdleMs(launchCtx.env),
            defaultCwd: launchCtx.defaultCwd,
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
            close: () => adapter.close(),
            onExit: exit.onExit,
          };
          handleBridgeFlag.set(handle, desktopBridgeEnabled);
          return handle;
        },
        ops,
        auth,
        ...(configDriver ? { configDriver } : {}),
        usage: {
          async readUsage({ env }) {
            const codexHome = env.CODEX_HOME?.trim();
            const res = await readSubscriptionUsage("codex", {
              ...(codexHome ? { codexHome } : {}),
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
            const enabled = settings.codex_desktop_bridge === true;
            const status = await bridgeManager.getStatus({ enabled, env });
            return formatCodexBridgeAddonStatus(status);
          },
          async invoke(actionId, _input, { env, settings }) {
            const enabled = settings.codex_desktop_bridge === true;
            if (actionId === "install_codex_bridge") {
              const res = await bridgeManager.installService({ enabled, env });
              return {
                ok: true,
                message: formatCodexInstallOutcome(res.outcome),
                status: formatCodexBridgeAddonStatus(res.status),
                restartRequired: enabled,
                data: res as unknown as Record<string, unknown>,
              };
            }
            if (actionId === "uninstall_codex_bridge") {
              const res = await bridgeManager.uninstallService({ enabled, env });
              return {
                ok: true,
                message: {
                  default: "Codex Desktop Bridge uninstalled",
                  i18n: { "zh-CN": "已卸载 Codex 桌面端桥接服务" },
                },
                status: formatCodexBridgeAddonStatus(res.status),
                restartRequired: enabled,
                data: res as unknown as Record<string, unknown>,
              };
            }
            if (actionId === "restore_codex_desktop_config") {
              const res = await bridgeManager.restoreConfigAndUninstall({ enabled, env });
              return {
                ok: true,
                message: res.restored
                  ? {
                      default: "Restored ~/.codex/config.toml from backup",
                      i18n: { "zh-CN": "已从备份恢复 ~/.codex/config.toml" },
                    }
                  : {
                      default: "No managed bridge entry needed restoration",
                      i18n: { "zh-CN": "当前无需恢复托管桥接配置" },
                    },
                status: formatCodexBridgeAddonStatus(res.status),
                restartRequired: enabled,
                data: res as unknown as Record<string, unknown>,
              };
            }
            throw new AapError("not_found", `Unknown Codex plugin action "${actionId}"`);
          },
        },
        lifecycle: {
          async onSettingsChanged(handle, nextSettings) {
            if (!Object.prototype.hasOwnProperty.call(nextSettings, "codex_desktop_bridge")) {
              return { restartRequired: false };
            }
            const nextEnabled = nextSettings.codex_desktop_bridge === true;
            const prevEnabled = handleBridgeFlag.get(handle);
            return { restartRequired: prevEnabled === undefined ? true : nextEnabled !== prevEnabled };
          },
        },
      };
    },
    ["configFs", "updateUtils", "pluginKv", "hostRuntime"],
  );

  return { manifest, icon: mark, plugin };
}
