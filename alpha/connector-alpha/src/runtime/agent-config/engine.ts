/**
 * Native first-party Agent Configuration Engine (`AgentConfigEngine`).
 *
 * Orchestrates:
 * - Local Profile CRUD (`<dataDir>/agent-config/profiles.json`, mode `0600`)
 * - Real-time per-agent config inspection (`official_auth` | `aa_profile` | `custom_external` | `external_proxy` | `unconfigured`)
 * - Pure dry-run `diff` and atomic `apply` (writing directly to each agent's native config files)
 * - Immutable first-takeover backups (`<dataDir>/agent-config/backups/<agentId>.json`) and lossless `restore`
 * - Lightweight `beta.7` legacy `list_providers` / `save_provider` / `switch_provider` compatibility
 *   backed by AA's own `<dataDir>/agent-config/legacy-providers.json` (zero `~/.cc-switch/cc-switch.db` dependency).
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";

import { AgentConfigBackupStore } from "./backup-store.js";
import { defaultHomeDir, getAgentConfigDriver, listAllInspectableAgentIds, listConfigurableAgentIds, normalizeConfigAgentId } from "./drivers.js";
import { type DriverContext, fileOpsToChanges, type NativeAgentDriver, type PlannedFileOp } from "./vendor-drivers/shared.js";
import {
  isLocalhostProxyUrl,
  isRecord,
  keyFingerprint,
  normalizeBaseUrl,
  readJsonObjectOrNull,
  removeFileQuiet,
  writePrivateAtomic,
} from "./fs-utils.js";
import { LocalProfileStore } from "./profile-store.js";
import {
  AA_MANAGED_KEY,
  AgentConfigError,
  isValidApiFormat,
  isValidReasoningEffort,
  type AgentConfigApplyInput,
  type AgentConfigApplyResult,
  type AgentConfigDiffResult,
  type AgentConfigEnvOptions,
  type AgentConfigInspection,
  type AgentConfigRestoreResult,
  type AgentManagedStateRecord,
  type AgentModelSpec,
  type LocalProfileSummary,
  type ProviderApiFormat,
  type ResolvedApplyPlan,
  type ResolvedEndpointGroup,
  type UpsertLocalProfileInput,
} from "./types.js";
import {
  cleanModelDisplayName,
  filterModelsForAgent,
  preferredFormatForModel,
  stripModelProviderPrefix,
} from "./vendor-models.js";

export interface AgentConfigAuthHint {
  active: boolean;
  label: string | null;
  authMethod: string;
}

export interface LegacyProviderEntry {
  id: string;
  name: string;
  baseUrl: string;
  apiFormat: ProviderApiFormat;
  apiKey: string;
  model?: string;
  models: string[];
  modelSpecs?: AgentModelSpec[];
  website?: string;
  createdAt: number;
}

export interface LegacyProviderView {
  id: string;
  name: string;
  baseUrl?: string;
  apiFormat?: ProviderApiFormat;
  model?: string;
  models?: string[];
  modelSpecs?: AgentModelSpec[];
  hasKey: boolean;
  official: boolean;
  current: boolean;
  website?: string;
}

export class AgentConfigEngine {
  readonly dataDir: string;
  readonly options: AgentConfigEnvOptions;
  readonly backups: AgentConfigBackupStore;
  readonly profiles: LocalProfileStore;
  readonly #legacyPath: string;
  #claudeWriteGen = 0;

  constructor(options: AgentConfigEnvOptions) {
    this.options = options;
    this.dataDir = options.dataDir;
    this.backups = new AgentConfigBackupStore(options.dataDir);
    this.profiles = new LocalProfileStore(options.dataDir);
    this.#legacyPath = path.join(options.dataDir, "agent-config", "legacy-providers.json");
  }

  // ── Local Profile CRUD ────────────────────────────────────────────────────────────────────────────────────────

  listLocalProfiles(): LocalProfileSummary[] {
    return this.profiles.list();
  }

  getLocalProfileSummary(idOrName: string): LocalProfileSummary | undefined {
    return this.profiles.getSummary(idOrName);
  }

  upsertLocalProfile(input: UpsertLocalProfileInput): LocalProfileSummary {
    return this.profiles.upsert(input);
  }

  deleteLocalProfile(idOrName: string): { removed: boolean; id: string | null } {
    return this.profiles.delete(idOrName);
  }

  // ── Inspection ────────────────────────────────────────────────────────────────────────────────────────────────

  inspect(agentId: string): AgentConfigInspection {
    const driver = this.#requireDriver(agentId);
    const ctx = this.#ctxFor(driver.capabilities.agentId);
    return driver.inspect(ctx);
  }

  listConfigs(agentIds?: readonly string[]): AgentConfigInspection[] {
    const ids =
      agentIds && agentIds.length > 0
        ? agentIds.map(normalizeConfigAgentId)
        : listAllInspectableAgentIds();
    const seen = new Set<string>();
    const out: AgentConfigInspection[] = [];
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const driver = getAgentConfigDriver(id);
      if (!driver) continue;
      out.push(driver.inspect(this.#ctxFor(driver.capabilities.agentId)));
    }
    return out;
  }

  // ── Diff (Dry-run) ────────────────────────────────────────────────────────────────────────────────────────────

  diff(agentId: string, input: AgentConfigApplyInput): AgentConfigDiffResult {
    const driver = this.#requireDriver(agentId);
    const canonicalId = driver.capabilities.agentId;
    if (!driver.capabilities.supportsModelConfig || !driver.planApply) {
      return {
        agent_id: canonicalId,
        supports_model_config: false,
        would_change: false,
        files: [],
        resolved_format: null,
        resolved_base_url: null,
        resolved_default_model: null,
        resolved_models: [],
        will_create_backup: false,
        warning: `${canonicalId} does not support native custom model configuration.`,
      };
    }

    const ctx = this.#ctxFor(canonicalId);
    const current = driver.inspect(ctx);
    const plan = this.#resolveApplyPlan(driver, input);
    const mutation = driver.planApply(ctx, plan);
    const files = fileOpsToChanges(mutation.fileOps);
    const wouldChange = files.some((f) => f.action !== "unchanged") || Boolean(mutation.launchEnv);
    const willCreateBackup = current.mode !== "aa_profile" && !this.backups.hasBackup(canonicalId);

    return {
      agent_id: canonicalId,
      supports_model_config: true,
      would_change: wouldChange,
      files,
      resolved_format: plan.primaryFormat,
      resolved_base_url: plan.primaryBaseUrl,
      resolved_default_model: plan.defaultModel ?? plan.models[0]?.id ?? null,
      resolved_models: plan.models,
      will_create_backup: willCreateBackup,
      warning: current.mode === "external_proxy"
        ? `Replacing existing local proxy (${current.proxy_url}) with direct endpoint ${plan.primaryBaseUrl}.`
        : null,
    };
  }

  // ── Apply ─────────────────────────────────────────────────────────────────────────────────────────────────────

  apply(agentId: string, input: AgentConfigApplyInput): AgentConfigApplyResult {
    const driver = this.#requireDriver(agentId);
    const canonicalId = driver.capabilities.agentId;
    if (!driver.capabilities.supportsModelConfig || !driver.planApply) {
      throw new AgentConfigError(
        "unsupported_agent",
        `Agent "${canonicalId}" does not support direct native model configuration`,
      );
    }

    const ctx = this.#ctxFor(canonicalId);
    const current = driver.inspect(ctx);
    const plan = this.#resolveApplyPlan(driver, input);
    const mutation = driver.planApply(ctx, plan);

    // Immutable first-takeover backup rule: ONLY capture when leaving a non-AA state and no backup exists yet.
    let backupCreated = false;
    if (current.mode !== "aa_profile" && !this.backups.hasBackup(canonicalId)) {
      backupCreated = this.backups.saveBackupIfAbsent({
        version: 1,
        agentId: canonicalId,
        createdAt: new Date().toISOString(),
        priorMode: current.mode,
        driverData: mutation.backupData,
        fileExisted: mutation.fileExisted,
      });
    }

    const filesWritten = this.#commitFileOps(mutation.fileOps);

    if (mutation.claudeTombstones && (this.options.tombstoneMs ?? 0) > 0) {
      const gen = ++this.#claudeWriteGen;
      this.#scheduleClaudeTombstoneSweep(
        mutation.claudeTombstones.filePath,
        mutation.claudeTombstones.keys,
        gen,
        Date.now() + (this.options.tombstoneMs ?? 5_000),
      );
    }

    const managedRecord: AgentManagedStateRecord = {
      agentId: canonicalId,
      profileId: plan.profileId,
      profileName: plan.profileName,
      appliedAt: new Date().toISOString(),
      format: plan.primaryFormat,
      baseUrl: plan.primaryBaseUrl,
      keyFingerprint: keyFingerprint(plan.primaryApiKey),
      defaultModel: plan.defaultModel ?? plan.models[0]?.id ?? null,
      models: plan.models,
      ...(mutation.managedProviderKeys ? { managedProviderKeys: mutation.managedProviderKeys } : {}),
      ...(mutation.launchEnv ? { launchEnv: mutation.launchEnv } : {}),
    };
    this.backups.setManagedState(canonicalId, managedRecord);

    const inspection = driver.inspect(this.#ctxFor(canonicalId));
    return {
      agent_id: canonicalId,
      applied: true,
      backup_created: backupCreated,
      files_written: filesWritten,
      inspection,
    };
  }

  applyAll(
    input: AgentConfigApplyInput,
    options: { skipOfficialAuth?: boolean; agentIds?: readonly string[] } = {},
  ): { results: AgentConfigApplyResult[]; skipped: Array<{ agent_id: string; reason: string }> } {
    const targets = options.agentIds?.length
      ? options.agentIds.map(normalizeConfigAgentId)
      : listConfigurableAgentIds();
    const results: AgentConfigApplyResult[] = [];
    const skipped: Array<{ agent_id: string; reason: string }> = [];

    for (const agentId of targets) {
      const driver = getAgentConfigDriver(agentId);
      if (!driver || !driver.capabilities.supportsModelConfig) {
        skipped.push({ agent_id: agentId, reason: "unsupported" });
        continue;
      }
      const current = this.inspect(agentId);
      if (options.skipOfficialAuth && current.mode === "official_auth") {
        skipped.push({ agent_id: agentId, reason: "official_auth_preserved" });
        continue;
      }
      try {
        results.push(this.apply(agentId, input));
      } catch (err) {
        skipped.push({
          agent_id: agentId,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { results, skipped };
  }

  // ── Restore ───────────────────────────────────────────────────────────────────────────────────────────────────

  restore(agentId: string): AgentConfigRestoreResult {
    const driver = this.#requireDriver(agentId);
    const canonicalId = driver.capabilities.agentId;
    if (!driver.capabilities.supportsModelConfig || !driver.planRestore) {
      throw new AgentConfigError(
        "unsupported_agent",
        `Agent "${canonicalId}" does not support native config restore`,
      );
    }

    const ctx = this.#ctxFor(canonicalId);
    const backup = this.backups.readBackup(canonicalId);
    const mutation = driver.planRestore(ctx, backup);
    const filesRestored = this.#commitFileOps(mutation.fileOps);

    this.backups.setManagedState(canonicalId, null);
    if (backup) {
      this.backups.deleteBackup(canonicalId);
    }

    const inspection = driver.inspect(this.#ctxFor(canonicalId));
    return {
      agent_id: canonicalId,
      restored: true,
      had_backup: backup !== null,
      files_restored: filesRestored,
      inspection,
    };
  }

  restoreAll(): AgentConfigRestoreResult[] {
    const results: AgentConfigRestoreResult[] = [];
    for (const agentId of listConfigurableAgentIds()) {
      const hasManaged = this.backups.getManagedState(agentId) !== null;
      const hasBackup = this.backups.hasBackup(agentId);
      const current = this.inspect(agentId);
      if (hasManaged || hasBackup || current.mode === "external_proxy") {
        results.push(this.restore(agentId));
      }
    }
    return results;
  }

  // ── Runtime helpers for MultiAgentAapHub & agent-auth ─────────────────────────────────────────────────────────

  /** Active process launch env for env-backed agents (Copilot, Qwen, Goose) when AA manages them. */
  activeLaunchEnv(agentId: string): Record<string, string> | undefined {
    const canonicalId = normalizeConfigAgentId(agentId);
    const managed = this.backups.getManagedState(canonicalId);
    return managed?.launchEnv && Object.keys(managed.launchEnv).length > 0
      ? { ...managed.launchEnv }
      : undefined;
  }

  /**
   * Managed model-ID prefixes when an AA profile is active on prefix-based agents
   * (Pi, Oh My Pi, OpenCode, Kilo, Kimi, MiniMax), ordered with the default provider key first.
   */
  activeManagedModelPrefixes(agentId: string): string[] {
    const canonicalId = normalizeConfigAgentId(agentId);
    const managed = this.backups.getManagedState(canonicalId);
    if (!managed) return [];
    if (canonicalId === "minimax") return [`custom_provider:${AA_MANAGED_KEY}/`];
    if (
      canonicalId === "pi" ||
      canonicalId === "omp" ||
      canonicalId === "opencode" ||
      canonicalId === "kilo" ||
      canonicalId === "kimi"
    ) {
      const keys = (managed.managedProviderKeys ?? []).filter((k) => typeof k === "string" && k.length > 0);
      const unique = keys.length > 0 ? [...new Set(keys)] : [AA_MANAGED_KEY];
      return unique.map((key) => `${key}/`);
    }
    return [];
  }

  /** Primary managed model-ID prefix when an AA profile is active on prefix-based agents. */
  activeManagedModelPrefix(agentId: string): string | undefined {
    return this.activeManagedModelPrefixes(agentId)[0];
  }

  /** Lightweight read-only auth hint for `agent-auth.ts`: returns authenticated only for live direct configs, never dead localhost proxies. */
  authHintForAgent(agentId: string): AgentConfigAuthHint | null {
    const driver = getAgentConfigDriver(agentId);
    if (!driver) return null;
    try {
      const info = driver.inspect(this.#ctxFor(driver.capabilities.agentId));
      if (info.mode === "aa_profile" && info.has_key) {
        return {
          active: true,
          label: info.active_profile_name ?? info.base_url ?? "Model Config",
          authMethod: "aa_profile",
        };
      }
      if (info.mode === "custom_external" && info.has_key && info.base_url && !isLocalhostProxyUrl(info.base_url)) {
        return {
          active: true,
          label: info.base_url,
          authMethod: "api_key",
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  // ── Legacy `beta.7` compatibility layer (zero `~/.cc-switch/cc-switch.db` dependency) ──────────────────────────

  legacyListProviders(agentId: string): { available: boolean; providers: LegacyProviderView[]; selectedId: string | null } {
    const canonicalId = normalizeConfigAgentId(agentId);
    const map = this.#readLegacyProviders();
    const list = map[canonicalId] ?? [];
    const activeId = this.#legacyCurrentId(canonicalId);
    return {
      available: true,
      selectedId: activeId,
      providers: list.map((p) => this.#toLegacyView(p, activeId)),
    };
  }

  legacyCurrentId(agentId: string): string | null {
    return this.#legacyCurrentId(normalizeConfigAgentId(agentId));
  }

  legacySaveProvider(agentId: string, input: Parameters<AgentConfigEngine["saveProviderRecord"]>[1], id?: string): LegacyProviderView {
    const saved = this.saveProviderRecord(agentId, input, id);
    if (saved.current) this.apply(agentId, this.providerApplyInput(agentId, saved.id));
    return saved;
  }

  /** Persist the selection record only. Online callers route native writes through the plugin. */
  saveProviderRecord(
    agentId: string,
    input: {
      name: string;
      baseUrl: string;
      apiKey?: string;
      apiFormat?: ProviderApiFormat;
      model?: string;
      models?: readonly string[];
      modelSpecs?: readonly AgentModelSpec[];
    },
    id?: string,
  ): LegacyProviderView {
    const driver = this.#requireDriver(agentId);
    const canonicalId = driver.capabilities.agentId;
    if (!driver.capabilities.supportsModelConfig) {
      throw new AgentConfigError("unsupported_agent", `Agent "${canonicalId}" does not support model providers`);
    }
    const name = input.name.trim();
    const baseUrl = normalizeBaseUrl(input.baseUrl);
    if (!name || !baseUrl) {
      throw new AgentConfigError("invalid_config", "Provider name and base_url are required");
    }
    const map = this.#readLegacyProviders();
    const list = [...(map[canonicalId] ?? [])];
    const existingIdx = id ? list.findIndex((p) => p.id === id) : -1;
    const existing = existingIdx >= 0 ? list[existingIdx] : undefined;
    if (id && !existing) {
      throw new AgentConfigError("profile_not_found", `Provider "${id}" not found for ${canonicalId}`);
    }
    const apiKey = input.apiKey?.trim() || existing?.apiKey || "";
    if (!apiKey) {
      throw new AgentConfigError("invalid_config", "A new provider requires an API key");
    }
    const apiFormat = input.apiFormat ?? existing?.apiFormat ?? driver.capabilities.defaultFormat!;
    if (!driver.capabilities.supportedFormats.includes(apiFormat)) {
      throw new AgentConfigError("invalid_config", `Unsupported format "${apiFormat}" for ${canonicalId}`);
    }

    const specs = this.#normalizeModelSpecsFromLegacy(input.model, input.models, input.modelSpecs, existing);
    if (driver.capabilities.requiresModel && specs.length === 0) {
      throw new AgentConfigError("invalid_config", `${canonicalId} requires at least one model ID`);
    }

    const entry: LegacyProviderEntry = {
      id: existing?.id ?? randomUUID(),
      name,
      baseUrl,
      apiFormat,
      apiKey,
      ...(specs[0]?.id ? { model: specs[0].id } : {}),
      models: specs.map((s) => s.id),
      modelSpecs: specs,
      createdAt: existing?.createdAt ?? Date.now(),
    };

    if (existingIdx >= 0) list[existingIdx] = entry;
    else list.push(entry);
    map[canonicalId] = list;
    this.#writeLegacyProviders(map);

    return this.#toLegacyView(entry, this.#legacyCurrentId(canonicalId));
  }

  legacySwitchProvider(agentId: string, providerId: string | null): { providerId: string | null } {
    const canonicalId = normalizeConfigAgentId(agentId);
    if (providerId === null) {
      this.restore(canonicalId);
      return { providerId: null };
    }
    this.apply(canonicalId, this.providerApplyInput(canonicalId, providerId));
    return { providerId };
  }

  /** Contains write-only credentials. Pass directly to the driver, never return to a client. */
  providerApplyInput(agentId: string, providerId: string): AgentConfigApplyInput {
    const canonicalId = normalizeConfigAgentId(agentId);
    const map = this.#readLegacyProviders();
    const entry = (map[canonicalId] ?? []).find((p) => p.id === providerId);
    if (!entry) {
      throw new AgentConfigError("profile_not_found", `Provider "${providerId}" not found for ${canonicalId}`);
    }
    return {
      profile_id: entry.id,
      profile_name: entry.name,
      base_url: entry.baseUrl,
      api_key: entry.apiKey,
      api_format: entry.apiFormat,
      models: entry.modelSpecs ?? entry.models.map((id) => ({ id })),
      default_model: entry.model ?? entry.models[0] ?? null,
    };
  }

  legacyRemoveProvider(agentId: string, providerId: string): { removed: boolean } {
    const canonicalId = normalizeConfigAgentId(agentId);
    const activeId = this.#legacyCurrentId(canonicalId);
    if (activeId === providerId) {
      throw new AgentConfigError("invalid_config", "Cannot remove the currently active provider; switch or restore first");
    }
    const map = this.#readLegacyProviders();
    const list = map[canonicalId] ?? [];
    const next = list.filter((p) => p.id !== providerId);
    if (next.length === list.length) return { removed: false };
    map[canonicalId] = next;
    this.#writeLegacyProviders(map);
    return { removed: true };
  }

  // ── Internal helpers ──────────────────────────────────────────────────────────────────────────────────────────

  #requireDriver(agentId: string): NativeAgentDriver {
    const driver = getAgentConfigDriver(agentId);
    if (!driver) {
      throw new AgentConfigError("unsupported_agent", `Unknown agent "${agentId}"`);
    }
    return driver;
  }

  #ctxFor(agentId: string): DriverContext {
    return {
      homeDir: defaultHomeDir(this.options),
      platform: this.options.platform ?? process.platform,
      env: this.options.env ?? process.env,
      options: this.options,
      managedState: this.backups.getManagedState(agentId),
      backup: this.backups.readBackup(agentId),
    };
  }

  #resolveApplyPlan(driver: NativeAgentDriver, input: AgentConfigApplyInput): ResolvedApplyPlan {
    const caps = driver.capabilities;
    const canonicalId = caps.agentId;

    const storedProfile = input.profile_id?.trim()
      ? this.profiles.getRecord(input.profile_id.trim())
      : undefined;
    if (
      input.profile_id?.trim() &&
      !storedProfile &&
      !input.base_url?.trim() &&
      (!input.endpoints || input.endpoints.length === 0)
    ) {
      throw new AgentConfigError(
        "profile_not_found",
        `Local profile "${input.profile_id.trim()}" was not found`,
      );
    }

    const profileId = storedProfile?.id ?? input.profile_id?.trim() ?? "inline";
    const profileName =
      input.profile_name?.trim() || storedProfile?.name || input.profile_id?.trim() || "Custom Profile";

    // Build candidate endpoints list (inline overrides stored profile when supplied).
    interface CandidateEndpoint {
      format: ProviderApiFormat;
      baseUrl: string;
      apiKey: string;
    }

    const defaultKey = input.api_key?.trim() || storedProfile?.defaultApiKey?.trim() || "";
    const candidates: CandidateEndpoint[] = [];
    const seenFormats = new Set<ProviderApiFormat>();

    const addCandidate = (format: ProviderApiFormat, rawUrl: string, rawKey?: string | null) => {
      if (seenFormats.has(format)) return;
      const baseUrl = normalizeBaseUrl(rawUrl);
      const apiKey = rawKey?.trim() || defaultKey;
      if (!baseUrl || !apiKey) return;
      seenFormats.add(format);
      candidates.push({ format, baseUrl, apiKey });
    };

    if (input.endpoints && input.endpoints.length > 0) {
      for (const ep of input.endpoints) {
        if (ep.enabled === false) continue;
        if (!isValidApiFormat(ep.format)) continue;
        addCandidate(ep.format, ep.base_url, ep.api_key);
      }
    }
    if (input.base_url?.trim()) {
      const fmt =
        input.api_format && isValidApiFormat(input.api_format)
          ? input.api_format
          : caps.defaultFormat ?? "openai-completions";
      addCandidate(fmt, input.base_url, input.api_key);
    }
    if (candidates.length === 0 && storedProfile) {
      for (const ep of storedProfile.endpoints) {
        if (!ep.enabled) continue;
        addCandidate(ep.format, ep.baseUrl, ep.apiKey);
      }
    }

    const compatible = candidates.filter((c) => caps.supportedFormats.includes(c.format));
    if (compatible.length === 0) {
      const supportedList = caps.supportedFormats.join(", ");
      throw new AgentConfigError(
        "invalid_config",
        `No compatible endpoint with an API key for ${canonicalId} (supports: ${supportedList})`,
      );
    }

    // Resolve models (input.models -> storedProfile.models -> default_model), then apply vendor/model/best filters.
    const rawModels: AgentModelSpec[] =
      input.models && input.models.length > 0
        ? input.models
        : storedProfile && storedProfile.models.length > 0
          ? storedProfile.models
          : input.default_model?.trim()
            ? [{ id: input.default_model.trim() }]
            : [];

    const normalizedRaw: AgentModelSpec[] = [];
    const seenModelIds = new Set<string>();
    for (const m of rawModels) {
      const id = stripModelProviderPrefix(m.id ?? "");
      if (!id || seenModelIds.has(id)) continue;
      seenModelIds.add(id);
      const cleanName = m.name?.trim() ? cleanModelDisplayName(m.name.trim()) : undefined;
      normalizedRaw.push({
        id,
        ...(cleanName && cleanName !== id ? { name: cleanName } : {}),
        ...(isValidReasoningEffort(m.reasoning) ? { reasoning: m.reasoning } : {}),
        ...(isValidApiFormat(m.format) ? { format: m.format } : {}),
      });
    }

    let filteredModels = filterModelsForAgent(canonicalId, normalizedRaw, {
      vendors: input.vendors,
      modelIds: input.model_ids,
      bestOnly: input.best_only,
    });

    const explicitDefault = input.default_model?.trim()
      ? stripModelProviderPrefix(input.default_model.trim())
      : undefined;
    if (explicitDefault) {
      const idx = filteredModels.findIndex((m) => m.id === explicitDefault);
      if (idx > 0) {
        const [picked] = filteredModels.splice(idx, 1);
        filteredModels.unshift(picked!);
      } else if (idx === -1) {
        filteredModels.unshift({ id: explicitDefault });
      }
    }

    if (caps.requiresModel && filteredModels.length === 0) {
      throw new AgentConfigError("invalid_config", `${canonicalId} requires at least one model ID`);
    }

    const defaultModel = explicitDefault ?? filteredModels[0]?.id;
    const compatibleFormats = compatible.map((c) => c.format);
    const compatByFormat = new Map<ProviderApiFormat, CandidateEndpoint>(
      compatible.map((c) => [c.format, c]),
    );

    // Choose primary endpoint format: explicit api_format -> preferred for default model -> agent defaultFormat -> first compatible.
    const primaryFormat: ProviderApiFormat =
      (input.api_format && compatByFormat.has(input.api_format) ? input.api_format : undefined) ??
      (defaultModel ? preferredFormatForModel(defaultModel, compatibleFormats) : undefined) ??
      (caps.defaultFormat && compatByFormat.has(caps.defaultFormat) ? caps.defaultFormat : undefined) ??
      compatible[0]!.format;
    const primaryEndpoint = compatByFormat.get(primaryFormat)!;

    // Build endpoint groups: multi-protocol drivers route each model to its best matching native protocol!
    const groups: ResolvedEndpointGroup[] = [];
    if (caps.supportsMultiProtocol && compatible.length > 1 && filteredModels.length > 0) {
      const modelsByFormat = new Map<ProviderApiFormat, AgentModelSpec[]>();
      for (const m of filteredModels) {
        const fmt =
          (m.format && compatByFormat.has(m.format) ? m.format : undefined) ??
          preferredFormatForModel(m.id, compatibleFormats) ??
          primaryFormat;
        const arr = modelsByFormat.get(fmt) ?? [];
        arr.push(m);
        modelsByFormat.set(fmt, arr);
      }
      // Put primaryFormat group first for deterministic ordering.
      const formatOrder = [
        primaryFormat,
        ...compatibleFormats.filter((f) => f !== primaryFormat),
      ];
      for (const fmt of formatOrder) {
        const list = modelsByFormat.get(fmt);
        if (!list || list.length === 0) continue;
        const ep = compatByFormat.get(fmt)!;
        groups.push({ format: fmt, baseUrl: ep.baseUrl, apiKey: ep.apiKey, models: list });
      }
    }
    if (groups.length === 0) {
      groups.push({
        format: primaryFormat,
        baseUrl: primaryEndpoint.baseUrl,
        apiKey: primaryEndpoint.apiKey,
        models: filteredModels,
      });
    }

    return {
      profileId,
      profileName,
      primaryFormat,
      primaryBaseUrl: primaryEndpoint.baseUrl,
      primaryApiKey: primaryEndpoint.apiKey,
      ...(defaultModel ? { defaultModel } : {}),
      models: filteredModels,
      groups,
    };
  }

  #commitFileOps(ops: readonly PlannedFileOp[]): string[] {
    const written: string[] = [];
    for (const op of ops) {
      if (op.action === "unchanged") continue;
      if (op.content === null) {
        if (removeFileQuiet(op.path)) written.push(op.path);
      } else {
        writePrivateAtomic(op.path, op.content);
        written.push(op.path);
      }
    }
    return written;
  }

  #scheduleClaudeTombstoneSweep(filePath: string, keys: string[], gen: number, deadlineMs: number): void {
    const remaining = Math.max(1, deadlineMs - Date.now());
    const timer = setTimeout(() => {
      if (Date.now() < deadlineMs) {
        this.#scheduleClaudeTombstoneSweep(filePath, keys, gen, deadlineMs);
        return;
      }
      if (this.#claudeWriteGen !== gen) return;
      try {
        if (!existsSync(filePath)) return;
        const current = readJsonObjectOrNull(filePath);
        if (!current || !isRecord(current.env)) return;
        const env = { ...current.env };
        let changed = false;
        for (const key of keys) {
          if (env[key] === "") {
            delete env[key];
            changed = true;
          }
        }
        if (changed) {
          current.env = env;
          writePrivateAtomic(filePath, `${JSON.stringify(current, null, 2)}\n`);
        }
      } catch {
        // Best-effort cleanup
      }
    }, remaining);
    timer.unref();
  }

  #readLegacyProviders(): Record<string, LegacyProviderEntry[]> {
    const raw = readJsonObjectOrNull(this.#legacyPath);
    if (!raw || !isRecord(raw.byAgent)) return {};
    const out: Record<string, LegacyProviderEntry[]> = {};
    for (const [k, v] of Object.entries(raw.byAgent)) {
      if (Array.isArray(v)) out[k] = v as LegacyProviderEntry[];
    }
    return out;
  }

  #writeLegacyProviders(byAgent: Record<string, LegacyProviderEntry[]>): void {
    writePrivateAtomic(
      this.#legacyPath,
      `${JSON.stringify({ version: 1, byAgent }, null, 2)}\n`,
    );
  }

  #legacyCurrentId(canonicalId: string): string | null {
    const managed = this.backups.getManagedState(canonicalId);
    if (!managed) return null;
    const list = this.#readLegacyProviders()[canonicalId] ?? [];
    return list.some((p) => p.id === managed.profileId) ? managed.profileId : null;
  }

  #toLegacyView(p: LegacyProviderEntry, activeId: string | null): LegacyProviderView {
    return {
      id: p.id,
      name: p.name,
      baseUrl: p.baseUrl,
      apiFormat: p.apiFormat,
      ...(p.model ? { model: p.model } : {}),
      ...(p.models.length > 0 ? { models: p.models } : {}),
      ...(p.modelSpecs && p.modelSpecs.length > 0 ? { modelSpecs: p.modelSpecs } : {}),
      hasKey: Boolean(p.apiKey),
      official: false,
      current: p.id === activeId,
      ...(p.website ? { website: p.website } : {}),
    };
  }

  #normalizeModelSpecsFromLegacy(
    model: string | undefined,
    models: readonly string[] | undefined,
    modelSpecs: readonly AgentModelSpec[] | undefined,
    existing: LegacyProviderEntry | undefined,
  ): AgentModelSpec[] {
    const specById = new Map<string, AgentModelSpec>();
    for (const s of modelSpecs ?? existing?.modelSpecs ?? []) {
      const id = s.id?.trim();
      if (id) specById.set(id, { id, ...(s.name?.trim() ? { name: s.name.trim() } : {}), ...(isValidReasoningEffort(s.reasoning) ? { reasoning: s.reasoning } : {}) });
    }
    const ids: string[] = [];
    const seen = new Set<string>();
    const push = (raw: string | undefined) => {
      const clean = raw?.trim();
      if (!clean || seen.has(clean)) return;
      seen.add(clean);
      ids.push(clean);
    };
    if (model !== undefined) {
      if (model !== "") push(model);
    } else if (models === undefined && modelSpecs === undefined && existing?.model) {
      push(existing.model);
    }
    for (const id of models ?? (modelSpecs ? modelSpecs.map((s) => s.id) : existing?.models ?? [])) {
      push(id);
    }
    return ids.map((id) => specById.get(id) ?? { id });
  }
}
