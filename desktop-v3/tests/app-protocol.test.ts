import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  APP_CSP,
  controlProxyTarget,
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
  write("_next/static/chunks/main.js", "console.log('ok');");
  return dir;
}

test("resolveStaticFile prefers real static files over dynamic _ placeholders (spec §2 fix)", (t) => {
  const root = makeWebRoot(t);

  // Real static routes win even when they sit under dynamic prefixes.
  assert.equal(resolveStaticFile(root, "/devices/claim")?.file, path.join(root, "devices", "claim.html"));
  assert.equal(resolveStaticFile(root, "/orches")?.file, path.join(root, "orches", "index.html"));
  assert.equal(resolveStaticFile(root, "/orches/new")?.file, path.join(root, "orches", "new.html"));
  assert.equal(resolveStaticFile(root, "/claim")?.file, path.join(root, "claim.html"));
  assert.equal(resolveStaticFile(root, "/")?.file, path.join(root, "index.html"));

  // Concrete dynamic IDs fall back to `_` placeholders (both HTML and Next.js RSC `.txt`).
  assert.equal(resolveStaticFile(root, "/devices/dev-123")?.file, path.join(root, "devices", "_.html"));
  assert.equal(resolveStaticFile(root, "/devices/dev-123.txt")?.file, path.join(root, "devices", "_.txt"));
  assert.equal(resolveStaticFile(root, "/sessions/dev-1/ses-2")?.file, path.join(root, "sessions", "_", "_.html"));
  assert.equal(resolveStaticFile(root, "/sessions/dev-1/ses-2.txt")?.file, path.join(root, "sessions", "_", "_.txt"));
  assert.equal(resolveStaticFile(root, "/orches/conv-99")?.file, path.join(root, "orches", "_.html"));

  // Map helper sanity check.
  assert.deepEqual(mapDynamicSegments("/sessions/d1/s2.txt"), ["sessions", "_", "_.txt"]);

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
