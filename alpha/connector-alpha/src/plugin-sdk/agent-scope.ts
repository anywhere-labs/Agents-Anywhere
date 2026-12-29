import type { Context } from "cordis";
import type { AgentServices } from "./types.js";

// One list for isolation and provisioning. Check the callable surface of untyped JS packages too.
const requiredMethods = {
  agentRuntime: ["probe", "createRuntime"],
  ops: [],
  auth: [],
  configDriver: ["inspect", "diff", "apply", "restore"],
  mcpDriver: ["list", "diff", "apply", "remove"],
  usage: ["readUsage"],
  actions: ["invoke"],
  lifecycle: [],
} as const satisfies { [K in keyof Required<AgentServices>]: readonly (keyof NonNullable<AgentServices[K]>)[] };

const names = Object.keys(requiredMethods) as (keyof AgentServices)[];

export function isAgentService(name: string): name is keyof AgentServices {
  return Object.hasOwn(requiredMethods, name);
}

export function isolateAgentServices(parent: Context): Context {
  return names.reduce((ctx, name) => ctx.isolate(name), parent);
}

export function provideAgentServices(scope: Context, services: Partial<AgentServices>): () => Promise<void> {
  const releases: Array<() => Promise<void>> = [];
  const release = async () => {
    await Promise.all(releases.map((dispose) => dispose()));
  };
  try {
    for (const name of names) {
      const service = services[name] ?? scope.get(name);
      if (service === undefined && name !== "agentRuntime") continue;
      for (const method of requiredMethods[name]) {
        if (!service || typeof Reflect.get(service, method) !== "function") {
          throw new Error(`Agent service ${name} requires ${method}()`);
        }
      }
      // Child components own their bindings. Only adapt services returned by a factory.
      if (services[name] !== undefined) releases.push(scope.provide(name, service));
    }
    return release;
  } catch (error) {
    // Cordis withdraws each binding synchronously before waiting for dependents.
    void release();
    throw error;
  }
}
