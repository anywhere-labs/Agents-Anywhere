/**
 * Synchronous Node.js `module.registerHooks()` singleton module bridge for the
 * isolated Agent Plugin Host (Wave P2+).
 *
 * Ensures external ESM (`.mjs`) and CJS (`.cjs`) third-party plugins — even when
 * loaded from `/tmp` or `~/.agents-anywhere/plugins/` with zero `node_modules`,
 * or from a single-file esbuild `plugin-host-worker.mjs` inside packaged Desktop
 * apps, or even if the plugin ships its own `node_modules/cordis` — always resolve
 * `"cordis"`, `"@anywhere-labs/plugin-sdk"`, and `"@anywhere-labs/aap"` to the
 * exact singleton namespace objects owned by the Plugin Host process.
 */

import { registerHooks, type ModuleHooks } from "node:module";

export const PLUGIN_HOST_SINGLETON_REGISTRY_SYMBOL = Symbol.for("aa.pluginHost.modules");
const VIRTUAL_SPECIFIER_PREFIX = "aa-plugin-host-singleton:";
const VALID_JS_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export type PluginHostSingletonModules = Readonly<Record<string, Record<string, unknown>>>;

interface GlobalWithPluginHostModules {
  [PLUGIN_HOST_SINGLETON_REGISTRY_SYMBOL]?: Record<string, Record<string, unknown>>;
}

let installedHooks: ModuleHooks | null = null;

function getGlobalRegistry(): Record<string, Record<string, unknown>> {
  const g = globalThis as unknown as GlobalWithPluginHostModules;
  if (!g[PLUGIN_HOST_SINGLETON_REGISTRY_SYMBOL]) {
    g[PLUGIN_HOST_SINGLETON_REGISTRY_SYMBOL] = Object.create(null) as Record<
      string,
      Record<string, unknown>
    >;
  }
  return g[PLUGIN_HOST_SINGLETON_REGISTRY_SYMBOL]!;
}

/**
 * Generates pure synchronous ESM re-export source (strictly NO top-level `await`)
 * so both ESM `import` and CJS `require()` (via Node's synchronous `require(esm)`)
 * receive the identical in-memory singleton references.
 */
export function buildSingletonVirtualModuleSource(
  specifier: string,
  namespaceObj: Record<string, unknown>,
): string {
  const exportNames = Object.keys(namespaceObj).filter(
    (key) => key !== "default" && key !== "__esModule" && VALID_JS_IDENTIFIER_RE.test(key),
  );
  const lines = [
    `const __aaSingletonReg = globalThis[Symbol.for("aa.pluginHost.modules")];`,
    `const __aaSingletonNs = __aaSingletonReg[${JSON.stringify(specifier)}];`,
    ...exportNames.map((name) => `export const ${name} = __aaSingletonNs[${JSON.stringify(name)}];`),
    `export default __aaSingletonNs.default !== undefined ? __aaSingletonNs.default : __aaSingletonNs;`,
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * Registers host singleton module namespaces and installs synchronous `module.registerHooks()`
 * interceptors (idempotent: subsequent calls update registered namespaces without double-hooking).
 */
export function installPluginHostModuleHooks(
  modules: PluginHostSingletonModules,
): { uninstall: () => void } {
  const registry = getGlobalRegistry();
  for (const [specifier, ns] of Object.entries(modules)) {
    registry[specifier] = ns;
  }

  if (!installedHooks) {
    installedHooks = registerHooks({
      resolve(specifier, context, nextResolve) {
        const reg = getGlobalRegistry();
        if (Object.prototype.hasOwnProperty.call(reg, specifier)) {
          return {
            url: `${VIRTUAL_SPECIFIER_PREFIX}${encodeURIComponent(specifier)}`,
            shortCircuit: true,
            format: "module",
          };
        }
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (url.startsWith(VIRTUAL_SPECIFIER_PREFIX)) {
          const specifier = decodeURIComponent(url.slice(VIRTUAL_SPECIFIER_PREFIX.length));
          const reg = getGlobalRegistry();
          const ns = reg[specifier];
          if (!ns) {
            throw new Error(`Plugin Host singleton module "${specifier}" is not registered`);
          }
          return {
            format: "module",
            shortCircuit: true,
            source: buildSingletonVirtualModuleSource(specifier, ns),
          };
        }
        return nextLoad(url, context);
      },
    });
  }

  return {
    uninstall: () => {
      if (installedHooks) {
        installedHooks.deregister();
        installedHooks = null;
      }
    },
  };
}
