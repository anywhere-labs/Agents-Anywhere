import { readTextIfExists } from "../fs-utils.js";
import { AA_MANAGED_KEY, AA_MANAGED_PROTOCOL_KEYS, type AgentConfigBackupRecord, type AgentConfigCapabilities, type AgentConfigEnvOptions, type AgentConfigFileChange, type AgentConfigInspection, type AgentManagedStateRecord, type ProviderApiFormat, type ResolvedApplyPlan } from "../types.js";

export interface PlannedFileOp {
  path: string;
  /** `null` means delete the file (when empty and created by AA). */
  content: string | null;
  action: "create" | "update" | "delete" | "unchanged";
  changes: string[];
}

export interface PlannedMutation {
  fileOps: PlannedFileOp[];
  backupData: Record<string, unknown>;
  fileExisted: Record<string, boolean>;
  managedProviderKeys?: string[];
  launchEnv?: Record<string, string>;
  /** Claude hot-unset tombstone keys to sweep after `tombstoneMs` when non-empty. */
  claudeTombstones?: { filePath: string; keys: string[] };
}

export interface DriverContext {
  homeDir: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  options: AgentConfigEnvOptions;
  managedState: AgentManagedStateRecord | null;
  backup: AgentConfigBackupRecord | null;
}

export interface NativeAgentDriver {
  readonly capabilities: AgentConfigCapabilities;
  configPaths(ctx: DriverContext): string[];
  inspect(ctx: DriverContext): AgentConfigInspection;
  planApply?(ctx: DriverContext, plan: ResolvedApplyPlan): PlannedMutation;
  planRestore?(ctx: DriverContext, backup: AgentConfigBackupRecord | null): PlannedMutation;
}

export const ALL_FOUR_FORMATS: readonly ProviderApiFormat[] = [
  "anthropic-messages",
  "openai-responses",
  "openai-completions",
  "google-generative-ai",
];

export function baseInspection(
  caps: AgentConfigCapabilities,
  ctx: DriverContext,
  paths: string[],
  fields: Partial<AgentConfigInspection> = {},
): AgentConfigInspection {
  return {
    agent_id: caps.agentId,
    supports_model_config: caps.supportsModelConfig,
    can_inspect: caps.canInspect,
    mode: "unconfigured",
    supported_formats: [...caps.supportedFormats],
    default_format: caps.defaultFormat,
    supports_multi_model: caps.supportsMultiModel,
    requires_model: caps.requiresModel,
    config_paths: paths,
    active_profile_id: null,
    active_profile_name: null,
    active_format: null,
    base_url: null,
    has_key: false,
    key_fingerprint: null,
    default_model: null,
    models: [],
    has_backup: ctx.backup !== null,
    backup_created_at: ctx.backup?.createdAt ?? null,
    proxy_url: null,
    warning: null,
    ...fields,
  };
}

export function computeFileOp(
  filePath: string,
  nextContent: string | null,
  changes: string[],
): PlannedFileOp {
  const prev = readTextIfExists(filePath);
  if (nextContent === null) {
    if (prev === null) {
      return { path: filePath, content: null, action: "unchanged", changes: [] };
    }
    return { path: filePath, content: null, action: "delete", changes };
  }
  if (prev === null) {
    return { path: filePath, content: nextContent, action: "create", changes };
  }
  if (prev === nextContent) {
    return { path: filePath, content: nextContent, action: "unchanged", changes: [] };
  }
  return { path: filePath, content: nextContent, action: "update", changes };
}

export function fileOpsToChanges(ops: readonly PlannedFileOp[]): AgentConfigFileChange[] {
  return ops.map((op) => ({
    path: op.path,
    action: op.action,
    changes: op.changes,
  }));
}

export function providerKeyForGroup(totalGroups: number, format: ProviderApiFormat): string {
  return totalGroups > 1 ? AA_MANAGED_PROTOCOL_KEYS[format] : AA_MANAGED_KEY;
}
