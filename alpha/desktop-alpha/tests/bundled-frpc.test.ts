import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  resolveBundledFrpcPath,
  resolveBundledNodeBinPath,
  resolveBundledOrchesEntryPath,
} from "../src/main/paths.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..", "..");

test("resolveBundledFrpcPath prefers packaged Resources on packaged builds and build/connector over node_modules in dev", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "aa-dsk-frpc-path-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const resourcesPath = path.join(root, "Resources");
  const appRoot = path.join(root, "app");

  // Packaged macOS arm64
  const packagedMac = path.join(
    resourcesPath,
    "connector",
    "node_modules",
    "@corsair-dev",
    "frpc-darwin-arm64",
    "frpc",
  );
  mkdirSync(path.dirname(packagedMac), { recursive: true });
  writeFileSync(packagedMac, "stub");
  assert.equal(
    resolveBundledFrpcPath({
      isPackaged: true,
      resourcesPath,
      appRoot,
      platform: "darwin",
      arch: "arm64",
    }),
    packagedMac,
  );
  // Missing sibling arch returns null
  assert.equal(
    resolveBundledFrpcPath({
      isPackaged: true,
      resourcesPath,
      appRoot,
      platform: "darwin",
      arch: "x64",
    }),
    null,
  );

  // Dev Windows x64: falls back to desktop-v3/node_modules when build/connector is absent
  const devNodeModulesWin = path.join(
    appRoot,
    "node_modules",
    "@corsair-dev",
    "frpc-win32-x64",
    "frpc.exe",
  );
  mkdirSync(path.dirname(devNodeModulesWin), { recursive: true });
  writeFileSync(devNodeModulesWin, "stub");
  assert.equal(
    resolveBundledFrpcPath({
      isPackaged: false,
      resourcesPath,
      appRoot,
      platform: "win32",
      arch: "x64",
    }),
    devNodeModulesWin,
  );

  // Dev prefers staged build/connector over raw node_modules when both exist
  const devBundledWin = path.join(
    appRoot,
    "build",
    "connector",
    "node_modules",
    "@corsair-dev",
    "frpc-win32-x64",
    "frpc.exe",
  );
  mkdirSync(path.dirname(devBundledWin), { recursive: true });
  writeFileSync(devBundledWin, "stub");
  assert.equal(
    resolveBundledFrpcPath({
      isPackaged: false,
      resourcesPath,
      appRoot,
      platform: "win32",
      arch: "x64",
    }),
    devBundledWin,
  );
});

test("installed @corsair-dev/frpc binary for current platform executes --version and validates preview TOML", (t) => {
  if (
    !["darwin", "linux", "win32"].includes(process.platform) ||
    !["arm64", "x64"].includes(process.arch)
  ) {
    return;
  }
  const found = resolveBundledFrpcPath({
    isPackaged: false,
    resourcesPath: path.join(DESKTOP_ROOT, "resources"),
    appRoot: DESKTOP_ROOT,
  });
  assert.ok(found, `expected bundled frpc binary under ${DESKTOP_ROOT}`);

  const tmp = mkdtempSync(path.join(os.tmpdir(), "aa-dsk-frpc-exec-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const binCopy = path.join(tmp, process.platform === "win32" ? "frpc.exe" : "frpc");
  copyFileSync(found, binCopy);
  if (process.platform !== "win32") chmodSync(binCopy, 0o755);

  const ver = spawnSync(binCopy, ["--version"], { encoding: "utf8", timeout: 10_000 });
  assert.equal(ver.status, 0, `frpc --version failed: ${ver.stderr ?? ""}`);
  assert.match((ver.stdout ?? "").trim(), /^\d+\.\d+\.\d+/);

  const tomlPath = path.join(tmp, "frpc.toml");
  writeFileSync(
    tomlPath,
    [
      'serverAddr = "127.0.0.1"',
      "serverPort = 7000",
      "loginFailExit = true",
      "",
      "[transport.tls]",
      "enable = true",
      "",
      "[metadatas]",
      'preview_id = "pv_smoke"',
      'preview_ticket = "ticket_smoke"',
      "",
      "[[proxies]]",
      'name = "preview-pv_smoke"',
      'type = "http"',
      'localIP = "127.0.0.1"',
      "localPort = 3000",
      'subdomain = "pv-smoke"',
      "",
    ].join("\n"),
    "utf8",
  );
  const check = spawnSync(binCopy, ["verify", "-c", tomlPath], { encoding: "utf8", timeout: 10_000 });
  assert.equal(check.status, 0, `frpc verify failed: ${check.stdout ?? ""}${check.stderr ?? ""}`);
});

test("resolveBundledNodeBinPath and resolveBundledOrchesEntryPath resolve packaged, dev, and env overrides", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "aa-dsk-node-path-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const resourcesPath = path.join(root, "Resources");
  const appRoot = path.join(root, "app");

  const packagedNode = path.join(resourcesPath, "connector", "bin", "node-darwin-arm64");
  const packagedOrches = path.join(resourcesPath, "connector", "dist", "src", "orches-bundle.mjs");
  mkdirSync(path.dirname(packagedNode), { recursive: true });
  mkdirSync(path.dirname(packagedOrches), { recursive: true });
  writeFileSync(packagedNode, "stub");
  writeFileSync(packagedOrches, "stub");

  assert.equal(
    resolveBundledNodeBinPath({
      isPackaged: true,
      resourcesPath,
      appRoot,
      platform: "darwin",
      arch: "arm64",
      env: {},
    }),
    packagedNode,
  );
  assert.equal(
    resolveBundledNodeBinPath({
      isPackaged: true,
      resourcesPath,
      appRoot,
      platform: "darwin",
      arch: "x64",
      env: {},
    }),
    null,
  );
  assert.equal(
    resolveBundledOrchesEntryPath({
      isPackaged: true,
      resourcesPath,
      appRoot,
      env: {},
    }),
    packagedOrches,
  );

  // Explicit env overrides take top precedence
  const customNode = path.join(root, "custom-node");
  const customOrches = path.join(root, "custom-orches.mjs");
  writeFileSync(customNode, "stub");
  writeFileSync(customOrches, "stub");
  assert.equal(
    resolveBundledNodeBinPath({
      isPackaged: false,
      resourcesPath,
      appRoot,
      platform: "darwin",
      arch: "arm64",
      env: { AA_BUNDLED_NODE_BIN: customNode },
    }),
    customNode,
  );
  assert.equal(
    resolveBundledOrchesEntryPath({
      isPackaged: false,
      resourcesPath,
      appRoot,
      env: { AA_ORCHES_ENTRY: customOrches },
    }),
    customOrches,
  );
});
