import type { BuiltinPluginPackage } from "../../plugin-host/plugin-loader.js";
import { createBuiltinAcpPlugins } from "./acp-family.js";
import { createBuiltinAntigravityPlugin } from "./antigravity-plugin.js";
import { createBuiltinClaudePlugin } from "./claude-plugin.js";
import { createBuiltinCodexPlugin } from "./codex-plugin.js";
import { createBuiltinDshPlugin } from "./dsh-plugin.js";
import { createBuiltinOpenCodePlugin } from "./opencode-plugin.js";
import { createBuiltinPiPlugin } from "./pi-plugin.js";
import { createBuiltinWorkBuddyPlugin } from "./workbuddy-plugin.js";

export * from "./agent-marks.js";
export * from "./static-skill-targets.js";
export * from "./static-manifests.js";
export * from "./acp-family.js";
export * from "./antigravity-plugin.js";
export * from "./claude-plugin.js";
export * from "./codex-plugin.js";
export * from "./dsh-plugin.js";
export * from "./opencode-plugin.js";
export * from "./pi-plugin.js";
export * from "./workbuddy-plugin.js";

/**
 * Returns all 19 pre-installed built-in Agent Cordis plugins
 * (7 native AAP/dual plugins: Claude, Codex, Antigravity, DSH, WorkBuddy, Pi, OpenCode
 *  + 12 ACP plugins).
 */
export function createDefaultBuiltinPlugins(): BuiltinPluginPackage[] {
  return [
    createBuiltinClaudePlugin(),
    createBuiltinCodexPlugin(),
    createBuiltinAntigravityPlugin(),
    createBuiltinDshPlugin(),
    createBuiltinWorkBuddyPlugin(),
    createBuiltinPiPlugin(),
    createBuiltinOpenCodePlugin(),
    ...createBuiltinAcpPlugins(),
  ];
}
