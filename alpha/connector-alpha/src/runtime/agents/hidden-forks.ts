/**
 * Hidden forks: a copy of a session, made by the agent's own adapter, to work on without anyone seeing it (side
 * questions on agents with no way of their own). `MultiAgentAapHub` asks this class which sessions an agent reports
 * have to stay out of AA, and runs the work on the fork through it.
 */

import { AapError, type AapHandler, type Session } from "@anywhere-labs/aap";

import type { StateDb } from "../../storage/state-db.js";

export interface HiddenFork {
  handler: AapHandler;
  /** The fork's id in the agent (not a composite id). */
  sessionId: string;
  session: Session;
}

export interface HiddenForkOptions {
  title?: string;
  signal?: AbortSignal;
}

/** What is needed of the hub's per-agent runtime. */
export interface HiddenForkRuntime {
  id: string;
  childSessions: Map<string, Session>;
}

export interface HiddenForksDeps<R extends HiddenForkRuntime> {
  stateDb: Pick<StateDb, "isSessionDismissed" | "dismissSession" | "undismissSession" | "getSessionMeta">;
  composite: (agentId: string, childId: string) => string;
  agentName: (agentId: string) => string;
  /** Take a session that was held back into AA after all. */
  takeIn: (rt: R, session: Session) => void;
  /** Remove a session from AA (not from the agent). */
  takeOut: (agentId: string, childId: string) => void;
  log: (level: "warn", message: string, fields?: Record<string, unknown>) => void;
}

export class HiddenForks<R extends HiddenForkRuntime> {
  /** Sessions being forked right now, per agent: source child id → forks in flight. */
  private readonly sources = new Map<string, Map<string, number>>();
  /**
   * Sessions an agent reported for the first time while a hidden fork of it was being made, held back until the fork
   * is known: an agent may report the fork before `forkSession` returns, and without its `forked_from` yet.
   */
  private readonly heldBack = new Map<string, Map<string, Session>>();

  constructor(private readonly deps: HiddenForksDeps<R>) {}

  /**
   * Whether a session the agent reports stays out of AA for now: dismissed (by the user, or a hidden fork), or new
   * while a hidden fork is being made — then it is held back, and taken in once the fork is known unless it is the fork.
   */
  hides(rt: R, s: Session): boolean {
    const composite = this.deps.composite(rt.id, s.id);
    if (this.deps.stateDb.isSessionDismissed(composite)) return true;
    if (!this.sources.get(rt.id)?.size) return false;
    if (rt.childSessions.has(s.id) || this.deps.stateDb.getSessionMeta(composite)) return false;
    const held = this.heldBack.get(rt.id) ?? new Map<string, Session>();
    this.heldBack.set(rt.id, held);
    held.set(s.id, s);
    return true;
  }

  /** Whether the agent deleted a session AA never took in (held back, or a hidden fork): nothing to remove then. */
  ignoresDeletion(rt: R, childId: string): boolean {
    if (this.heldBack.get(rt.id)?.delete(childId)) return true;
    const composite = this.deps.composite(rt.id, childId);
    return (
      this.deps.stateDb.isSessionDismissed(composite) &&
      !rt.childSessions.has(childId) &&
      !this.deps.stateDb.getSessionMeta(composite)
    );
  }

  /**
   * Runs `fn` on a hidden fork of a session. The fork is dismissed as soon as it exists, so it is never listed, stored
   * or broadcast here, not even after a restart, and deleted from the agent when `fn` settles (interrupted first if it
   * is still running). Throws `unsupported_capability` when the agent cannot both fork and delete the session, and the
   * adapter's `busy` while a turn runs and it cannot fork.
   */
  async run<T>(
    rt: R,
    handler: AapHandler,
    childId: string,
    fn: (fork: HiddenFork) => Promise<T>,
    options: HiddenForkOptions = {},
  ): Promise<T> {
    const source = rt.childSessions.get(childId) ?? (await handler.getSession({ session_id: childId }, {})).session;
    const caps = source.capabilities;
    if (!caps?.fork?.supported || !caps.delete?.supported) {
      throw new AapError("unsupported_capability", `${this.deps.agentName(rt.id)} cannot fork and delete this conversation`);
    }
    const forking = this.sources.get(rt.id) ?? new Map<string, number>();
    this.sources.set(rt.id, forking);
    forking.set(childId, (forking.get(childId) ?? 0) + 1);
    let fork: Session;
    try {
      fork = (
        await handler.forkSession(
          { session_id: childId, ...(options.title ? { title: options.title } : {}) },
          options.signal ? { signal: options.signal } : {},
        )
      ).session;
      this.deps.stateDb.dismissSession(this.deps.composite(rt.id, fork.id));
    } finally {
      const left = (forking.get(childId) ?? 1) - 1;
      if (left > 0) forking.set(childId, left);
      else forking.delete(childId);
      this.releaseHeldBack(rt);
    }
    // Taken in all the same (reported by a refresh that started before the fork): take it out again.
    if (rt.childSessions.delete(fork.id) || this.deps.stateDb.getSessionMeta(this.deps.composite(rt.id, fork.id))) {
      this.deps.takeOut(rt.id, fork.id);
    }
    try {
      return await fn({ handler, sessionId: fork.id, session: fork });
    } finally {
      await this.deleteFork(rt, handler, fork.id);
    }
  }

  private releaseHeldBack(rt: R): void {
    if (this.sources.get(rt.id)?.size) return;
    const held = this.heldBack.get(rt.id);
    this.heldBack.delete(rt.id);
    for (const s of held?.values() ?? []) {
      if (!this.deps.stateDb.isSessionDismissed(this.deps.composite(rt.id, s.id))) this.deps.takeIn(rt, s);
    }
  }

  private async deleteFork(rt: R, handler: AapHandler, forkId: string): Promise<void> {
    const composite = this.deps.composite(rt.id, forkId);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await handler.deleteSession({ session_id: forkId }, {});
        this.deps.stateDb.undismissSession(composite);
        return;
      } catch (err) {
        if (err instanceof AapError && err.code === "not_found") {
          this.deps.stateDb.undismissSession(composite);
          return;
        }
        if (!(err instanceof AapError && err.code === "busy") || attempt === 2) {
          this.deps.log("warn", "could not delete a hidden fork; it stays dismissed", {
            agent_id: rt.id,
            error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
          });
          return;
        }
        await handler.interrupt({ session_id: forkId }, {}).catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
      }
    }
  }
}
