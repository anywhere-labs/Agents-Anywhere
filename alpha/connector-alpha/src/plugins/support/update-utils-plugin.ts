/**
 * `UpdateUtilsPluginService` (`"updateUtils"`): pre-installed support Cordis service inside
 * the isolated Agent Plugin Host encapsulating shared version checking, update planning
 * (`npm`, `github_atom`, `stagedBinary`, multi-manager fallback, Windows pre-update hooks),
 * and read-only authentication inspection / sign-out helpers for built-in and third-party plugins.
 */

import { Context, Service } from "cordis";
import { AapError } from "@anywhere-labs/aap";

import type {
  AgentAuthCheckResult,
  AgentAuthFacet,
  AgentBeforeUpdateResult,
  AgentOpsFacet,
  AgentUpdateCheckResult,
} from "../../plugin-sdk/index.js";
import {
  readAgentAuthStatus,
  runAgentSignOut,
  type AgentAuthStatus,
} from "../../runtime/agents/agent-auth.js";
import type { SubscriptionUsage } from "../../runtime/agents/subscription-usage.js";
import {
  agentCanSignOut,
  installMethods,
  type AgentPlatform,
  type CatalogAgent,
} from "../../runtime/agents/agent-catalog.js";
import {
  buildCodexDaemonStopCommand,
  checkAgentUpdate,
  resolveAgentUpdatePlan,
  resolveInstallOrigin,
  supportsAgentUpdateCheck,
  type AgentUpdateInfo,
  type AgentUpdatePlan,
  type CheckAgentUpdateOptions,
  type ResolveAgentUpdatePlanOptions,
} from "../../runtime/agents/agent-updater.js";

function envToStringRecord(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function mapAuthStatusToResult(res: AgentAuthStatus): AgentAuthCheckResult {
  return {
    authenticated: res.status === "authenticated",
    status: res.status,
    account: res.account_label,
    authMethod: res.auth_method,
    canSignIn: res.can_sign_in,
    canSignOut: res.can_sign_out,
    detail: res.error,
  };
}

export class UpdateUtilsPluginService extends Service {
  static readonly name = "updateUtils";
  static readonly inject = [] as const;

  constructor(ctx: Context) {
    super(ctx, "updateUtils");
  }

  supportsUpdateCheck(agentId: string): boolean {
    return supportsAgentUpdateCheck(agentId);
  }

  buildCodexDaemonStopCommand(program: string | null | undefined, platform: AgentPlatform): string {
    return buildCodexDaemonStopCommand(program, platform);
  }

  resolveUpdatePlan(options: ResolveAgentUpdatePlanOptions): AgentUpdatePlan | null {
    return resolveAgentUpdatePlan(options);
  }

  async checkUpdate(options: CheckAgentUpdateOptions): Promise<AgentUpdateInfo> {
    return checkAgentUpdate(options);
  }

  /**
   * Build a standard `AgentOpsFacet` from a `CatalogAgent` definition, inheriting
   * official install methods, upstream version checking (`npm` / `github_atom` /
   * `antigravity_manifest` / `cursor_install_script` / `claude_gcs_then_npm`),
   * staged-binary / package-manager plan resolution, and default pre-update hooks.
   */
  createOpsFacet(
    catalogEntry: CatalogAgent,
    overrides: Partial<AgentOpsFacet> = {},
  ): AgentOpsFacet {
    const supportsUpdate = supportsAgentUpdateCheck(catalogEntry.id);

    const baseFacet: AgentOpsFacet = {
      ...(catalogEntry.install.length > 0 ? { installMethods: catalogEntry.install } : {}),
      ...(supportsUpdate
        ? {
            checkUpdate: async (ctx): Promise<AgentUpdateCheckResult> => {
              const availableMethods =
                ctx.availableMethods && ctx.availableMethods.length > 0
                  ? ctx.availableMethods
                  : installMethods(catalogEntry, ctx.platform).map((m) => ({
                      id: m.id,
                      command: m.command,
                      available: true,
                    }));
              const plan = resolveAgentUpdatePlan({
                agent: catalogEntry,
                program: ctx.program ?? null,
                platform: ctx.platform,
                availableMethods,
                env: ctx.env,
                ...(ctx.externalNpmAvailable !== undefined
                  ? { externalNpmAvailable: ctx.externalNpmAvailable }
                  : {}),
              });
              if (ctx.planOnly === true) {
                const origin = resolveInstallOrigin(catalogEntry.id, ctx.program ?? null, ctx.platform);
                return {
                  supported: true,
                  status: plan ? "up_to_date" : "unsupported",
                  currentVersion: ctx.currentVersion ?? null,
                  latestVersion: null,
                  updateAvailable: false,
                  canUpdate: Boolean(plan),
                  updateMethod: plan?.method ?? null,
                  updateCommand: plan?.command ?? null,
                  updateManagedBy: origin.embeddedCodexApp ?? null,
                  stagedBinary: plan?.stagedBinary
                    ? {
                        targetPath: plan.stagedBinary.targetPath,
                        binaryName: plan.stagedBinary.binaryName,
                        commandTemplate: plan.stagedBinary.buildCommand("__AA_STAGING_DIR__"),
                      }
                    : null,
                  managedNpm: plan?.managedNpm
                    ? {
                        packageSpec: plan.managedNpm.packageSpec,
                        extraFlags: [...plan.managedNpm.extraFlags],
                      }
                    : null,
                  managerPath: plan?.managerPath ?? null,
                  managerBinDir: plan?.managerBinDir ?? null,
                  checkedAt: null,
                  detail: null,
                };
              }
              const info = await checkAgentUpdate({
                agent: catalogEntry,
                agentId: catalogEntry.id,
                installedVersion: ctx.currentVersion ?? null,
                program: ctx.program ?? null,
                availableMethods,
                platform: ctx.platform,
                env: ctx.env,
                ...(ctx.externalNpmAvailable !== undefined
                  ? { externalNpmAvailable: ctx.externalNpmAvailable }
                  : {}),
                ...(ctx.signal ? { signal: ctx.signal } : {}),
              });
              return {
                supported: info.supported,
                status: info.status,
                currentVersion: info.current_version,
                latestVersion: info.latest_version,
                updateAvailable: info.update_available,
                canUpdate: info.can_update,
                updateMethod: info.update_method,
                updateCommand: info.update_command,
                updateManagedBy: info.update_managed_by ?? null,
                stagedBinary: plan?.stagedBinary
                  ? {
                      targetPath: plan.stagedBinary.targetPath,
                      binaryName: plan.stagedBinary.binaryName,
                      commandTemplate: plan.stagedBinary.buildCommand("__AA_STAGING_DIR__"),
                    }
                  : null,
                managedNpm: plan?.managedNpm
                  ? {
                      packageSpec: plan.managedNpm.packageSpec,
                      extraFlags: [...plan.managedNpm.extraFlags],
                    }
                  : null,
                managerPath: plan?.managerPath ?? null,
                managerBinDir: plan?.managerBinDir ?? null,
                checkedAt: info.checked_at,
                detail: info.error,
              };
            },
            beforeUpdate: async (ctx): Promise<AgentBeforeUpdateResult> => ({
              stopRunning: ctx.platform === "windows",
              preCommands: [],
              fallbackManagers: [],
            }),
          }
        : {}),
    };

    return {
      ...baseFacet,
      ...overrides,
    };
  }

  /**
   * Build a standard `AgentAuthFacet` backed by `agent-auth.ts` (`readAgentAuthStatus` &
   * `runAgentSignOut`) with optional plugin-specific overrides (e.g. Antigravity AAP logout).
   */
  createAuthFacet(
    catalogEntry: CatalogAgent,
    overrides: Partial<AgentAuthFacet> = {},
  ): AgentAuthFacet {
    const canSignOut = agentCanSignOut([catalogEntry], catalogEntry.id);

    const baseFacet: AgentAuthFacet = {
      ...(catalogEntry.login ? { loginArgs: catalogEntry.login } : {}),
      ...(catalogEntry.logout ? { logoutArgs: catalogEntry.logout } : {}),
      checkStatus: async (ctx): Promise<AgentAuthCheckResult> => {
        const res = await readAgentAuthStatus({
          agentId: catalogEntry.id,
          catalogAgent: catalogEntry,
          installed: ctx.installed ?? true,
          program: ctx.program ?? null,
          env: envToStringRecord(ctx.env),
          ...(ctx.activeProvider !== undefined ? { activeProvider: ctx.activeProvider } : {}),
          ...(ctx.runtimeDescriptor !== undefined ? { runtimeDescriptor: ctx.runtimeDescriptor } : {}),
          ...(ctx.cachedUsage !== undefined
            ? { cachedUsage: ctx.cachedUsage as unknown as SubscriptionUsage }
            : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
        return mapAuthStatusToResult(res);
      },
      ...(canSignOut
        ? {
            signOut: async (ctx) => {
              try {
                const res = await runAgentSignOut({
                  agentId: catalogEntry.id,
                  catalogAgent: catalogEntry,
                  program: ctx.program ?? null,
                  env: envToStringRecord(ctx.env),
                  ...(ctx.signal ? { signal: ctx.signal } : {}),
                });
                return { ok: true, detail: res.message };
              } catch (err) {
                if (err instanceof AapError) throw err;
                const reason =
                  err &&
                  typeof err === "object" &&
                  "reason" in err &&
                  typeof (err as { reason?: unknown }).reason === "string"
                    ? (err as { reason: string }).reason
                    : undefined;
                if (reason === "sign_out_unsupported") {
                  throw new AapError(
                    "unsupported_capability",
                    err instanceof Error ? err.message : String(err),
                    { retryable: false, details: { reason } },
                  );
                }
                if (reason === "program_not_found") {
                  throw new AapError(
                    "not_found",
                    err instanceof Error ? err.message : String(err),
                    { retryable: false, details: { reason } },
                  );
                }
                throw err;
              }
            },
          }
        : {}),
    };

    return {
      ...baseFacet,
      ...overrides,
    };
  }
}

declare module "cordis" {
  interface Context {
    updateUtils: UpdateUtilsPluginService;
  }
}
