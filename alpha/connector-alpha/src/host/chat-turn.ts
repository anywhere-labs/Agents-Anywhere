import type { Interaction, SendResult, TimelineItem, WatchEvent } from "@anywhere-labs/aap";

export interface ChatTurn {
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
      title: i.title,
      role: i.role === "question" ? "question" : "approval",
      summary: i.summary,
      expires_at: i.expires_at,
      options: i.actions.every((a) => a.kind === "button" || a.kind === "text_input")
        ? i.actions
            .filter((a) => a.kind === "button")
            .map((a) => ({ id: a.id, label: a.label, tone: a.tone, confirm: a.confirm }))
        : [],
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
    const terminal = current && current.status !== "running";
    const pending = terminal ? [] : cards(interactions, turnId, running);
    const phase = terminal ? current.status : pending.length ? "waiting_approval" : "running";
    const toolKind = [...tools.values()].at(-1);
    const detail = {
      phase: pending.length ? "waiting_approval" : toolKind ? "tool" : "running",
      tool_kind: toolKind,
    };
    const payload = {
      turn_id: turnId,
      epoch,
      phase,
      ...(terminal
        ? { has_final_reply: current.items.some((i) => i.type === "message" && i.parts.length > 0) }
        : { activity_detail: detail, interactions: pending }),
    };
    const key = JSON.stringify(payload);
    if (key === previous) continue;
    previous = key;
    await publish({ ...payload, revision: ++revision });
    if (terminal) return;
  }
}
