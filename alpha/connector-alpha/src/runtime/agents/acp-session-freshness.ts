import type { AapHandler, CallOptions } from "@anywhere-labs/aap";
import type { AcpAgentAdapter } from "@anywhere-labs/aap-adapter-acp";

import { createSessionTranscriptLookup } from "../../common/session-transcript.js";

export interface AcpSessionFreshnessOptions {
  /** Local directories containing `<sessionId>.jsonl` transcripts. */
  readonly transcriptDirs?: readonly string[];
}

/**
 * ACP v1 agents without `session/list` (e.g. CodeBuddy `--acp`) cannot refresh session
 * timestamps from the protocol and the adapter caches hydrated timelines. Use the agent's
 * local transcript files as a freshness source:
 * - `getSessions`: advance `updated_at` from `<sessionId>.jsonl` mtime;
 * - `getSnapshot` / `getTimeline` / `watchSession`: reload an idle session via `session/load`
 *   when its transcript changed externally, preserving the new `updated_at`.
 */
export function withAcpSessionFreshness(
  adapter: AcpAgentAdapter,
  options: AcpSessionFreshnessOptions,
): AapHandler {
  const dirs = options.transcriptDirs ?? [];
  if (dirs.length === 0) return adapter;

  const lookup = createSessionTranscriptLookup(dirs);
  const loadedMtimes = new Map<string, number>();
  const iso = (ms: number): string => new Date(ms).toISOString();

  const bumpUpdatedAt = (sessionId: string, mtimeMs: number): void => {
    const updatedAt = iso(mtimeMs);
    try {
      adapter.engine.updateSession(sessionId, (cur) =>
        updatedAt > cur.updated_at ? { ...cur, updated_at: updatedAt } : cur,
      );
    } catch {
      // Not in the adapter engine yet (first open will hydrate it from disk).
    }
  };

  const restoreUpdatedAt = (sessionId: string, previous: string | undefined, attempted: string): void => {
    if (!previous) return;
    try {
      adapter.engine.updateSession(sessionId, (cur) =>
        cur.updated_at === attempted ? { ...cur, updated_at: previous } : cur,
      );
    } catch {
      // Best-effort rollback when reload failed.
    }
  };

  const isIdle = (sessionId: string): boolean => {
    try {
      return adapter.engine.getSession(sessionId).status === "idle";
    } catch {
      return false;
    }
  };

  /** Returns true when the caller read reflects the transcript's current on-disk state. */
  const prepareFresh = async (sessionId: string, ctx: CallOptions): Promise<boolean> => {
    const mtimeMs = lookup.mtimeMs(sessionId);
    if (mtimeMs === undefined) return true;
    const loaded = loadedMtimes.get(sessionId);
    if (loaded === undefined || mtimeMs <= loaded) return true;
    if (!isIdle(sessionId)) return false;
    let previous: string | undefined;
    try {
      previous = adapter.engine.getSession(sessionId).updated_at;
    } catch {
      return false;
    }
    bumpUpdatedAt(sessionId, mtimeMs);
    try {
      await adapter.runSessionAction({ session_id: sessionId, action_id: "reload" }, ctx);
      loadedMtimes.set(sessionId, lookup.mtimeMs(sessionId) ?? mtimeMs);
      return true;
    } catch {
      restoreUpdatedAt(sessionId, previous, iso(mtimeMs));
      return false;
    }
  };

  const overrides: Partial<Record<PropertyKey, unknown>> = {
    getSessions: (async (params: Parameters<AapHandler["getSessions"]>[0], ctx: CallOptions) => {
      const res = await adapter.getSessions(params, ctx);
      let touched = false;
      const sessions = res.sessions.map((session) => {
        const mtimeMs = lookup.mtimeMs(session.id);
        if (mtimeMs === undefined) return session;
        const updatedAt = iso(mtimeMs);
        if (updatedAt <= session.updated_at) return session;
        bumpUpdatedAt(session.id, mtimeMs);
        touched = true;
        return { ...session, updated_at: updatedAt };
      });
      return touched ? { ...res, sessions } : res;
    }) satisfies AapHandler["getSessions"],

    createSession: (async (params: Parameters<AapHandler["createSession"]>[0], ctx: CallOptions) => {
      const res = await adapter.createSession(params, ctx);
      loadedMtimes.set(res.session.id, lookup.mtimeMs(res.session.id) ?? 0);
      return res;
    }) satisfies AapHandler["createSession"],

    getSnapshot: (async (params: Parameters<AapHandler["getSnapshot"]>[0], ctx: CallOptions) => {
      const fresh = await prepareFresh(params.session_id, ctx);
      const snap = await adapter.getSnapshot(params, ctx);
      if (fresh) loadedMtimes.set(params.session_id, lookup.mtimeMs(params.session_id) ?? 0);
      return snap;
    }) satisfies AapHandler["getSnapshot"],

    getTimeline: (async (params: Parameters<AapHandler["getTimeline"]>[0], ctx: CallOptions) => {
      const fresh = await prepareFresh(params.session_id, ctx);
      const slice = await adapter.getTimeline(params, ctx);
      if (fresh) loadedMtimes.set(params.session_id, lookup.mtimeMs(params.session_id) ?? 0);
      return slice;
    }) satisfies AapHandler["getTimeline"],

    watchSession: ((
      params: Parameters<AapHandler["watchSession"]>[0],
      ctx: CallOptions,
    ): ReturnType<AapHandler["watchSession"]> => {
      async function* stream() {
        const fresh = await prepareFresh(params.session_id, ctx);
        if (fresh) loadedMtimes.set(params.session_id, lookup.mtimeMs(params.session_id) ?? 0);
        yield* adapter.watchSession(params, ctx);
      }
      return stream();
    }) satisfies AapHandler["watchSession"],

    runSessionAction: (async (
      params: Parameters<AapHandler["runSessionAction"]>[0],
      ctx: CallOptions,
    ) => {
      if (params.action_id !== "reload") return adapter.runSessionAction(params, ctx);
      const mtimeMs = lookup.mtimeMs(params.session_id);
      let previous: string | undefined;
      try {
        previous = adapter.engine.getSession(params.session_id).updated_at;
      } catch {
        // Let the adapter surface not_found normally.
      }
      if (mtimeMs !== undefined) bumpUpdatedAt(params.session_id, mtimeMs);
      try {
        const res = await adapter.runSessionAction(params, ctx);
        loadedMtimes.set(params.session_id, lookup.mtimeMs(params.session_id) ?? mtimeMs ?? 0);
        return res;
      } catch (err) {
        if (mtimeMs !== undefined) restoreUpdatedAt(params.session_id, previous, iso(mtimeMs));
        throw err;
      }
    }) satisfies AapHandler["runSessionAction"],
  };

  return new Proxy(adapter, {
    get(target, prop, receiver) {
      if (Object.prototype.hasOwnProperty.call(overrides, prop)) return overrides[prop];
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as AapHandler;
}
