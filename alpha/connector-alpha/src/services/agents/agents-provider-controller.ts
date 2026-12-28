/**
 * `AgentsProviderController`: manages device-local Model Profiles (`LocalProfileStore`),
 * legacy CC Switch bindings, and native per-agent config operations (`inspect`, `diff`,
 * `apply`, `restore`) routed through `PluginRuntimeBridge` to each target plugin's `configDriver`.
 *
 * ZERO hardcoded Agent IDs and ZERO direct `vendor-drivers` / `provider-formats` per-agent switches.
 */

import { MeshCallError, type z } from "meshcall";

import { activationOf } from "../../runtime/agents/hub/hub-activation.js";
import type { ActivationResult } from "../../plugin-sdk/index.js";
import type { PluginRuntimeBridge } from "../../plugin-host/bridge.js";
import type { CacheDb } from "../../storage/cache-db.js";
import type { AppliedBindingSummary, ProviderBindingRecord, StateDb } from "../../storage/state-db.js";
import type {
  AgentConfigApplyInput,
  AgentConfigEngine,
  AgentConfigInspection,
  AgentModelSpec,
  ModelVendorId,
  ProfileEndpointInput,
} from "../../runtime/agent-config/index.js";
import {
  PROVIDER_API_FORMATS,
  REASONING_EFFORTS,
  type CcSwitchApp,
  type CcSwitchProvider,
  type CcSwitchStore,
  type ProviderApiFormat,
  type ProviderModelSpec,
  type ReasoningEffort,
} from "../../runtime/agents/cc-switch.js";
import type { MultiAgentAapHub } from "../../runtime/agents/multi-agent-aap-hub.js";
import type { AgentServiceHubAccessor } from "./hub-accessor.js";
import {
  type AppliedBindingSummarySchema,
  invalid,
  toMeshError,
} from "./schemas.js";

function isValidApiFormatValue(raw: unknown): raw is ProviderApiFormat {
  return typeof raw === "string" && (PROVIDER_API_FORMATS as readonly string[]).includes(raw);
}

function isValidReasoningEffortValue(raw: unknown): raw is ReasoningEffort {
  return typeof raw === "string" && (REASONING_EFFORTS as readonly string[]).includes(raw);
}

function envToRecord(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export interface ManifestProviderCapabilities {
  readonly supportedFormats: readonly ProviderApiFormat[];
  readonly defaultFormat: ProviderApiFormat;
  readonly supportsMultiModel: boolean;
  readonly requiresModel: boolean;
  readonly ccSwitchCompatible: boolean;
  readonly ccApp?: CcSwitchApp;
}

export interface AgentsProviderControllerOptions {
  readonly hub: MultiAgentAapHub;
  readonly hubAccess: AgentServiceHubAccessor;
  readonly stateDb: StateDb;
  readonly cacheDb: CacheDb;
  readonly getBridge: () => PluginRuntimeBridge;
  readonly agentConfig?: AgentConfigEngine;
  readonly ccSwitch?: CcSwitchStore;
  readonly invalidateUsage: (agentId: string) => void;
  readonly requireKnown: (agentId: string) => void;
}

export class AgentsProviderController {
  private readonly hub: MultiAgentAapHub;
  private readonly hubAccess: AgentServiceHubAccessor;
  private readonly stateDb: StateDb;
  private readonly cacheDb: CacheDb;
  private readonly getBridge: () => PluginRuntimeBridge;
  private readonly agentConfig: AgentConfigEngine | undefined;
  private readonly ccSwitch: CcSwitchStore | undefined;
  private readonly invalidateUsage: (agentId: string) => void;
  private readonly requireKnown: (agentId: string) => void;

  constructor(options: AgentsProviderControllerOptions) {
    this.hub = options.hub;
    this.hubAccess = options.hubAccess;
    this.stateDb = options.stateDb;
    this.cacheDb = options.cacheDb;
    this.getBridge = options.getBridge;
    this.agentConfig = options.agentConfig;
    this.ccSwitch = options.ccSwitch;
    this.invalidateUsage = options.invalidateUsage;
    this.requireKnown = options.requireKnown;
  }

  providerCapabilitiesFor(agentId: string): ManifestProviderCapabilities | null {
    const manifest = this.hubAccess.manifestOf(agentId);
    const caps = manifest?.capabilities;
    if (!caps) return null;
    const ccApp = (caps.ccSwitchAppType ?? undefined) as CcSwitchApp | undefined;
    if (caps.supportsModelConfig && caps.supportedApiFormats && caps.supportedApiFormats.length > 0) {
      return {
        supportedFormats: caps.supportedApiFormats,
        defaultFormat: caps.defaultApiFormat ?? caps.supportedApiFormats[0]!,
        supportsMultiModel: caps.supportsMultiModel === true,
        requiresModel: caps.requiresModel === true,
        ccSwitchCompatible: caps.ccSwitchCompatible === true,
        ...(ccApp ? { ccApp } : {}),
      };
    }
    return null;
  }

  private providerCapabilitiesInfo(caps: ManifestProviderCapabilities) {
    return {
      supported_formats: [...caps.supportedFormats],
      default_format: caps.defaultFormat,
      supports_multi_model: caps.supportsMultiModel,
      requires_model: caps.requiresModel,
      cc_switch_compatible: caps.ccSwitchCompatible,
    };
  }

  private requireProviderSupport(agentId: string): ManifestProviderCapabilities {
    this.requireKnown(agentId);
    const caps = this.providerCapabilitiesFor(agentId);
    if (!caps || (!this.agentConfig && !caps.ccApp)) {
      throw invalid(`${agentId} does not support model provider management`, "provider_unsupported");
    }
    return caps;
  }

  private formatBindingSummary(summary: AppliedBindingSummary, fallbackFormat: ProviderApiFormat) {
    const format: ProviderApiFormat = isValidApiFormatValue(summary.format) ? summary.format : fallbackFormat;
    let modelReasoning: Record<string, ReasoningEffort> | undefined;
    if (summary.model_reasoning) {
      const cleaned: Record<string, ReasoningEffort> = {};
      for (const [k, v] of Object.entries(summary.model_reasoning)) {
        if (isValidReasoningEffortValue(v)) cleaned[k] = v;
      }
      if (Object.keys(cleaned).length > 0) modelReasoning = cleaned;
    }
    return {
      name: summary.name,
      base_url: summary.base_url,
      key_fingerprint: summary.key_fingerprint,
      format,
      models: [...summary.models],
      ...(summary.model_names && Object.keys(summary.model_names).length > 0
        ? { model_names: { ...summary.model_names } }
        : {}),
      ...(modelReasoning ? { model_reasoning: modelReasoning } : {}),
    };
  }

  private providerInfo(
    p: CcSwitchProvider,
    binding?: ProviderBindingRecord | null,
    fallbackFormat: ProviderApiFormat = "openai-completions",
  ) {
    const sourceFormat: ProviderApiFormat | null =
      binding && isValidApiFormatValue(binding.sourceFormat) ? binding.sourceFormat : binding ? fallbackFormat : null;
    return {
      id: p.id,
      name: p.name,
      base_url: p.baseUrl ?? null,
      api_format: p.apiFormat ?? null,
      model: p.model ?? null,
      models: p.models ?? [],
      ...(p.modelSpecs && p.modelSpecs.length > 0 ? { model_specs: p.modelSpecs } : {}),
      has_key: p.hasKey,
      official: p.official,
      current: p.current,
      website: p.website ?? null,
      source_provider_id: binding?.sourceProviderId ?? null,
      source_format: sourceFormat,
      applied_hash: binding?.appliedHash ?? null,
      applied_summary: binding ? this.formatBindingSummary(binding.appliedSummary, sourceFormat ?? fallbackFormat) : null,
      applied_at: binding?.appliedAt ?? null,
    };
  }

  async listProviders(agentId: string) {
    this.requireKnown(agentId);
    const caps = this.providerCapabilitiesFor(agentId);
    if (!caps) {
      return {
        agent_id: agentId,
        supported: false,
        available: false,
        proxy_active: false,
        selected_provider_id: null,
        providers: [],
        capabilities: null,
      };
    }
    try {
      const bindingByLocalId = new Map(
        this.stateDb.listProviderBindingsForAgent(agentId).map((b) => [b.localProviderId, b]),
      );
      if (this.agentConfig) {
        const listed = this.agentConfig.legacyListProviders(agentId);
        const info = await this.inspectOneConfig(agentId);
        return {
          agent_id: agentId,
          supported: true,
          available: listed.available,
          proxy_active: info.mode === "external_proxy",
          selected_provider_id: listed.selectedId,
          providers: listed.providers.map((p) => this.providerInfo(p, bindingByLocalId.get(p.id), caps.defaultFormat)),
          capabilities: this.providerCapabilitiesInfo(caps),
        };
      }
      if (!this.ccSwitch || !caps.ccApp) {
        return {
          agent_id: agentId,
          supported: true,
          available: false,
          proxy_active: false,
          selected_provider_id: null,
          providers: [],
          capabilities: this.providerCapabilitiesInfo(caps),
        };
      }
      const listed = this.ccSwitch.list(caps.ccApp);
      const proxyActive = this.ccSwitch.isProxyTakeoverActive(caps.ccApp);
      const selected = listed.providers.find((p) => p.current)?.id ?? null;
      return {
        agent_id: agentId,
        supported: true,
        available: listed.available,
        proxy_active: proxyActive,
        selected_provider_id: selected,
        providers: listed.providers.map((p) => this.providerInfo(p, bindingByLocalId.get(p.id), caps.defaultFormat)),
        capabilities: this.providerCapabilitiesInfo(caps),
      };
    } catch (err) {
      throw toMeshError(err);
    }
  }

  async listProviderBindings() {
    const scan = await this.hub.scan(false).catch(() => this.hub.lastScanEntries());
    const scanById = new Map(scan.map((entry) => [entry.agent_id, entry]));

    const supportedAgents = this.hub
      .knownAgentIds()
      .map((agentId) => {
        const caps = this.providerCapabilitiesFor(agentId);
        return caps ? { agentId, caps } : null;
      })
      .filter((x): x is { agentId: string; caps: ManifestProviderCapabilities } => x !== null);

    if (this.agentConfig) {
      const currentByAgent = new Map<string, string | null>();
      const existingByAgent = new Map<string, Set<string>>();
      const proxyByAgent = new Map<string, boolean>();
      for (const { agentId } of supportedAgents) {
        const listed = this.agentConfig.legacyListProviders(agentId);
        const info = await this.inspectOneConfig(agentId);
        currentByAgent.set(agentId, listed.selectedId);
        existingByAgent.set(agentId, new Set(listed.providers.map((p) => p.id)));
        proxyByAgent.set(agentId, info.mode === "external_proxy");
      }
      const capsByAgentId = new Map(supportedAgents.map((a) => [a.agentId, a.caps]));
      const bindings = [];
      for (const record of this.stateDb.listProviderBindings()) {
        const caps = capsByAgentId.get(record.agentId);
        if (!caps) continue;
        const existingIds = existingByAgent.get(record.agentId);
        if (!existingIds || !existingIds.has(record.localProviderId)) continue;
        const sourceFormat: ProviderApiFormat = isValidApiFormatValue(record.sourceFormat)
          ? record.sourceFormat
          : caps.defaultFormat;
        bindings.push({
          agent_id: record.agentId,
          local_provider_id: record.localProviderId,
          source_provider_id: record.sourceProviderId,
          source_format: sourceFormat,
          applied_hash: record.appliedHash,
          applied_summary: this.formatBindingSummary(record.appliedSummary, sourceFormat),
          applied_at: record.appliedAt,
          is_current: currentByAgent.get(record.agentId) === record.localProviderId,
        });
      }
      const agents = supportedAgents.map(({ agentId, caps }) => ({
        agent_id: agentId,
        installed: scanById.get(agentId)?.installed ?? false,
        current_provider_id: currentByAgent.get(agentId) ?? null,
        proxy_active: Boolean(proxyByAgent.get(agentId)),
        capabilities: this.providerCapabilitiesInfo(caps),
      }));
      return { bindings, agents };
    }

    const ccSupported = supportedAgents.filter(
      (a): a is { agentId: string; caps: ManifestProviderCapabilities & { ccApp: CcSwitchApp } } =>
        Boolean(a.caps.ccApp),
    );
    const ccApps = [...new Set(ccSupported.map((a) => a.caps.ccApp))];
    let inspected: ReturnType<CcSwitchStore["inspectApps"]> = {
      currentIds: {},
      existingIdsByApp: {},
      proxyActive: {},
    };
    if (this.ccSwitch && ccApps.length > 0) {
      try {
        inspected = this.ccSwitch.inspectApps(ccApps);
      } catch {
        // Keep empty inspection state if CC Switch DB is temporarily unreadable.
      }
    }
    const byAgent = new Map(ccSupported.map((a) => [a.agentId, a.caps]));
    const bindings = [];
    for (const record of this.stateDb.listProviderBindings()) {
      const caps = byAgent.get(record.agentId);
      if (!caps) continue;
      const existingIds = inspected.existingIdsByApp[caps.ccApp];
      if (!existingIds || !existingIds.has(record.localProviderId)) continue;
      const sourceFormat: ProviderApiFormat = isValidApiFormatValue(record.sourceFormat)
        ? record.sourceFormat
        : caps.defaultFormat;
      bindings.push({
        agent_id: record.agentId,
        local_provider_id: record.localProviderId,
        source_provider_id: record.sourceProviderId,
        source_format: sourceFormat,
        applied_hash: record.appliedHash,
        applied_summary: this.formatBindingSummary(record.appliedSummary, sourceFormat),
        applied_at: record.appliedAt,
        is_current: inspected.currentIds[caps.ccApp] === record.localProviderId,
      });
    }
    const agents = ccSupported.map(({ agentId, caps }) => ({
      agent_id: agentId,
      installed: scanById.get(agentId)?.installed ?? false,
      current_provider_id: inspected.currentIds[caps.ccApp] ?? null,
      proxy_active: Boolean(inspected.proxyActive[caps.ccApp]),
      capabilities: this.providerCapabilitiesInfo(caps),
    }));
    return { bindings, agents };
  }

  async switchProvider(agentId: string, providerId: string | null, restartIfRunning?: boolean) {
    return this.hub.withAgentWrite(agentId, () => this.selectProvider(agentId, providerId, restartIfRunning === true));
  }

  private async selectProvider(agentId: string, providerId: string | null, restartIfRunning: boolean) {
    const caps = this.requireProviderSupport(agentId);
    try {
      const change = this.agentConfig
        ? providerId === null
          ? await this.restoreNative(agentId)
          : await this.applyNative(agentId, this.agentConfig.providerApplyInput(agentId, providerId))
        : undefined;
      if (!this.agentConfig) this.ccSwitch!.switch(caps.ccApp!, providerId);
      const custom = this.hubAccess.manifestOf(agentId) === undefined ? this.stateDb.getCustomAgent(agentId) : null;
      if (custom && custom.providerId !== null) {
        this.stateDb.upsertCustomAgent({ ...custom, providerId: null });
      } else {
        const existing = this.stateDb.getAgentConfig(agentId);
        if (existing && existing.providerId !== null) {
          this.stateDb.upsertAgentConfig(agentId, { providerId: null });
        }
      }
      const outcome = await this.notifyNativeConfigChanged(agentId, restartIfRunning, change ?? {});
      return { agent_id: agentId, provider_id: providerId, ...outcome };
    } catch (err) {
      throw toMeshError(err);
    }
  }

  async saveProvider(input: {
    agent_id: string;
    provider_id?: string | undefined;
    name: string;
    base_url: string;
    api_key?: string | undefined;
    model?: string | undefined;
    api_format?: ProviderApiFormat | undefined;
    models?: string[] | undefined;
    model_specs?: ProviderModelSpec[] | undefined;
    source_provider_id?: string | undefined;
    source_format?: ProviderApiFormat | undefined;
    applied_hash?: string | undefined;
    applied_summary?: z.infer<typeof AppliedBindingSummarySchema> | undefined;
  }) {
    return this.hub.withAgentWrite(input.agent_id, () => this.persistProvider(input));
  }

  private async persistProvider(input: Parameters<AgentsProviderController["saveProvider"]>[0]) {
    const {
      agent_id,
      provider_id,
      name,
      base_url,
      api_key,
      model,
      api_format,
      models,
      model_specs,
      source_provider_id,
      source_format,
      applied_hash,
      applied_summary,
    } = input;
    const caps = this.requireProviderSupport(agent_id);
    try {
      const saveInput = {
        name,
        baseUrl: base_url,
        ...(api_key !== undefined ? { apiKey: api_key } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(api_format !== undefined ? { apiFormat: api_format } : {}),
        ...(models !== undefined ? { models } : {}),
        ...(model_specs !== undefined ? { modelSpecs: model_specs } : {}),
      };
      const saved = this.agentConfig
        ? this.agentConfig.saveProviderRecord(agent_id, saveInput, provider_id)
        : this.ccSwitch!.save(caps.ccApp!, saveInput, provider_id);
      let binding: ProviderBindingRecord | null = null;
      if (source_provider_id && applied_hash && applied_summary) {
        const effectiveFormat = source_format ?? applied_summary.format ?? saved.apiFormat ?? caps.defaultFormat;
        binding = this.stateDb.upsertProviderBinding({
          agentId: agent_id,
          localProviderId: saved.id,
          sourceProviderId: source_provider_id,
          sourceFormat: effectiveFormat,
          appliedHash: applied_hash,
          appliedSummary: applied_summary,
        });
      } else if (provider_id !== undefined) {
        this.stateDb.deleteProviderBinding(agent_id, saved.id);
      }
      if (provider_id && saved.current) {
        const change = this.agentConfig
          ? await this.applyNative(agent_id, this.agentConfig.providerApplyInput(agent_id, saved.id))
          : {};
        await this.notifyNativeConfigChanged(agent_id, true, change);
      }
      return this.providerInfo(saved, binding, caps.defaultFormat);
    } catch (err) {
      throw toMeshError(err);
    }
  }

  async removeProvider(agentId: string, providerId: string) {
    const caps = this.requireProviderSupport(agentId);
    try {
      const { removed } = this.agentConfig
        ? this.agentConfig.legacyRemoveProvider(agentId, providerId)
        : this.ccSwitch!.remove(caps.ccApp!, providerId);
      if (removed) {
        this.stateDb.deleteProviderBinding(agentId, providerId);
      }
      return { provider_id: providerId, removed };
    } catch (err) {
      throw toMeshError(err);
    }
  }

  // ── Native Agent Config & Local Profile operations (configDriver routed via PluginRuntimeBridge) ──────────────

  private requireAgentConfigEngine(): AgentConfigEngine {
    if (!this.agentConfig) {
      throw new MeshCallError(
        "failed_precondition",
        "Native agent configuration engine is not initialized on this host",
        { retryable: false, details: { reason: "agent_config_unavailable" } },
      );
    }
    return this.agentConfig;
  }

  private async notifyNativeConfigChanged(
    agentId: string,
    restartIfRunning: boolean,
    result: ActivationResult & { applied?: boolean; restored?: boolean },
  ): Promise<{ restart_required: boolean; restarted: boolean }> {
    const activation = activationOf(result, result.applied === false || result.restored === false ? "unchanged" : "restart");
    const known = this.hubAccess.knownAgentIds().includes(agentId);
    if (!known) return { restart_required: false, restarted: false };
    if (activation === "unchanged") {
      return { restart_required: this.hub.runtimeInfo(agentId).restart_required, restarted: false };
    }
    this.stateDb.deleteLastSessionConfig(agentId);
    this.invalidateUsage(agentId);
    this.cacheDb.invalidateAgentCaps(agentId);
    const outcome = await this.hub.onAgentSettingsChanged(agentId, {
      restartIfRunning,
      change: { keys: ["model"], activation },
    });
    this.hub.notifyAgentChanged(agentId);
    return outcome;
  }

  private canRouteThroughPluginConfig(agentId: string): boolean {
    const manifest = this.hubAccess.manifestOf(agentId);
    return Boolean(manifest?.capabilities?.supportsConfig);
  }

  private async inspectOneConfig(agentId: string): Promise<AgentConfigInspection> {
    if (this.canRouteThroughPluginConfig(agentId)) {
      const bridge = this.getBridge();
      await bridge.ready;
      return bridge.inspectConfig(agentId, envToRecord(this.hubAccess.effectiveAgentEnv(agentId)));
    }
    return this.requireAgentConfigEngine().inspect(agentId);
  }

  async listAgentConfigs(agentIds?: string[]) {
    const scan = await this.hub.scan(false).catch(() => this.hub.lastScanEntries());
    const installedById = new Map(scan.map((entry) => [entry.agent_id, entry.installed]));
    const targetIds =
      agentIds && agentIds.length > 0
        ? agentIds
        : this.hub
            .listManifests()
            .filter((m) => m.capabilities?.supportsConfig)
            .map((m) => m.id);
    const configs = await Promise.all(
      targetIds.map(async (id) => {
        const cfg = await this.inspectOneConfig(id);
        return {
          ...cfg,
          ...(installedById.has(cfg.agent_id) ? { installed: installedById.get(cfg.agent_id)! } : {}),
        };
      }),
    );
    return { configs };
  }

  async inspectAgentConfig(agentId: string) {
    try {
      const scan = await this.hub.scan(false).catch(() => this.hub.lastScanEntries());
      const scanEntry = scan.find((e) => e.agent_id === agentId);
      const info = await this.inspectOneConfig(agentId);
      return {
        ...info,
        ...(scanEntry ? { installed: scanEntry.installed } : {}),
      };
    } catch (err) {
      throw toMeshError(err);
    }
  }

  listLocalProfiles() {
    return { profiles: this.requireAgentConfigEngine().listLocalProfiles() };
  }

  upsertLocalProfile(input: {
    id?: string | undefined;
    name: string;
    default_api_key?: string | null | undefined;
    endpoints: ProfileEndpointInput[];
    models?: AgentModelSpec[] | undefined;
  }) {
    const engine = this.requireAgentConfigEngine();
    try {
      return engine.upsertLocalProfile({
        ...(input.id !== undefined ? { id: input.id } : {}),
        name: input.name,
        ...(input.default_api_key !== undefined ? { default_api_key: input.default_api_key } : {}),
        endpoints: input.endpoints,
        ...(input.models !== undefined ? { models: input.models } : {}),
      });
    } catch (err) {
      throw toMeshError(err);
    }
  }

  deleteLocalProfile(profileId: string) {
    const engine = this.requireAgentConfigEngine();
    try {
      const res = engine.deleteLocalProfile(profileId);
      return { profile_id: res.id ?? profileId, removed: res.removed };
    } catch (err) {
      throw toMeshError(err);
    }
  }

  async diffAgentConfig(agentId: string, applyInput: AgentConfigApplyInput) {
    try {
      if (this.canRouteThroughPluginConfig(agentId)) {
        const bridge = this.getBridge();
        await bridge.ready;
        return await bridge.diffConfig(agentId, applyInput, envToRecord(this.hubAccess.effectiveAgentEnv(agentId)));
      }
      return this.requireAgentConfigEngine().diff(agentId, applyInput);
    } catch (err) {
      throw toMeshError(err);
    }
  }

  private async applyNative(agentId: string, input: AgentConfigApplyInput) {
    if (!this.canRouteThroughPluginConfig(agentId)) return this.requireAgentConfigEngine().apply(agentId, input);
    const bridge = this.getBridge();
    const epoch = this.hub.runtimes.get(agentId)?.activeRuntimeEpoch ?? null;
    await bridge.ready;
    return bridge.applyConfig(agentId, input, envToRecord(this.hubAccess.effectiveAgentEnv(agentId)), epoch);
  }

  private async restoreNative(agentId: string) {
    if (!this.canRouteThroughPluginConfig(agentId)) return this.requireAgentConfigEngine().restore(agentId);
    const bridge = this.getBridge();
    const epoch = this.hub.runtimes.get(agentId)?.activeRuntimeEpoch ?? null;
    await bridge.ready;
    return bridge.restoreConfig(agentId, envToRecord(this.hubAccess.effectiveAgentEnv(agentId)), epoch);
  }

  async applyAgentConfig(
    agentId: string,
    applyInput: AgentConfigApplyInput,
    restartIfRunning?: boolean,
  ) {
    return this.hub.withAgentWrite(agentId, async () => {
      try {
        const applied = await this.applyNative(agentId, applyInput);
        const outcome = await this.notifyNativeConfigChanged(agentId, restartIfRunning !== false, applied);
        return { ...applied, ...outcome };
      } catch (err) {
        throw toMeshError(err);
      }
    });
  }

  private restoreOne(agentId: string, restartIfRunning: boolean) {
    return this.hub.withAgentWrite(agentId, async () => {
      const restored = await this.restoreNative(agentId);
      const outcome = await this.notifyNativeConfigChanged(agentId, restartIfRunning, restored);
      return { ...restored, ...outcome };
    });
  }

  async restoreAgentConfig(agentId: string, restartIfRunning?: boolean) {
    try {
      if (agentId.trim().toLowerCase() === "all") {
        const pluginTargets = this.hub
          .listManifests()
          .filter((m) => m.capabilities?.supportsConfig)
          .map((m) => m.id);
        const enriched = [];
        let anyRestartRequired = false;
        let anyRestarted = false;
        for (const id of pluginTargets) {
          const item = await this.restoreOne(id, restartIfRunning !== false);
          if (!item.restored && !item.had_backup) continue;
          if (item.restart_required) anyRestartRequired = true;
          if (item.restarted) anyRestarted = true;
          enriched.push(item);
        }
        return {
          agent_id: "all",
          restored: true,
          had_backup: enriched.some((r) => r.had_backup),
          files_restored: enriched.flatMap((r) => r.files_restored),
          inspection: null,
          results: enriched,
          restart_required: anyRestartRequired,
          restarted: anyRestarted,
        };
      }
      return await this.restoreOne(agentId, restartIfRunning !== false);
    } catch (err) {
      throw toMeshError(err);
    }
  }
}

export type { ModelVendorId };
