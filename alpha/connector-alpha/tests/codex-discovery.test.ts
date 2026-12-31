import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { CodexAdapter } from "@anywhere-labs/aap-adapter-codex";
import { codexDiscovery } from "../src/runtime/agents/codex-discovery.js";

test("Windows finds a new desktop thread without a file event and stops polling after unsubscribe", async (t) => {
  assert.equal(codexDiscovery("darwin"), undefined);
  assert.equal(codexDiscovery("linux"), undefined);
  const codexHome = mkdtempSync(join(tmpdir(), "aa-discovery-"));
  t.after(() => rmSync(codexHome, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 0, 1) });
  let visible = false;
  let lists = 0;
  const adapter = await CodexAdapter.connect({
    externalSync: { enabled: true, codexHome, ...codexDiscovery("win32") },
    rpc: {
      isClosed: false, onNotification: () => () => {}, onClose: () => () => {},
      setServerRequestHandler() {}, notify() {}, close() {},
      async request<T>(method: string) {
        if (method !== "thread/list") return { data: [] } as T;
        lists++;
        return { data: visible ? [{ id: "desktop", cwd: codexHome, name: "Desktop", createdAt: Date.now() / 1000 }] : [] } as T;
      },
    },
  });
  t.after(() => adapter.close());
  const ac = new AbortController();
  const stream = adapter.watchSessions({}, { signal: ac.signal })[Symbol.asyncIterator]();
  assert.equal((await stream.next()).value.type, "sessions_snapshot");
  const baseline = lists;
  visible = true;
  t.mock.timers.tick(4_000);
  await setImmediate();
  assert.equal(lists, baseline);
  t.mock.timers.tick(4_000);
  await setImmediate();
  assert.equal(lists, baseline + 1);
  const event = (await stream.next()).value;
  assert.equal(event.type, "session_upsert");
  assert.equal(event.session.id, "desktop");
  ac.abort();
  await stream.return?.();
  t.mock.timers.tick(24_000);
  assert.equal(lists, baseline + 1);
});
