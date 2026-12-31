import { win32 } from "node:path";
import { AapError, type AapHandler, type SendResult, type Session, type WatchEvent } from "@anywhere-labs/aap";
import type { CallerIdentity } from "../../common/caller.js";
import type { StateDb } from "../../storage/state-db.js";
import { digest, OwnerReceipts, uncertain } from "./codex-owner-receipts.js";

type Input = Parameters<AapHandler["send"]>[0];
export type Target = { thread: string; cwd: string; turn: string; profile: string; user: string };
type Submission = {
  threadId: string; clientUserMessageId: string;
  input: [{ type: "text"; text: string; text_elements: [] }];
};

// Host-only capability. Pin the verified local desktop writer, account, project
// and latest completed turn. Never return a managed fallback or a general router.
// The writer must still be idle, free of approvals and have an empty native queue.
// The host must invalidate the lease synchronously on any ownership change.
export interface DesktopOwner {
  inspect(target: Readonly<Target>, pendingClient?: string): Promise<{
    current(): boolean;
    terminalClient?: string;
    seen(client: string): boolean;
    request(method: "thread/queue/add", params: Submission): Promise<{ queuedSubmission: { id: string } }>;
  } | undefined>;
}

const blocked = () => new AapError("busy", "Desktop queue unavailable. Check Codex on the computer.");
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function plainText(p: Input) {
  const part = p.parts[0];
  if (!uuid.test(p.client_msg_id) || p.slot_id !== undefined || p.command !== undefined ||
      (p.delivery !== undefined && p.delivery !== "auto" && p.delivery !== "queue") ||
      p.parts.length !== 1 || part?.type !== "text" || part.text.length > 8000 ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Cs}\p{Bidi_Control}]|\r(?!\n)/u.test(part.text)) throw blocked();
  const view = part.text.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "");
  if (!view.trim() || /^\s*[\/!]/m.test(view) ||
      /<\/?(?:send_user_message_question_reply|request_user_input_async)/i.test(view.replace(/\s/g, ""))) throw blocked();
  return part.text;
}

type View = { ready: boolean; target: Target; live(): boolean; owner: DesktopOwner };

// Only explicitly enrolled native IDs. For these IDs a missing/expired offer
// must never turn a phone retry into a regular send (which could resume Codex).
export class CodexOwnerQueue {
  private readonly offers = new Map<string, View>();
  private readonly watches = new Map<string, object>();
  private readonly targets: ReadonlyMap<string, DesktopOwner>;

  constructor(private readonly db: StateDb, owners: ReadonlyMap<string, DesktopOwner>) {
    this.targets = new Map(owners);
  }

  private identity(c?: CallerIdentity) {
    if (c?.surface !== "remote" || c.kind !== "remote_e2e_client" || c.clientPlatform !== "ios" ||
        c.role !== "owner" || c.shareId || !c.userId || !c.tunnelSealed || !c.tunnelId ||
        !c.e2ePeerKey || c.clientId !== "e2e:" + c.e2ePeerKey) return;
    const profile = this.db.getActiveProfileId();
    if (!profile) return;
    const account = this.db.getProfile(profile);
    const pair = this.db.getPairedClient(profile, c.e2ePeerKey);
    if (account?.userId !== c.userId || account.auth?.user.id !== c.userId ||
        (account.auth.expiresAt && !(Date.parse(account.auth.expiresAt) > Date.now())) ||
        pair?.role !== "owner" || pair.shareId || pair.platform !== "ios" || !pair.pairedAt ||
        (pair.userId && pair.userId !== c.userId)) return;
    const peer = digest(profile, c.userId, c.e2ePeerKey, pair.pairedAt);
    return { profile, user: c.userId, peer, binding: digest(peer, c.tunnelId) };
  }

  watch(id: string, events: AsyncIterable<WatchEvent>, c?: CallerIdentity, signal?: AbortSignal) {
    const thread = id.slice("codex:".length);
    const owner = id === "codex:" + thread && uuid.test(thread) && this.targets.get(thread);
    const who = this.identity(c);
    if (!who) return events;
    if (!owner) {
      this.offers.delete(who.binding);
      this.watches.delete(who.binding);
      return events;
    }
    return this.project(events, owner, thread, who.binding, c, signal);
  }

  private async *project(events: AsyncIterable<WatchEvent>, owner: DesktopOwner, thread: string,
    binding: string, c?: CallerIdentity, signal?: AbortSignal): AsyncIterable<WatchEvent> {
    const receipts = new OwnerReceipts(this.db, thread);
    if (signal?.aborted) return;
    const watch = {};
    this.watches.set(binding, watch);
    this.offers.delete(binding);
    let view: View | undefined;
    const live = () => !signal?.aborted && view !== undefined && this.offers.get(binding) === view &&
      this.identity(c)?.binding === binding;
    const stop = () => {
      if (view && this.offers.get(binding) === view) this.offers.delete(binding);
      view = undefined;
    };
    const release = () => {
      if (this.watches.get(binding) === watch) this.watches.delete(binding);
      stop();
    };
    signal?.addEventListener("abort", release, { once: true });
    try {
      for await (const event of events) {
        if (signal?.aborted) return;
        if (this.watches.get(binding) !== watch) {
          yield event;
          continue;
        }
        if (event.type === "snapshot") {
          stop();
          const snap = event.snapshot;
          const s = snap.session;
          const last = snap.turns.at(-1);
          const who = this.identity(c);
          if (who?.binding === binding && s.id === "codex:" + thread && s.native_session_id === thread &&
              s.agent.id === "codex" && !s.forked_from && s.cwd && win32.isAbsolute(s.cwd) &&
              s.capabilities.send.reason === "locked_by_other_writer" && !s.capabilities.send.available &&
              s.status === "idle" && snap.load.state === "ready" && !snap.queued.length &&
              !snap.interactions.length && !s.pending_interaction_count && last?.status === "completed" && last.id) {
            const target = { thread, cwd: s.cwd, turn: last.id, profile: who.profile, user: who.user };
            view = { ready: false, target, owner, live };
            this.offers.set(binding, view);
            try {
              const pending = receipts.active();
              const lease = await owner.inspect(target, pending?.client);
              if (lease?.current() && live()) {
                if (pending && lease.terminalClient === pending.client) receipts.finish(pending.client);
                if (!receipts.active() && view) {
                  view.ready = true;
                  yield { ...event, snapshot: { ...snap, session: offer(s) } };
                  continue;
                }
              }
            } catch { /* Missing evidence leaves the original read-only projection intact. */ }
            stop();
          }
        } else if (event.type === "session_upsert" && live() && event.session.id === "codex:" + thread &&
            event.session.status === "idle" && !event.session.pending_interaction_count &&
            event.session.cwd === view?.target.cwd && event.session.native_session_id === thread &&
            !event.session.forked_from && !event.session.capabilities.send.available &&
            event.session.capabilities.send.reason === "locked_by_other_writer") {
          yield { ...event, session: offer(event.session) };
          continue;
        } else if (event.type !== "slot_summary_upsert" && event.type !== "slot_deleted") {
          stop();
        }
        yield event;
      }
    } finally {
      signal?.removeEventListener("abort", release);
      release();
    }
  }

  handles(id: string) {
    return id.startsWith("codex:") && this.targets.has(id.slice("codex:".length));
  }

  async submit(p: Input, c?: CallerIdentity, signal?: AbortSignal):
    Promise<{ result: SendResult; deduplicated: boolean }> {
    if (!this.handles(p.session_id)) throw blocked();
    const thread = p.session_id.slice("codex:".length);
    const who = this.identity(c);
    if (!who || signal?.aborted) throw blocked();
    const text = plainText(p);
    const client = p.client_msg_id;
    const fingerprint = digest(who.peer, thread, client, text);
    const receipts = new OwnerReceipts(this.db, thread);
    const previous = receipts.previous(client);
    if (previous) {
      if (previous.fingerprint !== fingerprint || !previous.queue) throw uncertain();
      return { result: { outcome: "queued", queue_id: previous.queue }, deduplicated: true };
    }
    const view = this.offers.get(who.binding);
    if (!view?.ready || view.target.thread !== thread || !view.live() || receipts.active()) throw blocked();
    const lease = await view.owner.inspect(view.target).catch(() => undefined);
    if (!lease?.current() || lease.seen(client) || signal?.aborted || !view.live() ||
        this.offers.get(who.binding) !== view || this.identity(c)?.binding !== who.binding) throw blocked();
    receipts.reserve(client, fingerprint);
    this.offers.delete(who.binding);
    try {
      const result = await lease.request("thread/queue/add", {
        threadId: thread, clientUserMessageId: client, input: [{ type: "text", text, text_elements: [] }],
      });
      const queue = result.queuedSubmission.id;
      receipts.acknowledge(client, fingerprint, queue);
      return { result: { outcome: "queued", queue_id: queue }, deduplicated: false };
    } catch { throw uncertain(); }
  }
}

function offer(s: Session): Session {
  const capabilities = { ...s.capabilities };
  for (const [name, cap] of Object.entries(capabilities)) {
    capabilities[name] = { ...cap, available: false, reason: "locked_by_other_writer" };
  }
  capabilities.send = { supported: true, available: true };
  return { ...s, capabilities, commands: [], selections: [], actions: [], title: "[桌面排队 · 审批回电脑] " + s.title };
}
