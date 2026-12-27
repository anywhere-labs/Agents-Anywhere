import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  APP_CSP,
  controlProxyTarget,
  isAllowedAppSessionPermission,
  isAppUrl,
  isLoopbackOrLinkLocalHost,
  mapDynamicSegments,
  proxyRequest,
  resolveStaticFile,
  serveStatic,
} from "../src/main/app-protocol.js";
import { fallbackPageHtml } from "../src/main/fallback-page.js";

function makeWebRoot(t: test.TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-dsk-web-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (rel: string, content: string) => {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  };
  write("index.html", "<h1>Home</h1>");
  write("404.html", "<h1>404</h1>");
  write("claim.html", "<h1>Claim</h1>");
  write("devices/claim.html", "<h1>Static Device Claim</h1>");
  write("devices/_.html", "<h1>Dynamic Device</h1>");
  write("devices/_.txt", "RSC dynamic device");
  write("sessions/_/_.html", "<h1>Dynamic Session</h1>");
  write("sessions/_/_.txt", "RSC dynamic session");
  write("orches/index.html", "<h1>Orches Home</h1>");
  write("orches/_.html", "<h1>Dynamic Orches</h1>");
  write("orches/new.html", "<h1>New Orches</h1>");
  write("groups/accept.html", "<h1>Static Group Invite Accept</h1>");
  write("groups/_.html", "<h1>Dynamic Group</h1>");
  write("groups/_.txt", "RSC dynamic group");
  write("_next/static/chunks/main.js", "console.log('ok');");
  return dir;
}

test("resolveStaticFile prefers real static files over dynamic _ placeholders (spec §2 fix)", (t) => {
  const root = makeWebRoot(t);

  // Real static routes win even when they sit under dynamic prefixes.
  assert.equal(resolveStaticFile(root, "/devices/claim")?.file, path.join(root, "devices", "claim.html"));
  assert.equal(resolveStaticFile(root, "/orches")?.file, path.join(root, "orches", "index.html"));
  assert.equal(resolveStaticFile(root, "/orches/new")?.file, path.join(root, "orches", "new.html"));
  assert.equal(resolveStaticFile(root, "/groups/accept")?.file, path.join(root, "groups", "accept.html"));
  assert.equal(resolveStaticFile(root, "/claim")?.file, path.join(root, "claim.html"));
  assert.equal(resolveStaticFile(root, "/")?.file, path.join(root, "index.html"));

  // Concrete dynamic IDs fall back to `_` placeholders (both HTML and Next.js RSC `.txt`).
  assert.equal(resolveStaticFile(root, "/devices/dev-123")?.file, path.join(root, "devices", "_.html"));
  assert.equal(resolveStaticFile(root, "/devices/dev-123.txt")?.file, path.join(root, "devices", "_.txt"));
  assert.equal(resolveStaticFile(root, "/sessions/dev-1/ses-2")?.file, path.join(root, "sessions", "_", "_.html"));
  assert.equal(resolveStaticFile(root, "/sessions/dev-1/ses-2.txt")?.file, path.join(root, "sessions", "_", "_.txt"));
  assert.equal(resolveStaticFile(root, "/orches/conv-99")?.file, path.join(root, "orches", "_.html"));
  assert.equal(resolveStaticFile(root, "/groups/rm_arch_9")?.file, path.join(root, "groups", "_.html"));
  assert.equal(resolveStaticFile(root, "/groups/rm_arch_9.txt")?.file, path.join(root, "groups", "_.txt"));

  // Map helper sanity check.
  assert.deepEqual(mapDynamicSegments("/sessions/d1/s2.txt"), ["sessions", "_", "_.txt"]);
  assert.deepEqual(mapDynamicSegments("/groups/rm_arch_9.txt"), ["groups", "_.txt"]);

  // Unknown paths return 404.html with status 404.
  const miss = resolveStaticFile(root, "/no-such-page");
  assert.equal(miss?.status, 404);
  assert.equal(miss?.file, path.join(root, "404.html"));

  // Path traversal is strictly rejected.
  assert.equal(resolveStaticFile(root, "/../etc/passwd"), null);
  assert.equal(resolveStaticFile(root, "/devices/%2e%2e/secret"), null);
  assert.equal(resolveStaticFile(root, "/devices/foo\\bar"), null);
});

test("serveStatic sets security headers, immutable cache for _next/static, and fallback HTML when web-v3 absent", async (t) => {
  const root = makeWebRoot(t);

  const asset = await serveStatic(root, "/_next/static/chunks/main.js");
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(asset.headers.get("x-content-type-options"), "nosniff");
  assert.match(asset.headers.get("content-type") ?? "", /^text\/javascript/);

  const page = await serveStatic(root, "/devices/claim");
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cache-control"), "no-cache");
  assert.equal(page.headers.get("content-security-policy"), APP_CSP);
  // Regression guard: meshcall's Ajv2020 schema compiler requires 'unsafe-eval' on trusted app://aa/
  assert.match(APP_CSP, /'unsafe-eval'/);
  // Regression guard: inline PDF Blob iframes require `frame-src` allowing `blob:` while object-src remains 'none'.
  assert.match(APP_CSP, /frame-src 'self' app: blob:/);
  assert.match(APP_CSP, /object-src 'none'/);
  assert.equal(await page.text(), "<h1>Static Device Claim</h1>");

  // Empty dir (before web-v3 exists) serves diagnostic fallback HTML on `/`.
  const emptyDir = mkdtempSync(path.join(os.tmpdir(), "aa-dsk-empty-"));
  t.after(() => rmSync(emptyDir, { recursive: true, force: true }));
  const fallback = await serveStatic(emptyDir, "/", fallbackPageHtml());
  assert.equal(fallback.status, 200);
  assert.equal(fallback.headers.get("content-security-policy"), APP_CSP);
  assert.match(await fallback.text(), /window\.aaDesktop/);
  assert.equal((await serveStatic(emptyDir, "/missing", fallbackPageHtml())).status, 404);
});

test("controlProxyTarget and proxyRequest forward control-plane calls and strip hop/cookie headers", async () => {
  assert.equal(
    controlProxyTarget(new URL("app://aa/api/control/devices?limit=5"), "https://aa.example.test/"),
    "https://aa.example.test/devices?limit=5",
  );
  assert.equal(
    controlProxyTarget(new URL("app://aa/api/remote?url=https%3A%2F%2Fother.test%2Fauth%2Fme"), ""),
    "https://other.test/auth/me",
  );
  assert.equal(
    controlProxyTarget(
      new URL("app://aa/api/remote?url=https%3A%2F%2Fallowed.test%2Fauth%2Fme"),
      "",
      { isAllowedRemoteOrigin: (origin) => origin === "https://allowed.test" },
    ),
    "https://allowed.test/auth/me",
  );
  assert.throws(
    () =>
      controlProxyTarget(
        new URL("app://aa/api/remote?url=http%3A%2F%2F127.0.0.1%3A11434%2Fapi%2Ftags"),
        "https://aa.example.test",
        { isAllowedRemoteOrigin: (origin) => origin === "https://aa.example.test" },
      ),
    /not allowed/,
  );
  assert.equal(isLoopbackOrLinkLocalHost("127.0.0.1"), true);
  assert.equal(isLoopbackOrLinkLocalHost("localhost"), true);
  assert.equal(isLoopbackOrLinkLocalHost("169.254.169.254"), true);
  assert.equal(isLoopbackOrLinkLocalHost("aa.example.test"), false);
  assert.equal(controlProxyTarget(new URL("app://aa/settings"), "https://aa.example.test"), null);
  assert.throws(() => controlProxyTarget(new URL("app://aa/api/control/me"), ""), /not set/);
  assert.throws(() => controlProxyTarget(new URL("app://aa/api/remote?url=file:///etc/passwd"), ""), /invalid proxy target/);

  let seenUrl = "";
  let seenHeaders: Headers | undefined;
  const req = new Request("app://aa/api/control/auth/me", {
    method: "POST",
    headers: {
      authorization: "Bearer tok-123",
      cookie: "secret=1",
      origin: "app://aa",
      "x-custom": "ok",
    },
    body: JSON.stringify({ hello: "world" }),
  });
  const res = await proxyRequest(req, "https://aa.example.test/auth/me", async (input, init) => {
    seenUrl = input;
    seenHeaders = new Headers(init.headers);
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json", "set-cookie": "bad=1", "x-upstream": "yes" },
    });
  });
  assert.equal(seenUrl, "https://aa.example.test/auth/me");
  assert.equal(seenHeaders?.get("authorization"), "Bearer tok-123");
  assert.equal(seenHeaders?.get("x-custom"), "ok");
  assert.equal(seenHeaders?.get("cookie"), null);
  assert.equal(seenHeaders?.get("origin"), null);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("set-cookie"), null);
  assert.equal(res.headers.get("x-upstream"), "yes");

  const down = await proxyRequest(new Request("app://aa/api/control/health"), "https://down.test/health", async () => {
    throw new Error("ECONNREFUSED");
  });
  assert.equal(down.status, 502);
  const body = (await down.json()) as { code: string };
  assert.equal(body.code, "control_unreachable");
});

test("proxyRequest aborts upstream SSE fetch when request signal aborts or response stream cancels", async () => {
  // 1. Renderer aborts request.signal directly.
  const reqAbort = new AbortController();
  let upstreamSignal1: AbortSignal | null = null;
  const req1 = new Request("app://aa/api/remote?url=https%3A%2F%2Faa.example.test%2Fassistant%2Fevents", {
    signal: reqAbort.signal,
  });
  const res1 = await proxyRequest(req1, "https://aa.example.test/assistant/events", async (_input, init) => {
    upstreamSignal1 = init.signal ?? null;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(": connected\n\n"));
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  });
  assert.ok(upstreamSignal1);
  assert.equal((upstreamSignal1 as AbortSignal).aborted, false);
  reqAbort.abort();
  assert.equal((upstreamSignal1 as AbortSignal).aborted, true);
  await res1.body?.cancel();

  // 2. Renderer cancels the returned streaming response body (e.g. tab/effect cleanup).
  let upstreamSignal2: AbortSignal | null = null;
  let upstreamCancelled = false;
  const req2 = new Request("app://aa/api/remote?url=https%3A%2F%2Faa.example.test%2Fassistant%2Fevents");
  const res2 = await proxyRequest(req2, "https://aa.example.test/assistant/events", async (_input, init) => {
    upstreamSignal2 = init.signal ?? null;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(": connected\n\n"));
      },
      cancel() {
        upstreamCancelled = true;
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  });
  assert.ok(res2.body);
  const reader = res2.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  assert.equal(new TextDecoder().decode(first.value), ": connected\n\n");
  assert.equal((upstreamSignal2 as AbortSignal | null)?.aborted, false);
  await reader.cancel();
  assert.equal((upstreamSignal2 as AbortSignal | null)?.aborted, true);
  assert.equal(upstreamCancelled, true);
});

test("proxyRequest returns 504 on stalled headers without cutting off streaming bodies after headers", async () => {
  // 1. Stalled before headers -> aborts upstream and returns 504 control_timeout.
  let aborted = false;
  const resTimeout = await proxyRequest(
    new Request("app://aa/api/control/health"),
    "https://slow.test/health",
    (_input, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("aborted", "AbortError"));
        });
      }),
    { headersTimeoutMs: 40 },
  );
  assert.equal(aborted, true);
  assert.equal(resTimeout.status, 504);
  const errBody = (await resTimeout.json()) as { code: string };
  assert.equal(errBody.code, "control_timeout");

  // 2. Headers arrive quickly -> stream can stay open longer than headersTimeoutMs.
  const resStream = await proxyRequest(
    new Request("app://aa/api/control/assistant/events"),
    "https://sse.test/assistant/events",
    async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          setTimeout(() => {
            controller.enqueue(new TextEncoder().encode("data: late-event\n\n"));
            controller.close();
          }, 80);
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    },
    { headersTimeoutMs: 30 },
  );
  assert.equal(resStream.status, 200);
  assert.equal(await resStream.text(), "data: late-event\n\n");
});

test("isAllowedAppSessionPermission scopes clipboard-read strictly to trusted app://aa/ origin", () => {
  assert.equal(isAppUrl("app://aa/devices/dev-1"), true);
  assert.equal(isAppUrl("app://other/devices/dev-1"), false);
  assert.equal(isAppUrl("https://evil.example/"), false);
  assert.equal(isAppUrl("blob:app://aa/1234"), false);

  assert.equal(isAllowedAppSessionPermission("clipboard-read", "app://aa/devices/dev-1"), true);
  assert.equal(isAllowedAppSessionPermission("clipboard-read", "https://evil.example/"), false);
  assert.equal(isAllowedAppSessionPermission("clipboard-read", "blob:app://aa/1234"), false);
  assert.equal(isAllowedAppSessionPermission("clipboard-read", ""), false);

  assert.equal(isAllowedAppSessionPermission("clipboard-sanitized-write", "app://aa/"), true);
  assert.equal(isAllowedAppSessionPermission("notifications", "app://aa/"), true);
  assert.equal(isAllowedAppSessionPermission("fullscreen", "app://aa/"), true);
  assert.equal(isAllowedAppSessionPermission("geolocation", "app://aa/"), false);
  assert.equal(isAllowedAppSessionPermission("media", "app://aa/"), false);
});
