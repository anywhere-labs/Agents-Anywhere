import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const connectorRoot = path.resolve(__dirname, "../..");
const scaffoldScript = path.join(connectorRoot, "scripts", "scaffold.mjs");

function assertValidTypeScript(filePath: string, content: string) {
  const result = ts.transpileModule(content, {
    fileName: filePath,
    reportDiagnostics: true,
    compilerOptions: {
      module: ts.ModuleKind.NodeNext,
      target: ts.ScriptTarget.ES2023,
      strict: true,
    },
  });
  const errors = (result.diagnostics ?? []).filter((d) => d.category === ts.DiagnosticCategory.Error);
  assert.equal(
    errors.length,
    0,
    `Syntax/transpile errors in ${filePath}: ${errors.map((e) => ts.flattenDiagnosticMessageText(e.messageText, "\n")).join("; ")}`,
  );
}

test("new:service scaffold generates valid MeshCall service + test, refuses overwrite without --force", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "aa-scaffold-svc-"));
  try {
    // Dry-run creates no files.
    const dry = spawnSync(
      process.execPath,
      [scaffoldScript, "service", "device-health", "--dry-run", "--out-dir", tmpDir],
      { encoding: "utf8" },
    );
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /\[dry-run\] Would create src\/services\/device-health-service\.ts/);
    assert.equal(existsSync(path.join(tmpDir, "src/services/device-health-service.ts")), false);

    // Real generation writes service + test with MESHCALL_STRICT-ready .meta({ id }).
    const res = spawnSync(
      process.execPath,
      [scaffoldScript, "service", "device-health", "--out-dir", tmpDir],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /aa\.v3\.DeviceHealth/);

    const svcPath = path.join(tmpDir, "src/services/device-health-service.ts");
    const testPath = path.join(tmpDir, "tests/device-health-service.test.ts");
    assert.equal(existsSync(svcPath), true);
    assert.equal(existsSync(testPath), true);

    const svcSource = readFileSync(svcPath, "utf8");
    const testSource = readFileSync(testPath, "utf8");
    assert.match(svcSource, /@service\("aa\.v3\.DeviceHealth"/);
    assert.match(svcSource, /\.meta\(\{ id: "DeviceHealthStatusResponse" \}\)/);
    assert.match(svcSource, /export class DeviceHealthService/);
    assert.match(testSource, /DeviceHealthService/);
    assertValidTypeScript(svcPath, svcSource);
    assertValidTypeScript(testPath, testSource);

    // Second run without --force fails cleanly.
    const dup = spawnSync(
      process.execPath,
      [scaffoldScript, "service", "device-health", "--out-dir", tmpDir],
      { encoding: "utf8" },
    );
    assert.notEqual(dup.status, 0);
    assert.match(dup.stderr, /Refusing to overwrite/);

    // With --force succeeds.
    const forced = spawnSync(
      process.execPath,
      [scaffoldScript, "service", "device-health", "--force", "--out-dir", tmpDir],
      { encoding: "utf8" },
    );
    assert.equal(forced.status, 0, forced.stderr);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("new:agent scaffold generates writable and readonly drivers inside vendor-drivers/ drawer", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "aa-scaffold-agent-"));
  try {
    // Writable driver
    const writable = spawnSync(
      process.execPath,
      [scaffoldScript, "agent", "acme-code", "--title", "Acme Code", "--out-dir", tmpDir],
      { encoding: "utf8" },
    );
    assert.equal(writable.status, 0, writable.stderr);
    const driverPath = path.join(tmpDir, "src/runtime/agent-config/vendor-drivers/acme-code.ts");
    const testPath = path.join(tmpDir, "tests/agent-driver-acme-code.test.ts");
    assert.equal(existsSync(driverPath), true);
    assert.equal(existsSync(testPath), true);

    const driverSource = readFileSync(driverPath, "utf8");
    const testSource = readFileSync(testPath, "utf8");
    assert.match(driverSource, /export const acmeCodeDriver: NativeAgentDriver/);
    assert.match(driverSource, /supportsModelConfig: true/);
    assert.match(driverSource, /ACME_CODE_BASE_URL/);
    assertValidTypeScript(driverPath, driverSource);
    assertValidTypeScript(testPath, testSource);

    // Readonly driver
    const ro = spawnSync(
      process.execPath,
      [scaffoldScript, "agent", "my-ide", "--readonly", "--out-dir", tmpDir],
      { encoding: "utf8" },
    );
    assert.equal(ro.status, 0, ro.stderr);
    const roPath = path.join(tmpDir, "src/runtime/agent-config/vendor-drivers/my-ide.ts");
    const roTestPath = path.join(tmpDir, "tests/agent-driver-my-ide.test.ts");
    const roSource = readFileSync(roPath, "utf8");
    const roTestSource = readFileSync(roTestPath, "utf8");
    assert.match(roSource, /export const myIdeDriver: NativeAgentDriver/);
    assert.match(roSource, /supportsModelConfig: false/);
    assertValidTypeScript(roPath, roSource);
    assertValidTypeScript(roTestPath, roTestSource);

    // Invalid slug rejected cleanly.
    const bad = spawnSync(
      process.execPath,
      [scaffoldScript, "agent", "Bad_Name!", "--out-dir", tmpDir],
      { encoding: "utf8" },
    );
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /Invalid agent name/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
