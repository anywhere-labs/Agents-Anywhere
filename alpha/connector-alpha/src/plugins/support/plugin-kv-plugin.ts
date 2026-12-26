/**
 * `PluginKvService` (`"pluginKv"`): pre-installed support Cordis service inside the isolated
 * Agent Plugin Host giving plugins scoped key/value persistence via Connector Core's
 * `aa.plugin.v1.Host/{get_plugin_kv,set_plugin_kv}` RPCs (zero direct `StateDb` access).
 */

import { Context, Service } from "cordis";

export interface PluginKvBackend {
  get(pluginId: string, key: string): Promise<string | null>;
  set(pluginId: string, key: string, value: string | null): Promise<void>;
}

export interface ScopedPluginKv {
  get(key: string): Promise<string | null>;
  set(key: string, value: string | null): Promise<void>;
  getJson<T>(key: string): Promise<T | null>;
  setJson(key: string, value: unknown | null): Promise<void>;
}

export interface PluginKvServiceConfig {
  readonly backend?: PluginKvBackend;
}

export class PluginKvService extends Service {
  static readonly name = "pluginKv";
  static readonly inject = [] as const;

  private readonly _backend: PluginKvBackend;
  private readonly _fallback = new Map<string, string>();

  constructor(ctx: Context, config: PluginKvServiceConfig = {}) {
    super(ctx, "pluginKv");
    this._backend = config.backend ?? {
      get: async (pluginId, key) => this._fallback.get(`${pluginId}:${key}`) ?? null,
      set: async (pluginId, key, value) => {
        const composite = `${pluginId}:${key}`;
        if (value === null) this._fallback.delete(composite);
        else this._fallback.set(composite, value);
      },
    };
  }

  async get(pluginId: string, key: string): Promise<string | null> {
    return this._backend.get(pluginId, key);
  }

  async set(pluginId: string, key: string, value: string | null): Promise<void> {
    await this._backend.set(pluginId, key, value);
  }

  async getJson<T>(pluginId: string, key: string): Promise<T | null> {
    const raw = await this.get(pluginId, key);
    if (raw === null) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  async setJson(pluginId: string, key: string, value: unknown | null): Promise<void> {
    if (value === null) {
      await this.set(pluginId, key, null);
      return;
    }
    await this.set(pluginId, key, JSON.stringify(value));
  }

  scope(pluginId: string): ScopedPluginKv {
    return {
      get: (key) => this.get(pluginId, key),
      set: (key, value) => this.set(pluginId, key, value),
      getJson: <T>(key: string) => this.getJson<T>(pluginId, key),
      setJson: (key, value) => this.setJson(pluginId, key, value),
    };
  }
}

declare module "cordis" {
  interface Context {
    pluginKv: PluginKvService;
  }
}
