import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_DESKTOP_CHANNEL, getDesktopChannelProfile } from "../src/main/channel.js";
import {
  desktopInstallation,
  desktopV3InstallPath,
  MachineStateStore,
  machineStatePath,
  resolveDesktopExecutablePath,
} from "../src/main/machine-state.js";
import { machineStateLockRecordPath, withMachineStateLock } from "../src/main/machine-state-lock.js";

function listenSilently(): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const holder = net.createServer(() => {});
    holder.once("error", reject);
    holder.listen({ host: "127.0.0.1", port: 0 }, () => resolve(holder));
  });
}

test("withMachineStateLock waits for contended lock, reports busy on timeout, and cleans up on release", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aa-v3-lock-busy-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "connector-runtime.json");
  const record = machineStateLockRecordPath(file);
  const result = await withMachineStateLock(file, async () => {
    const published = JSON.parse(fs.readFileSync(record, "utf8")) as {
      pid: number;
      port: number;
      token: string;
    };
    assert.equal(published.pid, process.pid);
    assert.ok(published.port > 0 && published.token.length > 0);
    await assert.rejects(() => withMachineStateLock(file, () => "raced", { timeoutMs: 200 }), /busy/);
    return "held";
  });
  assert.equal(result, "held");
  assert.equal(fs.existsSync(record), false, "release removes the record it owns");
  assert.equal(await withMachineStateLock(file, () => "written"), "written");
});

test("withMachineStateLock takes over dead or malformed lock records and warns", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aa-v3-lock-stale-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "connector-runtime.json");
  const record = machineStateLockRecordPath(file);
  const stranger = await listenSilently();
  t.after(() => new Promise<void>((resolve) => stranger.close(() => resolve())));
  const port = (stranger.address() as net.AddressInfo).port;
  fs.writeFileSync(
    record,
    JSON.stringify({ version: 1, port, pid: 999_999, token: "stale", startedAt: "2026-01-01T00:00:00.000Z" }),
  );
  const warnings: string[] = [];
  assert.equal(
    await withMachineStateLock(file, () => "written", {
      timeoutMs: 2_000,
      warn: (m) => warnings.push(m),
    }),
    "written",
  );
  assert.deepEqual(warnings, ["Stale local machine record lock taken over (pid 999999)."]);
  assert.equal(fs.existsSync(record), false);

  fs.writeFileSync(record, "{not a record");
  assert.equal(await withMachineStateLock(file, () => "again", { timeoutMs: 2_000 }), "again");
});

test("withMachineStateLock release never removes a lock record replaced by another token", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aa-v3-lock-foreign-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "connector-runtime.json");
  const record = machineStateLockRecordPath(file);
  await withMachineStateLock(file, () => {
    fs.writeFileSync(
      record,
      JSON.stringify({ version: 1, port: 1, pid: 1, token: "intruder", startedAt: "2026-01-01T00:00:00.000Z" }),
    );
  });
  assert.equal((JSON.parse(fs.readFileSync(record, "utf8")) as { token: string }).token, "intruder");
});

test("desktopInstallation and resolveDesktopExecutablePath handle packaged and dev modes across platforms", () => {
  assert.deepEqual(
    desktopInstallation({
      executablePath: "/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere",
      appPath: "/ignored",
      packaged: true,
      platform: "darwin",
    }),
    {
      executablePath: "/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere",
      appPath: "/Applications/Agents Anywhere.app",
      packaged: true,
      platform: "darwin",
      launchArgs: [],
    },
  );
  assert.throws(
    () =>
      desktopInstallation({
        executablePath: "/bin/electron",
        appPath: "/repo",
        packaged: true,
        platform: "darwin",
      }),
    /bundle/,
  );

  assert.deepEqual(
    desktopInstallation({
      executablePath: "C:\\Program Files\\Agents Anywhere\\Agents Anywhere.exe",
      appPath: "C:\\ignored",
      packaged: true,
      platform: "win32",
    }),
    {
      executablePath: "C:\\Program Files\\Agents Anywhere\\Agents Anywhere.exe",
      appPath: "C:\\Program Files\\Agents Anywhere",
      packaged: true,
      platform: "win32",
      launchArgs: [],
    },
  );

  assert.deepEqual(
    desktopInstallation({
      executablePath: "/bin/electron",
      appPath: "/repo/desktop-v3",
      packaged: false,
      platform: "linux",
    }),
    {
      executablePath: "/bin/electron",
      appPath: "/repo/desktop-v3",
      packaged: false,
      platform: "linux",
      launchArgs: ["/repo/desktop-v3"],
    },
  );

  assert.equal(
    resolveDesktopExecutablePath({
      platform: "linux",
      packaged: true,
      execPath: "/tmp/.mount_AA/agents-anywhere",
      env: { APPIMAGE: "/home/user/Applications/AgentsAnywhere.AppImage" },
    }),
    "/home/user/Applications/AgentsAnywhere.AppImage",
  );
  assert.equal(
    resolveDesktopExecutablePath({
      platform: "linux",
      packaged: true,
      execPath: "/opt/AgentsAnywhere/agents-anywhere",
      env: {},
    }),
    "/opt/AgentsAnywhere/agents-anywhere",
  );
  assert.equal(
    resolveDesktopExecutablePath({
      platform: "linux",
      packaged: false,
      execPath: "/repo/node_modules/.bin/electron",
      env: { APPIMAGE: "/ignored/in/dev.AppImage" },
    }),
    "/repo/node_modules/.bin/electron",
  );
});

test("MachineStateStore creates connector-runtime.json on first launch, is idempotent, and preserves existing fields", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aa-v3-machine-state-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = machineStatePath(home);
  const expectedDotDir = getDesktopChannelProfile(DEFAULT_DESKTOP_CHANNEL).dotDirName;
  assert.equal(file, path.join(home, expectedDotDir, "connector-runtime.json"));
  const store = new MachineStateStore(file);

  const installation = desktopInstallation({
    executablePath: process.execPath,
    appPath: home,
    packaged: false,
    platform: process.platform,
  });
  await store.recordInstallation(installation);

  if (process.platform !== "win32") {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  const initial = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  assert.equal(initial.version, 2);
  assert.deepEqual(initial.connectorIds, []);
  const desktop = initial.desktop as Record<string, unknown>;
  assert.equal(desktop.platform, process.platform);
  assert.equal(desktop.packaged, false);
  assert.equal(desktop.executablePath, fs.realpathSync(process.execPath));
  assert.equal(desktop.appPath, fs.realpathSync(home));
  assert.deepEqual(desktop.launchArgs, [fs.realpathSync(home)]);

  const beforeMtime = fs.statSync(file).mtimeMs;
  await store.recordInstallation(installation);
  assert.equal(fs.statSync(file).mtimeMs, beforeMtime, "unchanged metadata must not rewrite file");

  // Preserve connectorIds, runtime, onboarding, legacyMachineMigrated, unknown fields and unknown desktop subfields.
  const runtime = { instanceId: "python-owner", pid: process.pid, kind: "cli", startedAt: "2026-09-08" };
  const onboarding = { completedAt: "2026-09-09T00:00:00.000Z", source: "desktop" };
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 2,
      legacyMachineMigrated: true,
      connectorIds: ["first", "second"],
      runtime,
      onboarding,
      future: true,
      desktop: { extraSubField: "keep-me" },
    }),
  );
  await store.recordInstallation(installation);
  const preserved = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  assert.equal(preserved.version, 2);
  assert.equal(preserved.legacyMachineMigrated, true);
  assert.deepEqual(preserved.connectorIds, ["first", "second"]);
  assert.deepEqual(preserved.runtime, runtime);
  assert.deepEqual(preserved.onboarding, onboarding);
  assert.equal(preserved.future, true);
  assert.equal((preserved.desktop as Record<string, unknown>).extraSubField, "keep-me");
  assert.equal((preserved.desktop as Record<string, unknown>).executablePath, fs.realpathSync(process.execPath));
});

test("MachineStateStore resolves symlinked dev appPath consistently in both appPath and launchArgs", async (t) => {
  if (process.platform === "win32") return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aa-v3-symlink-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const realApp = path.join(root, "real-app");
  const linkApp = path.join(root, "link-app");
  fs.mkdirSync(realApp, { recursive: true });
  fs.symlinkSync(realApp, linkApp);

  const file = machineStatePath(root);
  const store = new MachineStateStore(file);
  const installation = desktopInstallation({
    executablePath: process.execPath,
    appPath: linkApp,
    packaged: false,
    platform: process.platform,
  });
  await store.recordInstallation(installation);
  const saved = JSON.parse(fs.readFileSync(file, "utf8")) as {
    desktop: { appPath: string; launchArgs: string[] };
  };
  assert.equal(saved.desktop.appPath, fs.realpathSync(realApp));
  assert.ok(
    saved.desktop.launchArgs.includes(saved.desktop.appPath),
    "launchArgs must include realpath-resolved appPath so DSH plugin validation succeeds",
  );
});

test("MachineStateStore validates paths, executable permissions, and rejects corrupt or unsupported files without overwriting", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aa-v3-validate-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = machineStatePath(home);
  const store = new MachineStateStore(file);

  await assert.rejects(
    () =>
      store.recordInstallation({
        platform: process.platform,
        appPath: "relative/app",
        executablePath: process.execPath,
        launchArgs: [],
        packaged: false,
      }),
    /absolute/,
  );

  const notExecutable = path.join(home, "not-exec");
  fs.writeFileSync(notExecutable, "echo hi\n", { mode: 0o644 });
  if (process.platform !== "win32") {
    await assert.rejects(() =>
      store.recordInstallation({
        platform: process.platform,
        appPath: home,
        executablePath: notExecutable,
        launchArgs: [home],
        packaged: false,
      }),
    );
  }

  const fakeExe = path.join(home, "not-a-dir");
  fs.writeFileSync(fakeExe, "x");
  await assert.rejects(
    () =>
      store.recordInstallation({
        platform: process.platform,
        appPath: fakeExe,
        executablePath: process.execPath,
        launchArgs: [fakeExe],
        packaged: false,
      }),
    /directory/,
  );

  fs.mkdirSync(path.dirname(file), { recursive: true });
  const unsupported = JSON.stringify({ version: 99, connectorIds: ["keep"] });
  fs.writeFileSync(file, unsupported);
  const valid = desktopInstallation({
    executablePath: process.execPath,
    appPath: home,
    packaged: false,
    platform: process.platform,
  });
  await assert.rejects(() => store.recordInstallation(valid), /Unsupported local Connector record version/);
  assert.equal(fs.readFileSync(file, "utf8"), unsupported, "unsupported version must not be overwritten");

  fs.writeFileSync(file, "{broken json");
  await assert.rejects(() => store.recordInstallation(valid));
  assert.equal(fs.readFileSync(file, "utf8"), "{broken json", "corrupt JSON must not be overwritten");
});

test("MachineStateStore serializes concurrent recordInstallation writes cleanly", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aa-v3-concurrent-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = machineStatePath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 2, connectorIds: ["conn_1"] }));

  const store = new MachineStateStore(file);
  await Promise.all(
    Array.from({ length: 8 }, (_, idx) =>
      store.recordInstallation({
        platform: process.platform,
        appPath: home,
        executablePath: process.execPath,
        launchArgs: [home, `--run-${idx}`],
        packaged: false,
      }),
    ),
  );

  const saved = JSON.parse(fs.readFileSync(file, "utf8")) as {
    version: number;
    connectorIds: string[];
    desktop: { appPath: string; executablePath: string; launchArgs: string[] };
  };
  assert.equal(saved.version, 2);
  assert.deepEqual(saved.connectorIds, ["conn_1"]);
  assert.equal(saved.desktop.executablePath, fs.realpathSync(process.execPath));
  assert.equal(saved.desktop.appPath, fs.realpathSync(home));
});

test("MachineStateStore writes v3 desktop-v3.json with silentLaunchArgs, is idempotent, and protects live packaged installs from dev overwrites", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aa-v3-desktop-install-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const runtimeFile = machineStatePath(home);
  const v3File = desktopV3InstallPath(home);
  const expectedDotDir = getDesktopChannelProfile(DEFAULT_DESKTOP_CHANNEL).dotDirName;
  assert.equal(v3File, path.join(home, expectedDotDir, "desktop-v3.json"));

  // Create a fake packaged executable (and .app bundle layout on macOS).
  const packagedAppRoot =
    process.platform === "darwin"
      ? path.join(home, "Applications", "Agents Anywhere.app")
      : path.join(home, "ProgramFiles", "Agents Anywhere");
  const packagedExe =
    process.platform === "darwin"
      ? path.join(packagedAppRoot, "Contents", "MacOS", "Agents Anywhere")
      : path.join(packagedAppRoot, process.platform === "win32" ? "Agents Anywhere.exe" : "agents-anywhere");
  fs.mkdirSync(path.dirname(packagedExe), { recursive: true });
  fs.writeFileSync(packagedExe, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  const dataDir = path.join(home, ".agents-anywhere", "connector-v3");
  const store = new MachineStateStore(runtimeFile);

  const packagedInstall = desktopInstallation({
    executablePath: packagedExe,
    appPath: "/ignored-for-packaged",
    packaged: true,
    platform: process.platform,
    appId: "dev.agentsanywhere.desktop.v3",
    scheme: "dev.agentsanywhere.desktop.v3",
    version: "3.0.0-beta.3",
    silentLaunchArgs: ["--hidden"],
    dataDir,
  });
  await store.recordInstallation(packagedInstall);

  if (process.platform !== "win32") {
    assert.equal(fs.statSync(v3File).mode & 0o777, 0o600);
  }
  const v3Record = JSON.parse(fs.readFileSync(v3File, "utf8")) as Record<string, unknown>;
  assert.equal(v3Record.v, 1);
  assert.equal(v3Record.appId, "dev.agentsanywhere.desktop.v3");
  assert.equal(v3Record.scheme, "dev.agentsanywhere.desktop.v3");
  assert.equal(v3Record.version, "3.0.0-beta.3");
  assert.equal(v3Record.packaged, true);
  assert.equal(v3Record.executablePath, fs.realpathSync(packagedExe));
  assert.equal(v3Record.appPath, fs.realpathSync(packagedAppRoot));
  assert.deepEqual(v3Record.launchArgs, []);
  assert.deepEqual(v3Record.silentLaunchArgs, ["--hidden"]);
  assert.equal(v3Record.dataDir, path.resolve(dataDir));
  assert.equal(typeof v3Record.updatedAt, "string");

  // Idempotent write must not touch desktop-v3.json mtime even though updatedAt would change.
  const v3Mtime = fs.statSync(v3File).mtimeMs;
  await new Promise((resolve) => setTimeout(resolve, 15));
  await store.recordInstallation(packagedInstall);
  assert.equal(fs.statSync(v3File).mtimeMs, v3Mtime, "unchanged desktop-v3.json must not rewrite");

  // Unpackaged dev run must NOT overwrite a live packaged installation in either file.
  const devAppDir = path.join(home, "dev-desktop-v3");
  fs.mkdirSync(devAppDir, { recursive: true });
  const devInstall = desktopInstallation({
    executablePath: process.execPath,
    appPath: devAppDir,
    packaged: false,
    platform: process.platform,
    appId: "dev.agentsanywhere.desktop.v3",
    scheme: "dev.agentsanywhere.desktop.v3",
    version: "3.0.0-beta.3",
    silentLaunchArgs: ["--hidden"],
    dataDir,
  });
  await store.recordInstallation(devInstall);

  const v3AfterDev = JSON.parse(fs.readFileSync(v3File, "utf8")) as Record<string, unknown>;
  assert.equal(v3AfterDev.packaged, true);
  assert.equal(v3AfterDev.executablePath, fs.realpathSync(packagedExe));

  const runtimeAfterDev = JSON.parse(fs.readFileSync(runtimeFile, "utf8")) as {
    desktop: Record<string, unknown>;
  };
  assert.equal(runtimeAfterDev.desktop.packaged, true);
  assert.equal(runtimeAfterDev.desktop.executablePath, fs.realpathSync(packagedExe));

  // Once the packaged executable is uninstalled (removed from disk), dev run may replace the stale record.
  fs.rmSync(packagedExe, { force: true });
  await store.recordInstallation(devInstall);
  const v3AfterUninstall = JSON.parse(fs.readFileSync(v3File, "utf8")) as Record<string, unknown>;
  assert.equal(v3AfterUninstall.packaged, false);
  assert.equal(v3AfterUninstall.executablePath, fs.realpathSync(process.execPath));
  assert.deepEqual(v3AfterUninstall.launchArgs, [fs.realpathSync(devAppDir)]);
});
