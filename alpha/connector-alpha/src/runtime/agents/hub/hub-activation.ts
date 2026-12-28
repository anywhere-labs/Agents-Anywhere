import { createHash } from "node:crypto";
import { AapError } from "@anywhere-labs/aap";
import { ACTIVATIONS, type Activation, type ActivationResult } from "../../../plugin-sdk/index.js";
import type { RuntimeSettingsResult } from "../../../plugin-host/schemas.js";
import type { PluginSettingField } from "../../../plugin-sdk/index.js";
import type { AgentRuntime } from "./hub-types.js";

export interface AgentChange {
  restartIfRunning?: boolean;
  force?: boolean;
  checkLaunch?: boolean;
  settingsDelta?: Record<string, unknown>;
  change?: { keys: readonly string[]; activation: Activation };
}

export function activationOf(result: ActivationResult, fallback: Activation): Activation {
  if ("ok" in result && result.ok === false) throw new AapError("internal", "Plugin rejected the change");
  if (result.activation === undefined) return fallback;
  if (!ACTIVATIONS.includes(result.activation)) throw new AapError("internal", "Invalid plugin activation");
  return result.activation;
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex");
}

/** Per successful launch. Remember equality, never retain settings or secrets in the pending list. */
export class RuntimeActivation {
  private readonly running = new Map<string, string>();
  private readonly saved = new Map<string, string>();
  private readonly pending = new Map<string, boolean>();

  constructor(settings: Readonly<Record<string, unknown>> = {}) {
    for (const [key, value] of Object.entries(settings)) {
      const hash = digest(value);
      this.running.set(key, hash);
      this.saved.set(key, hash);
    }
  }

  get required(): boolean { return this.pending.size > 0; }
  get automatic(): boolean { return this.required && [...this.pending.values()].every(Boolean); }

  changed(patch: Record<string, unknown>, desired: Record<string, unknown>) {
    return Object.fromEntries(Object.entries(patch).filter(([key]) =>
      digest(desired[key]) !== (this.saved.get(key) ?? digest(null))));
  }

  settings(
    keys: string[], desired: Record<string, unknown>, result: RuntimeSettingsResult,
    auto: boolean, schema: readonly PluginSettingField[] = [],
  ) {
    // API v1 gives one flag for a batch. Attribute it to the cold keys if present,
    // while honoring a hook that requests a restart for an otherwise hot-only patch.
    const hot = new Set(schema.filter(field => field.restartRequired === false).map(field => field.key));
    const hasCold = keys.some(key => !hot.has(key));
    for (const key of keys) {
      const activation = result.activationByKey?.[key] ?? result.activation;
      const restart = activation === undefined
        ? result.restartRequired && (!hasCold || !hot.has(key))
        : activation === "restart";
      const value = digest(desired[key]);
      const source = "setting:" + key;
      const reverted = value === (this.running.get(key) ?? digest(null));
      this.saved.set(key, value);
      if (activation === "applied") this.running.set(key, value);
      if (activation === "applied" || activation === "next-session" || reverted) {
        this.pending.delete(source);
      } else if (restart) {
        this.pending.set(source, auto);
      }
    }
  }

  record(keys: readonly string[], activation: Activation, auto: boolean) {
    for (const key of keys) {
      if (activation === "restart") this.pending.set(key, auto);
      else if (activation !== "unchanged") this.pending.delete(key);
    }
  }

  launch(changed: boolean, auto: boolean) {
    if (!changed) this.pending.delete("launch");
    else if (!this.pending.has("launch")) this.pending.set("launch", auto);
  }
}

export function observedBusy(rt: AgentRuntime): boolean {
  if (rt.submissions > 0) return true;
  for (const session of rt.childSessions.values()) {
    if (session.status !== "idle" || (session.pending_interaction_count ?? 0) > 0) return true;
  }
  return false;
}
