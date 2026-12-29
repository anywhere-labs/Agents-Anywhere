// @ts-check
import { defineAgentPlugin } from "@anywhere-labs/plugin-sdk";

const id = "example-acp";
const programs = [id];

export default defineAgentPlugin("starter-acp-plugin", (ctx) => ({
  manifest: {
    id,
    name: "Example ACP",
    protocol: "acp",
    platforms: ["macos", "linux", "windows"],
    programs,
  },
  agentRuntime: ctx.acpRuntime.create({ programs }),
}), ["acpRuntime"]);
