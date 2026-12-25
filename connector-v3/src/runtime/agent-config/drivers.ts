/**
 * Thin registry facade for first-party native configuration drivers (13 writable + 7 read-only).
 * Individual driver implementations live under `./vendor-drivers/`.
 */

import os from "node:os";

import type { AgentConfigEnvOptions } from "./types.js";
import {
  ampDriver, antigravityDriver, auggieDriver, claudeDriver, codebuddyDriver,
  codexDriver, copilotDriver, cursorDriver, dshDriver, geminiDriver,
  gooseDriver, kiloDriver, kimiDriver, minimaxDriver, ompDriver,
  opencodeDriver, piDriver, qoderDriver, qwenDriver, workbuddyDriver,
  type NativeAgentDriver,
} from "./vendor-drivers/index.js";

export {
  fileOpsToChanges,
  type DriverContext,
  type NativeAgentDriver,
  type PlannedFileOp,
  type PlannedMutation,
} from "./vendor-drivers/shared.js";

export const AGENT_CONFIG_DRIVERS: readonly NativeAgentDriver[] = [
  claudeDriver,
  codexDriver,
  geminiDriver,
  antigravityDriver,
  piDriver,
  ompDriver,
  opencodeDriver,
  kiloDriver,
  kimiDriver,
  qwenDriver,
  gooseDriver,
  minimaxDriver,
  copilotDriver,
  dshDriver,
  cursorDriver,
  workbuddyDriver,
  codebuddyDriver,
  qoderDriver,
  ampDriver,
  auggieDriver,
];

const DRIVER_BY_ID = new Map<string, NativeAgentDriver>(
  AGENT_CONFIG_DRIVERS.map((d) => [d.capabilities.agentId, d]),
);

const AGENT_ID_ALIASES: Readonly<Record<string, string>> = {
  agy: "antigravity",
  "claude-code": "claude",
  "gemini-cli": "gemini",
  "kimi-code": "kimi",
  "minimax-code": "minimax",
  "qwen-code": "qwen",
  "kilo-code": "kilo",
  "oh-my-pi": "omp",
  oh_my_pi: "omp",
  ohmypi: "omp",
};

export function normalizeConfigAgentId(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return AGENT_ID_ALIASES[lower] ?? lower;
}

export function getAgentConfigDriver(agentId: string): NativeAgentDriver | undefined {
  return DRIVER_BY_ID.get(normalizeConfigAgentId(agentId));
}

export function listConfigurableAgentIds(): string[] {
  return AGENT_CONFIG_DRIVERS.filter((d) => d.capabilities.supportsModelConfig).map(
    (d) => d.capabilities.agentId,
  );
}

export function listAllInspectableAgentIds(): string[] {
  return AGENT_CONFIG_DRIVERS.map((d) => d.capabilities.agentId);
}

export function defaultHomeDir(options: AgentConfigEnvOptions): string {
  return options.homeDir ?? os.homedir();
}
