import { randomUuid } from "@/lib/crypto/webcrypto"
import type { AgentSessionRef } from "@/lib/generated/chat"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { DeviceRecord, SessionSummary } from "@/lib/types/v3"
import { errorCode, type ChatPlaneClient } from "./client"
import type { GroupDirectory, JoinChoice, Member } from "./model"

const messages = {
  sync_pin_unsupported: "group.pin",
  sync_pin_enabled: "group.pin",
  device_e2ee_unsupported: "group.e2ee",
  cloud_only: "group.cloud",
  device_offline: "group.offline",
  device_orches_cli_required: "group.cliRequired",
  session_already_in_room: "group.bound",
  device_permission_required: "group.denied",
  connector_upgrade_required: "group.upgrade",
  room_not_found: "group.noGroup",
  not_a_member: "group.noGroup",
  permission_denied: "group.denied",
  invite_email_mismatch: "group.wrongEmail",
  invite_invalid: "group.badLink",
  roster_conflict: "group.roster",
  artifact_file_too_large: "group.fileTooLarge",
  artifact_file_unavailable: "group.fileGone",
  artifact_not_found: "group.fileGone",
  unsupported: "group.unsupported",
} as const
export function groupError(error: unknown) {
  const code = errorCode(error) || (error instanceof Error ? error.message : "")
  return Object.hasOwn(messages, code) ? messages[code as keyof typeof messages] : "group.failed"
}

export function groupDirectory(devices: DeviceRecord[], sessions: SessionSummary[]): GroupDirectory {
  const cloud = devices.filter((d) => d.mode_hint === "normal" && !d.is_lan)
  const allowed = (d: DeviceRecord) => d.presence === "online" && d.orches_cli_installed === true
  const available = cloud.filter(allowed)
  const blocked = cloud.filter((d) => !allowed(d))
  const choices = (records: DeviceRecord[]) => {
    const names = new Map(records.map((d) => [d.id, d.name]))
    return sessions.filter((s) => !s.hidden && !s.archived && names.has(s.device_id))
      .map((s) => ({
        id: s.id,
        title: s.title || s.agent,
        agent: s.agent,
        device_id: s.device_id,
        device: names.get(s.device_id)!,
      }))
  }
  return {
    devices: available.map((d) => ({ id: d.id, name: d.name, engines: [] })),
    sessions: choices(available),
    blocked: { devices: blocked, sessions: choices(blocked) },
  }
}

export function availableSessions(directory: GroupDirectory, members: Member[] = [], includeBlocked = false) {
  const joined = new Set<string>()
  for (const member of members) {
    const ref = member.subject?.aap_session
    if (ref) joined.add(JSON.stringify([ref.device_id, ref.session_id]))
  }
  const choices = includeBlocked ? directory.sessions.concat(directory.blocked?.sessions ?? []) : directory.sessions
  return choices.filter((s) => !joined.has(JSON.stringify([s.device_id, s.id])))
}

type Binding = { ref: AgentSessionRef; request: string; added?: boolean }

// A failed bind may follow a successful native creation, or even a committed
// transaction whose reply was lost. Scope retries to the original selection.
export class MembershipDraft {
  private readonly bindings = new WeakMap<JoinChoice, Binding>()
  private readonly attempts = new Map<string, string>()

  async submit(
    chat: ChatPlaneClient,
    tunnel: Pick<DeviceTunnelManager, "createSession"> | null,
    devices: DeviceRecord[],
    choices: JoinChoice[],
    title: string,
    room_id?: string
  ) {
    const candidates = choices.map((choice) => {
      const { device_id } = "session" in choice ? choice.session : choice.create
      const device = devices.find((d) => d.id === device_id)
      if (!device || device.is_lan) throw Error("aa.chat.v1.cloud_only")
      if (device.mode_hint !== "normal") throw Error("aa.chat.v1.device_e2ee_unsupported")
      if (device.presence !== "online") throw Error("aa.chat.v1.device_offline")
      if (device.orches_cli_installed !== true) throw Error("aa.chat.v1.device_orches_cli_required")
      return { choice, device }
    })
    for (const { choice, device } of candidates) {
      if (this.bindings.has(choice)) continue
      const result = await chat.call("get_eligibility", {
        device_id: device.id,
        session_id: "session" in choice ? choice.session.id : undefined,
      })
      if (!result.allowed) throw Error(result.reason ?? "aa.chat.v1.cloud_only")
    }
    const prepared: Binding[] = []
    for (const { choice, device } of candidates) {
      let binding = this.bindings.get(choice)
      if (!binding) {
        const ref: AgentSessionRef = { device_id: device.id, session_id: "" }
        if ("session" in choice) {
          ref.session_id = choice.session.id
          const name = Array.from(choice.session.title.trim()).slice(0, 32).join("")
          if (name) ref.display_name = name
        } else {
          if (!tunnel) throw Error("aa.chat.v1.device_offline")
          const { agent, cwd, display_name } = choice.create
          ref.session_id = (await tunnel.createSession(device, { agent, cwd })).id
          ref.display_name = display_name.trim() || undefined
        }
        binding = { ref, request: randomUuid() }
        this.bindings.set(choice, binding)
      }
      prepared.push(binding)
    }
    if (room_id) {
      for (const binding of prepared) {
        if (binding.added) continue
        await chat.call("add_agent_participant", {
          room_id,
          ...binding.ref,
          client_request_id: binding.request,
        })
        binding.added = true
      }
      return room_id
    }
    const initial_agent_sessions = prepared.map((b) => b.ref)
    const key = JSON.stringify([title, prepared.map((b) => b.request)])
    const request = this.attempts.get(key) ?? randomUuid()
    this.attempts.set(key, request)
    const result = await chat.call("create_room", {
      title,
      initial_agent_sessions,
      client_request_id: request,
    })
    this.attempts.delete(key)
    return result.room.id
  }
}
