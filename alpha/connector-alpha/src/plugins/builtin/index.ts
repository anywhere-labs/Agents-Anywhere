import type { BuiltinPluginPackage } from "../../plugin-host/plugin-loader.js";
import { createBuiltinAcpPlugins } from "./acp-family.js";
import { createBuiltinClaudePlugin } from "./claude-plugin.js";
import { createBuiltinPiPlugin } from "./pi-plugin.js";

export * from "./agent-marks.js";
export * from "./acp-family.js";
export * from "./claude-plugin.js";
export * from "./pi-plugin.js";

/** Returns the Wave P2 pre-installed built-in Agent Cordis plugins (15 plugins: Claude, Pi, + 13 ACP). */
export function createDefaultBuiltinPlugins(): BuiltinPluginPackage[] {
  return [
    createBuiltinClaudePlugin(),
    createBuiltinPiPlugin(),
    ...createBuiltinAcpPlugins(),
  ];
}
