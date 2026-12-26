/**
 * The environment a Connector hands to what it starts for the user (agent processes, terminals).
 *
 * Desktop runs the Connector as `ELECTRON_RUN_AS_NODE=1 <electron> connector serve --rpc`. That switch is about the
 * Connector's own process; passed on, it turns every Electron program the user starts from an agent or a terminal
 * (an editor, a dev server's window) into a plain Node, so it is dropped here.
 */
const PRIVATE_KEYS = [
  "ELECTRON_RUN_AS_NODE",
  "AA_BUNDLED_NODE_BIN",
  "AA_ORCHES_ENTRY",
  "AA_ORCHES_BIN",
  "AA_CONNECTOR_HOST_KIND",
  "AA_CONNECTOR_USE_ELECTRON_NODE",
  "AA_CONNECTOR_EXEC_PATH",
  "AA_CONNECTOR_CLI_ENTRY",
] as const;

export function inheritedEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || (PRIVATE_KEYS as readonly string[]).includes(key)) continue;
    out[key] = value;
  }
  return out;
}
