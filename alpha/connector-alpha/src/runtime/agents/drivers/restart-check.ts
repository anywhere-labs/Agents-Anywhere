import type { AapSessionEngine, Session } from "@anywhere-labs/aap";

/**
 * Inspect the adapter's in-memory state only. Handler.getSlots can resume a cold
 * session. While a known job is still busy, a retry only needs to check that job.
 */
export function createRestartCheck(engine: AapSessionEngine): () => boolean {
  let blocker: string | undefined;
  const busy = (session: Session) =>
    session.status !== "idle" || Boolean(session.pending_interaction_count) ||
    engine.getQueued(session.id).length > 0 ||
    engine.getSlots(session.id).some((slot) => slot.status === "running" || slot.status === "waiting_interaction");

  return () => {
    if (blocker && engine.hasSession(blocker) && busy(engine.getSession(blocker))) return false;
    blocker = engine.listSessions({ summaryOnly: true }).find(busy)?.id;
    return blocker === undefined;
  };
}
