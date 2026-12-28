// @ts-check
import { defineAgentPlugin } from "@anywhere-labs/plugin-sdk";

const programs = ["example-acp"];

export default defineAgentPlugin("starter-acp-plugin", (ctx) => ({
  manifest: {
    id: "example-acp",
    name: "Example ACP",
    protocol: "acp",
    platforms: ["macos", "linux", "windows"],
    programs,
  },
  agentRuntime: ctx.acpRuntime.create({ programs }),
}), ["acpRuntime"]);
