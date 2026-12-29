/**
 * Minimal reference third-party Agent plugin for Agents Anywhere v3.
 *
 * Uses the exact same Cordis + `@anywhere-labs/plugin-sdk` contract as built-in plugins.
 * Inside the isolated Plugin Host subprocess, `"cordis"` and `"@anywhere-labs/plugin-sdk"`
 * resolve automatically to the host's singleton module instances (zero `node_modules` needed).
 */

import { randomUUID } from "node:crypto";
import { Context } from "cordis";
import { AapError } from "@anywhere-labs/aap";
import { defineAgentPlugin } from "@anywhere-labs/plugin-sdk";

const defaults = {
  greeting_prefix: "Hello",
  verbose_mode: false,
  session_title: "New Session",
  channel_tier: "stable",
};

const cap = (supported, reason) => ({
  supported,
  available: supported,
  ...(reason ? { reason } : {}),
});

const SESSION_CAPABILITIES = {
  send: cap(true),
  steer: cap(false, "not_supported"),
  queue: cap(false, "not_supported"),
  interrupt: cap(true),
  rename: cap(true),
  delete: cap(true),
  fork: cap(false, "not_supported"),
  rewind: cap(false, "not_supported"),
  set_selections: cap(false, "not_supported"),
  run_command: cap(false, "not_supported"),
  input_image: cap(false, "not_supported"),
  input_audio: cap(false, "not_supported"),
  input_file: cap(false, "not_supported"),
};

function createAsyncQueue(signal) {
  const buffer = [];
  const waiters = [];
  let closed = false;

  const close = () => {
    if (closed) return;
    closed = true;
    while (waiters.length > 0) {
      waiters.shift()({ value: undefined, done: true });
    }
  };

  if (signal?.aborted) {
    closed = true;
  } else {
    signal?.addEventListener("abort", close, { once: true });
  }

  return {
    push(event) {
      if (closed) return;
      if (waiters.length > 0) {
        waiters.shift()({ value: event, done: false });
      } else {
        buffer.push(event);
      }
    },
    close,
    async *[Symbol.asyncIterator]() {
      try {
        while (true) {
          if (buffer.length > 0) {
            yield buffer.shift();
            continue;
          }
          if (closed) return;
          const next = await new Promise((resolve) => waiters.push(resolve));
          if (next.done) return;
          yield next.value;
        }
      } finally {
        signal?.removeEventListener("abort", close);
      }
    },
  };
}

function createStarterHandler(state) {
  const descriptor = {
    id: "starter-echo",
    title: "Starter Echo",
    protocol_version: "0.1",
    status: "ready",
    auth: { status: "authenticated", methods: [] },
    capabilities: {
      get_sessions: cap(true),
      watch_sessions: cap(true),
      create_session: cap(true),
      inspect_context: cap(false, "not_supported"),
    },
  };

  const sessions = new Map();
  const sessionsWatchers = new Set();
  const sessionWatchers = new Map();
  let seqCounter = 0;

  const broadcastSessions = (event) => {
    for (const q of sessionsWatchers) q.push(event);
  };

  const broadcastSession = (sessionId, event) => {
    const watchers = sessionWatchers.get(sessionId);
    if (!watchers) return;
    for (const q of watchers) q.push(event);
  };

  const toPublicSession = (rec) => ({
    id: rec.id,
    agent: { id: "starter-echo", title: "Starter Echo", version: "1.0.0" },
    title: rec.title,
    cwd: rec.cwd,
    status: "idle",
    turn_count: rec.turns.length,
    pending_interaction_count: 0,
    created_at: rec.createdAt,
    updated_at: rec.updatedAt,
    capabilities: SESSION_CAPABILITIES,
    selections: [],
    commands: [],
    actions: [],
  });

  const requireSession = (sessionId) => {
    const rec = sessions.get(sessionId);
    if (!rec) {
      throw new AapError("not_found", `Session not found: ${sessionId}`);
    }
    return rec;
  };

  const extractPromptText = (parts) => {
    const texts = [];
    for (const part of Array.isArray(parts) ? parts : []) {
      if (part && part.type === "text" && typeof part.text === "string" && part.text.trim()) {
        texts.push(part.text.trim());
      }
    }
    return texts.join("\n").trim();
  };

  const appendEchoTurn = (rec, parts, clientMsgId) => {
    const now = new Date().toISOString();
    const turnSeq = rec.turns.length + 1;
    const turnId = `turn-${turnSeq}-${randomUUID().slice(0, 8)}`;
    const userItemId = `item-u-${++seqCounter}`;
    const assistantItemId = `item-a-${++seqCounter}`;
    const promptText = extractPromptText(parts);
    const echoText = promptText
      ? `${state.prefix}: ${promptText}`
      : `${state.prefix}: (empty message)`;

    const userItem = {
      id: userItemId,
      seq: 1,
      type: "user",
      ...(clientMsgId ? { client_msg_id: clientMsgId } : {}),
      parts: Array.isArray(parts) && parts.length > 0 ? parts : [{ type: "text", text: "" }],
    };
    const assistantItem = {
      id: assistantItemId,
      seq: 2,
      type: "message",
      parts: [{ type: "text", text: state.verbose ? `${echoText} [verbose]` : echoText }],
    };
    const turn = {
      id: turnId,
      seq: turnSeq,
      status: "completed",
      started_at: now,
      ended_at: now,
      items: [userItem, assistantItem],
    };

    rec.turns.push(turn);
    rec.updatedAt = now;

    const pub = toPublicSession(rec);
    broadcastSession(rec.id, { type: "turn_upsert", epoch: rec.epoch, turn });
    broadcastSession(rec.id, { type: "session_upsert", session: pub });
    broadcastSessions({ type: "session_upsert", session: pub });

    return { outcome: "started", turn_id: turnId, item_id: userItemId };
  };

  const buildSnapshot = (rec, maxTurns) => {
    const limit = typeof maxTurns === "number" && maxTurns > 0 ? maxTurns : rec.turns.length;
    const start = Math.max(0, rec.turns.length - limit);
    return {
      session: toPublicSession(rec),
      load: { state: "ready" },
      epoch: rec.epoch,
      turns: rec.turns.slice(start),
      has_more: start > 0,
      queued: [],
      interactions: [],
      slots: [],
    };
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
    getSessions: async (params) => {
      let list = [...sessions.values()].map(toPublicSession);
      if (params?.cwd) {
        list = list.filter((s) => s.cwd === params.cwd);
      }
      list.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      return { sessions: list };
    },
    watchSessions: async function* (_params, ctx) {
      const queue = createAsyncQueue(ctx.signal);
      sessionsWatchers.add(queue);
      try {
        yield {
          type: "sessions_snapshot",
          sessions: [...sessions.values()].map(toPublicSession),
        };
        for await (const ev of queue) {
          yield ev;
        }
      } finally {
        sessionsWatchers.delete(queue);
        queue.close();
      }
    },
    getSession: async ({ session_id }) => ({
      session: toPublicSession(requireSession(session_id)),
    }),
    createSession: async (params = {}) => {
      const now = new Date().toISOString();
      const id = `starter-${randomUUID().slice(0, 8)}`;
      const title =
        typeof params.title === "string" && params.title.trim()
          ? params.title.trim()
          : `${state.prefix}: ${state.sessionTitle}`;
      const cwd =
        typeof params.cwd === "string" && params.cwd.trim()
          ? params.cwd.trim()
          : state.defaultCwd;
      const rec = {
        id,
        title,
        cwd,
        epoch: "e1",
        createdAt: now,
        updatedAt: now,
        turns: [],
      };
      sessions.set(id, rec);

      let sendResult;
      if (params.initial_prompt && Array.isArray(params.initial_prompt.parts)) {
        sendResult = appendEchoTurn(
          rec,
          params.initial_prompt.parts,
          params.initial_prompt.client_msg_id,
        );
      } else {
        broadcastSessions({ type: "session_upsert", session: toPublicSession(rec) });
      }

      return {
        session: toPublicSession(rec),
        ...(sendResult ? { send_result: sendResult } : {}),
      };
    },
    renameSession: async ({ session_id, title }) => {
      const rec = requireSession(session_id);
      const nextTitle = typeof title === "string" ? title.trim() : "";
      if (!nextTitle) {
        throw new AapError("invalid_argument", "Session title must be non-empty");
      }
      rec.title = nextTitle;
      rec.updatedAt = new Date().toISOString();
      const pub = toPublicSession(rec);
      broadcastSession(rec.id, { type: "session_upsert", session: pub });
      broadcastSessions({ type: "session_upsert", session: pub });
      return { session: pub };
    },
    deleteSession: async ({ session_id }) => {
      const existed = sessions.delete(session_id);
      if (!existed) {
        throw new AapError("not_found", `Session not found: ${session_id}`);
      }
      broadcastSession(session_id, { type: "session_deleted", session_id });
      const watchers = sessionWatchers.get(session_id);
      if (watchers) {
        for (const q of watchers) q.close();
        sessionWatchers.delete(session_id);
      }
      broadcastSessions({ type: "session_deleted", session_id });
      return { ok: true };
    },
    forkSession: async () => {
      throw new AapError("unsupported_capability", "Fork not supported");
    },
    rewindSession: async () => {
      throw new AapError("unsupported_capability", "Rewind not supported");
    },
    runSessionAction: async () => ({}),
    getSnapshot: async ({ session_id, max_turns }) => {
      const rec = requireSession(session_id);
      return buildSnapshot(rec, max_turns);
    },
    getTimeline: async ({ session_id, before_turn_seq, max_turns }) => {
      const rec = requireSession(session_id);
      const filtered =
        typeof before_turn_seq === "number"
          ? rec.turns.filter((t) => t.seq < before_turn_seq)
          : rec.turns;
      const limit = typeof max_turns === "number" && max_turns > 0 ? max_turns : filtered.length;
      const start = Math.max(0, filtered.length - limit);
      return {
        epoch: rec.epoch,
        turns: filtered.slice(start),
        has_more: start > 0,
      };
    },
    watchSession: async function* ({ session_id, max_turns }, ctx) {
      const rec = requireSession(session_id);
      const queue = createAsyncQueue(ctx.signal);
      let bucket = sessionWatchers.get(session_id);
      if (!bucket) {
        bucket = new Set();
        sessionWatchers.set(session_id, bucket);
      }
      bucket.add(queue);
      try {
        yield { type: "snapshot", snapshot: buildSnapshot(rec, max_turns) };
        for await (const ev of queue) {
          yield ev;
        }
      } finally {
        bucket.delete(queue);
        if (bucket.size === 0) sessionWatchers.delete(session_id);
        queue.close();
      }
    },
    send: async ({ session_id, parts, client_msg_id }) => {
      const rec = requireSession(session_id);
      return appendEchoTurn(rec, parts, client_msg_id);
    },
    cancelQueued: async () => ({ ok: true }),
    promoteQueued: async () => {
      throw new AapError("unsupported_capability", "Queue promotion not supported");
    },
    interrupt: async () => ({ ok: true }),
    setSelections: async () => ({ selections: [] }),
    runCommand: async () => ({}),
    interact: async () => ({ resolved: false }),
    getCommands: async () => ({ commands: [] }),
    getSlots: async () => ({ slots: [] }),
    watchSlots: async function* (_params, ctx) {
      yield { type: "slots_snapshot", slots: [] };
      await new Promise((resolve) => {
        if (ctx.signal?.aborted) resolve();
        else ctx.signal?.addEventListener("abort", resolve, { once: true });
      });
    },
    getSlot: async () => {
      throw new AapError("not_found", "Slot not found");
    },
    watchSlot: async function* () {},
  };
}

// The host owns the child components. Only the health checks depend on agentRuntime.
function echoRuntime(ctx) {
  ctx.provide("agentRuntime", {
    probe: async () => ({
      installed: true,
      program: "starter-echo",
      version: "1.0.0",
    }),
    createRuntime: async (launchCtx) => {
      const state = {
        prefix: launchCtx.settings.greeting_prefix ?? defaults.greeting_prefix,
        verbose: launchCtx.settings.verbose_mode ?? defaults.verbose_mode,
        sessionTitle: launchCtx.settings.session_title ?? defaults.session_title,
        channel: launchCtx.settings.channel_tier ?? defaults.channel_tier,
        defaultCwd: launchCtx.defaultCwd,
      };
      const exitListeners = new Set();
      return {
        handler: createStarterHandler(state),
        canRestart: () => true, // Echo finishes each reply synchronously and has no background jobs.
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
  });
}

function healthChecks(ctx) {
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

  ctx.provide("actions", {
    getStatus: async ({ settings }) => buildAddonStatus(settings),
    invoke: async (actionId, _input, { settings, env }) => {
      if (actionId === "ping_addon") {
        const platform = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";
        const { installed } = await ctx.agentRuntime.probe({ platform, env, settings });
        if (!installed) return { ok: false };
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
  });
}
healthChecks.inject = ["agentRuntime"];

export default defineAgentPlugin("starter-agent", async (ctx) => {
  await ctx.use(echoRuntime);
  await ctx.use(healthChecks);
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
          defaultValue: defaults.greeting_prefix,
          activation: "applied",
          label: { default: "Greeting Prefix", i18n: { "zh-CN": "问候前缀" } },
          description: {
            default: "Start replies and new session titles with this text.",
            i18n: { "zh-CN": "在回复和新会话标题前加上这段文字。" },
          },
        },
        {
          key: "session_title",
          type: "text",
          defaultValue: defaults.session_title,
          activation: "next-session",
          label: { default: "Default Session Title", i18n: { "zh-CN": "默认会话标题" } },
          description: {
            default: "Use this title for new sessions without a name.",
            i18n: { "zh-CN": "仅用于未命名的新会话。" },
          },
        },
        {
          key: "verbose_mode",
          type: "boolean",
          defaultValue: defaults.verbose_mode,
          activation: "applied",
          label: { default: "Verbose Logging", i18n: { "zh-CN": "详细日志" } },
          description: {
            default: "Emit extra diagnostic details for testing.",
            i18n: { "zh-CN": "输出额外的诊断信息用于调试。" },
          },
        },
        {
          key: "channel_tier",
          type: "select",
          defaultValue: defaults.channel_tier,
          activation: "restart",
          label: { default: "Channel Tier", i18n: { "zh-CN": "通道层级" } },
          options: [
            { value: "stable", label: { default: "Stable", i18n: { "zh-CN": "稳定版" } } },
            { value: "canary", label: { default: "Canary", i18n: { "zh-CN": "预览版" } } },
          ],
        },
        {
          key: "api_secret",
          type: "secret",
          activation: "unchanged",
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
    lifecycle: {
      onSettingsChanged: async (handle, patch) => {
        // A missing key means "leave it alone". null restores the declared default.
        const state = handle._starterState;
        // A uniform update can simply return "applied". This batch can mix hot and cold keys.
        const activationByKey = {};
        if ("greeting_prefix" in patch) {
          state.prefix = patch.greeting_prefix ?? defaults.greeting_prefix;
          activationByKey.greeting_prefix = "applied";
        }
        if ("verbose_mode" in patch) {
          state.verbose = patch.verbose_mode ?? defaults.verbose_mode;
          activationByKey.verbose_mode = "applied";
        }
        if ("session_title" in patch) {
          state.sessionTitle = patch.session_title ?? defaults.session_title;
          activationByKey.session_title = "next-session";
        }
        if ("channel_tier" in patch) {
          const desired = patch.channel_tier ?? defaults.channel_tier;
          activationByKey.channel_tier = desired === state.channel ? "unchanged" : "restart";
        }
        // Only the settings panel reads the configured flag. Echo never needs a copy of the key.
        if ("api_secret" in patch) activationByKey.api_secret = "unchanged";
        return { activationByKey };
      },
    },
  };
});
