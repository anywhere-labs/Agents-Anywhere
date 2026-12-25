import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { EXIT_ALREADY_RUNNING, EXIT_ERROR, EXIT_OK, EXIT_USAGE } from "../src/common/caller.js";
import {
  LinuxServiceManager,
  ServiceError,
  compilePrivilegedScript,
  validateServiceRuntime,
  type ExecResult,
  type LinuxServiceDeps,
  type LinuxServiceRuntime,
  type PrivilegedStep,
} from "../src/cli/service/linux-service.js";
import { resolveCliEntry, runServiceCli, type ServiceManagerLike } from "../src/cli/service/service-cli.js";
import {
  captureServiceEnvironment,
  parseKeyValueLines,
  quoteExecArg,
  renderSystemdUnit,
  serviceUnitName,
} from "../src/cli/service/systemd-unit.js";

const UNIT = "agents-anywhere-connector-u.service";

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function memoryStream(): { stream: { write: (chunk: string) => boolean }; text: () => string } {
  let buf = "";
  return {
    stream: {
      write: (chunk: string) => {
        buf += chunk;
        return true;
      },
    },
    text: () => buf,
  };
}

/** In-memory system manager: unprivileged `systemctl show` plus a fake `sudo` that applies privileged steps. */
class FakeSystemd {
  calls: string[] = [];
  privilegedBatches: PrivilegedStep[][] = [];
  enabled = false;
  active: "active" | "inactive" | "failed" = "inactive";
  subState = "dead";
  mainPid = 0;
  execMainStatus = 0;
  /** What sudo does: run the steps, or fail like a refused/aborted password prompt. */
  sudo: { ok: true } | { ok: false; code: number; stderr: string } = { ok: true };
  onStart: { ready: true; pid: number } | { ready: false; exitCode: number } = { ready: true, pid: 4242 };
  readyPid: number | null = null;
  foregroundPid: number | null = null;
  journal = "connector log line";
  /** Contents copied by the `install-file` step, keyed by destination. */
  installedFiles = new Map<string, string>();

  run = async (file: string, args: readonly string[]): Promise<ExecResult> => {
    this.calls.push([file, ...args].join(" "));
    if (file === "journalctl") return { code: 0, stdout: this.journal, stderr: "" };
    if (file === "systemctl" && args[0] === "show") {
      return {
        code: 0,
        stdout: [
          `ActiveState=${this.active}`,
          `SubState=${this.subState}`,
          `MainPID=${this.mainPid}`,
          `UnitFileState=${this.enabled ? "enabled" : "disabled"}`,
          `ExecMainStatus=${this.execMainStatus}`,
        ].join("\n"),
        stderr: "",
      };
    }
    return { code: 1, stdout: "", stderr: `unexpected ${file} ${args.join(" ")}` };
  };

  runPrivileged = async (steps: readonly PrivilegedStep[]): Promise<ExecResult> => {
    this.privilegedBatches.push([...steps]);
    if (!this.sudo.ok) return { code: this.sudo.code, stdout: "", stderr: this.sudo.stderr };
    for (const step of steps) {
      if (step.kind === "install-file") {
        const body = readFileSync(step.src, "utf8");
        this.installedFiles.set(step.dest, body);
        mkdirSync(path.dirname(step.dest), { recursive: true });
        writeFileSync(step.dest, body);
      } else if (step.kind === "remove-file") {
        rmSync(step.path, { force: true });
        this.installedFiles.delete(step.path);
      } else {
        const [verb, ...rest] = step.args;
        if (verb === "enable") this.enabled = true;
        if (verb === "disable") {
          this.enabled = false;
          if (rest.includes("--now")) this.#stop();
        }
        if (verb === "start" || verb === "restart") this.#start();
        if (verb === "stop") this.#stop();
      }
    }
    return { code: 0, stdout: "", stderr: "" };
  };

  #start(): void {
    if (this.onStart.ready) {
      this.active = "active";
      this.subState = "running";
      this.mainPid = this.onStart.pid;
      this.readyPid = this.onStart.pid;
      this.execMainStatus = 0;
    } else {
      this.active = "failed";
      this.subState = "failed";
      this.mainPid = 0;
      this.execMainStatus = this.onStart.exitCode;
    }
  }

  #stop(): void {
    this.active = "inactive";
    this.subState = "dead";
    this.mainPid = 0;
    this.readyPid = null;
  }

  deps(home: string, unitDir: string, overrides: Partial<LinuxServiceDeps> = {}): LinuxServiceDeps {
    let clock = 0;
    return {
      run: this.run,
      runPrivileged: this.runPrivileged,
      env: {
        PATH: "/run/user/1000/fnm_multishells/123_456/bin:/home/u/.local/bin:/usr/bin:/bin",
        HTTPS_PROXY: "http://proxy:3128",
        OPENAI_API_KEY: "placeholder-value",
      },
      uid: 1000,
      homeDir: home,
      username: "u",
      unitDir,
      isSystemdBooted: () => true,
      livePid: () => (this.mainPid > 0 ? this.mainPid : this.foregroundPid),
      readyPid: () => this.readyPid,
      stopRunningInstance: async () => {
        this.calls.push("stopRunningInstance");
        this.foregroundPid = null;
      },
      sleep: async () => {
        clock += 250;
      },
      now: () => clock,
      readyTimeoutMs: 2_000,
      ...overrides,
    };
  }
}

function makeRuntime(t: test.TestContext): LinuxServiceRuntime {
  const dir = makeTempDir(t, "aa-svc-rt-");
  const execPath = path.join(dir, "node");
  const entryPath = path.join(dir, "anywhere-cli.mjs");
  writeFileSync(execPath, "");
  writeFileSync(entryPath, "");
  return { execPath, entryPath, electronRunAsNode: false };
}

function setup(t: test.TestContext): {
  sd: FakeSystemd;
  home: string;
  unitDir: string;
  dataDir: string;
  runtime: LinuxServiceRuntime;
  manager: (overrides?: Partial<LinuxServiceDeps>) => LinuxServiceManager;
} {
  const home = makeTempDir(t, "aa-svc-home-");
  const unitDir = makeTempDir(t, "aa-svc-units-");
  const dataDir = path.join(home, ".agents-anywhere", "connector-v3");
  mkdirSync(dataDir, { recursive: true });
  const sd = new FakeSystemd();
  return {
    sd,
    home,
    unitDir,
    dataDir,
    runtime: makeRuntime(t),
    manager: (overrides = {}) => new LinuxServiceManager(sd.deps(home, unitDir, overrides), dataDir, "3.0.0-test"),
  };
}

// ── pure unit rendering ─────────────────────────────────────────────────────────────────────────────────────────────

test("quoteExecArg escapes quotes, backslashes, systemd specifiers and $ expansion", () => {
  assert.equal(quoteExecArg("/opt/my app/node"), '"/opt/my app/node"');
  assert.equal(quoteExecArg('a"b\\c'), '"a\\"b\\\\c"');
  assert.equal(quoteExecArg("100%$HOME"), '"100%%$$HOME"');
  assert.throws(() => quoteExecArg("bad\nline"), /line break/u);
});

test("renderSystemdUnit runs serve as the installing user at boot, like a distro daemon", () => {
  const unit = renderSystemdUnit({
    user: "mt",
    homeDir: "/home/mt",
    execPath: "/usr/bin/node",
    entryPath: "/usr/lib/node_modules/anywhere-cli/bin/anywhere-cli.mjs",
    dataDir: "/home/mt/.agents-anywhere/connector-v3",
    environment: { PATH: "/usr/bin", HTTPS_PROXY: "http://p:1/%x" },
  });
  assert.match(unit, /^User=mt$/mu);
  assert.match(unit, /^WorkingDirectory=\/home\/mt$/mu);
  assert.match(
    unit,
    /^ExecStart="\/usr\/bin\/node" "\/usr\/lib\/node_modules\/anywhere-cli\/bin\/anywhere-cli\.mjs" "serve" "--data-dir" "\/home\/mt\/\.agents-anywhere\/connector-v3"$/mu,
  );
  assert.match(unit, /^After=network-online\.target$/mu);
  assert.match(unit, /^WantedBy=multi-user\.target$/mu);
  assert.match(unit, /^Restart=on-failure$/mu);
  assert.match(unit, /^RestartPreventExitStatus=4$/mu);
  assert.match(unit, /^KillMode=mixed$/mu);
  assert.doesNotMatch(unit, /linger|default\.target/u);
  assert.ok(unit.indexOf('Environment="HTTPS_PROXY=http://p:1/%%x"') < unit.indexOf('Environment="PATH=/usr/bin"'));
});

test("serviceUnitName is per user and rejects names systemd cannot hold", () => {
  assert.equal(serviceUnitName("mt"), "agents-anywhere-connector-mt.service");
  assert.equal(serviceUnitName("first.last-2"), "agents-anywhere-connector-first.last-2.service");
  assert.throws(() => serviceUnitName("user@corp"), /cannot be used/u);
  assert.throws(() => serviceUnitName("-x"), /cannot be used/u);
});

test("captureServiceEnvironment copies only the allowlist, drops per-shell fnm dirs, and puts the service's node first", () => {
  const env = captureServiceEnvironment(
    {
      PATH: "/run/user/1000/fnm_multishells/9_9/bin:relative/bin:/home/u/.local/bin:/usr/bin:/usr/bin",
      HTTPS_PROXY: "http://proxy",
      LANG: "zh_CN.UTF-8",
      OPENAI_API_KEY: "placeholder-value",
      AWS_SECRET_ACCESS_KEY: "placeholder-value",
    },
    "/home/u/.local/share/fnm/node-versions/v26/installation/bin/node",
  );
  assert.deepEqual(Object.keys(env).sort(), ["HTTPS_PROXY", "LANG", "PATH"]);
  assert.equal(env.PATH, "/home/u/.local/share/fnm/node-versions/v26/installation/bin:/home/u/.local/bin:/usr/bin");

  const already = captureServiceEnvironment({ PATH: "/usr/bin:/opt/node/bin" }, "/opt/node/bin/node");
  assert.equal(already.PATH, "/opt/node/bin:/usr/bin");

  assert.match(captureServiceEnvironment({}, "/usr/bin/node").PATH!, /\/usr\/local\/bin/u);
  assert.deepEqual(parseKeyValueLines("A=1\nB=x=y\n\nnoeq"), { A: "1", B: "x=y" });
});

test("compilePrivilegedScript passes every value as a positional argument, never spliced into the script", () => {
  const evil = "/tmp/x\"; rm -rf / #'$(id)";
  const { script, args } = compilePrivilegedScript([
    { kind: "install-file", src: evil, dest: "/etc/systemd/system/a.service" },
    { kind: "systemctl", args: ["daemon-reload"] },
    { kind: "systemctl", args: ["disable", "--now", "a.service"], optional: true },
    { kind: "remove-file", path: "/etc/systemd/system/a.service" },
  ]);
  assert.ok(!script.includes(evil));
  assert.deepEqual(args, [evil, "/etc/systemd/system/a.service", "daemon-reload", "disable", "--now", "a.service", "/etc/systemd/system/a.service"]);
  assert.equal(
    script,
    [
      "set -e",
      'install -m 0644 -o root -g root "${1}" "${2}"',
      'systemctl "${3}"',
      'systemctl "${4}" "${5}" "${6}" || true',
      'rm -f "${7}"',
    ].join("\n"),
  );
  // The positional references really resolve to the literal values under /bin/sh (POSIX hosts only).
  if (process.platform !== "win32") {
    const echoed = execFileSync("/bin/sh", ["-c", 'printf "%s|" "${1}" "${10}"', "sh", ...Array.from({ length: 9 }, (_, i) => `a${i + 1}`), evil], {
      encoding: "utf8",
    });
    assert.equal(echoed, `a1|${evil}|`);
  }
});

test("resolveCliEntry maps the orches alias to the sibling anywhere-cli entry", () => {
  assert.equal(resolveCliEntry("/nonexistent/pkg/bin/orches.mjs"), "/nonexistent/pkg/bin/anywhere-cli.mjs");
  assert.equal(resolveCliEntry("/nonexistent/dist/src/orches-cli.js"), "/nonexistent/dist/src/cli.js");
  assert.equal(resolveCliEntry("/nonexistent/dist/src/cli.js"), "/nonexistent/dist/src/cli.js");
  assert.throws(() => resolveCliEntry(undefined), ServiceError);
});

test("validateServiceRuntime rejects AppImage mounts and missing files", (t) => {
  const runtime = makeRuntime(t);
  validateServiceRuntime(runtime);
  assert.throws(
    () => validateServiceRuntime({ ...runtime, execPath: "/tmp/.mount_AgentsXYZ/agents-anywhere" }),
    (err: unknown) => err instanceof ServiceError && err.code === "invalid_runtime" && /AppImage/u.test(err.message),
  );
  assert.throws(
    () => validateServiceRuntime({ ...runtime, entryPath: "/nonexistent/cli.js" }),
    (err: unknown) => err instanceof ServiceError && /not found/u.test(err.message),
  );
});

// ── manager flows ───────────────────────────────────────────────────────────────────────────────────────────────────

test("install writes the unit through one sudo batch, enables it, starts it and waits for the ready Connector", async (t) => {
  const { sd, unitDir, dataDir, runtime, manager } = setup(t);
  const result = await manager().install(runtime, { replace: false });

  const unitPath = path.join(unitDir, UNIT);
  assert.equal(sd.privilegedBatches.length, 1, "one sudo prompt for the whole install");
  assert.deepEqual(
    sd.privilegedBatches[0]!.map((s) => (s.kind === "systemctl" ? `systemctl ${s.args.join(" ")}` : `${s.kind}`)),
    ["install-file", "systemctl daemon-reload", `systemctl enable ${UNIT}`, `systemctl restart ${UNIT}`],
  );
  const unit = readFileSync(unitPath, "utf8");
  assert.match(unit, /^User=u$/mu);
  assert.match(unit, /HTTPS_PROXY=http:\/\/proxy:3128/u);
  assert.doesNotMatch(unit, /OPENAI_API_KEY|placeholder-value|fnm_multishells/u);
  assert.ok(unit.includes(`"--data-dir" "${dataDir}"`));

  const staged = sd.privilegedBatches[0]![0]!;
  assert.ok(staged.kind === "install-file" && !existsSync(staged.src), "staging copy is cleaned up");

  assert.equal(result.status.unit_path, unitPath);
  assert.equal(result.status.user, "u");
  assert.equal(result.status.enabled, true);
  assert.equal(result.status.main_pid, 4242);
  assert.equal(result.status.connector_is_service, true);

  const statePath = path.join(dataDir, "service.json");
  assert.equal(statSync(statePath).mode & 0o777, 0o600);
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(state.backend, "systemd-system");
  assert.equal(state.exec_path, runtime.execPath);
});

test("install refuses to run as root, so the service never silently runs as root", async (t) => {
  const { sd, runtime, manager } = setup(t);
  await assert.rejects(
    manager({ uid: 0 }).install(runtime, { replace: false }),
    (err: unknown) => err instanceof ServiceError && err.code === "run_as_root" && /without sudo/u.test(err.message),
  );
  assert.equal(sd.privilegedBatches.length, 0);
});

test("a refused or missing sudo is reported with guidance and leaves nothing behind", async (t) => {
  const { sd, unitDir, dataDir, runtime, manager } = setup(t);

  sd.sudo = { ok: false, code: 1, stderr: "sudo: a password is required" };
  await assert.rejects(manager().install(runtime, { replace: false }), (err: unknown) => {
    assert.ok(err instanceof ServiceError);
    assert.equal(err.code, "sudo_failed");
    assert.match(err.hint ?? "", /sudo -v/u);
    return true;
  });

  sd.sudo = { ok: false, code: 1, stderr: "u is not in the sudoers file." };
  await assert.rejects(
    manager().install(runtime, { replace: false }),
    (err: unknown) => err instanceof ServiceError && /administrator/u.test(err.hint ?? ""),
  );

  sd.sudo = { ok: false, code: 127, stderr: "spawn sudo ENOENT" };
  await assert.rejects(
    manager().install(runtime, { replace: false }),
    (err: unknown) => err instanceof ServiceError && err.code === "sudo_unavailable",
  );

  assert.ok(!existsSync(path.join(unitDir, UNIT)));
  assert.ok(!existsSync(path.join(dataDir, "service.json")));
});

test("install refuses to fight a Connector running outside the service unless --replace", async (t) => {
  const { sd, runtime, manager } = setup(t);
  sd.foregroundPid = 777;

  await assert.rejects(
    manager().install(runtime, { replace: false }),
    (err: unknown) => err instanceof ServiceError && err.code === "already_running" && err.details?.pid === 777,
  );
  assert.equal(sd.privilegedBatches.length, 0, "must not touch the system before resolving the conflict");

  const replaced = await manager().install(runtime, { replace: true });
  assert.equal(replaced.replaced_pid, 777);
  assert.ok(sd.calls.includes("stopRunningInstance"));
});

test("reinstall while the service itself is running is not a conflict", async (t) => {
  const { sd, runtime, manager } = setup(t);
  await manager().install(runtime, { replace: false });
  const again = await manager().install(runtime, { replace: false });
  assert.equal(again.replaced_pid, null);
  assert.ok(!sd.calls.includes("stopRunningInstance"));
});

test("a lock conflict at start is reported with the journal instead of waiting for the timeout", async (t) => {
  const { sd, runtime, manager } = setup(t);
  sd.onStart = { ready: false, exitCode: 4 };
  sd.journal = "Error [already_running]: Connector already running";
  await assert.rejects(manager().install(runtime, { replace: false }), (err: unknown) => {
    assert.ok(err instanceof ServiceError);
    assert.equal(err.code, "start_failed");
    assert.match(err.message, /another Connector/u);
    assert.equal(err.details?.exit_code, 4);
    assert.match(String(err.details?.recent_logs), /already_running/u);
    return true;
  });
});

test("a Connector that never becomes ready times out, and uninstall still cleans up", async (t) => {
  const { sd, unitDir, dataDir, runtime, manager } = setup(t);
  await assert.rejects(
    manager({ readyPid: () => null }).install(runtime, { replace: false }),
    (err: unknown) => err instanceof ServiceError && err.code === "start_failed" && /in time/u.test(err.message),
  );
  const removed = await manager().uninstall();
  assert.equal(removed.removed, true);
  assert.ok(!existsSync(path.join(unitDir, UNIT)));
  assert.ok(!existsSync(path.join(dataDir, "service.json")));
  assert.equal(sd.enabled, false);
  assert.equal(sd.active, "inactive");
});

test("uninstall disables, removes and reloads in one sudo batch; a second uninstall needs no sudo", async (t) => {
  const { sd, runtime, manager } = setup(t);
  await manager().install(runtime, { replace: false });
  sd.privilegedBatches = [];

  assert.equal((await manager().uninstall()).removed, true);
  assert.equal(sd.privilegedBatches.length, 1);
  const steps = sd.privilegedBatches[0]!;
  assert.deepEqual(steps[0], { kind: "systemctl", args: ["disable", "--now", UNIT], optional: true });
  assert.equal(steps[1]!.kind, "remove-file");

  sd.privilegedBatches = [];
  assert.equal((await manager().uninstall()).removed, false);
  assert.equal(sd.privilegedBatches.length, 0);
});

test("status distinguishes the service instance from a foreground Connector and flags a vanished runtime", async (t) => {
  const { sd, runtime, manager } = setup(t);
  assert.equal((await manager().status()).installed, false);
  assert.equal(sd.privilegedBatches.length, 0, "status never needs sudo");

  await manager().install(runtime, { replace: false });
  await manager().control("stop");
  sd.foregroundPid = 999;
  const stopped = await manager().status();
  assert.equal(stopped.installed, true);
  assert.equal(stopped.enabled, true);
  assert.equal(stopped.active_state, "inactive");
  assert.equal(stopped.connector_pid, 999);
  assert.equal(stopped.connector_is_service, false);

  await assert.rejects(manager().control("start"), (err: unknown) => err instanceof ServiceError && err.code === "already_running");

  rmSync(runtime.execPath);
  assert.equal((await manager().status()).stale_runtime, true);
});

test("control commands require an installed unit; status works without systemd checks failing on non-systemd hosts", async (t) => {
  const { manager } = setup(t);
  await assert.rejects(manager().control("start"), (err: unknown) => err instanceof ServiceError && err.code === "not_installed");
  await assert.rejects(
    manager({ isSystemdBooted: () => false }).status(),
    (err: unknown) => err instanceof ServiceError && err.code === "systemd_unavailable",
  );
});

// ── CLI surface ─────────────────────────────────────────────────────────────────────────────────────────────────────

function fakeManager(overrides: Partial<ServiceManagerLike> = {}): ServiceManagerLike {
  const notCalled = async (): Promise<never> => {
    throw new Error("not expected");
  };
  return { install: notCalled, uninstall: notCalled, status: notCalled, control: notCalled, ...overrides };
}

test("service CLI reports unsupported platforms in text and JSON", async () => {
  for (const json of [false, true]) {
    const out = memoryStream();
    const err = memoryStream();
    const code = await runServiceCli(
      { sub: "install", replace: false },
      {
        platform: "darwin",
        createManager: () => fakeManager(),
        resolveRuntime: () => {
          throw new Error("not expected");
        },
        stdout: out.stream,
        stderr: err.stream,
        json,
      },
    );
    assert.equal(code, EXIT_ERROR);
    if (json) {
      const parsed = JSON.parse(out.text());
      assert.equal(parsed.ok, false);
      assert.equal(parsed.error.code, "unsupported_platform");
    } else {
      assert.match(err.text(), /^Error \[unsupported_platform\]/u);
    }
  }
});

test("service CLI rejects unknown subcommands with a usage exit code", async () => {
  const err = memoryStream();
  const code = await runServiceCli(
    { sub: "enable", replace: false },
    {
      platform: "linux",
      createManager: () => fakeManager(),
      resolveRuntime: () => {
        throw new Error("not expected");
      },
      stdout: memoryStream().stream,
      stderr: err.stream,
      json: false,
    },
  );
  assert.equal(code, EXIT_USAGE);
  assert.match(err.text(), /expected install\|uninstall\|status\|start\|stop\|restart/u);
});

test("service CLI prints the install summary, exits 4 on a conflicting Connector, and shows status", async (t) => {
  const { sd, runtime, manager } = setup(t);
  const out = memoryStream();
  const ctx = {
    platform: "linux" as const,
    createManager: () => manager(),
    resolveRuntime: () => runtime,
    stdout: out.stream,
    stderr: memoryStream().stream,
    json: false,
  };
  assert.equal(await runServiceCli({ sub: "install", replace: false }, ctx), EXIT_OK);
  assert.match(out.text(), /installed and running as u \(PID 4242\)/u);
  assert.match(out.text(), /before anyone logs in/u);

  await manager().control("stop");
  sd.foregroundPid = 555;
  const err2 = memoryStream();
  assert.equal(await runServiceCli({ sub: "start", replace: false }, { ...ctx, stderr: err2.stream }), EXIT_ALREADY_RUNNING);
  assert.match(err2.text(), /PID 555/u);

  sd.foregroundPid = null;
  const statusOut = memoryStream();
  assert.equal(await runServiceCli({ sub: undefined, replace: false }, { ...ctx, stdout: statusOut.stream }), EXIT_OK);
  assert.match(statusOut.text(), /Starts at boot: {4}yes/u);
  assert.match(statusOut.text(), /runs as u/u);
});
