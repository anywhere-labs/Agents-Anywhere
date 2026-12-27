import { AapError, cap, SessionSchema, SnapshotSchema, type AapHandler } from "@anywhere-labs/aap";
import { AapSessionsMeshService } from "@anywhere-labs/aap/meshcall";

const now = "2026-01-01T00:00:00Z";
const session = SessionSchema.parse({
  id: "codex:e2e1",
  agent: { id: "codex" },
  title: "前端",
  status: "idle",
  created_at: now,
  updated_at: now,
  capabilities: Object.fromEntries(
    Object.keys(SessionSchema.shape.capabilities.shape).map((k) => [k, cap(true)]),
  ),
  selections: [],
  commands: [],
  actions: [],
  cwd: "/private/repo",
});
export const snapshot = SnapshotSchema.parse({
  session,
  load: { state: "ready" },
  epoch: "ep-77",
  turns: [],
  has_more: false,
  slots: [],
  queued: [{ id: "q1", client_msg_id: "queued-id", created_at: now, parts: [] }],
  interactions: [
    {
      id: "approval",
      role: "permission",
      blocking: true,
      title: "private command /secret/checkout",
      summary: "PRIVATE ARGUMENTS",
      turn_id: "t1",
      created_at: now,
      actions: [{ kind: "button", id: "yes", label: "Approve", tone: "accent" }],
    },
  ],
});

export function fixtureService(
  onSend?: (req: Parameters<AapHandler["send"]>[0]) => void,
  onInteract?: (req: Parameters<AapHandler["interact"]>[0]) => Promise<{ resolved: boolean }>,
) {
  const handler: Partial<AapHandler> = {
    getSession: async ({ session_id }) => {
      if (session_id !== session.id) throw new AapError("not_found", "missing");
      return { session };
    },
    getSessions: async () => ({ sessions: [session] }),
    createSession: async () => ({ session }),
    getSnapshot: async () => snapshot,
    getTimeline: async () => ({ epoch: snapshot.epoch, turns: [], has_more: false }),
    interrupt: async () => ({ ok: true }),
    interact: async (req) => {
      if (req.interaction_id === "closed") throw new AapError("interaction_closed", "closed");
      return onInteract ? onInteract(req) : { resolved: true };
    },
    send: async (req) => {
      onSend?.(req);
      if (req.delivery === "queue") return { outcome: "queued", queue_id: "q1" };
      if (req.delivery === "steer") return { outcome: "steered", turn_id: "t1", item_id: "i2" };
      return { outcome: "started", turn_id: "t1", item_id: "i1" };
    },
  };
  return new AapSessionsMeshService(handler as AapHandler);
}
