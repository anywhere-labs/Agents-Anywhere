/**
 * Helpers bridging `SessionGroupMembership` (from `aa.chat.v1`) with `composer-mentions.ts`
 * and `MentionPicker`, keeping `mention-picker.tsx` well below the 1,000-line ratchet cap.
 */

import type { SessionGroupMembership } from "@/lib/chat/chat-context"
import type {
  ComposerGroupContext,
  GroupMemberMention,
} from "@/lib/workbench/composer-mentions"
import { matchesQuery } from "@/lib/workbench/tree"

export function toComposerGroupContext(
  membership: SessionGroupMembership | null | undefined
): ComposerGroupContext | null {
  if (!membership) return null
  return {
    roomId: membership.roomId,
    roomTitle: membership.roomTitle,
    selfParticipantId: membership.selfParticipantId,
    selfHandle: membership.selfHandle,
    members: membership.participants
      .filter((p) => p.removed_at == null && p.id !== membership.selfParticipantId)
      .map((p) => ({
        participantId: p.id,
        handle: p.handle,
        displayName: p.display_name,
        kind: p.kind,
        isLeader: membership.leaderParticipantId === p.id,
        deviceId: p.subject.aap_session?.device_id ?? "group",
        deviceName: p.subject.aap_session?.device_name ?? membership.roomTitle,
        deviceColor: p.subject.aap_session?.device_color ?? null,
        sessionId: p.subject.aap_session?.session_id,
        agent: p.subject.aap_session?.agent_id,
        agentName: p.subject.aap_session?.agent_name,
        cwd: p.subject.aap_session?.cwd ?? undefined,
      })),
  }
}

export interface GroupMentionOptionItem {
  mention: GroupMemberMention
  meta: string
  hint?: string
}

export function buildGroupMemberMentionOptions(
  groupContext: ComposerGroupContext | null | undefined,
  query: string,
  limit: number,
  leaderLabel: string
): GroupMentionOptionItem[] {
  if (!groupContext || groupContext.members.length === 0) return []
  const q = query.trim().toLowerCase()
  const scored: { score: number; opt: GroupMentionOptionItem }[] = []

  for (const m of groupContext.members) {
    const hay = `${m.displayName} ${m.handle} ${m.deviceName} ${m.agentName ?? ""} ${groupContext.roomTitle}`
    if (q && !matchesQuery(hay, q)) continue
    let score = 1
    if (q) {
      const lowName = m.displayName.toLowerCase()
      const lowHandle = m.handle.toLowerCase()
      if (lowHandle === q || lowName === q) score = 4
      else if (lowHandle.startsWith(q) || lowName.startsWith(q)) score = 3
      else if (lowHandle.includes(q) || lowName.includes(q)) score = 2
    }
    if (m.isLeader) score += 0.2
    const meta =
      m.kind === "agent" && m.agentName
        ? `@${m.handle} · ${m.agentName} · ${m.deviceName}`
        : `@${m.handle} · ${groupContext.roomTitle}`
    scored.push({
      score,
      opt: {
        mention: {
          kind: "group_member",
          key: `group_member:${groupContext.roomId}:${m.participantId}`,
          label: m.displayName,
          deviceId: m.deviceId,
          deviceName: m.deviceName,
          ...(m.deviceColor ? { deviceColor: m.deviceColor } : {}),
          roomId: groupContext.roomId,
          roomTitle: groupContext.roomTitle,
          participantId: m.participantId,
          handle: m.handle,
          memberKind: m.kind,
          ...(m.sessionId ? { sessionId: m.sessionId } : {}),
          ...(m.agent ? { agent: m.agent } : {}),
          ...(m.agentName ? { agentName: m.agentName } : {}),
          ...(m.cwd ? { cwd: m.cwd } : {}),
        },
        meta,
        ...(m.isLeader ? { hint: leaderLabel } : {}),
      },
    })
  }

  scored.sort((a, b) => b.score - a.score || a.opt.mention.label.localeCompare(b.opt.mention.label))
  return scored.slice(0, limit).map((s) => s.opt)
}
