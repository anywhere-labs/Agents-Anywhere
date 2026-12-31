import { inferPermissionKind } from "@/lib/aap/interactions"
import type { AapSnapshot } from "@/lib/aap/web-client"
import type { PendingRequest, PermissionOption } from "@/lib/types/v3"

export function mapPendingRequests(snapshot: AapSnapshot): PendingRequest[] {
  // A later tool result, timeout or short page alone does not supersede a question.
  // Codex can project an async reply as a user message. Don't count it as new input.
  const earlierQuestions = new Set<string>()
  if (snapshot.interactions.some((i) => i.ext?.["codex/method"] === "request_user_input_async")) {
    let laterInput = false
    for (let i = snapshot.turns.length - 1; i >= 0; i--) {
      const turn = snapshot.turns[i]
      if (laterInput && (turn.status === "completed" || turn.status === "interrupted")) {
        earlierQuestions.add(turn.id)
      }
      if (!laterInput) {
        laterInput = turn.items.some((item) =>
          item.type === "user" && !item.command && !item.client_msg_id?.startsWith("codex_async_input_") &&
          item.parts.some((p) => p.type === "text" && p.text.trim() &&
            !p.text.trimStart().startsWith("<send_user_message_question_reply>"))
        )
      }
    }
  }

  return snapshot.interactions.map((inter) => {
    const options: PermissionOption[] = inter.actions
      .filter((act) => act.kind === "button")
      .map((act) => ({
        id: act.id,
        name: act.label,
        kind: inferPermissionKind(act.id, "tone" in act ? act.tone : undefined),
      }))
    return {
      request_id: inter.id,
      ...(inter.role === "question" && inter.blocking === false && !inter.slot_id &&
        inter.ext?.["codex/method"] === "request_user_input_async" && inter.turn_id &&
        earlierQuestions.has(inter.turn_id) && inter.actions.some((a) => a.kind === "form")
        ? { earlierQuestion: true } : {}),
      message_id: inter.item_id ?? inter.turn_id ?? inter.id,
      tool_call_id: inter.item_id ?? inter.id,
      title: inter.title,
      ...(inter.summary ? { summary: inter.summary } : {}),
      role: inter.role,
      blocking: inter.blocking,
      ...(inter.slot_id ? { slot_id: inter.slot_id } : {}),
      ...(inter.badge ? { badge: inter.badge } : {}),
      ...(inter.metrics?.length ? { metrics: inter.metrics } : {}),
      options,
      actions: inter.actions,
    }
  })
}
