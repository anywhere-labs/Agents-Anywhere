/**
 * Minimal reference third-party Agent plugin for Agents Anywhere v3.
 *
 * Uses the exact same Cordis + `@anywhere-labs/plugin-sdk` contract as built-in plugins.
 * Inside the isolated Plugin Host subprocess, `"cordis"` and `"@anywhere-labs/plugin-sdk"`
 * resolve automatically to the host's singleton module instances (zero `node_modules` needed).
 */

import { Context } from "cordis";
import { defineAgentPlugin } from "@anywhere-labs/plugin-sdk";

function createStarterHandler(state) {
  const descriptor = {
    id: "starter-echo",
    title: "Starter Echo",
    protocol_version: "0.1",
    status: "ready",
    auth: { status: "authenticated", methods: [] },
    capabilities: {
      get_sessions: { supported: true, available: true },
      watch_sessions: { supported: true, available: true },
      create_session: { supported: true, available: true },
      inspect_context: { supported: false, available: false, reason: "not_supported" },
    },
  };

  return {
    getAgents: async () => ({ agents: [descriptor] }),
    watchAgents: async function* (_params, ctx) {
      yield { type: "agents_snapshot", agents: [descriptor] };
      await new Promise((resolve) => {
        if (ctx.signal?.aborted) resolve();
        else ctx.signal?.addEventListener("abort", resolve, { once: true });
      });
    },
    authenticate: async () => ({ status: "authenticated" }),
    inspectContext: async () => ({ commands: [], selections: [] }),
    getSessions: async () => ({ sessions: [] }),
    watchSessions: async function* (_params, ctx) {
      yield { type: "sessions_snapshot", sessions: [] };
      await new Promise((resolve) => {
        if (ctx.signal?.aborted) resolve();
        else ctx.signal?.addEventListener("abort", resolve, { once: true });
      });
    },
    getSession: async () => {
      throw new Error("Session not found");
    },
    createSession: async () => ({
      session: {
        id: "starter-1",
        title: `${state.prefix}: New Session`,
        cwd: state.defaultCwd,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    }),
    renameSession: async () => ({ ok: true }),
    deleteSession: async () => ({ ok: true }),
    forkSession: async () => {
      throw new Error("Fork not supported");
    },
    rewindSession: async () => {
      throw new Error("Rewind not supported");
    },
    runSessionAction: async () => ({}),
    getSnapshot: async () => {
      throw new Error("Session not found");
    },
    getTimeline: async () => ({ epoch: "e1", turns: [], has_more: false }),
    watchSession: async function* () {},
    send: async () => ({ ok: true }),
    cancelQueued: async () => ({ ok: true }),
    promoteQueued: async () => ({ ok: true }),
    interrupt: async () => ({ ok: true }),
    setSelections: async () => ({ selections: [] }),
    runCommand: async () => ({}),
    interact: async () => ({ resolved: false }),
    getCommands: async () => ({ commands: [] }),
    getSlots: async () => ({ slots: [] }),
    watchSlots: async function* () {
      yield { type: "slots_snapshot", slots: [] };
    },
    getSlot: async () => {
      throw new Error("Slot not found");
    },
    watchSlot: async function* () {},
  };
}

export default defineAgentPlugin("starter-agent-plugin", (ctx) => {
  // Verify the host injected the real singleton Cordis Context class.
  const isCordisCtx = ctx instanceof Context;
  let pingCount = 0;

  const buildAddonStatus = (settings) => {
    const hasSecret = typeof settings?.api_secret === "string" && settings.api_secret.length > 0;
    return {
      summary: {
        default: "Reference third-party plugin integration status.",
        i18n: { "zh-CN": "示例第三方插件的集成状态。" },
      },
      rows: [
        {
          key: "cordis_singleton",
          label: { default: "Plugin Runtime", i18n: { "zh-CN": "插件运行时" } },
          value: isCordisCtx
            ? { default: "Connected", i18n: { "zh-CN": "已连接" } }
            : { default: "Unavailable", i18n: { "zh-CN": "不可用" } },
          tone: isCordisCtx ? "ok" : "error",
        },
        {
          key: "secret_state",
          label: { default: "API Token", i18n: { "zh-CN": "API 令牌" } },
          value: hasSecret
            ? { default: "Configured", i18n: { "zh-CN": "已配置" } }
            : { default: "Not set", i18n: { "zh-CN": "未设置" } },
          tone: hasSecret ? "ok" : "neutral",
        },
        {
          key: "ping_count",
          label: { default: "Health Checks Run", i18n: { "zh-CN": "已执行检测次数" } },
          value: String(pingCount),
          tone: "neutral",
        },
      ],
    };
  };

  return {
    manifest: {
      id: "starter-echo",
      name: "Starter Echo",
      protocol: "aap",
      platforms: ["macos", "linux", "windows"],
      skillDirs: ["~/.starter-echo/skills"],
      settingsSchema: [
        {
          key: "greeting_prefix",
          type: "text",
          defaultValue: "Hello",
          restartRequired: false,
          label: { default: "Greeting Prefix", i18n: { "zh-CN": "问候前缀" } },
          description: {
            default: "Prefix prepended to new Starter Echo session titles.",
            i18n: { "zh-CN": "新建 Starter Echo 会话标题时附加的前缀。" },
          },
        },
        {
          key: "verbose_mode",
          type: "boolean",
          defaultValue: false,
          restartRequired: false,
          label: { default: "Verbose Logging", i18n: { "zh-CN": "详细日志" } },
          description: {
            default: "Emit extra diagnostic details for testing.",
            i18n: { "zh-CN": "输出额外的诊断信息用于调试。" },
          },
        },
        {
          key: "channel_tier",
          type: "select",
          defaultValue: "stable",
          restartRequired: true,
          label: { default: "Channel Tier", i18n: { "zh-CN": "通道层级" } },
          options: [
            { value: "stable", label: { default: "Stable", i18n: { "zh-CN": "稳定版" } } },
            { value: "canary", label: { default: "Canary", i18n: { "zh-CN": "预览版" } } },
          ],
        },
        {
          key: "api_secret",
          type: "secret",
          restartRequired: false,
          label: { default: "API Token", i18n: { "zh-CN": "API 令牌" } },
          description: {
            default: "Write-only secret stored privately on this device.",
            i18n: { "zh-CN": "仅写入不回传的密钥，安全保存在本机。" },
          },
        },
      ],
      actions: [
        {
          id: "ping_addon",
          label: { default: "Run Health Check", i18n: { "zh-CN": "运行健康检测" } },
          description: {
            default: "Verify the starter plugin runtime and increment the check counter.",
            i18n: { "zh-CN": "验证示例插件运行时并增加检测计数。" },
          },
          destructive: false,
        },
        {
          id: "reset_addon",
          label: { default: "Reset Counter", i18n: { "zh-CN": "重置计数" } },
          destructive: true,
          confirmPrompt: {
            default: "Reset the starter plugin health check counter to zero?",
            i18n: { "zh-CN": "确认将示例插件的健康检测计数清零吗？" },
          },
        },
      ],
    },
    probe: async () => ({
      installed: true,
      program: "starter-echo",
      version: "1.0.0",
    }),
    createRuntime: async (launchCtx) => {
      const state = {
        prefix: typeof launchCtx.settings.greeting_prefix === "string" ? launchCtx.settings.greeting_prefix : "Hello",
        verbose: launchCtx.settings.verbose_mode === true,
        defaultCwd: launchCtx.defaultCwd,
      };
      const exitListeners = new Set();
      return {
        handler: createStarterHandler(state),
        protocolVersion: null,
        close: async () => {
          for (const listener of exitListeners) listener("closed");
          exitListeners.clear();
        },
        onExit: (listener) => {
          exitListeners.add(listener);
          return () => exitListeners.delete(listener);
        },
        // Attach state on handle so lifecycle.onSettingsChanged can hot-update live values.
        _starterState: state,
      };
    },
    actions: {
      getStatus: async ({ settings }) => buildAddonStatus(settings),
      invoke: async (actionId, _input, { settings }) => {
        if (actionId === "ping_addon") {
          pingCount += 1;
          return {
            ok: true,
            message: {
              default: `Starter plugin healthy (checks: ${pingCount}).`,
              i18n: { "zh-CN": `示例插件运行正常（已检测 ${pingCount} 次）。` },
            },
            status: buildAddonStatus(settings),
            data: { pingCount, cordisSingleton: isCordisCtx },
          };
        }
        if (actionId === "reset_addon") {
          pingCount = 0;
          return {
            ok: true,
            message: { default: "Counter reset.", i18n: { "zh-CN": "计数已重置。" } },
            status: buildAddonStatus(settings),
            data: { pingCount },
          };
        }
        return {
          ok: false,
          message: { default: `Unknown action: ${actionId}` },
        };
      },
    },
    lifecycle: {
      onSettingsChanged: async (handle, nextSettings) => {
        const state = handle._starterState;
        if (state && typeof nextSettings.greeting_prefix === "string") {
          state.prefix = nextSettings.greeting_prefix;
        }
        if (state && typeof nextSettings.verbose_mode === "boolean") {
          state.verbose = nextSettings.verbose_mode;
        }
        if (Object.prototype.hasOwnProperty.call(nextSettings, "channel_tier")) {
          return { restartRequired: true };
        }
        return { restartRequired: false };
      },
    },
  };
});
