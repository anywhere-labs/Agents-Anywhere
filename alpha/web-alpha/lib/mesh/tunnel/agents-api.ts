// Agent lifecycle, sign-in, provider/native config, and subscription usage RPC facade (`aa.v3.Agents`).

import { inspectRpcError } from "@/lib/errors/rpc-error"
import {
  AgentsClient,
  type AgentConfigInspection,
  type AgentDesktopIntegrationStatus,
  type AgentsEvent,
  type AgentSettings as GeneratedAgentSettings,
  type ApplyAgentConfigResponse,
  type DeleteLocalProfileResponse,
  type DiffAgentConfigResponse,
  type InstallAgentResponse,
  type InstallAgySidecarResult,
  type InstallCodexBridgeResult,
  type ListAgentConfigsResponse,
  type ListLocalProfilesResponse,
  type LocalProfileSummary,
  type RestoreAgentConfigResponse,
  type RestoreCodexDesktopConfigResult,
  type SignInResult,
  type UninstallCodexBridgeResult,
} from "@/lib/generated/agents"
import { TerminalsClient } from "@/lib/generated/terminals"
import {
  mapGeneratedAgentToEntry,
  mapGeneratedProvider,
  mapGeneratedTerminalInfo,
  slugAgentId,
} from "@/lib/mesh/tunnel/mappers"
import type {
  AgentConfigMutationInput,
  TunnelDeviceRef,
  TunnelRpcHost,
  UpsertLocalProfileInput,
} from "@/lib/mesh/tunnel/types"
import type {
  AgentEntry,
  AgentUpdateInfo,
  DeviceProviderBindings,
  ModelProvider,
  NewAgent,
  ProviderInput,
  ProviderList,
  SubscriptionUsage,
  TerminalInfo,
  UpdateAgentPackageResult,
} from "@/lib/types/v3"

export async function listAgents(
  host: TunnelRpcHost,
  device: TunnelDeviceRef
): Promise<{ agents: AgentEntry[] }> {
  return host.withRefresh(device, async (mesh) => {
    const client = new AgentsClient(mesh, device.id)
    const res = await client.list()
    return { agents: res.agents.map((a) => mapGeneratedAgentToEntry(a)) }
  })
}

export async function* watchAgents(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  signal?: AbortSignal
): AsyncGenerator<AgentsEvent, void, void> {
  const stream = host.streamWithRefresh(
    device,
    (mesh) => new AgentsClient(mesh, device.id).watch(signal ? { signal } : undefined),
    signal
  )
  for await (const ev of stream) {
    if (signal?.aborted) break
    yield ev
  }
}

export async function refreshAgents(
  host: TunnelRpcHost,
  device: TunnelDeviceRef
): Promise<{ agents: AgentEntry[] }> {
  return host.withRefresh(device, async (mesh) => {
    const res = await new AgentsClient(mesh, device.id).refresh_scan({ timeoutMs: 30_000 })
    return { agents: res.agents.map((a) => mapGeneratedAgentToEntry(a)) }
  })
}

export function refreshAgentSessions(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  agentId?: string
): Promise<{ refreshed: string[]; skipped: Record<string, string> }> {
  return host.withRefresh(device, (mesh) =>
    new AgentsClient(mesh, device.id).refresh_sessions(agentId, { timeoutMs: 30_000 })
  )
}

export function getAgentSettings(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  agentId: string
): Promise<GeneratedAgentSettings> {
  return host.withRefresh(device, (mesh) =>
    new AgentsClient(mesh, device.id).get_settings(agentId)
  )
}

export async function installAgent(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  id: string,
  method: string
): Promise<{ result: InstallAgentResponse; entry: AgentEntry | null; refreshError?: string }> {
  const result = await host.withRefresh(
    device,
    (mesh) =>
      new AgentsClient(mesh, device.id).install(
        id,
        method as "script" | "npm" | "brew" | "winget" | "uv",
        { timeoutMs: 30 * 60_000 }
      ),
    { retryAfterDispatch: "never" }
  )
  // Decouple follow-up scan from install outcome: a transient refresh_scan failure must NEVER
  // discard a completed install result or cause `withRefresh` to retry `install`.
  let entry: AgentEntry | null = null
  let refreshError: string | undefined
  try {
    const list = await host.withRefresh(device, (mesh) =>
      new AgentsClient(mesh, device.id).refresh_scan({ timeoutMs: 30_000 })
    )
    const found = list.agents.find((a) => a.agent_id === id)
    entry = found ? mapGeneratedAgentToEntry(found) : null
  } catch (err) {
    refreshError = err instanceof Error ? err.message : String(err)
  }
  return {
    result,
    entry,
    ...(refreshError ? { refreshError } : {}),
  }
}

export async function setAgentProgram(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  id: string,
  command: string
): Promise<AgentEntry> {
  const trimmed = command.trim()
  return host.withRefresh(device, async (mesh) => {
    const client = new AgentsClient(mesh, device.id)
    let settings: GeneratedAgentSettings | undefined
    try {
      const res = await client.update_settings(
        id,
        undefined,
        trimmed,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        true
      )
      settings = res.settings
    } catch (err) {
      const info = inspectRpcError(err)
      // Backward compatibility: older Connectors that predate `validate_command` may reject unknown
      // optional fields with `invalid_argument` (without our validation reason codes); retry once without it.
      const isValidationRejection =
        info.reason === "program_relative" || info.reason === "program_not_found"
      if (info.code === "invalid_argument" && !isValidationRejection) {
        const res = await client.update_settings(
          id,
          undefined,
          trimmed,
          undefined,
          undefined,
          undefined,
          false,
          undefined,
          undefined,
          undefined,
          undefined
        )
        settings = res.settings
      } else {
        throw err
      }
    }
    const list = await client.refresh_scan({ timeoutMs: 30_000 })
    const found = list.agents.find((a) => a.agent_id === id)
    if (!found) throw new Error(`Agent ${id} not found`)
    return mapGeneratedAgentToEntry(found, settings)
  })
}

export async function checkAgentUpdates(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  options?: { agentId?: string; force?: boolean }
): Promise<AgentUpdateInfo[]> {
  return host.withRefresh(device, async (mesh) => {
    const client = new AgentsClient(mesh, device.id)
    const res = await client.check_updates(options?.agentId, options?.force, { timeoutMs: 30_000 })
    return res.updates
  })
}

export async function updateAgentPackage(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  agentId: string
): Promise<{
  result: UpdateAgentPackageResult
  entry: AgentEntry | null
}> {
  return host.withRefresh(
    device,
    async (mesh) => {
      const client = new AgentsClient(mesh, device.id)
      const result = await client.update(agentId, { timeoutMs: 30 * 60_000 })
      const list = await client.list({ timeoutMs: 30_000 }).catch(() => null)
      const found = list?.agents.find((a) => a.agent_id === agentId)
      return {
        result,
        entry: found ? mapGeneratedAgentToEntry(found) : null,
      }
    },
    { retryAfterDispatch: "never" }
  )
}

export async function addAgent(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  agent: NewAgent
): Promise<AgentEntry> {
  return host.withRefresh(
    device,
    async (mesh) => {
      const info = await new AgentsClient(mesh, device.id).add_custom(
        agent.agent_id ?? slugAgentId(agent.name),
        agent.name,
        agent.protocol ?? "acp",
        agent.command,
        agent.args,
        agent.env,
        agent.enabled ?? false,
        agent.proxy
      )
      return mapGeneratedAgentToEntry(info)
    },
    { retryAfterDispatch: "never" }
  )
}

export async function removeAgent(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  id: string,
  force = false
): Promise<{ removed: boolean }> {
  void force
  return host.withRefresh(
    device,
    async (mesh) => {
      const res = await new AgentsClient(mesh, device.id).remove_custom(id, { timeoutMs: 30_000 })
      return { removed: res.removed }
    },
    { retryAfterDispatch: "never" }
  )
}

export async function restartAgent(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  id: string
): Promise<AgentEntry> {
  return host.withRefresh(
    device,
    async (mesh) => {
      const info = await new AgentsClient(mesh, device.id).restart(id, { timeoutMs: 60_000 })
      return mapGeneratedAgentToEntry(info)
    },
    { retryAfterDispatch: "never" }
  )
}

export async function signInAgent(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  id: string,
  method: string,
  input?: Record<string, string>
): Promise<SignInResult> {
  return host.withRefresh(
    device,
    (mesh) =>
      new AgentsClient(mesh, device.id).sign_in(id, method, input, {
        timeoutMs: 120_000,
      }),
    { retryAfterDispatch: "never" }
  )
}

export async function cancelSignIn(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  id: string
): Promise<{ agent_id: string; cancelled: boolean }> {
  return host.withRefresh(device, (mesh) => new AgentsClient(mesh, device.id).cancel_sign_in(id))
}

export async function getAgentAuthStatus(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  id: string
) {
  return host.withRefresh(device, (mesh) =>
    new AgentsClient(mesh, device.id).auth_status(id, { timeoutMs: 15_000 })
  )
}

export async function signOutAgent(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  id: string
) {
  return host.withRefresh(
    device,
    (mesh) => new AgentsClient(mesh, device.id).sign_out(id, { timeoutMs: 30_000 }),
    { retryAfterDispatch: "never" }
  )
}

export async function signInTerminal(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  id: string,
  method: string
): Promise<TerminalInfo> {
  return host.withRefresh(
    device,
    async (mesh) => {
      const res = await new AgentsClient(mesh, device.id).sign_in(id, method || "aa:program")
      // The device answers with the program that signs in; running anything else (a bare shell) would leave the
      // reader at a prompt that never signs in, and its exit code is what says the sign-in worked.
      if (res.status !== "terminal" || !res.terminal) {
        throw new Error(`${id} has no terminal sign-in`)
      }
      const { command, args } = res.terminal
      const term = await new TerminalsClient(mesh, device.id).create(
        undefined,
        100,
        30,
        command,
        undefined,
        `Sign in: ${[command, ...args].join(" ")}`,
        "user",
        args
      )
      return mapGeneratedTerminalInfo(term)
    },
    { retryAfterDispatch: "never" }
  )
}

export async function listProviders(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  id: string
): Promise<ProviderList> {
  return host.withRefresh(device, async (mesh) => {
    const res = await new AgentsClient(mesh, device.id).list_providers(id)
    return {
      app: res.agent_id,
      available: res.available,
      ...(res.proxy_active !== undefined ? { proxy_active: res.proxy_active } : {}),
      providers: res.providers.map(mapGeneratedProvider),
      ...(res.selected_provider_id ? { selected: res.selected_provider_id } : {}),
      ...(res.capabilities !== undefined ? { capabilities: res.capabilities } : {}),
    }
  })
}

export async function listProviderBindings(
  host: TunnelRpcHost,
  device: TunnelDeviceRef
): Promise<DeviceProviderBindings> {
  return host.withRefresh(device, async (mesh) => {
    const res = await new AgentsClient(mesh, device.id).list_provider_bindings()
    return {
      bindings: res.bindings,
      agents: res.agents,
    }
  })
}

export async function saveProvider(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  input: ProviderInput
): Promise<ModelProvider> {
  return host.withRefresh(
    device,
    async (mesh) => {
      const p = await new AgentsClient(mesh, device.id).save_provider(
        input.id,
        input.provider_id,
        input.name,
        input.base_url,
        input.api_key,
        input.model,
        input.api_format,
        input.models,
        input.model_specs,
        input.source_provider_id,
        input.source_format,
        input.applied_hash,
        input.applied_summary
      )
      return mapGeneratedProvider(p)
    },
    { retryAfterDispatch: "never" }
  )
}

export async function removeProvider(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  id: string,
  providerId: string
): Promise<{ ok: true }> {
  await host.withRefresh(
    device,
    (mesh) => new AgentsClient(mesh, device.id).remove_provider(id, providerId),
    { retryAfterDispatch: "never" }
  )
  return { ok: true }
}

export async function switchProvider(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  id: string,
  providerId: string | null,
  restartIfRunning = true
): Promise<{ provider_id: string | null; restart_required: boolean; restarted: boolean }> {
  return host.withRefresh(device, async (mesh) => {
    const res = await new AgentsClient(mesh, device.id).switch_provider(id, providerId, restartIfRunning)
    return {
      provider_id: res.provider_id,
      restart_required: res.restart_required,
      restarted: res.restarted,
    }
  })
}

export async function subscriptionUsage(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  id: string,
  refresh = false
): Promise<SubscriptionUsage> {
  return host.withRefresh(device, async (mesh) => {
    const res = await new AgentsClient(mesh, device.id).subscription_usage(id, refresh, {
      timeoutMs: 60_000,
    })
    if (!res.usage) {
      return {
        status: "error",
        windows: [],
        error: res.supported ? "No subscription usage data available" : "Unsupported for this agent",
        queried_at: Date.now(),
        cached: res.cached,
      }
    }
    return {
      status: res.usage.status,
      ...(res.usage.plan ? { plan: res.usage.plan } : {}),
      windows: res.usage.windows.map((w) => ({
        name: w.name,
        used_percent: w.used_percent,
        ...(w.resets_at ? { resets_at: w.resets_at } : {}),
      })),
      ...(res.usage.extra
        ? {
            extra: {
              enabled: res.usage.extra.enabled,
              ...(res.usage.extra.monthly_limit != null ? { monthly_limit: res.usage.extra.monthly_limit } : {}),
              ...(res.usage.extra.used != null ? { used: res.usage.extra.used } : {}),
              ...(res.usage.extra.currency ? { currency: res.usage.extra.currency } : {}),
            },
          }
        : {}),
      ...(res.usage.credits != null ? { credits: res.usage.credits } : {}),
      ...(res.usage.error ? { error: res.usage.error } : {}),
      queried_at: res.usage.queried_at,
      cached: res.cached,
    }
  })
}

/**
 * A side question (`/btw`) about a session: answered from the conversation and never added to it.
 * `null`: the agent had nothing to say. Aborting `signal` stops the run on the device too.
 */
export async function sideQuestion(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  sessionId: string,
  question: string,
  signal?: AbortSignal
): Promise<string | null> {
  const res = await host.withRefresh(device, (mesh) =>
    new AgentsClient(mesh, device.id).side_question(sessionId, question, {
      timeoutMs: 120_000,
      ...(signal ? { signal } : {}),
    })
  )
  return res.answer
}

// ── Native Agent Configuration & Local Profiles (`aa.v3.Agents/*_agent_config`, `*_local_profile*`) ──

export async function listAgentConfigs(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  agentIds?: string[]
): Promise<ListAgentConfigsResponse> {
  return host.withRefresh(device, (mesh) =>
    new AgentsClient(mesh, device.id).list_agent_configs(agentIds)
  )
}

export async function inspectAgentConfig(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  agentId: string
): Promise<AgentConfigInspection> {
  return host.withRefresh(device, (mesh) =>
    new AgentsClient(mesh, device.id).inspect_agent_config(agentId)
  )
}

export async function listLocalProfiles(
  host: TunnelRpcHost,
  device: TunnelDeviceRef
): Promise<ListLocalProfilesResponse> {
  return host.withRefresh(device, (mesh) =>
    new AgentsClient(mesh, device.id).list_local_profiles()
  )
}

export async function upsertLocalProfile(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  input: UpsertLocalProfileInput
): Promise<LocalProfileSummary> {
  return host.withRefresh(device, (mesh) =>
    new AgentsClient(mesh, device.id).upsert_local_profile(
      input.id,
      input.name,
      input.default_api_key,
      input.endpoints,
      input.models
    )
  )
}

export async function deleteLocalProfile(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  profileId: string
): Promise<DeleteLocalProfileResponse> {
  return host.withRefresh(
    device,
    (mesh) => new AgentsClient(mesh, device.id).delete_local_profile(profileId),
    { retryAfterDispatch: "never" }
  )
}

export async function diffAgentConfig(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  agentId: string,
  input: AgentConfigMutationInput
): Promise<DiffAgentConfigResponse> {
  return host.withRefresh(device, (mesh) =>
    new AgentsClient(mesh, device.id).diff_agent_config(
      agentId,
      input.profile_id,
      input.profile_name,
      input.base_url,
      input.api_key,
      input.api_format,
      input.endpoints,
      input.models,
      input.default_model,
      input.vendors,
      input.model_ids,
      input.best_only
    )
  )
}

export async function applyAgentConfig(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  agentId: string,
  input: AgentConfigMutationInput,
  restartIfRunning = true
): Promise<ApplyAgentConfigResponse> {
  return host.withRefresh(device, (mesh) =>
    new AgentsClient(mesh, device.id).apply_agent_config(
      agentId,
      input.profile_id,
      input.profile_name,
      input.base_url,
      input.api_key,
      input.api_format,
      input.endpoints,
      input.models,
      input.default_model,
      input.vendors,
      input.model_ids,
      input.best_only,
      restartIfRunning,
      { timeoutMs: 30_000 }
    )
  )
}

export async function restoreAgentConfig(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  agentId: string,
  restartIfRunning = true
): Promise<RestoreAgentConfigResponse> {
  return host.withRefresh(device, (mesh) =>
    new AgentsClient(mesh, device.id).restore_agent_config(agentId, restartIfRunning, {
      timeoutMs: 30_000,
    })
  )
}

export async function getDesktopIntegrationStatus(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  agentId: string
): Promise<AgentDesktopIntegrationStatus | null> {
  try {
    return await host.withRefresh(device, (mesh) =>
      new AgentsClient(mesh, device.id).get_desktop_integration_status(agentId, {
        timeoutMs: 15_000,
      })
    )
  } catch (err) {
    const info = inspectRpcError(err)
    if (info.code === "UNIMPLEMENTED" || info.code === "NOT_FOUND") {
      return null
    }
    throw err
  }
}

export async function installAgySidecar(
  host: TunnelRpcHost,
  device: TunnelDeviceRef
): Promise<InstallAgySidecarResult> {
  return host.withRefresh(device, (mesh) =>
    new AgentsClient(mesh, device.id).install_agy_sidecar({
      timeoutMs: 45_000,
    })
  )
}

export async function installCodexBridge(
  host: TunnelRpcHost,
  device: TunnelDeviceRef
): Promise<InstallCodexBridgeResult> {
  return host.withRefresh(device, (mesh) =>
    new AgentsClient(mesh, device.id).install_codex_bridge({
      timeoutMs: 45_000,
    })
  )
}

export async function uninstallCodexBridge(
  host: TunnelRpcHost,
  device: TunnelDeviceRef
): Promise<UninstallCodexBridgeResult> {
  return host.withRefresh(device, (mesh) =>
    new AgentsClient(mesh, device.id).uninstall_codex_bridge({
      timeoutMs: 30_000,
    })
  )
}

export async function restoreCodexDesktopConfig(
  host: TunnelRpcHost,
  device: TunnelDeviceRef
): Promise<RestoreCodexDesktopConfigResult> {
  return host.withRefresh(device, (mesh) =>
    new AgentsClient(mesh, device.id).restore_codex_desktop_config({
      timeoutMs: 30_000,
    })
  )
}
