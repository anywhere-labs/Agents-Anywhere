/**
 * Per-agent native configuration drivers extracted from `../drivers.ts`.
 *
 * Belongs here:
 * - Individual writable or read-only `NativeAgentDriver` implementations (one file per agent or tightly coupled family,
 *   e.g. `codex.ts`, `claude.ts`, `omp.ts`, `readonly-agents.ts`), plus shared driver-only helpers (`shared.ts`).
 * - Exported registrations imported by `../drivers.ts` (which stays the thin registry facade).
 *
 * Does NOT belong here:
 * - Cross-agent orchestration, backup persistence, or profile CRUD (stays in `../engine.ts`, `../backup-store.ts`,
 *   `../profile-store.ts`).
 * - Generic filesystem/TOML/YAML utilities (stays in `../fs-utils.ts`).
 * - Agent process lifecycle or runtime RPC adapters (stays in `../agents/`).
 */

export {
  ALL_FOUR_FORMATS,
  baseInspection,
  computeFileOp,
  fileOpsToChanges,
  providerKeyForGroup,
  type DriverContext,
  type NativeAgentDriver,
  type PlannedFileOp,
  type PlannedMutation,
} from "./shared.js";
export {
  CLAUDE_HOT_UNSET_KEYS,
  CLAUDE_MANAGED_ENV_KEYS,
  claudeDirOf,
  claudeDriver,
  claudeSettingsPath,
  hasClaudeOfficialLogin,
} from "./claude.js";
export {
  CODEX_MANAGED_TOP_KEYS,
  codexDriver,
  codexHomeOf,
  hasCodexAuthLogin,
  hasCodexOAuthLogin,
} from "./codex.js";
export {
  ompAgentDirOf,
  ompDriver,
  readOmpModelsMap,
  splitOmpModelSelector,
} from "./omp.js";
