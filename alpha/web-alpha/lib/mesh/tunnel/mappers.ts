// Pure protocol response/error mappers and classifiers used across device-tunnel modules.

import { AapClientError } from "@/lib/aap/web-client"
import { randomUuid } from "@/lib/crypto/webcrypto"
import { inspectRpcError, isRouterRefusal } from "@/lib/errors/rpc-error"
import type {
  AgentsListResponseAgentInfo,
  AgentSettings as GeneratedAgentSettings,
  CcSwitchProviderInfo,
  ListProvidersResponseCcSwitchProviderInfo,
} from "@/lib/generated/agents"
import type {
  TerminalInfo as GeneratedTerminalInfo,
  TerminalOutputFrame as GeneratedTerminalOutputFrame,
} from "@/lib/generated/terminals"
import { textToBase64 } from "@/lib/terminal/base64"
import type {
  AgentEntry,
  AgentInstallJob,
  ModelProvider,
  SignInMethod,
  TerminalController,
  TerminalInfo,
  TerminalOutputFrame,
} from "@/lib/types/v3"

export function toWebSocketUrl(url: string): string {
  if (url.startsWith("https://")) return `wss://${url.slice("https://".length)}`
  if (url.startsWith("http://")) return `ws://${url.slice("http://".length)}`
  return url
}

/**
 * True when an E2EE RPC/stream error indicates this client's pairing was revoked on the device:
 * - Explicit Connector revocation signal (`details.reason === "client_revoked"` or `"client_not_paired"`)
 *   thrown when an active E2EE tunnel is severed or called after revocation.
 * - Server-side Noise_IK handshake refusal (`source === "server"`, `reason === "e2e_handshake_failed"`)
 *   when the device still advertises the exact same public key (`devicePubHint === pinnedPub`), which is
 *   what MeshCall returns on a fresh reconnect after `authorizeE2EPeer` rejects a revoked peer.
 */
export function isClientRevokedRpcError(
  err: unknown,
  opts?: { devicePubHint?: string | null; pinnedPub?: string | null }
): boolean {
  if (isRouterRefusal(err)) return false
  const info = inspectRpcError(err)
  if (info.reason === "client_revoked" || info.reason === "client_not_paired") {
    return true
  }
  if (
    info.source === "server" &&
    info.reason === "e2e_handshake_failed" &&
    opts?.devicePubHint &&
    opts?.pinnedPub &&
    opts.devicePubHint === opts.pinnedPub
  ) {
    return true
  }
  return false
}

export function isUnsupportedSlotsMethodError(err: unknown): boolean {
  if (err instanceof AapClientError) {
    if (err.meshCode === "method_not_found" || err.code === "unsupported_capability") {
      return true
    }
    if (/unknown (?:unary |stream )?method.*(?:watch_slots|get_slots)/i.test(err.message)) {
      return true
    }
  }
  const msg = err instanceof Error ? err.message : String(err)
  return /unknown (?:unary |stream )?method.*(?:watch_slots|get_slots)/i.test(msg)
}

export function isLegacyLayoutFallback(err: unknown): boolean {
  const info = inspectRpcError(err)
  return info.code === "method_not_found"
}

export function mapGeneratedInstallJob(
  job: AgentsListResponseAgentInfo["install_job"]
): AgentInstallJob | undefined {
  if (!job) return undefined
  return {
    method: job.method,
    state: job.state,
    ...(job.stage ? { stage: job.stage } : {}),
    ...(job.progress !== undefined ? { progress: job.progress } : {}),
    ...(job.detail !== undefined ? { detail: job.detail } : {}),
    started_at: job.started_at,
    ...(job.ended_at !== undefined ? { ended_at: job.ended_at } : {}),
    ...(job.exit_code !== undefined ? { exit_code: job.exit_code } : {}),
    ...(job.error !== undefined ? { error: job.error } : {}),
    output: job.output ?? "",
  }
}

export function mapGeneratedAgentToEntry(
  info: AgentsListResponseAgentInfo,
  settings?: GeneratedAgentSettings | null
): AgentEntry {
  const signIn: SignInMethod[] | undefined =
    info.login !== null && info.login !== undefined
      ? [
          {
            id: "aa:program",
            name: info.login.length > 0 ? info.login.join(" ") : info.name,
            kind: "terminal",
          },
        ]
      : undefined
  const supportsCcSwitch = info.cc_switch_supported
  const supportsUsage = info.usage_supported
  return {
    id: info.agent_id,
    name: info.name,
    builtin: info.kind === "builtin",
    enabled: info.enabled,
    command: settings?.command ?? info.program ?? info.agent_id,
    args: settings?.args ?? [],
    env_keys: settings?.env_keys ?? [],
    customized: settings
      ? info.kind === "builtin" &&
        (settings.command !== null ||
          (settings.supports_args && settings.args !== null && settings.args.length > 0) ||
          settings.env_keys.length > 0)
      : info.customized,
    ...(signIn ? { sign_in: signIn } : {}),
    running: info.status === "running" && !info.sleeping ? 1 : 0,
    busy: 0,
    sessions: info.session_count,
    ...(info.kind === "custom" ? { custom: true as const } : {}),
    installed: info.installed,
    ...(info.program ? { program: info.program } : {}),
    ...(info.missing ? { missing: info.missing } : {}),
    ...(info.website ? { website: info.website } : {}),
    ...(info.kind === "builtin" || info.install_methods.length > 0
      ? {
          install: {
            methods: info.install_methods.map((m) => ({
              id: m.id,
              command: m.command,
              available: m.available,
              ...(m.needs ? { needs: m.needs } : {}),
            })),
            ...(info.install_job ? { job: mapGeneratedInstallJob(info.install_job) } : {}),
          },
        }
      : {}),
    ...(supportsCcSwitch
      ? {
          cc_switch: {
            available: true,
            ...(info.provider_id ? { provider: { id: info.provider_id } } : {}),
          },
        }
      : {}),
    ...(supportsUsage ? { usage: true } : {}),
    can_sign_out: info.can_sign_out,
    status: info.status,
    sleeping: info.sleeping,
    restart_required: info.restart_required,
    last_error: info.last_error,
    protocol: info.protocol,
    version: info.version,
    provider_id: info.provider_id,
    command_override: settings ? settings.command : null,
    scratch_dirs: settings?.scratch_dirs ?? info.scratch_dirs,
    default_scratch_dirs: settings?.default_scratch_dirs ?? info.default_scratch_dirs,
    agy_app_data_dir: settings?.agy_app_data_dir ?? info.agy_app_data_dir,
    ...(settings?.agy_transport !== undefined || info.agy_transport !== undefined
      ? { agy_transport: settings?.agy_transport ?? info.agy_transport }
      : {}),
    ...(settings?.agy_desktop_integration !== undefined || info.agy_desktop_integration !== undefined
      ? { agy_desktop_integration: settings?.agy_desktop_integration ?? info.agy_desktop_integration }
      : {}),
    ...(settings?.codex_desktop_bridge !== undefined || info.codex_desktop_bridge !== undefined
      ? { codex_desktop_bridge: settings?.codex_desktop_bridge ?? info.codex_desktop_bridge }
      : {}),
    auto_title: settings?.auto_title ?? info.auto_title,
  }
}

export function mapGeneratedProvider(
  p: ListProvidersResponseCcSwitchProviderInfo | CcSwitchProviderInfo
): ModelProvider {
  return {
    id: p.id,
    name: p.name,
    ...(p.base_url ? { base_url: p.base_url } : {}),
    ...(p.api_format ? { api_format: p.api_format } : {}),
    ...(p.model ? { model: p.model } : {}),
    ...(p.models && p.models.length > 0 ? { models: p.models } : {}),
    ...(p.model_specs && p.model_specs.length > 0 ? { model_specs: p.model_specs } : {}),
    has_key: p.has_key,
    official: p.official,
    current: p.current,
    ...(p.website ? { website: p.website } : {}),
    ...(p.source_provider_id !== undefined ? { source_provider_id: p.source_provider_id } : {}),
    ...(p.source_format !== undefined ? { source_format: p.source_format } : {}),
    ...(p.applied_hash !== undefined ? { applied_hash: p.applied_hash } : {}),
    ...(p.applied_summary !== undefined ? { applied_summary: p.applied_summary } : {}),
    ...(p.applied_at !== undefined ? { applied_at: p.applied_at } : {}),
  }
}

export function mapGeneratedTerminalInfo(raw: GeneratedTerminalInfo): TerminalInfo {
  const controller: TerminalController | null = raw.controller_id
    ? {
        client_id: raw.controller_id,
        label: raw.controller_label ?? raw.controller_id,
        connected: raw.controller_connected,
        since: raw.created_at,
      }
    : null
  return {
    id: raw.id,
    title: raw.title,
    cwd: raw.cwd,
    shell: raw.shell,
    cols: raw.cols,
    rows: raw.rows,
    created_at: raw.created_at,
    running: raw.running,
    exit_code: raw.exit_code,
    exit_signal: raw.signal,
    exited_at: raw.exited_at,
    pid: raw.pid,
    mode: raw.mode,
    owner: raw.owner,
    controller,
    generation: raw.generation,
    viewers: raw.viewers,
  }
}

export function mapGeneratedTerminalFrame(frame: GeneratedTerminalOutputFrame): TerminalOutputFrame {
  switch (frame.type) {
    case "snapshot":
      return {
        type: "snapshot",
        data: textToBase64(frame.data),
        seq: frame.seq,
        cols: frame.cols,
        rows: frame.rows,
      }
    case "output":
      return { type: "output", data: textToBase64(frame.data), seq: frame.seq }
    case "control":
      return {
        type: "control",
        controller: frame.controller_id
          ? {
              client_id: frame.controller_id,
              label: frame.controller_label ?? frame.controller_id,
              connected: frame.controller_connected,
              since: new Date().toISOString(),
            }
          : null,
        generation: frame.generation,
        you: frame.you,
        cols: frame.cols,
        rows: frame.rows,
      }
    case "rejected":
      return { type: "rejected", reason: frame.reason, generation: frame.generation }
    case "exit":
      return {
        type: "exit",
        exit_code: frame.exit_code,
        exit_signal: frame.signal ?? null,
      }
  }
}

export function slugAgentId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-_.]+$/, "")
    .slice(0, 64)
  return slug || `custom-${randomUuid().slice(0, 8)}`
}
