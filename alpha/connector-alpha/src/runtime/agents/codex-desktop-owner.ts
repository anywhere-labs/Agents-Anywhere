import { win32 } from "node:path";
import type { DesktopOwner, Target } from "./codex-owner-queue.js";

type Writer = {
  current(): boolean;
  request<T>(method: string, params: unknown, options: { timeoutMs: number }): Promise<T>;
};
type Thread = {
  id: string; cwd: string; source: string; ephemeral: boolean; parentThreadId: string | null;
  forkedFromId: string | null; status: { type: string; activeFlags?: string[] };
};
type Turn = {
  id: string; status: string; items: { type: string; clientId?: string; status?: string }[];
};

// Pin must come from the trusted desktop integration. A loaded thread or a
// lock error alone cannot identify its writer. Never fail over to another RPC.
export function desktopOwner(pin: (target: Readonly<Target>) => Promise<Writer | undefined>): DesktopOwner {
  return {
    async inspect(target, pendingClient) {
      const rpc = await pin(target);
      if (!rpc?.current()) return;
      const params = { threadId: target.thread };
      const timeout = { timeoutMs: 4_000 };
      const { thread } = await rpc.request<{ thread: Thread }>("thread/read", params, timeout);
      if (!rpc.current() || thread.id !== target.thread || thread.source !== "vscode" ||
          thread.ephemeral !== false || thread.parentThreadId !== null || thread.forkedFromId !== null ||
          !win32.isAbsolute(thread.cwd) || win32.relative(thread.cwd, target.cwd) !== "" ||
          thread.status.type !== "idle" || (thread.status.activeFlags !== undefined &&
            (!Array.isArray(thread.status.activeFlags) || thread.status.activeFlags.length))) return;
      const page = await rpc.request<{ data: unknown[]; nextCursor: string | null }>("thread/queue/list", params, timeout);
      if (!rpc.current() || !Array.isArray(page.data) || page.data.length || page.nextCursor !== null) return;
      const { data } = await rpc.request<{ data: Turn[] }>("thread/turns/list", {
        ...params, limit: 16, sortDirection: "desc", itemsView: "full",
      }, timeout);
      if (!Array.isArray(data) || data.some(t => !Array.isArray(t.items))) return;
      const last = data[0];
      if (!rpc.current() || last?.id !== target.turn || last.status !== "completed" ||
          last.items.some(i => i.status && !["completed", "failed", "declined", "interrupted"].includes(i.status))) return;
      const matches = (id: string) => data.filter(t => t.items.some(i => i.type === "userMessage" && i.clientId === id));
      const prior = pendingClient && matches(pendingClient);
      return {
        current: () => rpc.current(),
        seen: client => matches(client).length > 0,
        terminalClient: prior && prior.length === 1 && prior[0]?.status === "completed" ? pendingClient : undefined,
        request(method, p) {
          if (!rpc.current() || p.threadId !== target.thread) throw new Error("Desktop writer changed");
          return rpc.request(method, p, timeout);
        },
      };
    },
  };
}
