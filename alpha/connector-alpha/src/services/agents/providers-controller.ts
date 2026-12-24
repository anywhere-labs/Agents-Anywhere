import type { z } from "meshcall";

import { getAgentConfigDriver, type AgentConfigEngine } from "../../runtime/agent-config/index.js";
import {
  ccSwitchAppOf,
  providerCapabilitiesForApp,
  type CcSwitchApp,
  type CcSwitchProvider,
  type CcSwitchStore,
  type ProviderApiFormat,
  type ProviderModelSpec,
  type ReasoningEffort,
} from "../../runtime/agents/cc-switch.js";
import type { MultiAgentAapHub } from "../../runtime/agents/multi-agent-aap-hub.js";
import { isValidApiFormat, isValidReasoningEffort } from "../../runtime/agents/provider-formats.js";
import type { CacheDb } from "../../storage/cache-db.js";
import type {
  AppliedBindingSummary,
  CustomAgentRecord,
  ProviderBindingRecord,
  StateDb,
} from "../../storage/state-db.js";
import { AppliedBindingSummarySchema, invalid, toMeshError } from "./schemas.js";

export interface ProviderCapabilities {
  supportedFormats: readonly ProviderApiFormat[];
  defaultFormat: ProviderApiFormat;
  supportsMultiModel: boolean;
  requiresModel: boolean;
  ccSwitchCompatible: boolean;
  ccApp?: CcSwitchApp;
}

export interface AgentProvidersControllerOptions {
  hub: MultiAgentAapHub;
  stateDb: StateDb;
  cacheDb: CacheDb;
  agentConfig?: AgentConfigEngine;
  ccSwitch?: CcSwitchStore;
  requireKnown: (agentId: string) => void;
  customAgent: (agentId: string) => CustomAgentRecord | null;
  invalidateUsage: (agentId: string) => void;
}

/**
 * Handles legacy CC-Switch-compatible provider listing, binding inspection, switching, saving, and removal
 * (routed through the native `AgentConfigEngine` when initialized, with legacy `CcSwitchStore` fallback).
 */
export class AgentProvidersController {
  private readonly hub: MultiAgentAapHub;
  private readonly stateDb: StateDb;
  private readonly cacheDb: CacheDb;
  private readonly agentConfig: AgentConfigEngine | undefined;
  private readonly ccSwitch: CcSwitchStore | undefined;
  private readonly requireKnown: (agentId: string) => void;
  private readonly customAgent: (agentId: string) => CustomAgentRecord | null;
  private readonly invalidateUsage: (agentId: string) => void;

  constructor(options: AgentProvidersControllerOptions) {
    this.hub = options.hub;
    this.stateDb = options.stateDb;
    this.cacheDb = options.cacheDb;
    this.agentConfig = options.agentConfig;
    this.ccSwitch = options.ccSwitch;
    this.requireKnown = options.requireKnown;
    this.customAgent = options.customAgent;
    this.invalidateUsage = options.invalidateUsage;
  }

  private formatBindingSummary(summary: AppliedBindingSummary, fallbackFormat: ProviderApiFormat) {
    const format: ProviderApiFormat = isValidApiFormat(summary.format) ? summary.format : fallbackFormat;
    let modelReasoning: Record<string, ReasoningEffort> | undefined;
    if (summary.model_reasoning) {
      const cleaned: Record<string, ReasoningEffort> = {};
      for (const [k, v] of Object.entries(summary.model_reasoning)) {
        if (isValidReasoningEffort(v)) cleaned[k] = v;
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
      binding && isValidApiFormat(binding.sourceFormat) ? binding.sourceFormat : binding ? fallbackFormat : null;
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

  capabilitiesFor(agentId: string): ProviderCapabilities | null {
    const ccApp = ccSwitchAppOf(agentId);
    if (this.agentConfig) {
      const driver = getAgentConfigDriver(agentId);
      if (driver?.capabilities.supportsModelConfig) {
        return {
          supportedFormats: driver.capabilities.supportedFormats,
          defaultFormat:
            driver.capabilities.defaultFormat ??
            driver.capabilities.supportedFormats[0] ??
            "openai-completions",
          supportsMultiModel: driver.capabilities.supportsMultiModel,
          requiresModel: driver.capabilities.requiresModel,
          ccSwitchCompatible: ccApp ? providerCapabilitiesForApp(ccApp).ccSwitchCompatible : false,
          ...(ccApp ? { ccApp } : {}),
        };
      }
    }
    if (!ccApp) return null;
    const legacy = providerCapabilitiesForApp(ccApp);
    return {
      supportedFormats: legacy.supportedFormats,
      defaultFormat: legacy.defaultFormat,
      supportsMultiModel: legacy.supportsMultiModel,
      requiresModel: legacy.requiresModel,
      ccSwitchCompatible: legacy.ccSwitchCompatible,
      ccApp,
    };
  }

  private capabilitiesInfo(caps: ProviderCapabilities) {
    return {
      supported_formats: [...caps.supportedFormats],
      default_format: caps.defaultFormat,
      supports_multi_model: caps.supportsMultiModel,
      requires_model: caps.requiresModel,
      cc_switch_compatible: caps.ccSwitchCompatible,
    };
  }

  private requireSupport(agentId: string): ProviderCapabilities {
    this.requireKnown(agentId);
    const caps = this.capabilitiesFor(agentId);
    if (!caps || (!this.agentConfig && !caps.ccApp)) {
      throw invalid(`${agentId} does not support model provider management`, "provider_unsupported");
    }
    return caps;
  }

  async listProviders(agentId: string) {
    this.requireKnown(agentId);
    const caps = this.capabilitiesFor(agentId);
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
        const info = this.agentConfig.inspect(agentId);
        return {
          agent_id: agentId,
          supported: true,
          available: listed.available,
          proxy_active: info.mode === "external_proxy",
          selected_provider_id: listed.selectedId,
          providers: listed.providers.map((p) => this.providerInfo(p, bindingByLocalId.get(p.id), caps.defaultFormat)),
          capabilities: this.capabilitiesInfo(caps),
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
          capabilities: this.capabilitiesInfo(caps),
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
        capabilities: this.capabilitiesInfo(caps),
      };
    } catch (err) {
      throw toMeshError(err);
    }
  }

  async listProviderBindings() {
    const scan = await this.hub.scan(false).catch(() => this.hub.lastScanEntries());
    const scanById = new Map(scan.map((entry) => [entry.agent_id, entry]));

    if (this.agentConfig) {
      const supportedAgents = this.hub
        .knownAgentIds()
        .map((agentId) => {
          const caps = this.capabilitiesFor(agentId);
          return caps ? { agentId, caps } : null;
        })
        .filter((x): x is { agentId: string; caps: ProviderCapabilities } => x !== null);
      const currentByAgent = new Map<string, string | null>();
      const existingByAgent = new Map<string, Set<string>>();
      const proxyByAgent = new Map<string, boolean>();
      for (const { agentId } of supportedAgents) {
        const listed = this.agentConfig.legacyListProviders(agentId);
        const info = this.agentConfig.inspect(agentId);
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
        const sourceFormat: ProviderApiFormat = isValidApiFormat(record.sourceFormat)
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
        capabilities: this.capabilitiesInfo(caps),
      }));
      return { bindings, agents };
    }

    const supportedAgents = this.hub
      .knownAgentIds()
      .map((agentId) => {
        const app = ccSwitchAppOf(agentId);
        return app ? { agentId, app } : null;
      })
      .filter((x): x is { agentId: string; app: CcSwitchApp } => x !== null);

    const ccApps = [...new Set(supportedAgents.map((a) => a.app))];
    let inspected: ReturnType<CcSwitchStore["inspectApps"]> = {
      currentIds: {},
      existingIdsByApp: {},
      proxyActive: {},
    };
    if (this.ccSwitch) {
      try {
        inspected = this.ccSwitch.inspectApps(ccApps);
      } catch {
        // Keep empty inspection state if CC Switch DB is temporarily unreadable.
      }
    }

    const appByAgentId = new Map(supportedAgents.map((a) => [a.agentId, a.app]));
    const bindings = [];
    for (const record of this.stateDb.listProviderBindings()) {
      const app = appByAgentId.get(record.agentId);
      if (!app) continue;
      const existingIds = inspected.existingIdsByApp[app];
      if (!existingIds || !existingIds.has(record.localProviderId)) continue;
      const caps = providerCapabilitiesForApp(app);
      const sourceFormat: ProviderApiFormat = isValidApiFormat(record.sourceFormat)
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
        is_current: inspected.currentIds[app] === record.localProviderId,
      });
    }

    const agents = supportedAgents.map(({ agentId, app }) => ({
      agent_id: agentId,
      installed: scanById.get(agentId)?.installed ?? false,
      current_provider_id: inspected.currentIds[app] ?? null,
      proxy_active: Boolean(inspected.proxyActive[app]),
      capabilities: this.capabilitiesInfo(providerCapabilitiesForApp(app)),
    }));

    return { bindings, agents };
  }

  async switchProvider(agentId: string, providerId: string | null, restartIfRunning: boolean | undefined) {
    const caps = this.requireSupport(agentId);
    try {
      const switched = this.agentConfig
        ? this.agentConfig.legacySwitchProvider(agentId, providerId)
        : this.ccSwitch!.switch(caps.ccApp!, providerId);
      // Clear any legacy AA-only override so managed processes also read the switched live config.
      const custom = this.customAgent(agentId);
      if (custom && custom.providerId !== null) {
        this.stateDb.upsertCustomAgent({ ...custom, providerId: null });
      } else {
        const existing = this.stateDb.getAgentConfig(agentId);
        if (existing && existing.providerId !== null) {
          this.stateDb.upsertAgentConfig(agentId, { providerId: null });
        }
      }
      this.stateDb.deleteLastSessionConfig(agentId);
      this.invalidateUsage(agentId);
      this.cacheDb.invalidateAgentCaps(agentId);
      const outcome = await this.hub.onAgentSettingsChanged(agentId, {
        restartIfRunning: restartIfRunning === true,
        force: true,
      });
      this.hub.notifyAgentChanged(agentId);
      return {
        agent_id: agentId,
        provider_id: switched.providerId,
        ...outcome,
      };
    } catch (err) {
      throw toMeshError(err);
    }
  }

  async saveProvider(input: {
    agentId: string;
    providerId: string | undefined;
    name: string;
    baseUrl: string;
    apiKey: string | undefined;
    model: string | undefined;
    apiFormat: ProviderApiFormat | undefined;
    models: string[] | undefined;
    modelSpecs: ProviderModelSpec[] | undefined;
    sourceProviderId: string | undefined;
    sourceFormat: ProviderApiFormat | undefined;
    appliedHash: string | undefined;
    appliedSummary: z.infer<typeof AppliedBindingSummarySchema> | undefined;
  }) {
    const caps = this.requireSupport(input.agentId);
    try {
      const saveInput = {
        name: input.name,
        baseUrl: input.baseUrl,
        ...(input.apiKey !== undefined ? { apiKey: input.apiKey } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.apiFormat !== undefined ? { apiFormat: input.apiFormat } : {}),
        ...(input.models !== undefined ? { models: input.models } : {}),
        ...(input.modelSpecs !== undefined ? { modelSpecs: input.modelSpecs } : {}),
      };
      const saved = this.agentConfig
        ? this.agentConfig.legacySaveProvider(input.agentId, saveInput, input.providerId)
        : this.ccSwitch!.save(caps.ccApp!, saveInput, input.providerId);
      let binding: ProviderBindingRecord | null = null;
      if (input.sourceProviderId && input.appliedHash && input.appliedSummary) {
        const effectiveFormat = input.sourceFormat ?? input.appliedSummary.format ?? saved.apiFormat ?? caps.defaultFormat;
        binding = this.stateDb.upsertProviderBinding({
          agentId: input.agentId,
          localProviderId: saved.id,
          sourceProviderId: input.sourceProviderId,
          sourceFormat: effectiveFormat,
          appliedHash: input.appliedHash,
          appliedSummary: input.appliedSummary,
        });
      } else if (input.providerId !== undefined) {
        this.stateDb.deleteProviderBinding(input.agentId, saved.id);
      }
      if (input.providerId && saved.current) {
        this.stateDb.deleteLastSessionConfig(input.agentId);
        this.invalidateUsage(input.agentId);
        this.cacheDb.invalidateAgentCaps(input.agentId);
        await this.hub.onAgentSettingsChanged(input.agentId, { restartIfRunning: true, force: true });
        this.hub.notifyAgentChanged(input.agentId);
      }
      return this.providerInfo(saved, binding, caps.defaultFormat);
    } catch (err) {
      throw toMeshError(err);
    }
  }

  async removeProvider(agentId: string, providerId: string) {
    const caps = this.requireSupport(agentId);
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
}
