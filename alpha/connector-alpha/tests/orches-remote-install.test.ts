import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createDeferred, makeTempDir } from "./_helpers/test-helpers.js";

import { contractWarnings, LocalRouter, Mesh, MeshCallError } from "meshcall";

import {
  buildWindowsReadUserPathScript,
  buildWindowsUserPathScript,
  getOrchesSetupStatus,
  orchesCliOnPath,
  hasActivePathEntryInProfile,
  installOrchesCli,
  installOrchesSkillsOnHost,
  isManagedOrchesShim,
  renderPosixOrchesShim,
  renderWindowsOrchesShim,
  uninstallOrchesCli,
  windowsPathContainsDir,
  type OrchesCliInstallResponse,
  type OrchesSetupStatus,
  type OrchesSkillInstallResponse,
} from "../src/cli/orches-installer.js";
import {
  deviceNavLink,
  formatDevices,
  formatSessionTranscript,
  formatSessions,
  sessionNavLink,
} from "../src/cli/orches-format.js";
import { ORCHES_SKILL_TARGETS } from "../src/cli/orches-skill.js";
import { DEFAULT_APP_CHANNEL, getChannelProfile } from "../src/common/channel.js";
import { inheritedEnv } from "../src/common/child-env.js";
import {
  DeviceGate,
  isCollaboratorMethodAllowed,
  isLanDirectMethodAllowed,
  isLanRelayTargetMethodAllowed,
} from "../src/security/device-gate.js";
import { DeviceService } from "../src/services/device-service.js";
import { StateDb } from "../src/storage/state-db.js";

const DEFAULT_CHANNEL_PROFILE = getChannelProfile(DEFAULT_APP_CHANNEL);
const [DEFAULT_ORCHES_CMD, DEFAULT_CONNECTOR_CMD] = DEFAULT_CHANNEL_PROFILE.cliCommandNames;

for (const platform of ["linux", "win32"] as const) {
  test(`running host discovers a managed ${platform} shim after install and after Desktop setup`, async (t) => {
    const homeDir = makeTempDir(t, "aa-orches-host-");
    const binDir = path.join(homeDir, ".local", "bin");
    const orchesBin = path.join(homeDir, "orches-bin");
    writeFileSync(orchesBin, "#!/bin/sh\necho ready\n", { mode: 0o755 });
    const opts = {
      platform, homeDir, binDirOverride: binDir, cliEntry: null, orchesBin,
      channel: DEFAULT_APP_CHANNEL, skipWindowsRegistry: true,
    };
    const original = process.env;
    t.after(() => { process.env = original; });
    const key = platform === "win32" ? "Path" : "PATH";
    const previous = path.join(homeDir, "old-bin");
    process.env = { ...original, SHELL: "/bin/zsh" };
    delete process.env.PATH;
    delete process.env.Path;
    process.env[key] = previous;
    assert.equal(await orchesCliOnPath(opts), false);

    const installed = await installOrchesCli(opts);
    assert.equal(installed.ok, true, installed.error ?? "");
    assert.equal(installed.status.in_path, true);
    const expected = [binDir, previous].join(platform === "win32" ? ";" : ":");
    assert.equal(inheritedEnv()[key], expected);
    assert.equal(await orchesCliOnPath(opts), true);
    if (platform === "linux" && process.platform !== "win32") {
      assert.equal(execFileSync(DEFAULT_ORCHES_CMD, [], { env: inheritedEnv(), encoding: "utf8" }).trim(), "ready");
    }

    // Desktop installed the shim outside this host. Only the profile / registry knows the directory.
    process.env[key] = previous;
    await getOrchesSetupStatus({ ...opts, env: { ...process.env } });
    assert.equal(process.env[key], previous, "an injected env must leave the host untouched");
    if (platform === "win32") {
      await getOrchesSetupStatus({ ...opts, skipWindowsRegistry: false, windowsUserPathChecker: () => false });
      assert.equal(process.env[key], previous, "a shim alone does not configure the user PATH");
    }
    const status = await getOrchesSetupStatus(opts);
    assert.equal(status.in_path, true);
    await getOrchesSetupStatus(opts);
    assert.equal(process.env[key], expected, "repeated checks must not duplicate PATH entries");
    assert.equal(await orchesCliOnPath(opts), true);

    await uninstallOrchesCli(opts);
    process.env[key] = previous;
    await getOrchesSetupStatus(opts);
    assert.equal(process.env[key], previous, "no PATH injection when the shim is missing");
    assert.equal(await orchesCliOnPath(opts), false);
  });
}

test("Orches presence resolves a later executable even while an earlier PATH mount hangs", { timeout: 3000 }, async (t) => {
  const root = makeTempDir(t, "aa-orches-probe-");
  const slow = path.join(root, "network");
  const pending = createDeferred();
  const stat = fs.stat;
  t.mock.method(fs, "stat", async (file: string) => {
    if (path.dirname(file) === slow) await pending.promise;
    return stat(file);
  });
  t.after(() => pending.resolve());
  writeFileSync(path.join(root, DEFAULT_ORCHES_CMD), "#!/bin/sh\n", { mode: 0o755 });
  const env = { PATH: [slow, root].join(":") };
  assert.equal(await orchesCliOnPath({ env, platform: "linux" }), true);
});

test("orches-installer installs, updates, uninstalls POSIX shims, syncs skills, and respects external PATH binaries", async (t) => {
  const root = makeTempDir(t, "aa-orches-installer-");
  const homeDir = path.join(root, "home");
  const binDir = path.join(root, "bin");
  const cliEntry = path.join(root, "cli.js");
  const orchesBin = path.join(root, "orches-bin");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
  writeFileSync(cliEntry, "#!/usr/bin/env node\n", "utf8");
  writeFileSync(orchesBin, "#!/bin/sh\necho ok\n", "utf8");
  chmodSync(orchesBin, 0o755);

  const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" };
  const opts = {
    execPath: "/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere",
    cliEntry,
    orchesBin,
    useElectronNode: true,
    platform: "darwin" as const,
    homeDir,
    env,
    binDirOverride: binDir,
  };

  const before = await getOrchesSetupStatus(opts);
  assert.equal(before.cli_installed, false);
  assert.equal(before.cli_managed, false);
  assert.equal(before.can_install_cli, true);
  assert.equal(before.host_kind, "desktop");
  assert.equal(before.skill_targets.find((s) => s.id === "claude")?.detected, true);
  assert.equal(before.skill_targets.find((s) => s.id === "claude")?.installed, false);

  const installed = await installOrchesCli(opts);
  assert.equal(installed.ok, true);
  assert.equal(installed.status.cli_installed, true);
  assert.equal(installed.status.cli_managed, true);
  assert.equal(installed.status.cli_up_to_date, true);
  assert.equal(installed.status.needs_shell_restart, true);
  assert.equal(installed.updated_shell_profile, path.join(homeDir, ".zshrc"));
  assert.ok(
    readFileSync(path.join(binDir, DEFAULT_ORCHES_CMD), "utf8").includes(
      `Managed by ${DEFAULT_CHANNEL_PROFILE.cliManagedMarker} Desktop`,
    ),
  );
  assert.ok(readFileSync(path.join(binDir, DEFAULT_ORCHES_CMD), "utf8").includes(orchesBin));
  assert.ok(readFileSync(path.join(binDir, DEFAULT_CONNECTOR_CMD), "utf8").includes("ELECTRON_RUN_AS_NODE=1"));

  const skillRes = await installOrchesSkillsOnHost(opts);
  assert.equal(skillRes.ok, true);
  assert.ok(skillRes.entries.some((e) => e.id === "agents" && e.status === "installed"));
  assert.ok(skillRes.entries.some((e) => e.id === "claude" && e.status === "installed"));
  assert.equal(skillRes.status.skill_targets.find((s) => s.id === "claude")?.up_to_date, true);

  const uninstalled = await uninstallOrchesCli(opts);
  assert.equal(uninstalled.ok, true);
  assert.equal(uninstalled.status.cli_installed, false);
  assert.equal(existsSync(path.join(binDir, DEFAULT_ORCHES_CMD)), false);
  assert.equal(existsSync(path.join(binDir, DEFAULT_CONNECTOR_CMD)), false);

  // External binary already on PATH is detected as ready and never overwritten.
  const extBinDir = path.join(root, "ext-bin");
  mkdirSync(extBinDir, { recursive: true });
  const extOrches = path.join(extBinDir, DEFAULT_ORCHES_CMD);
  writeFileSync(extOrches, "#!/bin/sh\necho external\n", "utf8");
  chmodSync(extOrches, 0o755);

  const extOpts = {
    ...opts,
    env: { PATH: `${extBinDir}:/usr/bin`, SHELL: "/bin/zsh" },
  };
  assert.equal(await orchesCliOnPath(extOpts), true);
  assert.equal(await orchesCliOnPath({ ...extOpts, env: { PATH: "" } }), false);
  assert.equal(await orchesCliOnPath({ ...extOpts, channel: DEFAULT_ORCHES_CMD === "orches" ? "alpha" : "release" }), false);
  chmodSync(extOrches, 0o644);
  assert.equal(await orchesCliOnPath(extOpts), false);
  chmodSync(extOrches, 0o755);
  const extStatus = await getOrchesSetupStatus(extOpts);
  assert.equal(extStatus.cli_installed, true);
  assert.equal(extStatus.cli_managed, false);
  assert.equal(extStatus.cli_up_to_date, true);
  assert.equal(extStatus.orches_command.external_path, extOrches);

  const extInstall = await installOrchesCli(extOpts);
  assert.equal(extInstall.ok, true);
  assert.equal(readFileSync(extOrches, "utf8"), "#!/bin/sh\necho external\n");
});

test("DeviceService remote Orches setup RPCs enforce owner-only ACL, reject collaborators/MCP/invalid targets, and allow LAN", async (t) => {
  // ACL contract assertions
  for (const method of [
    "get_orches_setup_status",
    "install_orches_cli",
    "uninstall_orches_cli",
    "install_orches_skills",
  ]) {
    assert.equal(isCollaboratorMethodAllowed("aa.v3.Device", method), false, `collaborator must not call ${method}`);
    assert.equal(isLanDirectMethodAllowed("aa.v3.Device", method), true, `LAN direct owner should call ${method}`);
    assert.equal(isLanRelayTargetMethodAllowed("aa.v3.Device", method), true, `LAN 1-hop owner should call ${method}`);
  }
  assert.equal(contractWarnings(DeviceService).length, 0);

  const root = makeTempDir(t, "aa-device-orches-rpc-");
  const homeDir = path.join(root, "home");
  const binDir = path.join(root, "bin");
  const cliEntry = path.join(root, "cli.js");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
  writeFileSync(cliEntry, "#!/usr/bin/env node\n", "utf8");

  const stateDb = new StateDb(path.join(root, "state.db"));
  t.after(() => stateDb.close());

  let activeRole: "owner" | "collaborator" = "owner";
  let activeKind: "remote_plain_client" | "mcp" | "control_plane" = "remote_plain_client";

  const cliChecks: Promise<boolean>[] = [];
  const env = { PATH: binDir, SHELL: "/bin/bash" };
  const deviceService = new DeviceService({
    onOrchesCliChecked: () => { cliChecks.push(orchesCliOnPath({ env, platform: "linux" })); },
    stateDb,
    dataDir: root,
    resolveCaller: () => ({
      kind: activeKind,
      role: activeRole,
      surface: "remote",
      principal: "user:u1/client:c1",
      clientId: "c1",
    }),
    getOrchesInstallerOptions: () => ({
      execPath: process.execPath,
      cliEntry,
      orchesBin: null,
      useElectronNode: false,
      platform: "linux",
      homeDir,
      env,
      binDirOverride: binDir,
    }),
  });

  const instanceId = "dev-remote-orches";
  await using router = await LocalRouter.start({ host: "127.0.0.1", port: 0 });
  const serverMesh = new Mesh(router).mount(deviceService, {
    instanceId,
    accessLog: false,
    strict: true,
  });
  await using _serving = await serverMesh.startServing({
    instanceId,
    accessLog: false,
    strict: true,
  });
  await using clientMesh = await Mesh.connect(router);

  const call = <Req, Res>(method: string, req: Req) =>
    clientMesh.unary<Req, Res>("aa.v3.Device", method, req, { instance: instanceId });

  // 1. Owner can inspect, install CLI, install skills, and uninstall CLI over RPC.
  const s0 = await call<Record<string, never>, OrchesSetupStatus>("get_orches_setup_status", {});
  assert.equal(s0.cli_installed, false);
  assert.equal(s0.host_kind, "cli");
  assert.equal(await cliChecks[0], false);

  const cliRes = await call<Record<string, never>, OrchesCliInstallResponse>("install_orches_cli", {});
  assert.equal(cliRes.ok, true);
  assert.equal(cliRes.status.cli_installed, true);
  assert.equal(cliRes.status.cli_managed, true);
  assert.equal(await cliChecks[1], true);
  assert.ok(!readFileSync(path.join(binDir, DEFAULT_ORCHES_CMD), "utf8").includes("ELECTRON_RUN_AS_NODE"));

  const skillRes = await call<{ targets?: string[] }, OrchesSkillInstallResponse>("install_orches_skills", {});
  assert.equal(skillRes.ok, true);
  assert.ok(skillRes.entries.some((e) => e.id === "codex" && e.status === "installed"));

  // Unknown skill target is rejected with invalid_argument (never touches arbitrary paths).
  await assert.rejects(
    () => call("install_orches_skills", { targets: ["../evil"] }),
    (err: unknown) => err instanceof MeshCallError && err.code === "invalid_argument",
  );

  // 2. Collaborator is strictly forbidden from all 4 RPCs.
  activeRole = "collaborator";
  await assert.rejects(
    () => call("get_orches_setup_status", {}),
    (err: unknown) => err instanceof MeshCallError && err.code === "permission_denied",
  );
  await assert.rejects(
    () => call("install_orches_cli", {}),
    (err: unknown) => err instanceof MeshCallError && err.code === "permission_denied",
  );
  await assert.rejects(
    () => call("install_orches_skills", {}),
    (err: unknown) => err instanceof MeshCallError && err.code === "permission_denied",
  );
  await assert.rejects(
    () => call("uninstall_orches_cli", {}),
    (err: unknown) => err instanceof MeshCallError && err.code === "permission_denied",
  );

  // 3. MCP and control_plane callers are also strictly forbidden.
  activeRole = "owner";
  activeKind = "mcp";
  await assert.rejects(
    () => call("install_orches_cli", {}),
    (err: unknown) => err instanceof MeshCallError && err.code === "permission_denied",
  );
  activeKind = "control_plane";
  await assert.rejects(
    () => call("get_orches_setup_status", {}),
    (err: unknown) => err instanceof MeshCallError && err.code === "permission_denied",
  );

  // 4. Owner can cleanly uninstall the managed CLI shim over RPC.
  activeKind = "remote_plain_client";
  const uninstallRes = await call<Record<string, never>, OrchesCliInstallResponse>("uninstall_orches_cli", {});
  assert.equal(uninstallRes.ok, true);
  assert.equal(uninstallRes.status.cli_installed, false);
  assert.equal(uninstallRes.status.cli_managed, false);
  assert.deepEqual(await Promise.all(cliChecks), [false, true, false]);

  // Keep DeviceGate referenced to ensure collaborator ACL contract stays aligned.
  assert.equal(typeof DeviceGate, "function");
});

test("orches-installer preserves >64KiB profiles, enforces 1 MiB cap, and respects fish/bash shell profile selection", async (t) => {
  const root = makeTempDir(t, "aa-orches-profiles-");
  const homeDir = path.join(root, "home");
  const binDir = path.join(homeDir, ".local", "bin");
  const cliEntry = path.join(root, "cli.js");
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(cliEntry, "#!/usr/bin/env node\n", "utf8");

  // 1. >64 KiB .zshrc with a commented-out binDir is appended losslessly (never truncated!).
  const zshrcPath = path.join(homeDir, ".zshrc");
  const largePrefix = `# commented $HOME/.local/bin\n${"# keep-user-config\n".repeat(3800)}`;
  assert.ok(Buffer.byteLength(largePrefix, "utf8") > 65_536);
  writeFileSync(zshrcPath, largePrefix, "utf8");

  const installRes = await installOrchesCli({
    execPath: process.execPath,
    cliEntry,
    orchesBin: null,
    useElectronNode: false,
    platform: "darwin",
    homeDir,
    env: { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" },
    binDirOverride: binDir,
  });
  assert.equal(installRes.ok, true);
  assert.equal(installRes.updated_shell_profile, zshrcPath);
  const afterZshrc = readFileSync(zshrcPath, "utf8");
  assert.ok(afterZshrc.startsWith(largePrefix), "Original >64 KiB .zshrc content must be preserved byte-for-byte");
  assert.ok(afterZshrc.includes(`# >>> ${DEFAULT_CHANNEL_PROFILE.cliPathMarker} >>>`));
  assert.ok(afterZshrc.includes('export PATH="$HOME/.local/bin:$PATH"'));

  // 2. Fish shell never writes .zshrc; Bash preserves existing .profile instead of creating .bash_profile.
  const fishHome = path.join(root, "fish-home");
  mkdirSync(fishHome, { recursive: true });
  const fishRes = await installOrchesCli({
    execPath: process.execPath,
    cliEntry,
    orchesBin: null,
    useElectronNode: false,
    platform: "linux",
    homeDir: fishHome,
    env: { PATH: "/usr/bin:/bin", SHELL: "/usr/bin/fish" },
    binDirOverride: path.join(fishHome, ".local", "bin"),
  });
  assert.equal(fishRes.ok, true);
  assert.equal(fishRes.updated_shell_profile, null);
  assert.equal(existsSync(path.join(fishHome, ".zshrc")), false);
  assert.ok(fishRes.status.path_export_line.startsWith("fish_add_path "));

  const bashHome = path.join(root, "bash-home");
  mkdirSync(bashHome, { recursive: true });
  writeFileSync(path.join(bashHome, ".profile"), "# user profile\n", "utf8");
  const bashRes = await installOrchesCli({
    execPath: process.execPath,
    cliEntry,
    orchesBin: null,
    useElectronNode: false,
    platform: "linux",
    homeDir: bashHome,
    env: { PATH: "/usr/bin:/bin", SHELL: "/bin/bash" },
    binDirOverride: path.join(bashHome, ".local", "bin"),
  });
  assert.equal(bashRes.ok, true);
  assert.equal(bashRes.updated_shell_profile, path.join(bashHome, ".profile"));
  assert.equal(existsSync(path.join(bashHome, ".bash_profile")), false);

  // 3. Symlinked .zshrc fails explicitly and keeps cli_up_to_date=false until replaced with regular file.
  const retryHome = path.join(root, "retry-home");
  const retryBinDir = path.join(retryHome, ".local", "bin");
  mkdirSync(retryHome, { recursive: true });
  const zshrcTarget = path.join(root, "real-zshrc");
  writeFileSync(zshrcTarget, "# untouched\n", "utf8");
  symlinkSync(zshrcTarget, path.join(retryHome, ".zshrc"));
  const retryOpts = {
    execPath: process.execPath,
    cliEntry,
    orchesBin: null,
    useElectronNode: false,
    platform: "darwin" as const,
    homeDir: retryHome,
    env: { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" },
    binDirOverride: retryBinDir,
  };
  const failedProfileRes = await installOrchesCli(retryOpts);
  assert.equal(failedProfileRes.ok, false);
  assert.match(failedProfileRes.error ?? "", /non-regular shell profile/i);
  assert.equal(failedProfileRes.status.cli_installed, true);
  assert.equal(failedProfileRes.status.cli_up_to_date, false, "Failed profile write must keep cli_up_to_date=false so retry runs install_orches_cli again");
  rmSync(path.join(retryHome, ".zshrc"));
  writeFileSync(path.join(retryHome, ".zshrc"), 'alias runner="$HOME/.local/bin/helper"\n', "utf8");
  const retryOk = await installOrchesCli(retryOpts);
  assert.equal(retryOk.ok, true);
  assert.equal(retryOk.status.cli_up_to_date, true);
  assert.ok(readFileSync(path.join(retryHome, ".zshrc"), "utf8").includes('export PATH="$HOME/.local/bin:$PATH"'));

  // 4. Exact 1 MiB profile is rejected BEFORE appending so we never write past the 1 MiB read cap.
  const capHome = path.join(root, "cap-1mib-home");
  const capBinDir = path.join(capHome, ".local", "bin");
  mkdirSync(capHome, { recursive: true });
  const exact1MiB = `${"#".repeat(1024 * 1024 - 1)}\n`;
  assert.equal(Buffer.byteLength(exact1MiB, "utf8"), 1024 * 1024);
  const capZshrc = path.join(capHome, ".zshrc");
  writeFileSync(capZshrc, exact1MiB, "utf8");
  const capRes = await installOrchesCli({
    execPath: process.execPath,
    cliEntry,
    orchesBin: null,
    useElectronNode: false,
    platform: "darwin",
    homeDir: capHome,
    env: { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" },
    binDirOverride: capBinDir,
  });
  assert.equal(capRes.ok, false);
  assert.match(capRes.error ?? "", /exceed 1 MiB/i);
  assert.equal(readFileSync(capZshrc, "utf8").length, 1024 * 1024, "1 MiB profile must not be mutated past read limit");
});

test("orches-installer enforces shim/symlink/hardlink/FIFO safety and restores +x on managed shims", async (t) => {
  const root = makeTempDir(t, "aa-orches-safety-");
  const homeDir = path.join(root, "home");
  const binDir = path.join(homeDir, ".local", "bin");
  const cliEntry = path.join(root, "cli.js");
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(cliEntry, "#!/usr/bin/env node\n", "utf8");

  // 1. Non-executable managed shim reports up_to_date=false and reinstall restores +x.
  const initInstall = await installOrchesCli({
    execPath: process.execPath,
    cliEntry,
    orchesBin: null,
    useElectronNode: false,
    platform: "darwin",
    homeDir,
    env: { PATH: `${binDir}:/usr/bin:/bin`, SHELL: "/bin/zsh" },
    binDirOverride: binDir,
  });
  assert.equal(initInstall.ok, true);
  chmodSync(path.join(binDir, DEFAULT_ORCHES_CMD), 0o644);
  const nonExecStatus = await getOrchesSetupStatus({
    execPath: process.execPath,
    cliEntry,
    orchesBin: null,
    useElectronNode: false,
    platform: "darwin",
    homeDir,
    env: { PATH: `${binDir}:/usr/bin:/bin`, SHELL: "/bin/zsh" },
    binDirOverride: binDir,
  });
  assert.equal(nonExecStatus.orches_command.managed, true);
  assert.equal(nonExecStatus.orches_command.up_to_date, false);
  const repaired = await installOrchesCli({
    execPath: process.execPath,
    cliEntry,
    orchesBin: null,
    useElectronNode: false,
    platform: "darwin",
    homeDir,
    env: { PATH: `${binDir}:/usr/bin:/bin`, SHELL: "/bin/zsh" },
    binDirOverride: binDir,
  });
  assert.equal(repaired.ok, true);
  assert.equal(repaired.status.orches_command.up_to_date, true);

  // 2. User script mentioning marker in a comment, symlink, or non-executable file are NEVER treated as managed/installed.
  const customDir = path.join(root, "custom-bin");
  mkdirSync(customDir, { recursive: true });
  const userScript = `#!/usr/bin/env bash\n# Note: inspired by # Managed by ${DEFAULT_CHANNEL_PROFILE.cliManagedMarker}\necho custom\n`;
  assert.equal(isManagedOrchesShim(userScript, "darwin"), false);
  writeFileSync(path.join(customDir, DEFAULT_ORCHES_CMD), userScript, { encoding: "utf8", mode: 0o644 });

  const conflictStatus = await getOrchesSetupStatus({
    execPath: process.execPath,
    cliEntry,
    orchesBin: null,
    useElectronNode: false,
    platform: "darwin",
    homeDir,
    env: { PATH: `${customDir}:/usr/bin:/bin`, SHELL: "/bin/zsh" },
    binDirOverride: customDir,
  });
  assert.equal(conflictStatus.orches_command.conflict, true);
  assert.equal(conflictStatus.orches_command.managed, false);
  assert.equal(conflictStatus.cli_installed, false, "Non-executable file in PATH must not report cli_installed=true");
  const conflictInstall = await installOrchesCli({
    execPath: process.execPath,
    cliEntry,
    orchesBin: null,
    useElectronNode: false,
    platform: "darwin",
    homeDir,
    env: { PATH: `${customDir}:/usr/bin:/bin`, SHELL: "/bin/zsh" },
    binDirOverride: customDir,
  });
  assert.equal(conflictInstall.ok, false);
  const conflictUninstall = await uninstallOrchesCli({
    execPath: process.execPath,
    cliEntry,
    orchesBin: null,
    useElectronNode: false,
    platform: "darwin",
    homeDir,
    env: { PATH: `${customDir}:/usr/bin:/bin`, SHELL: "/bin/zsh" },
    binDirOverride: customDir,
  });
  assert.equal(conflictUninstall.ok, true);
  assert.equal(readFileSync(path.join(customDir, DEFAULT_ORCHES_CMD), "utf8"), userScript, "User script must not be deleted");

  // 3. Symlink at target shim path or inside/above skill target dir is refused without touching target.
  const symDir = path.join(root, "sym-bin");
  const symTarget = path.join(root, "innocent.txt");
  mkdirSync(symDir, { recursive: true });
  writeFileSync(symTarget, "do-not-touch", "utf8");
  symlinkSync(symTarget, path.join(symDir, DEFAULT_ORCHES_CMD));
  const symInstall = await installOrchesCli({
    execPath: process.execPath,
    cliEntry,
    orchesBin: null,
    useElectronNode: false,
    platform: "darwin",
    homeDir,
    env: { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" },
    binDirOverride: symDir,
  });
  assert.equal(symInstall.ok, false);
  assert.equal(readFileSync(symTarget, "utf8"), "do-not-touch");

  const evilSkillHome = path.join(root, "evil-skill-home");
  const skillDest = path.join(evilSkillHome, ".agents", "skills", "agents-anywhere");
  mkdirSync(skillDest, { recursive: true });
  symlinkSync(symTarget, path.join(skillDest, "SKILL.md"));
  await assert.rejects(
    () =>
      installOrchesSkillsOnHost({
        execPath: process.execPath,
        cliEntry,
        orchesBin: null,
        useElectronNode: false,
        platform: "darwin",
        homeDir: evilSkillHome,
      }),
    /symbolic link/i,
  );
  assert.equal(readFileSync(symTarget, "utf8"), "do-not-touch");

  const outsideTargetDir = path.join(root, "outside-codex");
  mkdirSync(outsideTargetDir, { recursive: true });
  const symAncestorHome = path.join(root, "sym-ancestor-home");
  mkdirSync(symAncestorHome, { recursive: true });
  symlinkSync(outsideTargetDir, path.join(symAncestorHome, ".codex"));
  await assert.rejects(
    () =>
      installOrchesSkillsOnHost({
        execPath: process.execPath,
        cliEntry,
        orchesBin: null,
        useElectronNode: false,
        platform: "darwin",
        homeDir: symAncestorHome,
      }),
    /symbolic link/i,
  );
  assert.equal(existsSync(path.join(outsideTargetDir, "skills")), false, "Must never create dirs through symlinked ancestor");

  // 4. Hardlinked SKILL.md is atomically replaced with a new inode so the original file is untouched.
  const hardlinkHome = path.join(root, "hardlink-home");
  const hardlinkDest = path.join(hardlinkHome, ".agents", "skills", "agents-anywhere");
  mkdirSync(hardlinkDest, { recursive: true });
  const victimFile = path.join(root, "victim.txt");
  writeFileSync(victimFile, "precious-user-data", "utf8");
  linkSync(victimFile, path.join(hardlinkDest, "SKILL.md"));
  const hlRes = await installOrchesSkillsOnHost({
    execPath: process.execPath,
    cliEntry,
    orchesBin: null,
    useElectronNode: false,
    platform: "darwin",
    homeDir: hardlinkHome,
  });
  assert.equal(hlRes.ok, true);
  assert.equal(readFileSync(victimFile, "utf8"), "precious-user-data", "Hardlinked original file must never be mutated in place");
  assert.ok(readFileSync(path.join(hardlinkDest, "SKILL.md"), "utf8").includes("agents-anywhere"));

  // 5. FIFO named pipe at SKILL.md must NEVER block getOrchesSetupStatus!
  if (process.platform !== "win32") {
    const fifoHome = path.join(root, "fifo-home");
    const fifoSkillDir = path.join(fifoHome, ".agents", "skills", "agents-anywhere");
    mkdirSync(fifoSkillDir, { recursive: true });
    execFileSync("mkfifo", [path.join(fifoSkillDir, "SKILL.md")]);
    const t0 = Date.now();
    const fifoStatus = await getOrchesSetupStatus({
      execPath: process.execPath,
      cliEntry,
      orchesBin: null,
      useElectronNode: false,
      platform: "darwin",
      homeDir: fifoHome,
      env: { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" },
      binDirOverride: path.join(fifoHome, ".local", "bin"),
    });
    assert.ok(Date.now() - t0 < 1000, "FIFO skill probe must return immediately without blocking");
    const agentsTarget = fifoStatus.skill_targets.find((s) => s.id === "agents");
    assert.equal(agentsTarget?.installed, false);
    assert.equal(agentsTarget?.up_to_date, false);
  }
});

test("orches-installer handles external binDir binaries, partial managed state, and permission/unreadable uninstall failures", async (t) => {
  const root = makeTempDir(t, "aa-orches-uninstall-");
  const cliEntry = path.join(root, "cli.js");
  writeFileSync(cliEntry, "#!/usr/bin/env node\n", "utf8");

  // 1. Executable external `orches` located inside `binDir` (already in PATH) is treated as ready and preserved.
  const brewBinDir = path.join(root, "brew-bin");
  mkdirSync(brewBinDir, { recursive: true });
  const brewOrches = path.join(brewBinDir, DEFAULT_ORCHES_CMD);
  writeFileSync(brewOrches, "#!/bin/sh\necho homebrew-orches\n", "utf8");
  chmodSync(brewOrches, 0o755);
  const brewHome = path.join(root, "brew-home");
  mkdirSync(brewHome, { recursive: true });
  const brewOpts = {
    execPath: process.execPath,
    cliEntry,
    orchesBin: null,
    useElectronNode: false,
    platform: "darwin" as const,
    homeDir: brewHome,
    env: { PATH: `${brewBinDir}:/usr/bin:/bin`, SHELL: "/bin/zsh" },
    binDirOverride: brewBinDir,
  };
  const brewStatus = await getOrchesSetupStatus(brewOpts);
  assert.equal(brewStatus.cli_installed, true);
  assert.equal(brewStatus.cli_managed, false);
  assert.equal(brewStatus.cli_up_to_date, true);
  assert.equal(brewStatus.orches_command.external_path, brewOrches);
  const brewInstall = await installOrchesCli(brewOpts);
  assert.equal(brewInstall.ok, true);
  assert.equal(readFileSync(brewOrches, "utf8"), "#!/bin/sh\necho homebrew-orches\n");

  // 2. Partial managed state keeps cli_managed=true; permission/unreadable errors make uninstall return ok=false.
  const partialHome = path.join(root, "partial-home");
  const partialBinDir = path.join(partialHome, ".local", "bin");
  mkdirSync(partialHome, { recursive: true });
  const partialOpts = {
    execPath: process.execPath,
    cliEntry,
    orchesBin: null,
    useElectronNode: false,
    platform: "linux" as const,
    homeDir: partialHome,
    env: { PATH: `${partialBinDir}:/usr/bin:/bin`, SHELL: "/bin/bash" },
    binDirOverride: partialBinDir,
  };
  const partialInstall = await installOrchesCli(partialOpts);
  assert.equal(partialInstall.ok, true);
  rmSync(path.join(partialBinDir, DEFAULT_CONNECTOR_CMD));
  const partialStatus = await getOrchesSetupStatus(partialOpts);
  assert.equal(partialStatus.cli_installed, false);
  assert.equal(partialStatus.cli_managed, true, "Partial managed install must still expose cli_managed=true for uninstall");

  if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
    const unreadableShim = path.join(partialBinDir, DEFAULT_CONNECTOR_CMD);
    writeFileSync(unreadableShim, `#!/bin/sh\n# Managed by ${DEFAULT_CHANNEL_PROFILE.cliManagedMarker}\n`, "utf8");
    chmodSync(unreadableShim, 0o000);
    t.after(() => {
      try {
        chmodSync(unreadableShim, 0o644);
      } catch {
        // ignore
      }
    });
    const unreadableUninstall = await uninstallOrchesCli(partialOpts);
    assert.equal(unreadableUninstall.ok, false, "Unreadable shim must make uninstall fail explicitly");
    assert.match(unreadableUninstall.error ?? "", /Cannot inspect/i);
    chmodSync(unreadableShim, 0o644);

    const roDir = path.join(root, "ro-bin");
    const roInstall = await installOrchesCli({
      execPath: process.execPath,
      cliEntry,
      orchesBin: null,
      useElectronNode: false,
      platform: "linux",
      homeDir: partialHome,
      env: { PATH: `${roDir}:/usr/bin:/bin`, SHELL: "/bin/bash" },
      binDirOverride: roDir,
    });
    assert.equal(roInstall.ok, true);
    chmodSync(roDir, 0o555);
    t.after(() => {
      try {
        chmodSync(roDir, 0o755);
      } catch {
        // ignore
      }
    });
    const failedUninstall = await uninstallOrchesCli({
      execPath: process.execPath,
      cliEntry,
      orchesBin: null,
      useElectronNode: false,
      platform: "linux",
      homeDir: partialHome,
      env: { PATH: `${roDir}:/usr/bin:/bin`, SHELL: "/bin/bash" },
      binDirOverride: roDir,
    });
    assert.equal(failedUninstall.ok, false);
    assert.ok(failedUninstall.error);
    chmodSync(roDir, 0o755);
  }
});

test("orches-installer Windows PATH scripts, delayed-expansion shim, async registry check, and child env isolation", async (t) => {
  const root = makeTempDir(t, "aa-orches-win-");
  const homeDir = path.join(root, "home");
  const cliEntry = path.join(root, "cli.js");
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(cliEntry, "#!/usr/bin/env node\n", "utf8");

  const psScript = buildWindowsUserPathScript("C:\\Users\\Alice\\AppData\\Local\\AgentsAnywhere\\bin");
  assert.ok(psScript.includes("@($cur.Split(';')"));
  assert.ok(psScript.includes("DoNotExpandEnvironmentNames"));
  assert.ok(psScript.includes("(@($parts) + @($dir)) -join ';'"));
  assert.ok(psScript.includes("SendMessageTimeout"));
  assert.ok(psScript.includes("0x001A"));
  assert.ok(!psScript.includes("{;"));
  assert.ok(buildWindowsReadUserPathScript().includes("Encoding]::UTF8"));
  assert.equal(
    windowsPathContainsDir(
      "%USERPROFILE%\\bin;C:\\Users\\张伟\\AppData\\Local\\AgentsAnywhere\\bin",
      "C:\\Users\\张伟\\AppData\\Local\\AgentsAnywhere\\bin",
    ),
    true,
  );

  const winStatus = await getOrchesSetupStatus({
    execPath: "C:\\Program Files\\AA\\node.exe",
    cliEntry: "C:\\Program Files\\AA\\cli.js",
    orchesBin: "C:\\Users\\100%!bang\\orches.exe",
    useElectronNode: false,
    platform: "win32",
    homeDir,
    env: { PATH: "C:\\Windows\\System32" },
    binDirOverride: path.join(root, "win-bin"),
  });
  assert.ok(!winStatus.path_export_line.includes("setx "), "Must not suggest unsafe setx PATH");
  assert.ok(!winStatus.path_export_line.startsWith("powershell"), "Windows hint should be a direct pasteable PowerShell snippet");
  assert.ok(winStatus.path_export_line.includes("DoNotExpandEnvironmentNames"));
  assert.ok(!winStatus.path_export_line.includes("SendMessageTimeout"));

  const winShim = renderWindowsOrchesShim("orches", {
    execPath: "C:\\Program Files\\AA\\node.exe",
    cliEntry: "C:\\Program Files\\AA\\cli.js",
    orchesBin: "C:\\Users\\100%!bang\\orches.exe",
    useElectronNode: true,
  });
  assert.ok(winShim.includes("setlocal DisableDelayedExpansion"));
  assert.ok(winShim.includes("100%%!bang"));
  assert.equal(isManagedOrchesShim(winShim, "win32"), true);

  // Windows PATH write failure keeps cli_up_to_date=false until async registry checker confirms without blocking event loop.
  if (process.platform !== "win32") {
    const winFailHome = path.join(root, "win-fail-home");
    const winFailBin = path.join(root, "win-fail-bin");
    mkdirSync(winFailHome, { recursive: true });
    const winFailOpts = {
      execPath: "C:\\Program Files\\AA\\node.exe",
      cliEntry,
      orchesBin: null,
      useElectronNode: false,
      platform: "win32" as const,
      homeDir: winFailHome,
      env: { PATH: "C:\\Windows\\System32" },
      binDirOverride: winFailBin,
    };
    const winFailRes = await installOrchesCli(winFailOpts);
    assert.equal(winFailRes.ok, false);
    assert.equal(winFailRes.status.cli_installed, true);
    assert.equal(winFailRes.status.cli_up_to_date, false, "Failed Windows PATH write must keep cli_up_to_date=false");
    const winFailFollowup = await getOrchesSetupStatus(winFailOpts);
    assert.equal(winFailFollowup.cli_installed, true);
    assert.equal(winFailFollowup.cli_up_to_date, false, "Subsequent status check must still require retry until registry has binDir");

    const checkGate = createDeferred<boolean>();
    let turnRanDuringAsyncCheck = false;
    const asyncPromise = getOrchesSetupStatus({
      ...winFailOpts,
      windowsUserPathChecker: () => checkGate.promise,
    });
    setImmediate(() => {
      turnRanDuringAsyncCheck = true;
      checkGate.resolve(true);
    });
    const winConfirmed = await asyncPromise;
    assert.equal(turnRanDuringAsyncCheck, true, "Async Windows registry check must not block the event loop");
    assert.equal(winConfirmed.cli_installed, true);
    assert.equal(winConfirmed.cli_up_to_date, true);
    assert.equal(winConfirmed.needs_shell_restart, true);
  }

  // inheritedEnv strips all Desktop installer env vars plus ELECTRON_RUN_AS_NODE.
  const child = inheritedEnv({
    PATH: "/usr/bin",
    ELECTRON_RUN_AS_NODE: "1",
    AA_BUNDLED_NODE_BIN: "/app/bin/node-darwin-arm64",
    AA_ORCHES_ENTRY: "/app/dist/src/orches-bundle.mjs",
    AA_ORCHES_BIN: "/app/bin/orches",
    AA_CONNECTOR_HOST_KIND: "desktop",
    AA_CONNECTOR_USE_ELECTRON_NODE: "1",
    AA_CONNECTOR_EXEC_PATH: "/app/electron",
    AA_CONNECTOR_CLI_ENTRY: "/app/cli.js",
  });
  assert.deepEqual(child, { PATH: "/usr/bin" });
});

test("hasActivePathEntryInProfile enforces shell-aware statement scoping, quoting, and PATH overwrite semantics", () => {
  // Non-PATH lines (alias / prefix path) do NOT satisfy hasActivePathEntryInProfile.
  assert.equal(
    hasActivePathEntryInProfile('alias runner="$HOME/.local/bin/helper"\n', "/Users/a/.local/bin", "$HOME/.local/bin"),
    false,
  );
  assert.equal(
    hasActivePathEntryInProfile('export PATH="$HOME/.local/bin2:$PATH"\n', "/Users/a/.local/bin", "$HOME/.local/bin"),
    false,
  );
  assert.equal(
    hasActivePathEntryInProfile('export PATH="$HOME/.local/bin/extra:$PATH"\n', "/Users/a/.local/bin", "$HOME/.local/bin"),
    false,
  );
  assert.equal(
    hasActivePathEntryInProfile('export PATH="$HOME/.local/bin:$PATH"\n', "/Users/a/.local/bin", "$HOME/.local/bin"),
    true,
  );
  assert.equal(
    hasActivePathEntryInProfile('path=("$HOME/.local/bin" $path)\n', "/Users/a/.local/bin", "$HOME/.local/bin"),
    true,
  );

  // Statement-scoped, shell-aware, no command-scoped temp env or single-quoted $HOME.
  assert.equal(
    hasActivePathEntryInProfile(
      'export PATH="/usr/bin:$PATH"; export AA_TOOLS="$HOME/.local/bin"\n',
      "/Users/a/.local/bin",
      "$HOME/.local/bin",
      "bash",
    ),
    false,
  );
  assert.equal(
    hasActivePathEntryInProfile(
      'export PATH="/usr/bin:$PATH" AA_TOOLS="$HOME/.local/bin"\n',
      "/Users/a/.local/bin",
      "$HOME/.local/bin",
      "zsh",
    ),
    false,
  );
  assert.equal(
    hasActivePathEntryInProfile(
      'PATH="$HOME/.local/bin:$PATH" /usr/bin/true\n',
      "/Users/a/.local/bin",
      "$HOME/.local/bin",
      "bash",
    ),
    false,
  );
  assert.equal(
    hasActivePathEntryInProfile(
      `export PATH='$HOME/.local/bin':"$PATH"\n`,
      "/Users/a/.local/bin",
      "$HOME/.local/bin",
      "bash",
    ),
    false,
  );
  assert.equal(
    hasActivePathEntryInProfile(
      `export PATH='/Users/a/.local/bin':"$PATH"\n`,
      "/Users/a/.local/bin",
      "$HOME/.local/bin",
      "bash",
    ),
    true,
  );
  assert.equal(
    hasActivePathEntryInProfile('path="$HOME/.local/bin"\n', "/Users/a/.local/bin", "$HOME/.local/bin", "bash"),
    false,
  );
  assert.equal(
    hasActivePathEntryInProfile('path=("$HOME/.local/bin" $path)\n', "/Users/a/.local/bin", "$HOME/.local/bin", "bash"),
    false,
  );
  assert.equal(
    hasActivePathEntryInProfile('path=("$HOME/.local/bin" $path)\n', "/Users/a/.local/bin", "$HOME/.local/bin", "zsh"),
    true,
  );

  // Later PATH overwrite without $PATH invalidates earlier match, while preserving $PATH or += keeps it valid.
  assert.equal(
    hasActivePathEntryInProfile(
      'export PATH="$HOME/.local/bin:$PATH"\nexport PATH="/usr/bin:/bin"\n',
      "/Users/a/.local/bin",
      "$HOME/.local/bin",
      "bash",
    ),
    false,
  );
  assert.equal(
    hasActivePathEntryInProfile(
      'export PATH="$HOME/.local/bin:$PATH"\nexport PATH="/opt/foo:$PATH"\n',
      "/Users/a/.local/bin",
      "$HOME/.local/bin",
      "bash",
    ),
    true,
  );
  assert.equal(
    hasActivePathEntryInProfile(
      'export PATH="$HOME/.local/bin:$PATH"\nPATH+=":/opt/bar"\n',
      "/Users/a/.local/bin",
      "$HOME/.local/bin",
      "bash",
    ),
    true,
  );
  assert.equal(
    hasActivePathEntryInProfile(
      'export PATH="$HOME/.local/bin:$PATH"\nexport PATH="/usr/bin:/bin"\n# >>> Agents Anywhere CLI >>>\nexport PATH="$HOME/.local/bin:$PATH"\n# <<< Agents Anywhere CLI <<<\n',
      "/Users/a/.local/bin",
      "$HOME/.local/bin",
      "bash",
    ),
    true,
  );
});

test("orches expanded skill targets cover all major built-in agents and CLI formatters emit canonical aa:// nav links", async (t) => {
  const root = makeTempDir(t, "aa-orches-skill-targets-");
  const homeDir = path.join(root, "home");
  const cliEntry = path.join(root, "cli.js");
  writeFileSync(cliEntry, "#!/usr/bin/env node\n", "utf8");
  for (const rel of [".workbuddy", ".codebuddy", ".qwen", ".gemini", path.join(".pi", "agent"), ".omp", ".kimi-code", ".copilot"]) {
    mkdirSync(path.join(homeDir, rel), { recursive: true });
  }

  const targetIds = ORCHES_SKILL_TARGETS.map((entry) => entry.id);
  for (const required of ["agents", "claude", "codex", "cursor", "opencode", "gemini", "qwen", "workbuddy", "codebuddy", "pi", "omp", "kimi", "copilot"]) {
    assert.ok(targetIds.includes(required as (typeof targetIds)[number]), `Missing skill target ${required}`);
  }

  const res = await installOrchesSkillsOnHost({
    execPath: process.execPath,
    cliEntry,
    orchesBin: null,
    useElectronNode: false,
    platform: "darwin",
    homeDir,
  });
  assert.equal(res.ok, true);
  const installedIds = new Set(res.entries.map((e) => e.id));
  for (const expected of ["agents", "workbuddy", "codebuddy", "qwen", "gemini", "pi", "omp", "kimi", "copilot"]) {
    assert.ok(installedIds.has(expected), `Expected ${expected} to be auto-installed`);
  }
  assert.equal(installedIds.has("cursor"), false, "Undetected agent dir must not be auto-installed");

  // Nav links emitted by TS CLI formatter match contracts/aa-v3/nav-links.json shared SSOT encoding vectors byte-for-byte
  const navContract = JSON.parse(
    readFileSync(path.resolve(process.cwd(), "..", "contracts", "aa-v3", "nav-links.json"), "utf8"),
  ) as { vectors: { sessionEncoding: Array<{ deviceId: string; sessionId: string; expected: string | null }> } };
  assert.ok(navContract.vectors.sessionEncoding.length >= 8);
  for (const vec of navContract.vectors.sessionEncoding) {
    assert.equal(
      sessionNavLink(vec.deviceId, vec.sessionId),
      vec.expected,
      `sessionNavLink mismatch for ${JSON.stringify(vec)}`,
    );
  }
  assert.equal(sessionNavLink("dev-1", "codex:01a289"), "aa://sessions/dev-1/codex%3A01a289");
  assert.equal(sessionNavLink("..", "codex:1"), null);
  assert.equal(deviceNavLink("dev-1"), "aa://devices/dev-1");
  const devTable = formatDevices(
    { devices: [{ id: "dev-mac", name: "MacBook", platform: "macos", presence: "online" }] },
    undefined,
    { color: false },
  );
  assert.ok(devTable.includes("aa://devices/dev-mac"));
  const sessTable = formatSessions(
    {
      sessions: [
        { id: "codex:01a289", device_id: "dev-mac", device_name: "MacBook", handle: "s1", title: "aa 审查", agent: "codex", state: "idle" },
      ],
    },
    { color: false },
  );
  assert.ok(sessTable.includes("aa://sessions/dev-mac/codex%3A01a289"));
  const transcript = formatSessionTranscript(
    {
      session: { id: "codex:01a289", device_id: "dev-mac", device_name: "MacBook", handle: "s1", title: "aa 审查", agent: "codex", status: "idle" },
      turns: [],
    },
    { color: false },
  );
  assert.ok(transcript.includes("Link: aa://sessions/dev-mac/codex%3A01a289"));
});

test("orches-installer prefers bundled standard Node + orches-bundle.mjs while keeping Desktop host_kind and marker", async (t) => {
  const tmpRoot = makeTempDir(t, "aa-orches-bundled-node-");
  const binDir = path.join(tmpRoot, ".local", "bin");
  const connectorRoot = path.join(tmpRoot, "connector");
  const nodeBin = path.join(connectorRoot, "bin", `node-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`);
  const orchesBundle = path.join(connectorRoot, "dist", "src", "orches-bundle.mjs");
  const cliEntry = path.join(connectorRoot, "cli-entry.mjs");
  mkdirSync(path.dirname(nodeBin), { recursive: true });
  mkdirSync(path.dirname(orchesBundle), { recursive: true });
  writeFileSync(nodeBin, "#!/bin/sh\necho node\n", { mode: 0o755 });
  writeFileSync(orchesBundle, "export {};\n", "utf8");
  writeFileSync(cliEntry, "export {};\n", "utf8");

  const posixOrches = renderPosixOrchesShim("orches", {
    execPath: "/Applications/Agents Anywhere Alpha.app/Contents/MacOS/Agents Anywhere Alpha",
    cliEntry,
    orchesBin: null,
    useElectronNode: false,
    bundledNodeBin: nodeBin,
    orchesEntry: orchesBundle,
    desktopHost: true,
    channel: "alpha",
  });
  assert.doesNotMatch(posixOrches, /ELECTRON_RUN_AS_NODE/);
  assert.match(posixOrches, /# Managed by Agents Anywhere Alpha Desktop/);
  assert.match(posixOrches, /export AA_CHANNEL=alpha/);
  assert.match(posixOrches, new RegExp(`exec '${nodeBin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}' '${orchesBundle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}' --alpha "\\$@"`));

  const status = await getOrchesSetupStatus({
    channel: "alpha",
    cliEntry,
    platform: process.platform,
    homeDir: tmpRoot,
    binDirOverride: binDir,
    env: { PATH: "/usr/bin:/bin", HOME: tmpRoot, SHELL: "/bin/zsh" },
    skipWindowsRegistry: true,
  });
  assert.equal(status.host_kind, "desktop");
  assert.equal(status.can_install_cli, true);

  const installRes = await installOrchesCli({
    channel: "alpha",
    cliEntry,
    platform: process.platform,
    homeDir: tmpRoot,
    binDirOverride: binDir,
    env: { PATH: "/usr/bin:/bin", HOME: tmpRoot, SHELL: "/bin/zsh" },
    skipWindowsRegistry: true,
  });
  assert.equal(installRes.ok, true, installRes.error ?? undefined);
  assert.equal(installRes.status.host_kind, "desktop");
  if (process.platform !== "win32") {
    const installedOrches = readFileSync(path.join(binDir, "orches-alpha"), "utf8");
    const installedConn = readFileSync(path.join(binDir, "anywhere-cli-alpha"), "utf8");
    assert.doesNotMatch(installedOrches, /ELECTRON_RUN_AS_NODE/);
    assert.doesNotMatch(installedConn, /ELECTRON_RUN_AS_NODE/);
    assert.ok(installedOrches.includes(orchesBundle));
    assert.ok(installedConn.includes(cliEntry));
  }
});
