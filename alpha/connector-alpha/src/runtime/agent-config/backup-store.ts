/**
 * Immutable first-takeover backup store and AA managed-state persistence under `<dataDir>/agent-config/`.
 *
 * Critical invariant:
 * - A backup is written ONLY when an agent transitions from a non-AA state (`official_auth`,
 *   `custom_external`, `external_proxy`, or `unconfigured`) into `aa_profile` AND no backup
 *   currently exists at `<dataDir>/agent-config/backups/<agentId>.json`.
 * - Switching between multiple AA Profiles NEVER overwrites the original pre-takeover backup,
 *   guaranteeing `restore` always returns the user to their exact initial official/original setup.
 */

import { existsSync } from "node:fs";
import path from "node:path";

import {
  isRecord,
  readJsonObjectOrNull,
  removeFileQuiet,
  writePrivateAtomic,
} from "./fs-utils.js";
import type { AgentConfigBackupRecord, AgentManagedStateRecord } from "./types.js";

function sanitizeAgentFilename(agentId: string): string {
  return agentId.replace(/[^a-zA-Z0-9._-]/gu, "_");
}

export class AgentConfigBackupStore {
  readonly rootDir: string;
  readonly backupsDir: string;
  readonly statePath: string;

  constructor(dataDir: string) {
    this.rootDir = path.join(dataDir, "agent-config");
    this.backupsDir = path.join(this.rootDir, "backups");
    this.statePath = path.join(this.rootDir, "state.json");
  }

  backupPath(agentId: string): string {
    return path.join(this.backupsDir, `${sanitizeAgentFilename(agentId)}.json`);
  }

  hasBackup(agentId: string): boolean {
    return existsSync(this.backupPath(agentId));
  }

  readBackup(agentId: string): AgentConfigBackupRecord | null {
    const raw = readJsonObjectOrNull(this.backupPath(agentId));
    if (!raw || raw.version !== 1 || typeof raw.agentId !== "string") return null;
    return raw as unknown as AgentConfigBackupRecord;
  }

  /**
   * Captures the initial pre-takeover backup ONLY if no backup already exists for `agentId`.
   * Returns `true` if a brand-new backup was created, or `false` if an existing original backup was preserved.
   */
  saveBackupIfAbsent(record: AgentConfigBackupRecord): boolean {
    const targetPath = this.backupPath(record.agentId);
    if (existsSync(targetPath)) return false;
    writePrivateAtomic(targetPath, `${JSON.stringify(record, null, 2)}\n`);
    return true;
  }

  deleteBackup(agentId: string): boolean {
    return removeFileQuiet(this.backupPath(agentId));
  }

  readAllManagedStates(): Record<string, AgentManagedStateRecord> {
    const raw = readJsonObjectOrNull(this.statePath);
    if (!raw || !isRecord(raw.agents)) return {};
    const out: Record<string, AgentManagedStateRecord> = {};
    for (const [k, v] of Object.entries(raw.agents)) {
      if (isRecord(v) && typeof v.profileId === "string" && typeof v.baseUrl === "string") {
        out[k] = v as unknown as AgentManagedStateRecord;
      }
    }
    return out;
  }

  getManagedState(agentId: string): AgentManagedStateRecord | null {
    return this.readAllManagedStates()[agentId] ?? null;
  }

  setManagedState(agentId: string, record: AgentManagedStateRecord | null): void {
    const all = this.readAllManagedStates();
    if (record === null) {
      if (!(agentId in all)) return;
      delete all[agentId];
    } else {
      all[agentId] = record;
    }
    writePrivateAtomic(this.statePath, `${JSON.stringify({ version: 1, agents: all }, null, 2)}\n`);
  }
}
