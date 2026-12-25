import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { type LogEntry, LogStore } from "../src/index.js";

function makeTempDir(t: test.TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-connector-v3-logs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("LogStore redacts secrets/tokens and enforces 8 KiB entry truncation", (t) => {
  const dir = makeTempDir(t);
  const logs = new LogStore(dir);

  const sampleJwt = "eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJhYS1jb250cm9sIiwic3ViIjoiZGV2aWNlOmRldi0xIn0.signaturePayload1234567890";
  const entry = logs.info(
    "auth",
    `Using Bearer topsecret123 with mt_abc.def, mtun_e2e.xyz999, and ${sampleJwt}`,
    {
      access_token: "raw-token",
      password: "my-password",
      env: { ANTHROPIC_API_KEY: "sk-ant-123" },
      safe: "visible",
      nested: { cookie: "session=123", note: "Bearer leaked-in-nested" },
    },
  );

  assert.ok(!entry.message.includes("topsecret123"));
  assert.ok(!entry.message.includes("mt_abc.def"));
  assert.ok(!entry.message.includes("mtun_e2e.xyz999"));
  assert.ok(!entry.message.includes("signaturePayload1234567890"));
  assert.equal(entry.fields?.access_token, "[REDACTED]");
  assert.equal(entry.fields?.password, "[REDACTED]");
  assert.equal(entry.fields?.env, "[REDACTED]");
  assert.equal(entry.fields?.safe, "visible");
  assert.deepEqual(entry.fields?.nested, {
    cookie: "[REDACTED]",
    note: "[REDACTED]",
  });

  // 8 KiB truncation check
  const huge = "A".repeat(20_000);
  const bounded = logs.warn("runtime", huge, { extra: "B".repeat(5_000) });
  assert.ok(Buffer.byteLength(`${JSON.stringify(bounded)}\n`, "utf8") <= 8 * 1024);
  assert.ok(bounded.message.endsWith("…[truncated]"));
});

test("LogStore rotates segments, enforces strict segment retention cap, supports pagination, live subscribe, and offline read", (t) => {
  const dir = makeTempDir(t);
  const logs = new LogStore(dir, {
    maxSegmentBytes: 1024,
    maxSegments: 5,
  });

  const liveEntries: LogEntry[] = [];
  const unsubscribe = logs.subscribe({ min_level: "warn", source: "acp" }, (e) => {
    liveEntries.push(e);
  });

  for (let i = 0; i < 80; i += 1) {
    const level = i % 10 === 0 ? "warn" : "info";
    const source = i % 10 === 0 ? "acp" : "host";
    logs.log(level, source, `log-line-${i} ${"x".repeat(120)}`);
  }
  unsubscribe();

  const files = readdirSync(logs.logsDir).filter((f) => f.endsWith(".ndjson"));
  assert.ok(files.length <= 5, `expected at most 5 segments, got ${files.length}`);
  let totalBytes = 0;
  for (const file of files) {
    const st = statSync(path.join(logs.logsDir, file));
    totalBytes += st.size;
    if (process.platform !== "win32") {
      assert.equal(st.mode & 0o777, 0o600);
    }
  }
  assert.ok(totalBytes <= 5 * 1024 + 512, `total size should stay bounded, got ${totalBytes}`);
  assert.equal(liveEntries.length, 8);

  // Paginate backwards via before_seq
  const page1 = logs.list({ limit: 5 });
  assert.equal(page1.entries.length, 5);
  assert.equal(page1.has_more, true);
  const page2 = logs.list({ limit: 5, before_seq: page1.entries[0]!.seq });
  assert.equal(page2.entries.length, 5);
  assert.ok(page2.entries[page2.entries.length - 1]!.seq < page1.entries[0]!.seq);

  // Offline fallback reads the same segments without instantiating LogStore
  const offline = LogStore.readOffline(dir, { limit: 5 });
  assert.deepEqual(
    offline.entries.map((e) => e.seq),
    page1.entries.map((e) => e.seq),
  );

  // Re-opening continues monotonic seq
  const reopened = new LogStore(dir, { maxSegmentBytes: 1024, maxSegments: 5 });
  const nextEntry = reopened.info("host", "after restart");
  assert.equal(nextEntry.seq, page1.entries[page1.entries.length - 1]!.seq + 1);
});

test("LogStore matches source filter as case-insensitive substring in list and subscribe", (t) => {
  const dir = makeTempDir(t);
  const logs = new LogStore(dir);
  const subMatches: LogEntry[] = [];
  const unsub = logs.subscribe({ source: "AGENTS" }, (entry) => subMatches.push(entry));
  logs.info("agents.codex", "codex started");
  logs.info("host.core", "host ready");
  logs.warn("aap.agents.hub", "hub warning");
  unsub();

  const listed = logs.list({ source: "agents" });
  assert.deepEqual(
    listed.entries.map((e) => e.source),
    ["agents.codex", "aap.agents.hub"],
  );
  assert.deepEqual(
    subMatches.map((e) => e.source),
    ["agents.codex", "aap.agents.hub"],
  );
});
