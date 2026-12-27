import type { Interaction, SendResult, TimelineItem, Turn, WatchEvent } from "@anywhere-labs/aap";

import type { InteractionAttempt } from "../runtime/agents/hub/chat-interactions.js";

export interface ChatTurn {
  onInteract?: (listener: InteractionAttempt) => () => void;
  result: SendResult;
  watch(signal: AbortSignal): AsyncIterable<WatchEvent>;
}

// Construct fields individually. Tool titles, args, locations, reasoning and replies stay local.
// Only blocking cards associated with the active turn can enter the separate, access-controlled projection.
function cards(items: Interaction[], turnId: string, running: boolean) {
  return items
    .filter((i) => i.blocking === true && (i.turn_id === turnId || (running && (!i.turn_id || !!i.slot_id))))
    .map((i) => ({
      interaction_id: i.id,
      title: i.role === "question" ? "pending_question" : "pending_approval",
      role: i.role === "question" ? "question" : "approval",
      ...(i.expires_at ? { expires_at: i.expires_at } : {}),
    }));
}

export async function observeChatTurn(
  turn: ChatTurn,
  clientMsgId: string,
  signal: AbortSignal,
  publish: (payload: Record<string, unknown>) => Promise<void>,
): Promise<void> {
  let turnId = turn.result.outcome === "queued" ? undefined : turn.result.turn_id;
  let epoch: string | undefined;
  let running = false;
  let interactions: Interaction[] = [];
  // Streaming chunks can be frequent. Retain only the IDs and kinds of active tools.
  const tools = new Map<string, string>();
  function updateTool(item: TimelineItem) {
    if (item.type !== "tool") return;
    if (item.status === "in_progress") tools.set(item.id, item.kind);
    else tools.delete(item.id);
  }
  let revision = 0;
  let previous = "";
  let pending: ReturnType<typeof cards> = [];
  // Reports can be coalesced while disconnected. Carry positive evidence through the last revision.
  const resolved = new Set<string>();
  const deciding = new Set<Promise<void>>();
  async function emit(terminal?: Turn) {
    if (signal.aborted) return;
    const phase = terminal ? terminal.status : pending.length ? "waiting_approval" : "running";
    const toolKind = [...tools.values()].at(-1);
    const detail = {
      phase: pending.length ? "waiting_approval" : toolKind ? "tool" : "running",
      tool_kind: toolKind,
    };
    const payload = {
      turn_id: turnId,
      epoch,
      phase,
      ...(resolved.size ? { resolved_interaction_ids: [...resolved] } : {}),
      ...(terminal
        ? { has_final_reply: terminal.items.some((i) => i.type === "message" && i.parts.length > 0) }
        : { activity_detail: detail, interactions: pending }),
    };
    const key = JSON.stringify(payload);
    if (key === previous) return;
    previous = key;
    await publish({ ...payload, revision: ++revision });
  }

  const detach = turn.onInteract?.((id, confirmed) => {
    if (!pending.some((card) => card.interaction_id === id)) return;
    const task = confirmed
      .then(async (ok) => {
        if (!ok || signal.aborted || resolved.has(id)) return;
        resolved.add(id);
        pending = pending.filter((card) => card.interaction_id !== id);
        await emit();
      })
      .finally(() => deciding.delete(task));
    deciding.add(task);
  });
  try {
    for await (const event of turn.watch(signal)) {
      if (signal.aborted || event.type === "session_deleted") return;
      const snapshot = event.type === "snapshot" ? event.snapshot : undefined;
      const nextEpoch = "epoch" in event ? event.epoch : snapshot?.epoch;
      if (nextEpoch && epoch && nextEpoch !== epoch) return;
      epoch ??= nextEpoch;
      if (snapshot) interactions = snapshot.interactions;
      if (event.type === "interactions_upsert") interactions = event.interactions;
      const turns = snapshot?.turns ?? (event.type === "turn_upsert" ? [event.turn] : []);
      const match = (i: TimelineItem) => i.type === "user" && i.client_msg_id === clientMsgId;
      // Queued receipts carry a queue ID, never a turn ID. Do not guess from the latest turn.
      turnId ??= turns.find((t) => t.items.some(match))?.id;
      if (!turnId && event.type === "item_upsert" && match(event.item)) turnId = event.turn_id;
      if (!turnId || !epoch) continue;
      const current = turns.find((t) => t.id === turnId);
      if (snapshot || current) running = current?.status === "running";
      if (current) {
        tools.clear();
        current.items.forEach(updateTool);
      } else if (event.type === "item_upsert" && event.turn_id === turnId) {
        if (event.item.type !== "tool" && !match(event.item)) continue;
        updateTool(event.item);
      } else if (event.type !== "interactions_upsert") continue;
      // Native removal (or even turn completion) may arrive before interact returns.
      if (deciding.size) await Promise.all(deciding);
      if (current && current.status !== "running") {
        await emit(current);
        return;
      }
      pending = cards(interactions, turnId, running).filter((i) => !resolved.has(i.interaction_id));
      await emit();
    }
  } finally {
    detach?.();
  }
}
