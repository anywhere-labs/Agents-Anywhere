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

type SettingValue = string | boolean | null;
type SettingStatus = Activation | "failed" | "unknown";
interface LiveSetting {
  status: SettingStatus;
  // Absent for secrets and for values the hook hasn't confirmed.
  effective?: SettingValue;
  desired?: SettingValue;
  secret: boolean;
}

function displayValue(value: unknown): SettingValue {
  return typeof value === "string" || typeof value === "boolean" ? value : null;
}

/** One generation only. Never retain a secret, even as a fingerprint for equality. */
export class RuntimeActivation {
  private readonly fields = new Map<string, LiveSetting>();
  private readonly pending = new Map<string, boolean>();

  constructor(settings: Readonly<Record<string, unknown>> = {}, schema: readonly PluginSettingField[] = []) {
    for (const field of schema) {
      const secret = field.type === "secret";
      const value = secret ? null : displayValue(settings[field.key]);
      this.fields.set(field.key, {
        secret, status: "applied",
        ...(secret ? {} : { effective: value, desired: value }),
      });
    }
  }

  get required(): boolean { return this.pending.size > 0; }
  get automatic(): boolean { return this.required && [...this.pending.values()].every(Boolean); }

  status(field: PluginSettingField, desired: unknown) {
    const live = this.fields.get(field.key);
    if (!live || live.secret !== (field.type === "secret") ||
        (!live.secret && live.status !== "failed" && displayValue(desired) !== live.desired)) {
      return { status: "unknown" as const };
    }
    return {
      status: live.status,
      ...(live.status === "failed" ? { retryable: true } : {}),
      ...(!live.secret && live.effective !== undefined ? { effective_value: live.effective } : {}),
    };
  }

  changed(patch: Record<string, unknown>, desired: Record<string, unknown>) {
    return Object.fromEntries(Object.entries(patch).filter(([key]) => {
      const live = this.fields.get(key);
      return !live || live.secret || live.status === "failed" || displayValue(desired[key]) !== live.desired;
    }));
  }

  failed(keys: string[]) {
    for (const key of keys) {
      const live = this.fields.get(key);
      if (!live) continue;
      live.status = "failed";
      // A throwing hook may have applied part of a batch. Retry even when saving the same value.
      delete live.effective;
      delete live.desired;
      if (this.pending.has("setting:" + key)) this.pending.set("setting:" + key, false);
    }
  }

  settings(
    keys: string[], desired: Record<string, unknown>, result: RuntimeSettingsResult,
    auto: boolean, schema: readonly PluginSettingField[] = [],
  ) {
    // API v1 gives one flag for a batch. Attribute it to cold keys, unless every key is hot.
    const hot = new Set(schema.filter(field => field.activation
      ? field.activation !== "restart" : field.restartRequired === false).map(field => field.key));
    const hasCold = keys.some(key => !hot.has(key));
    for (const key of keys) {
      const live = this.fields.get(key);
      const activation = result.activationByKey?.[key] ?? result.activation;
      const restart = activation === undefined
        ? !result.activationByKey && result.restartRequired && (!hasCold || !hot.has(key))
        : activation === "restart";
      const source = "setting:" + key;
      const value = live && !live.secret ? displayValue(desired[key]) : undefined;
      const reverted = value !== undefined && value === live?.effective;
      if (activation === "applied" || activation === "next-session" || reverted) {
        this.pending.delete(source);
      } else if (restart) {
        this.pending.set(source, auto);
      }
      if (!live) continue;
      if (value !== undefined) live.desired = value;
      if (activation === "applied" && value !== undefined) live.effective = value;
      live.status = this.pending.has(source) ? "restart"
        : reverted && restart ? "unchanged" : activation ?? (reverted ? "unchanged" : "unknown");
      if (live.status === "unknown" || live.status === "next-session") delete live.effective;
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
    else this.pending.set("launch", auto);
  }
}

export function observedBusy(rt: AgentRuntime): boolean {
  if (rt.submissions > 0) return true;
  for (const session of rt.childSessions.values()) {
    if (session.status !== "idle" || (session.pending_interaction_count ?? 0) > 0) return true;
  }
  return false;
}
