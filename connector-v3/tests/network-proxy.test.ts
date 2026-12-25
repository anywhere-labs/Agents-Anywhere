import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";
import { describe, it } from "node:test";

import { sanitizeChildEnv } from "@anywhere-labs/aap/adapters";

import {
  DEFAULT_PROXY_CONFIG,
  applyAgentProxyEnv,
  connectThroughProxy,
  createProxyFetch,
  installGlobalServiceProxyAgents,
  parseEnvProxy,
  parseMacScutilProxy,
  parseWindowsRegProxy,
  redactProxyUrl,
  resolveFrpcProxyUrl,
  resolveProxyUrlForTarget,
  shouldBypassProxy,
  validateProxyConfigInput,
  validateProxyUrl,
  type ProxyConfig,
} from "../src/common/network-proxy.js";
import { buildFrpcToml } from "../src/runtime/preview/preview-manager.js";
import { StateDb } from "../src/storage/state-db.js";
import { ConnectorHost } from "../src/host/connector-host.js";
import { Mesh, Router } from "meshcall";
import { AgentsClient, LocalAdminClient } from "../generated/clients/index.js";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-proxy-test-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("network-proxy validation, parsers, bypass & isolation", () => {
  it("validates, normalizes, and redacts proxy URLs", () => {
    assert.equal(validateProxyUrl("http://127.0.0.1:7890/"), "http://127.0.0.1:7890");
    assert.equal(validateProxyUrl("socks://127.0.0.1:1080"), "socks5://127.0.0.1:1080");
    assert.equal(validateProxyUrl("socks5h://user:s3cr3t@proxy.local:1080"), "socks5h://user:s3cr3t@proxy.local:1080");
    assert.equal(redactProxyUrl("http://alice:topsecret@proxy.example.com:8080"), "http://alice:***@proxy.example.com:8080");

    assert.throws(() => validateProxyUrl(""), /required/i);
    assert.throws(() => validateProxyUrl("ftp://proxy.example.com:21"), /http:\/\/, https:\/\/, or socks5:\/\//i);
    assert.throws(() => validateProxyUrl("127.0.0.1:7890"), /http:\/\/, https:\/\/, or socks5:\/\//i);

    assert.deepEqual(
      validateProxyConfigInput({ mode: "custom", url: "http://127.0.0.1:7890", no_proxy: "example.com; *.internal " }),
      { mode: "custom", url: "http://127.0.0.1:7890", noProxy: "example.com,*.internal" },
    );
    assert.throws(() => validateProxyConfigInput({ mode: "custom", url: null }), /required/i);
  });

  it("always bypasses loopback hosts and evaluates NO_PROXY patterns", () => {
    assert.equal(shouldBypassProxy("127.0.0.1", 18940, null), true);
    assert.equal(shouldBypassProxy("localhost", 3000, null), true);
    assert.equal(shouldBypassProxy("::1", 443, null), true);
    assert.equal(shouldBypassProxy("api.agents-anywhere.com", 443, null), false);

    assert.equal(shouldBypassProxy("sub.internal.corp", 443, "*.internal.corp,other.net"), true);
    assert.equal(shouldBypassProxy("internal.corp", 443, ".internal.corp"), true);
    assert.equal(shouldBypassProxy("api.example.com", 8443, "api.example.com:8443"), true);
    assert.equal(shouldBypassProxy("api.example.com", 443, "api.example.com:8443"), false);
    assert.equal(shouldBypassProxy("intranet", 80, "<local>"), true);
    assert.equal(shouldBypassProxy("anything.com", 443, "*"), true);
  });

  it("parses macOS scutil, Windows registry, and env system proxies", () => {
    const mac = parseMacScutilProxy(`
<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
  }
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 7891
  SOCKSProxy : 127.0.0.1
}
`);
    assert.equal(mac.source, "os");
    assert.equal(mac.httpUrl, "http://127.0.0.1:7890");
    assert.equal(mac.httpsUrl, "http://127.0.0.1:7890");
    assert.equal(mac.socksUrl, "socks5://127.0.0.1:7891");
    assert.equal(mac.noProxy, "*.local,169.254/16");

    const winSingle = parseWindowsRegProxy(`
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7897
    ProxyOverride    REG_SZ    localhost;127.*;<local>
`);
    assert.equal(winSingle.source, "os");
    assert.equal(winSingle.httpUrl, "http://127.0.0.1:7897");
    assert.equal(winSingle.httpsUrl, "http://127.0.0.1:7897");
    assert.equal(winSingle.noProxy, "localhost,127.*,<local>");

    const winMulti = parseWindowsRegProxy(`
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:8080;https=127.0.0.1:8443;socks=127.0.0.1:1080
`);
    assert.equal(winMulti.httpUrl, "http://127.0.0.1:8080");
    assert.equal(winMulti.httpsUrl, "http://127.0.0.1:8443");
    assert.equal(winMulti.socksUrl, "socks5://127.0.0.1:1080");

    const winDisabled = parseWindowsRegProxy(`
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    127.0.0.1:7897
`);
    assert.equal(winDisabled.source, "none");

    const env = parseEnvProxy({
      HTTPS_PROXY: "http://127.0.0.1:8888",
      ALL_PROXY: "socks5://127.0.0.1:1080",
      NO_PROXY: "localhost,127.0.0.1",
    });
    assert.equal(env.source, "env");
    assert.equal(env.httpsUrl, "http://127.0.0.1:8888");
    assert.equal(env.socksUrl, "socks5://127.0.0.1:1080");
  });

  it("isolates per-agent direct/system/custom env even through vendor sanitizeChildEnv", () => {
    const prevHttp = process.env.HTTP_PROXY;
    const prevHttps = process.env.HTTPS_PROXY;
    process.env.HTTP_PROXY = "http://host-shell-proxy.local:9999";
    process.env.HTTPS_PROXY = "http://host-shell-proxy.local:9999";
    try {
      const noSys = { httpUrl: null, httpsUrl: null, socksUrl: null, noProxy: null, source: "none" as const };
      const osSys = {
        httpUrl: "http://127.0.0.1:7890",
        httpsUrl: "http://127.0.0.1:7890",
        socksUrl: "socks5://127.0.0.1:7891",
        noProxy: "*.local",
        source: "os" as const,
      };

      // 1. `direct` mode strips host process.env proxy vars even after sanitizeChildEnv(process.env, overlay)!
      const directEnv = sanitizeChildEnv(
        process.env,
        applyAgentProxyEnv(process.env, { mode: "direct", url: null, noProxy: null }, osSys),
      );
      const directOut = JSON.parse(
        execFileSync(
          process.execPath,
          ["-e", "console.log(JSON.stringify({http: process.env.HTTP_PROXY ?? null, https: process.env.HTTPS_PROXY ?? null, no: process.env.NO_PROXY ?? null}))"],
          { env: directEnv },
        ).toString("utf8"),
      );
      assert.deepEqual(directOut, { http: null, https: null, no: "*" });

      // 2. `custom` mode sets the custom proxy URL and merges loopback into NO_PROXY.
      const customEnv = sanitizeChildEnv(
        process.env,
        applyAgentProxyEnv(
          process.env,
          { mode: "custom", url: "socks5://127.0.0.1:1080", noProxy: "corp.local" },
          noSys,
        ),
      );
      const customOut = JSON.parse(
        execFileSync(
          process.execPath,
          ["-e", "console.log(JSON.stringify({http: process.env.HTTP_PROXY, https: process.env.HTTPS_PROXY, all: process.env.ALL_PROXY, no: process.env.NO_PROXY}))"],
          { env: customEnv },
        ).toString("utf8"),
      );
      assert.equal(customOut.http, "socks5://127.0.0.1:1080");
      assert.equal(customOut.https, "socks5://127.0.0.1:1080");
      assert.equal(customOut.all, "socks5://127.0.0.1:1080");
      assert.ok(String(customOut.no).includes("127.0.0.1"));
      assert.ok(String(customOut.no).includes("corp.local"));

      // 3. `system` mode injects OS GUI system proxy when present.
      const sysEnv = sanitizeChildEnv(
        process.env,
        applyAgentProxyEnv(process.env, DEFAULT_PROXY_CONFIG, osSys),
      );
      assert.equal(sysEnv.HTTPS_PROXY, "http://127.0.0.1:7890");
      assert.equal(sysEnv.ALL_PROXY, "socks5://127.0.0.1:7891");
    } finally {
      if (prevHttp === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = prevHttp;
      if (prevHttps === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = prevHttps;
    }
  });

  it("tunnels TCP through a real HTTP CONNECT proxy (with Proxy-Authorization) and a real SOCKS5 proxy", async () => {
    // Target echo TCP server on 127.0.0.1
    const echoServer = net.createServer((sock) => {
      sock.on("data", (chunk) => sock.write(Buffer.concat([Buffer.from("ECHO:"), chunk])));
    });
    await new Promise<void>((r) => echoServer.listen(0, "127.0.0.1", r));
    const echoPort = (echoServer.address() as net.AddressInfo).port;

    // Real HTTP CONNECT proxy requiring Basic auth
    let sawAuth = "";
    const httpProxy = http.createServer();
    httpProxy.on("connect", (req, clientSocket, head) => {
      sawAuth = String(req.headers["proxy-authorization"] ?? "");
      const [h, p] = String(req.url ?? "").split(":");
      const upstream = net.connect(Number(p), h, () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
    });
    await new Promise<void>((r) => httpProxy.listen(0, "127.0.0.1", r));
    const httpProxyPort = (httpProxy.address() as net.AddressInfo).port;

    // Real SOCKS5 proxy requiring RFC 1929 username/password auth (alice / pass123)
    let socksAuthed = false;
    const socksProxy = net.createServer((client) => {
      let buf = Buffer.alloc(0);
      let stage = 0;
      const onData = (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        if (stage === 0 && buf.length >= 2) {
          const nMethods = buf[1]!;
          if (buf.length < 2 + nMethods) return;
          buf = buf.subarray(2 + nMethods);
          stage = 1;
          client.write(Buffer.from([0x05, 0x02]));
        }
        if (stage === 1 && buf.length >= 2) {
          const ulen = buf[1]!;
          if (buf.length < 2 + ulen + 1) return;
          const plen = buf[2 + ulen]!;
          if (buf.length < 3 + ulen + plen) return;
          const user = buf.subarray(2, 2 + ulen).toString("utf8");
          const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString("utf8");
          buf = buf.subarray(3 + ulen + plen);
          socksAuthed = user === "alice" && pass === "pass123";
          stage = 2;
          client.write(Buffer.from([0x01, socksAuthed ? 0x00 : 0x01]));
        }
        if (stage === 2 && buf.length >= 4) {
          const atyp = buf[3]!;
          let host = "";
          let portOffset = 0;
          if (atyp === 0x01) {
            if (buf.length < 10) return;
            host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
            portOffset = 8;
          } else if (atyp === 0x03) {
            const len = buf[4]!;
            if (buf.length < 5 + len + 2) return;
            host = buf.subarray(5, 5 + len).toString("utf8");
            portOffset = 5 + len;
          }
          const port = buf.readUInt16BE(portOffset);
          const rest = buf.subarray(portOffset + 2);
          client.off("data", onData);
          const upstream = net.connect(port, host, () => {
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
            if (rest.length > 0) upstream.write(rest);
            upstream.pipe(client);
            client.pipe(upstream);
          });
          upstream.on("error", () => client.destroy());
        }
      };
      client.on("data", onData);
    });
    await new Promise<void>((r) => socksProxy.listen(0, "127.0.0.1", r));
    const socksProxyPort = (socksProxy.address() as net.AddressInfo).port;

    try {
      // Test HTTP CONNECT tunnel
      const httpSock = await connectThroughProxy(
        `http://bob:hunter2@127.0.0.1:${httpProxyPort}`,
        "127.0.0.1",
        echoPort,
      );
      const httpReply = await new Promise<string>((resolve) => {
        httpSock.once("data", (d) => resolve(d.toString("utf8")));
        httpSock.write("hello-http");
      });
      httpSock.destroy();
      assert.equal(httpReply, "ECHO:hello-http");
      assert.equal(sawAuth, `Basic ${Buffer.from("bob:hunter2").toString("base64")}`);

      // Test SOCKS5 tunnel
      const socksSock = await connectThroughProxy(
        `socks5://alice:pass123@127.0.0.1:${socksProxyPort}`,
        "127.0.0.1",
        echoPort,
      );
      const socksReply = await new Promise<string>((resolve) => {
        socksSock.once("data", (d) => resolve(d.toString("utf8")));
        socksSock.write("hello-socks");
      });
      socksSock.destroy();
      assert.equal(socksReply, "ECHO:hello-socks");
      assert.equal(socksAuthed, true);
    } finally {
      echoServer.close();
      httpProxy.close();
      socksProxy.close();
    }
  });

  it("routes proxied HTTP fetch through a real HTTP proxy and emits frpc transport.proxyURL", async () => {
    const receivedUrls: string[] = [];
    const proxyServer = http.createServer((req, res) => {
      receivedUrls.push(String(req.url ?? ""));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ proxied: true, url: req.url, auth: req.headers["proxy-authorization"] ?? null }));
    });
    await new Promise<void>((r) => proxyServer.listen(0, "127.0.0.1", r));
    const proxyPort = (proxyServer.address() as net.AddressInfo).port;

    try {
      const pFetch = createProxyFetch(() => ({
        mode: "custom",
        url: `http://u1:p1@127.0.0.1:${proxyPort}`,
        noProxy: null,
      }));
      const res = await pFetch("http://service.example.test/healthz");
      assert.equal(res.status, 200);
      const body = (await res.json()) as { proxied: boolean; url: string; auth: string };
      assert.equal(body.proxied, true);
      assert.equal(body.url, "http://service.example.test/healthz");
      assert.equal(body.auth, `Basic ${Buffer.from("u1:p1").toString("base64")}`);
      assert.deepEqual(receivedUrls, ["http://service.example.test/healthz"]);

      // Loopback target must bypass proxy even in custom mode
      assert.equal(
        resolveProxyUrlForTarget(
          { mode: "custom", url: `http://127.0.0.1:${proxyPort}`, noProxy: null },
          { protocol: "http:", hostname: "127.0.0.1", port: 18940 },
          { httpUrl: null, httpsUrl: null, socksUrl: null, noProxy: null, source: "none" },
        ),
        null,
      );

      // frpc TOML proxyURL wiring
      const frpcProxy = resolveFrpcProxyUrl(
        { mode: "custom", url: "socks5h://127.0.0.1:1080", noProxy: null },
        "frp.agents-anywhere.com",
        7000,
        { httpUrl: null, httpsUrl: null, socksUrl: null, noProxy: null, source: "none" },
      );
      assert.equal(frpcProxy, "socks5://127.0.0.1:1080");
      const toml = buildFrpcToml({
        previewId: "pv-1",
        localHost: "127.0.0.1",
        localPort: 3000,
        subdomain: "demo",
        frpServerAddr: "frp.agents-anywhere.com:7000",
        previewTicket: "tkt",
        proxyUrl: frpcProxy,
        onExit: () => undefined,
      });
      assert.ok(toml.includes('proxyURL = "socks5://127.0.0.1:1080"'));
    } finally {
      proxyServer.close();
    }
  });

  it("persists serviceProxy & agent proxy in StateDb and exposes LocalAdmin RPCs", async () => {
    await withTempDir(async (dir) => {
      const db = new StateDb(dir);
      assert.deepEqual(db.getSettings().serviceProxy, DEFAULT_PROXY_CONFIG);
      db.updateSettings({
        serviceProxy: { mode: "custom", url: "http://127.0.0.1:7890", noProxy: "internal.local" },
      });
      db.upsertAgentConfig("claude", {
        enabled: true,
        proxy: { mode: "direct", url: null, noProxy: null },
      });
      db.upsertCustomAgent({
        agentId: "my-acp",
        name: "My ACP",
        command: "node",
        args: [],
        env: {},
        proxy: { mode: "custom", url: "socks5://127.0.0.1:1080", noProxy: null },
        enabled: true,
      });
      db.close();

      // Reopen and verify persistence
      const db2 = new StateDb(dir);
      assert.deepEqual(db2.getSettings().serviceProxy, {
        mode: "custom",
        url: "http://127.0.0.1:7890",
        noProxy: "internal.local",
      });
      assert.deepEqual(db2.getAgentConfig("claude")?.proxy, { mode: "direct", url: null, noProxy: null });
      assert.deepEqual(db2.getCustomAgent("my-acp")?.proxy, {
        mode: "custom",
        url: "socks5://127.0.0.1:1080",
        noProxy: null,
      });
      db2.close();
    });

    await withTempDir(async (dir) => {
      const host = new ConnectorHost({
        dataDir: dir,
        mode: "rpc",
        skipLock: true,
        port: 0,
        mcpPort: 0,
        fetchImpl: async () => new Response("{}", { status: 200 }),
      });
      const ready = await host.start();
      const mesh = await Mesh.connect(new Router(ready.router_url), { token: ready.admin_token, retry: false });
      try {
        const admin = new LocalAdminClient(mesh);
        const initial = await admin.get_service_proxy();
        assert.deepEqual(initial, { mode: "system", url: null, no_proxy: null });

        const updated = await admin.set_service_proxy("custom", "http://127.0.0.1:7890/", "corp.example.com");
        assert.deepEqual(updated, {
          mode: "custom",
          url: "http://127.0.0.1:7890",
          no_proxy: "corp.example.com",
        });
        // Service proxy must never mutate Connector's own process.env!
        assert.notEqual(process.env.HTTP_PROXY, "http://127.0.0.1:7890");
        assert.notEqual(process.env.HTTPS_PROXY, "http://127.0.0.1:7890");

        await assert.rejects(
          () => admin.set_service_proxy("custom", "bad-url"),
          /http:\/\/, https:\/\/, or socks5:\/\//i,
        );

        // Verify per-agent proxy over aa.v3.Agents RPCs (builtin + custom)
        const localMesh = await Mesh.connect(new Router(ready.router_url), {
          token: ready.admin_token,
          retry: false,
        });
        try {
          const agents = new AgentsClient(localMesh, ready.local_tunnel.device_id);
          const before = await agents.get_settings("claude");
          assert.deepEqual(before.proxy, { mode: "system", url: null, no_proxy: null });

          const afterDirect = await agents.update_settings(
            "claude",
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            { mode: "direct" },
          );
          assert.deepEqual(afterDirect.settings.proxy, { mode: "direct", url: null, no_proxy: null });

          const afterCustom = await agents.update_settings(
            "claude",
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            { mode: "custom", url: "socks5://127.0.0.1:1080", no_proxy: "internal.corp" },
          );
          assert.deepEqual(afterCustom.settings.proxy, {
            mode: "custom",
            url: "socks5://127.0.0.1:1080",
            no_proxy: "internal.corp",
          });

          await assert.rejects(
            () =>
              agents.update_settings(
                "claude",
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                { mode: "custom", url: "not-a-url" },
              ),
            /http:\/\/, https:\/\/, or socks5:\/\//i,
          );

          const reset = await agents.update_settings(
            "claude",
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            null,
          );
          assert.deepEqual(reset.settings.proxy, { mode: "system", url: null, no_proxy: null });
        } finally {
          await localMesh.close().catch(() => undefined);
        }
      } finally {
        await mesh.close().catch(() => undefined);
        await host.stop();
      }
    });
  });
});

const TEST_TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDDUhNZ/SbcKLFl
8wp7huHLdXF964xeF6qkrdj2h50GquOb/zzxiMOeTyXMX8b54t/O6TPhOK5lhHFh
3D6FWCIDBkDW7MuTHKFkNnFY+aIq9YpdpDSsJwe+isWlaKan9qbaUjEFvV++xyE3
WWmxhseLeQIiJGn5B8AFFjJq9Xs1HhybCgc73Dd1mHIn61U4igxUefYnERCVEgEU
wwRkvLOvv1L5DpIMkA/RQEbhdTO09Zm8DWbvbgAv8rZaNOQ05f6IdkXX4Yf5qucd
2MvOPpD9bNQTGWTv8fZarO3nUmc11hznewG2JCnHyD4TcPDLG9kOYnF0VN9200nk
p7c3ulTXAgMBAAECggEAGJSCIe+FTeyDErDoz03UqY2gmDel5Qt2ap4EMVY0sSud
VDrlOQI8l/Ye7B7bhAQEpV3crQm8jMMDn8yfQ5mpQhct3r5TCjLurpVZY1ibC2v2
Gz24cTfCNjzxjZTjcDzOl6gDSlUgMPqPWA9VCUXMY+V5GsHZYkES7bDy7FnzROZK
bDIpbzK9xIJxa0/U1pWZdJqfm+GwSgadBcZ/no28JJdSiU9AUKzxUTCOks0c7vqB
88PXY0WO4rhSZNVQxxKSj5TY1xEm8AWEcqCeVKTPHPsDfsNuf9eDUzqv2LKzr7BW
mhN7TNHeGdcoj2dZNELzEyJ628iBk7Rn8JKWxrs6oQKBgQDf0dJbh+mnacZxNRkl
zowy3gb3sMYVky4gM6DlpLmMHKbOBELJ7pZaTkuH3yBu4NtxYgfGtNeHRFt29qOw
xzKXb4HQqFTdw9cqx21pq496t2MGAJSOO/EraMAGtB7qfQOErVUw+BjoSE6Praio
+LVeEkYhltcabpEdIQoByqJgIQKBgQDfZ0jY3rr0wyJiHERMTJFhRUej8zvnyYJx
ezqw+fvGzFWGIbOZECuXDrdbYERbajJPBMcfaRo7JILd04lUMcSMSzYIFXX5ht+I
H9GNRcUeAk5DiJSpKM4dgM0B6cpr3uxRSd3ifNr53guWI1w2Y8EnCQl0n6IjE3bg
NJGTrRD19wKBgDDFnyo05rSFdymqIW28oY5gFXKaAcAnz1BTD8ea6pfeknaoNQmd
xQOutgTImV+v/gGqE/m35JNkUO4OdsMJ1TtsoAQg+kVM7LE0veHd8akTFy/ypmyM
IVSNQfL0Axyj20VpI/xEw+CyCPSEKhGQCK2UG9Yr8XmgCF0pmu2jA1khAoGAZGO7
XokoJhkR+FiPcGHv6nABc3E3+D6bOXeQtjp/o6Pqwq2eUSftDqJ0TsGBtjqQhOW2
vSyztuP/UsNeMNF0az7Y9uT98LVk+Xyi5AL4QzXyCXL0qtdFWAirFzMB3Vt9gkHZ
TY+hryrSthMJuv80qt/qudeKOozinHnC+UOKHZ0CgYEA270c35qyhN33q2BBKFd9
P3D7MGj+qhG7qtT4sbrDzAU9nXocgdU/JhQ6txKImMy9Rsx4jrhgPi1WDzZlQilW
e/wWKCb2jmZJtGIwJsVIOxkvB56aw+BWl26NQ95BNNzlab9YlwNbco/BwJkaV8Jt
fC+p0YzaFrpsR4j9lM0AOaw=
-----END PRIVATE KEY-----`;

const TEST_TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIDHTCCAgWgAwIBAgIUVwEaXQgKUKXaZoRqyWRN+txCaPIwDQYJKoZIhvcNAQEL
BQAwHjEcMBoGA1UEAwwTcm91dGVyLmV4YW1wbGUudGVzdDAeFw0yNjEyMjQyMTQz
NThaFw0zNjEyMjEyMTQzNThaMB4xHDAaBgNVBAMME3JvdXRlci5leGFtcGxlLnRl
c3QwggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQDDUhNZ/SbcKLFl8wp7
huHLdXF964xeF6qkrdj2h50GquOb/zzxiMOeTyXMX8b54t/O6TPhOK5lhHFh3D6F
WCIDBkDW7MuTHKFkNnFY+aIq9YpdpDSsJwe+isWlaKan9qbaUjEFvV++xyE3WWmx
hseLeQIiJGn5B8AFFjJq9Xs1HhybCgc73Dd1mHIn61U4igxUefYnERCVEgEUwwRk
vLOvv1L5DpIMkA/RQEbhdTO09Zm8DWbvbgAv8rZaNOQ05f6IdkXX4Yf5qucd2MvO
PpD9bNQTGWTv8fZarO3nUmc11hznewG2JCnHyD4TcPDLG9kOYnF0VN9200nkp7c3
ulTXAgMBAAGjUzBRMB0GA1UdDgQWBBQrAmKG8Mm39+0QC+u351c+p5wZeDAfBgNV
HSMEGDAWgBQrAmKG8Mm39+0QC+u351c+p5wZeDAPBgNVHRMBAf8EBTADAQH/MA0G
CSqGSIb3DQEBCwUAA4IBAQB7Dc0/+Oz/d5KGaOu0eNhlGdH9PiNFxv9/DLjhsXf0
jRshH+yvu7KpS/+p19r+bfpi3hRphAUPqp0dm71OyYjdlZ/vdZNsvFGB2F59nA9h
LDDvCiHfpdFajwd+j7SZealhI4vrtQARMJvtoBIOBO4JxBixzGNflGmcbMfZVXA0
+sqkqzsPCq9LNgDMccBNmHj6IzGYoWKogItnQ99vJ0eN9F9uVs4SZFzJiPdw2PCV
viAJShOOhfMXmVTpSfrjJvB8uNsB/NLXGss1oI/4Q/z6zQOkJ0Q1E/h4xGCMU1rJ
JzfEY6dTk6jCLGtJUUo+cVnXKnkMceEKkQVj4/pCva49
-----END CERTIFICATE-----`;

interface TestWebSocket {
  once(event: "open", listener: () => void): void;
  once(event: "error", listener: (err: Error) => void): void;
  terminate(): void;
}

type TestWebSocketConstructor = new (url: string, options?: Record<string, unknown>) => TestWebSocket;

const TestWebSocket = createRequire(import.meta.url)("ws") as TestWebSocketConstructor;

async function startWebSocketTarget(
  server: http.Server | https.Server,
): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<Duplex>();
  server.on("upgrade", (req, socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    socket.on("data", () => undefined);
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

async function startConnectProxy(): Promise<{
  url: string;
  count: () => number;
  targets: () => string[];
  close: () => Promise<void>;
}> {
  let connectCount = 0;
  const targets: string[] = [];
  const sockets = new Set<Duplex>();
  const server = http.createServer();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("connect", (req, clientSocket, head) => {
    connectCount++;
    sockets.add(clientSocket);
    clientSocket.once("close", () => sockets.delete(clientSocket));
    clientSocket.on("error", () => undefined);
    const target = String(req.url ?? "");
    targets.push(target);
    const colon = target.lastIndexOf(":");
    const requestedHost = colon > 0 ? target.slice(0, colon).replace(/^\[|\]$/gu, "") : target;
    const port = Number(colon > 0 ? target.slice(colon + 1) : "443");
    const host = requestedHost === "router.example.test" || requestedHost === "localhost." ? "127.0.0.1" : requestedHost;
    const upstream = net.connect({ host, port }, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    sockets.add(upstream);
    upstream.once("close", () => sockets.delete(upstream));
    upstream.on("error", () => clientSocket.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    count: () => connectCount,
    targets: () => [...targets],
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

function connectTestWebSocket(url: string, options: Record<string, unknown> = {}): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const ws = new TestWebSocket(url, {
      maxPayload: 1024 * 1024,
      handshakeTimeout: 3_000,
      headers: { Authorization: "Bearer test" },
      ...options,
    });
    ws.once("open", () => {
      ws.terminate();
      resolve();
    });
    ws.once("error", reject);
  });
}

describe("global service proxy agents for meshcall Router WebSockets", () => {
  it("routes ws/wss connections through the proxy, picks up proxy changes, bypasses direct/no_proxy, and restores hooks", async (t) => {
    const wsTarget = await startWebSocketTarget(http.createServer());
    const wsPort = wsTarget.port;
    const wssTarget = await startWebSocketTarget(
      https.createServer({ key: TEST_TLS_KEY, cert: TEST_TLS_CERT }),
    );
    const wssPort = wssTarget.port;
    const proxy1 = await startConnectProxy();
    const proxy2 = await startConnectProxy();

    const originalHttpRequest = http.request;
    const originalHttpsRequest = https.request;
    const originalHttpGlobalAgent = http.globalAgent;
    const originalHttpsGlobalAgent = https.globalAgent;

    let config: ProxyConfig = { mode: "custom", url: proxy1.url, noProxy: null };
    const release = installGlobalServiceProxyAgents(() => config, {
      systemProxyResolver: async () => ({
        httpUrl: null,
        httpsUrl: null,
        socksUrl: null,
        noProxy: null,
        source: "none",
      }),
    });

    t.after(async () => {
      release();
      await proxy1.close();
      await proxy2.close();
      await wsTarget.close();
      await wssTarget.close();
    });

    try {
      // ws:// and wss:// Router endpoints (same shape as meshcall's createSocket).
      await connectTestWebSocket(`ws://router.example.test:${wsPort}/router`);
      await connectTestWebSocket(`wss://router.example.test:${wssPort}/router`, {
        rejectUnauthorized: false,
      });
      assert.equal(proxy1.count(), 2);
      assert.deepEqual(proxy1.targets(), [
        `router.example.test:${wsPort}`,
        `router.example.test:${wssPort}`,
      ]);

      // Service proxy changes take effect on the next connection.
      config = { mode: "custom", url: proxy2.url, noProxy: null };
      await connectTestWebSocket(`wss://router.example.test:${wssPort}/router`, {
        rejectUnauthorized: false,
      });
      assert.equal(proxy1.count(), 2);
      assert.equal(proxy2.count(), 1);

      // `direct` mode bypasses the proxy and connects straight to the target.
      config = { mode: "direct", url: null, noProxy: null };
      await connectTestWebSocket(`wss://localhost.:${wssPort}/router`, {
        rejectUnauthorized: false,
      });
      assert.equal(proxy2.count(), 1);

      // Custom mode with matching NO_PROXY also bypasses the proxy.
      config = { mode: "custom", url: proxy2.url, noProxy: "localhost." };
      await connectTestWebSocket(`wss://localhost.:${wssPort}/router`, {
        rejectUnauthorized: false,
      });
      assert.equal(proxy2.count(), 1);
    } finally {
      release();
    }

    assert.equal(http.request, originalHttpRequest);
    assert.equal(https.request, originalHttpsRequest);
    assert.equal(http.globalAgent, originalHttpGlobalAgent);
    assert.equal(https.globalAgent, originalHttpsGlobalAgent);
  });
});
