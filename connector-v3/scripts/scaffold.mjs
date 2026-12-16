#!/usr/bin/env node
/**
 * Connector v3 structure scaffold generator (W3).
 *
 * Generates ready-to-compile skeletons following the good examples in `connector-v3/AGENTS.md`
 * so adding a new MeshCall service or native Agent config driver is faster than appending to
 * legacy monoliths.
 *
 * Usage:
 *   corepack yarn new:service <kebab-name> [--service-name aa.v3.Name] [--dry-run] [--force]
 *   corepack yarn new:agent <agent-id> [--title "Display Name"] [--readonly] [--dry-run] [--force]
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT_DIR = path.resolve(__dirname, "..");

const KEBAB_SLUG_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const SERVICE_NAME_RE = /^[a-z][a-z0-9.]*\.[A-Z][A-Za-z0-9]*$/;

export function toPascalCase(slug) {
  return slug
    .split("-")
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join("");
}

export function toCamelCase(slug) {
  const pascal = toPascalCase(slug);
  return pascal ? pascal[0].toLowerCase() + pascal.slice(1) : "";
}

export function toEnvPrefix(slug) {
  return slug.replace(/-/g, "_").toUpperCase();
}

export function validateSlug(raw, kind) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!value || !KEBAB_SLUG_RE.test(value)) {
    throw new Error(
      `Invalid ${kind} name "${raw ?? ""}". Use lowercase kebab-case (e.g. "metrics" or "device-health").`,
    );
  }
  return value;
}

export function buildServiceFiles(rawSlug, opts = {}) {
  const slug = validateSlug(rawSlug, "service");
  const pascal = toPascalCase(slug);
  const serviceName = opts.serviceName ? String(opts.serviceName).trim() : `aa.v3.${pascal}`;
  if (!SERVICE_NAME_RE.test(serviceName)) {
    throw new Error(
      `Invalid --service-name "${serviceName}". Expected qualified name like "aa.v3.${pascal}".`,
    );
  }
  const className = `${pascal}Service`;
  const clientName = `${pascal}Client`;
  const optionsType = `${className}Options`;
  const schemaName = `${pascal}StatusResponseSchema`;
  const responseId = `${pascal}StatusResponse`;
  const serviceRelPath = `src/services/${slug}-service.ts`;
  const testRelPath = `tests/${slug}-service.test.ts`;

  const serviceSource = `import { query, service, z, type RpcContext } from "meshcall";

import { defaultResolveCaller, mcpForbiddenError, type CallerIdentity } from "../common/caller.js";

export const ${schemaName} = z
  .object({
    ok: z.boolean(),
  })
  .meta({ id: "${responseId}" });

export interface ${optionsType} {
  resolveCaller?: (ctx: RpcContext) => CallerIdentity;
}

@service("${serviceName}", {
  targeted: true,
  description: "TODO: describe the single domain responsibility of ${serviceName}.",
})
export class ${className} {
  private readonly resolveCaller: (ctx: RpcContext) => CallerIdentity;

  constructor(options: ${optionsType} = {}) {
    this.resolveCaller = options.resolveCaller ?? defaultResolveCaller;
  }

  private assertAllowed(ctx: RpcContext): CallerIdentity {
    const caller = this.resolveCaller(ctx);
    if (caller.kind === "mcp" || caller.kind === "control_plane") {
      throw mcpForbiddenError("${serviceName}");
    }
    return caller;
  }

  @query({
    description: "Health/status probe for ${serviceName}. Replace or extend with domain queries.",
    input: {},
    output: ${schemaName},
  })
  async status(ctx: RpcContext) {
    this.assertAllowed(ctx);
    return { ok: true };
  }
}
`;

  const testSource = `import assert from "node:assert/strict";
import test from "node:test";
import { MeshCallError, type RpcContext } from "meshcall";

import { ${className} } from "../src/services/${slug}-service.js";

function makeCtx(): RpcContext {
  return {
    signal: new AbortController().signal,
    metadata: {},
  } as unknown as RpcContext;
}

test("${className}.status succeeds for owner callers and rejects MCP callers", async () => {
  const allowedSvc = new ${className}({
    resolveCaller: () => ({ kind: "owner", subject: "user-1" }),
  });
  const res = await allowedSvc.status(makeCtx());
  assert.deepEqual(res, { ok: true });

  const mcpSvc = new ${className}({
    resolveCaller: () => ({ kind: "mcp", subject: "mcp-1" }),
  });
  await assert.rejects(() => mcpSvc.status(makeCtx()), (err: unknown) => {
    assert.ok(err instanceof MeshCallError);
    return true;
  });
});
`;

  const nextSteps = [
    `1. Export service in connector-v3/src/index.ts:\n   export * from "./services/${slug}-service.js";`,
    `2. Register contract in connector-v3/scripts/contracts.mjs (SERVICES array):\n   { exportName: "${className}", service: "${serviceName}", className: "${clientName}", file: "${slug}.ts" },`,
    `3. Wire ${className} in connector-v3/src/host/connector-host.ts (instantiate and attach to the router).`,
    `4. Regenerate contracts and run checks:\n   cd connector-v3 && corepack yarn contracts:generate && corepack yarn check`,
  ];

  return {
    kind: "service",
    slug,
    className,
    serviceName,
    files: [
      { relPath: serviceRelPath, content: serviceSource },
      { relPath: testRelPath, content: testSource },
    ],
    nextSteps,
  };
}

export function buildAgentFiles(rawSlug, opts = {}) {
  const slug = validateSlug(rawSlug, "agent");
  const camel = toCamelCase(slug);
  const envPrefix = toEnvPrefix(slug);
  const displayTitle = opts.title ? String(opts.title).trim() : toPascalCase(slug);
  const readonlyMode = Boolean(opts.readonly);
  const dirFnName = `${camel}DirOf`;
  const driverVarName = `${camel}Driver`;
  const driverRelPath = `src/runtime/agent-config/vendor-drivers/${slug}.ts`;
  const testRelPath = `tests/agent-driver-${slug}.test.ts`;

  const driverSource = readonlyMode
    ? `import { existsSync } from "node:fs";
import path from "node:path";
import { baseInspection, type DriverContext, type NativeAgentDriver } from "./shared.js";

export function ${dirFnName}(ctx: DriverContext): string {
  return path.join(ctx.homeDir, ".${slug}");
}

export const ${driverVarName}: NativeAgentDriver = {
  capabilities: {
    agentId: "${slug}",
    supportsModelConfig: false,
    canInspect: true,
    supportedFormats: [],
    defaultFormat: null,
    supportsMultiModel: false,
    requiresModel: false,
    supportsMultiProtocol: false,
  },
  configPaths(ctx) {
    return [path.join(${dirFnName}(ctx), "config.json")];
  },
  inspect(ctx) {
    const configPath = path.join(${dirFnName}(ctx), "config.json");
    const hasConfig = existsSync(configPath);
    return baseInspection(this.capabilities, ctx, [configPath], {
      mode: hasConfig ? "official_auth" : "unconfigured",
      has_key: hasConfig,
      warning: null,
    });
  },
  planApply() {
    return { fileOps: [], backupData: {}, fileExisted: {} };
  },
  planRestore() {
    return { fileOps: [], backupData: {}, fileExisted: {} };
  },
};
`
    : `import { existsSync } from "node:fs";
import path from "node:path";
import { isLocalhostProxyUrl, keyFingerprint, normalizeBaseUrl, readJsonSafe } from "../fs-utils.js";
import { type AgentConfigMode } from "../types.js";
import { baseInspection, type DriverContext, type NativeAgentDriver } from "./shared.js";

export function ${dirFnName}(ctx: DriverContext): string {
  return path.join(ctx.homeDir, ".${slug}");
}

export const ${driverVarName}: NativeAgentDriver = {
  capabilities: {
    agentId: "${slug}",
    supportsModelConfig: true,
    canInspect: true,
    supportedFormats: ["openai-completions"],
    defaultFormat: "openai-completions",
    supportsMultiModel: false,
    requiresModel: true,
    supportsMultiProtocol: false,
  },
  configPaths(ctx) {
    return [path.join(${dirFnName}(ctx), "config.json")];
  },
  inspect(ctx) {
    const configPath = path.join(${dirFnName}(ctx), "config.json");
    const managed = ctx.managedState;
    const { data } = readJsonSafe(configPath);
    const fileUrl = typeof data?.base_url === "string" ? data.base_url.trim() : "";
    const fileKey = typeof data?.api_key === "string" ? data.api_key.trim() : "";
    const envUrl = ctx.env.${envPrefix}_BASE_URL?.trim() || "";
    const envKey = ctx.env.${envPrefix}_API_KEY?.trim() || "";
    const rawUrl = managed?.baseUrl || fileUrl || envUrl;
    const rawKey = fileKey || envKey;
    const isProxy = isLocalhostProxyUrl(rawUrl);

    let mode: AgentConfigMode = "unconfigured";
    let warning: string | null = null;
    if (isProxy) {
      mode = "external_proxy";
      warning = \`${displayTitle} points to local proxy \${rawUrl}.\`;
    } else if (managed) {
      mode = "aa_profile";
    } else if (rawUrl || rawKey) {
      mode = "custom_external";
    }

    return baseInspection(this.capabilities, ctx, [configPath], {
      mode,
      active_profile_id: mode === "aa_profile" ? (managed?.profileId ?? null) : null,
      active_profile_name: mode === "aa_profile" ? (managed?.profileName ?? null) : null,
      active_format: mode === "aa_profile" ? (managed?.format ?? null) : null,
      base_url: rawUrl || null,
      has_key: Boolean(managed?.keyFingerprint || rawKey),
      key_fingerprint: managed?.keyFingerprint ?? keyFingerprint(rawKey),
      default_model: managed?.defaultModel ?? null,
      models: managed?.models ?? [],
      proxy_url: isProxy ? rawUrl : null,
      warning,
    });
  },
  planApply(ctx, plan) {
    const configPath = path.join(${dirFnName}(ctx), "config.json");
    const baseUrl = normalizeBaseUrl(plan.primaryBaseUrl);
    const defaultModel = plan.defaultModel ?? plan.models[0]?.id;
    const payload = {
      base_url: baseUrl,
      api_key: plan.primaryApiKey,
      ...(defaultModel ? { model: defaultModel } : {}),
    };
    return {
      fileOps: [{ kind: "write", path: configPath, content: \`\${JSON.stringify(payload, null, 2)}\\n\` }],
      backupData: {},
      fileExisted: { [configPath]: existsSync(configPath) },
    };
  },
  planRestore(ctx, backup) {
    const configPath = path.join(${dirFnName}(ctx), "config.json");
    const prior = backup?.rawFiles?.[configPath];
    return {
      fileOps: prior !== undefined ? [{ kind: "write", path: configPath, content: prior }] : [{ kind: "delete", path: configPath }],
      backupData: {},
      fileExisted: { [configPath]: existsSync(configPath) },
    };
  },
};
`;

  const testSource = `import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ${driverVarName} } from "../src/runtime/agent-config/vendor-drivers/${slug}.js";
import type { DriverContext } from "../src/runtime/agent-config/vendor-drivers/shared.js";

test("${driverVarName} reports unconfigured state in a clean home directory", () => {
  const homeDir = mkdtempSync(path.join(os.tmpdir(), "aa-driver-${slug}-"));
  try {
    const ctx: DriverContext = {
      homeDir,
      env: {},
      options: { homeDir },
      managedState: null,
      legacyProviders: [],
      hasBackup: false,
      backupCreatedAt: null,
    };
    assert.equal(${driverVarName}.capabilities.agentId, "${slug}");
    assert.equal(${driverVarName}.capabilities.supportsModelConfig, ${readonlyMode ? "false" : "true"});
    assert.ok(${driverVarName}.configPaths(ctx).length >= 1);
    const inspected = ${driverVarName}.inspect(ctx);
    assert.equal(inspected.agent_id, "${slug}");
    assert.equal(inspected.mode, "unconfigured");
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});
`;

  const nextSteps = [
    `1. Re-export driver in connector-v3/src/runtime/agent-config/vendor-drivers/index.ts:\n   export { ${dirFnName}, ${driverVarName} } from "./${slug}.js";`,
    `2. Register ${driverVarName} in connector-v3/src/runtime/agent-config/drivers.ts (AGENT_CONFIG_DRIVERS array + optional alias).`,
    `3. Add discovery & launch metadata in connector-v3/src/runtime/agents/agent-catalog.ts (if this is a new built-in Agent).`,
    `4. Run checks:\n   cd connector-v3 && corepack yarn check`,
  ];

  return {
    kind: "agent",
    slug,
    driverVarName,
    readonly: readonlyMode,
    files: [
      { relPath: driverRelPath, content: driverSource },
      { relPath: testRelPath, content: testSource },
    ],
    nextSteps,
  };
}

export function writeScaffoldPlan(plan, opts = {}) {
  const rootDir = opts.rootDir ?? DEFAULT_ROOT_DIR;
  const dryRun = Boolean(opts.dryRun);
  const force = Boolean(opts.force);

  const resolvedFiles = plan.files.map((file) => ({
    ...file,
    absPath: path.join(rootDir, file.relPath),
  }));

  if (!force) {
    const existing = resolvedFiles.filter((file) => existsSync(file.absPath));
    if (existing.length > 0) {
      throw new Error(
        `Refusing to overwrite existing file(s): ${existing.map((f) => f.relPath).join(", ")}. Pass --force to overwrite.`,
      );
    }
  }

  if (!dryRun) {
    for (const file of resolvedFiles) {
      mkdirSync(path.dirname(file.absPath), { recursive: true });
      writeFileSync(file.absPath, file.content, "utf8");
    }
  }

  return {
    ...plan,
    dryRun,
    rootDir,
    files: resolvedFiles,
  };
}

export function parseArgs(argv) {
  const args = [...argv];
  const opts = {
    help: false,
    dryRun: false,
    force: false,
    readonly: false,
    serviceName: undefined,
    title: undefined,
    outDir: undefined,
  };
  const positional = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--force") {
      opts.force = true;
    } else if (arg === "--readonly") {
      opts.readonly = true;
    } else if (arg === "--service-name") {
      opts.serviceName = args[++i];
    } else if (arg === "--title") {
      opts.title = args[++i];
    } else if (arg === "--out-dir") {
      opts.outDir = args[++i];
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  return {
    kind: positional[0],
    name: positional[1],
    opts,
  };
}

function usage() {
  return `Usage:
  corepack yarn new:service <kebab-name> [--service-name aa.v3.Name] [--dry-run] [--force] [--out-dir <dir>]
  corepack yarn new:agent <agent-id> [--title "Display Name"] [--readonly] [--dry-run] [--force] [--out-dir <dir>]

Examples:
  corepack yarn new:service metrics
  corepack yarn new:agent zcode --title "ZCode"
  corepack yarn new:agent my-ide --readonly --dry-run
`;
}

function main() {
  const { kind, name, opts } = parseArgs(process.argv.slice(2));
  if (opts.help || !kind) {
    process.stdout.write(usage());
    return;
  }
  let plan;
  if (kind === "service") {
    plan = buildServiceFiles(name, { serviceName: opts.serviceName });
  } else if (kind === "agent") {
    plan = buildAgentFiles(name, { title: opts.title, readonly: opts.readonly });
  } else {
    throw new Error(`Unknown scaffold kind "${kind}". Expected "service" or "agent".`);
  }

  const result = writeScaffoldPlan(plan, {
    rootDir: opts.outDir ? path.resolve(opts.outDir) : DEFAULT_ROOT_DIR,
    dryRun: opts.dryRun,
    force: opts.force,
  });

  const verb = result.dryRun ? "[dry-run] Would create" : "Created";
  for (const file of result.files) {
    process.stdout.write(`${verb} ${file.relPath}\n`);
  }
  process.stdout.write("\nNext registration steps:\n");
  for (const step of result.nextSteps) {
    process.stdout.write(`  ${step.replace(/\n/g, "\n  ")}\n`);
  }
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`scaffold error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
