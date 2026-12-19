import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  cleanupTempPreviewDir,
  clearOpenWithCache,
  discoverLinuxOpenWithApps,
  discoverWindowsOpenWithApps,
  listLocalOpenWithApps,
  openLocalPath,
  openLocalPathWithApp,
  openTempPreviewBytes,
  parseAndFilterMacOpenWithApps,
  sanitizeTempPreviewFileName,
  showLocalPathInFolder,
  stripElectronNodeEnv,
  TEMP_PREVIEW_MAX_BYTES,
  validateExistingLocalPath,
} from "../src/main/file-open.js";

test("validateExistingLocalPath rejects relative, URL, NUL, and missing paths", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-dsk-file-open-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "sample.md");
  writeFileSync(file, "# hello\n", "utf8");

  assert.deepEqual(await validateExistingLocalPath(""), { ok: false, error: "invalid_path" });
  assert.deepEqual(await validateExistingLocalPath("https://example.com/a.txt"), { ok: false, error: "invalid_path" });
  assert.deepEqual(await validateExistingLocalPath("file:///etc/hosts"), { ok: false, error: "invalid_path" });
  assert.deepEqual(await validateExistingLocalPath(`${file}\0evil`), { ok: false, error: "invalid_path" });
  assert.deepEqual(await validateExistingLocalPath("relative/path.txt"), { ok: false, error: "path_not_absolute" });
  assert.deepEqual(await validateExistingLocalPath(path.join(dir, "missing.txt")), {
    ok: false,
    error: "path_not_found",
  });

  const fileOk = await validateExistingLocalPath(file);
  assert.equal(fileOk.ok, true);
  if (fileOk.ok) {
    assert.equal(fileOk.value.isFile, true);
    assert.equal(fileOk.value.isDirectory, false);
  }

  const dirOk = await validateExistingLocalPath(dir);
  assert.equal(dirOk.ok, true);
  if (dirOk.ok) {
    assert.equal(dirOk.value.isDirectory, true);
    assert.equal(dirOk.value.isFile, false);
  }
});

test("parseAndFilterMacOpenWithApps orders default first, strips cache/nested helpers, and deduplicates", () => {
  const raw = JSON.stringify([
    { name: "TextEdit", path: "/System/Applications/TextEdit.app", isDefault: false },
    {
      name: "Google Chrome for Testing",
      path: "/Users/alice/Library/Caches/ms-playwright/chromium/Google Chrome for Testing.app",
      isDefault: false,
    },
    {
      name: "Instruments",
      path: "/Applications/Xcode.app/Contents/Applications/Instruments.app",
      isDefault: false,
    },
    { name: "Visual Studio Code", path: "/Applications/Visual Studio Code.app", isDefault: false },
    { name: "Cursor", path: "/Applications/Cursor.app", isDefault: true },
    { name: "Cursor", path: "/Users/alice/Applications/Cursor.app", isDefault: false },
    { name: "Finder", path: "/System/Library/CoreServices/Finder.app", isDefault: false },
  ]);

  const apps = parseAndFilterMacOpenWithApps(raw);
  assert.deepEqual(
    apps.map((a) => ({ name: a.name, isDefault: a.isDefault })),
    [
      { name: "Cursor", isDefault: true },
      { name: "Visual Studio Code", isDefault: false },
      { name: "TextEdit", isDefault: false },
      { name: "Finder", isDefault: false },
    ],
  );
  assert.deepEqual(parseAndFilterMacOpenWithApps("not-json"), []);
});

test("discoverWindowsOpenWithApps filters folders vs file extensions accurately", () => {
  const installed = new Set([
    "C:\\Users\\dev\\AppData\\Local\\Programs\\cursor\\Cursor.exe",
    "C:\\Users\\dev\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe",
    "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe",
    "C:\\Windows\\System32\\notepad.exe",
    "C:\\Windows\\System32\\mspaint.exe",
  ]);
  const env = {
    LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
    PROGRAMFILES: "C:\\Program Files",
    "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
    WINDIR: "C:\\Windows",
  };

  const tsApps = discoverWindowsOpenWithApps({
    ext: ".ts",
    isDirectory: false,
    env,
    exists: (p) => installed.has(p),
  });
  assert.deepEqual(
    tsApps.map((a) => a.name),
    ["Cursor", "Visual Studio Code", "Notepad"],
  );

  const pngApps = discoverWindowsOpenWithApps({
    ext: ".png",
    isDirectory: false,
    env,
    exists: (p) => installed.has(p),
  });
  assert.deepEqual(
    pngApps.map((a) => a.name),
    ["Cursor", "Visual Studio Code", "Paint"],
  );

  const dirApps = discoverWindowsOpenWithApps({
    ext: "",
    isDirectory: true,
    env,
    exists: (p) => installed.has(p),
  });
  assert.deepEqual(
    dirApps.map((a) => a.name),
    ["Cursor", "Visual Studio Code", "Windows Terminal"],
  );
});

test("discoverLinuxOpenWithApps returns editors and excludes non-folder editors for dirs", () => {
  const installed = new Set(["/usr/bin/code", "/usr/bin/gedit"]);
  assert.deepEqual(
    discoverLinuxOpenWithApps({ isDirectory: false, exists: (p) => installed.has(p) }).map((a) => a.name),
    ["Visual Studio Code", "Text Editor"],
  );
  assert.deepEqual(
    discoverLinuxOpenWithApps({ isDirectory: true, exists: (p) => installed.has(p) }).map((a) => a.name),
    ["Visual Studio Code"],
  );
});

test("openLocalPath, showLocalPathInFolder, and openLocalPathWithApp honor validation and cancelation", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-dsk-file-act-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "notes.txt");
  writeFileSync(file, "hi", "utf8");

  const opened: string[] = [];
  const revealed: string[] = [];

  const openRes = await openLocalPath(file, {
    shellOpenPath: async (p) => {
      opened.push(p);
      return "";
    },
  });
  assert.deepEqual(openRes, { ok: true });
  assert.deepEqual(opened, [path.resolve(file)]);

  const openErr = await openLocalPath(file, {
    shellOpenPath: async () => "No application registered",
  });
  assert.deepEqual(openErr, { ok: false, error: "No application registered" });

  const revealRes = await showLocalPathInFolder(dir, {
    shellShowItemInFolder: (p) => revealed.push(p),
  });
  assert.deepEqual(revealRes, { ok: true });
  assert.deepEqual(revealed, [path.resolve(dir)]);

  // Canceled app chooser dialog returns { ok: true, canceled: true } without error.
  const canceled = await openLocalPathWithApp(file, null, {
    platform: "darwin",
    shellOpenPath: async () => "",
    shellShowItemInFolder: () => {},
    chooseApplicationDialog: async () => null,
  });
  assert.deepEqual(canceled, { ok: true, canceled: true });

  // Non-existent explicit app path is rejected.
  const badApp = await openLocalPathWithApp(file, path.join(dir, "Missing.app"), {
    platform: "darwin",
    shellOpenPath: async () => "",
    shellShowItemInFolder: () => {},
  });
  assert.deepEqual(badApp, { ok: false, error: "app_not_found" });

  // Child env strips ELECTRON_RUN_AS_NODE.
  const stripped = stripElectronNodeEnv({ ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin" });
  assert.equal("ELECTRON_RUN_AS_NODE" in stripped, false);
  assert.equal(stripped.PATH, "/usr/bin");
});

test("listLocalOpenWithApps returns real macOS apps when running on darwin and caches results", async (t) => {
  if (process.platform !== "darwin") return;
  clearOpenWithCache();
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-dsk-mac-ow-"));
  t.after(() => {
    clearOpenWithCache();
    rmSync(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, "readme.txt");
  writeFileSync(file, "hello", "utf8");

  const apps = await listLocalOpenWithApps(file);
  assert.ok(apps.length > 0, "expected macOS NSWorkspace to discover at least one app for .txt");
  assert.ok(
    apps.some((a) => a.path.endsWith(".app")),
    "discovered macOS apps should point to .app bundles",
  );
  // Cached second call should return identical array reference.
  const cached = await listLocalOpenWithApps(file);
  assert.equal(cached, apps);
});

test("sanitizeTempPreviewFileName and openTempPreviewBytes restrict temp files strictly to bounded PDFs", async (t) => {
  assert.equal(sanitizeTempPreviewFileName("report.pdf"), "report.pdf");
  assert.equal(sanitizeTempPreviewFileName("../../secret/Q1:2026*.PDF"), "Q1_2026_.pdf");
  assert.equal(sanitizeTempPreviewFileName("..hidden.pdf"), "hidden.pdf");
  assert.equal(sanitizeTempPreviewFileName("evil.html"), null);
  assert.equal(sanitizeTempPreviewFileName("payload.exe"), null);
  assert.equal(sanitizeTempPreviewFileName("script.sh"), null);
  assert.equal(sanitizeTempPreviewFileName(""), null);

  const tempBase = mkdtempSync(path.join(os.tmpdir(), "aa-dsk-temp-prev-"));
  t.after(() => rmSync(tempBase, { recursive: true, force: true }));

  const opened: string[] = [];
  const pdfBytes = new TextEncoder().encode("%PDF-1.4\n%%EOF\n");
  const okRes = await openTempPreviewBytes("invoice.pdf", pdfBytes, {
    tempBaseDir: tempBase,
    shellOpenPath: async (p) => {
      opened.push(p);
      return "";
    },
  });
  assert.deepEqual(okRes, { ok: true });
  assert.equal(opened.length, 1);
  assert.ok(opened[0]!.endsWith(`${path.sep}invoice.pdf`));
  assert.deepEqual(new Uint8Array(readFileSync(opened[0]!)), pdfBytes);

  // Rejects non-PDF, empty, and oversized payloads.
  assert.deepEqual(
    await openTempPreviewBytes("index.html", new TextEncoder().encode("<h1>x</h1>"), {
      tempBaseDir: tempBase,
      shellOpenPath: async () => "",
    }),
    { ok: false, error: "unsupported_preview_type" },
  );
  assert.deepEqual(
    await openTempPreviewBytes("empty.pdf", new Uint8Array(0), {
      tempBaseDir: tempBase,
      shellOpenPath: async () => "",
    }),
    { ok: false, error: "empty_preview" },
  );
  assert.deepEqual(
    await openTempPreviewBytes("huge.pdf", new Uint8Array(TEMP_PREVIEW_MAX_BYTES + 1), {
      tempBaseDir: tempBase,
      shellOpenPath: async () => "",
    }),
    { ok: false, error: "preview_too_large" },
  );

  cleanupTempPreviewDir(tempBase);
  assert.equal(existsSync(opened[0]!), false);
});
