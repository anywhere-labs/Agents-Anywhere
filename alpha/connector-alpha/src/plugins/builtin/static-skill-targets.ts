/**
 * Zero-runtime-dependency declarative metadata shared across offline CLI tools (`orches-skill.ts`),
 * built-in plugins (`antigravity-plugin.ts`, `codex-plugin.ts`), and `static-manifests.ts`.
 *
 * IMPORTANT: This module MUST have ZERO runtime imports (type-only imports exclusively) so lightweight
 * bundles like `orches-bundle.mjs` never pull in `cordis`, `@anywhere-labs/aap-adapter-*`, or agent
 * runtime modules.
 */

import type {
  AgentPluginManifest,
  PluginSettingField,
  PluginSkillTarget,
} from "../../plugin-sdk/index.js";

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
    key: "agy_desktop_integration",
    type: "boolean",
    defaultValue: false,
    restartRequired: true,
    label: {
      default: "Enable Desktop Integration",
      i18n: { "zh-CN": "启用桌面端联动" },
    },
    description: {
      default:
        "When running in Native Connect RPC mode, attach via the Sidecar plugin to a running Antigravity Desktop app (default off; follows AA_AGY_DESKTOP_INTEGRATION).",
      i18n: {
        "zh-CN":
          "在原生 Connect RPC 模式下通过侧车插件连接正在运行的 Antigravity 桌面端（默认关闭，也可由环境变量 AA_AGY_DESKTOP_INTEGRATION 开启）。",
      },
    },
  },
  {
    key: "agy_app_data_dir",
    type: "select",
    defaultValue: "antigravity-cli",
    restartRequired: false,
    label: {
      default: "New Conversation Storage",
      i18n: { "zh-CN": "新对话存储目录" },
    },
    description: {
      default:
        "Choose whether newly created Antigravity conversations are saved in the CLI directory (antigravity-cli) or the Desktop App directory (antigravity). Takes effect immediately.",
      i18n: {
        "zh-CN": "选择新建 Antigravity 对话的保存位置（命令行目录 antigravity-cli 或桌面应用目录 antigravity），修改后立即生效无需重启。",
      },
    },
    options: [
      {
        value: "antigravity-cli",
        label: {
          default: "CLI directory (antigravity-cli)",
          i18n: { "zh-CN": "命令行目录（antigravity-cli）" },
        },
      },
      {
        value: "antigravity",
        label: {
          default: "Desktop App directory (antigravity)",
          i18n: { "zh-CN": "桌面应用目录（antigravity）" },
        },
      },
    ],
  },
];

export const CODEX_SETTINGS_SCHEMA: readonly PluginSettingField[] = [
  {
    key: "codex_desktop_bridge",
    type: "boolean",
    defaultValue: false,
    restartRequired: true,
    label: {
      default: "Connect to Codex Desktop Bridge",
      i18n: { "zh-CN": "连接 Codex 桌面端桥接服务" },
    },
    description: {
      default:
        "Attach Codex sessions to the persistent local Codex Desktop background bridge so desktop and remote conversations stay synchronized.",
      i18n: {
        "zh-CN": "将 Codex 会话附着到本地常驻的 Codex 桌面端后台桥接服务，实现桌面端与远程会话双向同步。",
      },
    },
  },
  {
    key: "auto_title",
    type: "boolean",
    defaultValue: true,
    restartRequired: false,
    label: {
      default: "Auto-generate conversation titles",
      i18n: { "zh-CN": "自动生成对话标题" },
    },
    description: {
      default: "Automatically generate a short title for new Codex conversations without a custom title.",
      i18n: { "zh-CN": "为尚未手动命名的 Codex 新对话自动生成简短标题。" },
    },
  },
];

export const BUILTIN_AGENT_ALIASES: Readonly<Record<string, readonly string[]>> = {
  claude: ["claude-code", "claudecode"],
  codex: ["codex-cli", "openai-codex"],
  antigravity: ["agy"],
  dsh: ["deepseek-harness", "dsh-agent-bridge"],
  codebuddy: ["codebuddy-code", "codebuddycode", "cbc"],
  minimax: ["mcode"],
  omp: ["oh-my-pi", "ohmypi"],
  qoder: ["qodercli", "qoder-cli"],
};

export const STATIC_SKILL_TARGETS: Readonly<Record<string, readonly PluginSkillTarget[]>> = {
  claude: [
    {
      id: "claude",
      label: "Claude Code (~/.claude/skills)",
      dir: "~/.claude/skills",
      detectDir: "~/.claude",
    },
  ],
  codex: [
    {
      id: "codex",
      label: "Codex CLI (~/.codex/skills)",
      dir: "~/.codex/skills",
      detectDir: "~/.codex",
    },
  ],
  cursor: [
    {
      id: "cursor",
      label: "Cursor (~/.cursor/skills)",
      dir: "~/.cursor/skills",
      detectDir: "~/.cursor",
    },
  ],
  opencode: [
    {
      id: "opencode",
      label: "OpenCode (~/.config/opencode/skills)",
      dir: "~/.config/opencode/skills",
      detectDir: "~/.config/opencode",
    },
  ],
  antigravity: [
    {
      id: "gemini",
      label: "Gemini CLI & Antigravity (~/.gemini/skills)",
      dir: "~/.gemini/skills",
      detectDir: "~/.gemini",
    },
  ],
  qwen: [
    {
      id: "qwen",
      label: "Qwen Code (~/.qwen/skills)",
      dir: "~/.qwen/skills",
      detectDir: "~/.qwen",
    },
  ],
  workbuddy: [
    {
      id: "workbuddy",
      label: "WorkBuddy (~/.workbuddy/skills)",
      dir: "~/.workbuddy/skills",
      detectDir: "~/.workbuddy",
    },
  ],
  codebuddy: [
    {
      id: "codebuddy",
      label: "CodeBuddy (~/.codebuddy/skills)",
      dir: "~/.codebuddy/skills",
      detectDir: "~/.codebuddy",
    },
  ],
  pi: [
    {
      id: "pi",
      label: "Pi (~/.pi/agent/skills)",
      dir: "~/.pi/agent/skills",
      detectDir: "~/.pi/agent",
    },
  ],
  omp: [
    {
      id: "omp",
      label: "Oh My Pi (~/.omp/agent/skills)",
      dir: "~/.omp/agent/skills",
      detectDir: "~/.omp",
    },
  ],
  kimi: [
    {
      id: "kimi",
      label: "Kimi Code (~/.kimi-code/skills)",
      dir: "~/.kimi-code/skills",
      detectDir: "~/.kimi-code",
    },
  ],
  copilot: [
    {
      id: "copilot",
      label: "GitHub Copilot CLI (~/.copilot/skills)",
      dir: "~/.copilot/skills",
      detectDir: "~/.copilot",
    },
  ],
};

/**
 * Pure-data minimal manifest stubs for built-in skill directories (used by `orches-skill.ts`
 * when `cache.db` has not yet been populated, without pulling in `cordis` or AAP adapters).
 */
export const STATIC_BUILTIN_SKILL_MANIFESTS: readonly AgentPluginManifest[] = [
  ...Object.entries(STATIC_SKILL_TARGETS).map(
    ([agentId, skillTargets]): AgentPluginManifest => ({
      id: agentId,
      name: skillTargets[0]?.label ?? agentId,
      protocol: "aap",
      platforms: ["macos", "linux", "windows"],
      skillDirs: skillTargets.map((t) => t.dir),
      skillTargets,
    }),
  ),
  {
    id: "dsh",
    name: "DeepSeek Harness",
    protocol: "aap",
    platforms: ["macos", "linux", "windows"],
    skillDirs: ["~/.dsh/skills"],
  },
];
