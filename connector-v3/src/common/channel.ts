/**
 * Single source of truth for Connector channel identity (`release` vs `alpha`).
 *
 * When `alpha/connector-alpha` is mirrored from `connector-v3`, changing
 * `DEFAULT_APP_CHANNEL` in this file flips the default data directory, ports,
 * mDNS service type, default cloud server URL, and CLI shim names while keeping
 * the rest of `connector-v3/src/` identical across channels.
 */

export type AppChannel = "release" | "alpha";

export const DEFAULT_APP_CHANNEL: AppChannel = "release";

export interface ChannelIdentity {
  readonly channel: AppChannel;
  readonly dotDirName: string;
  readonly defaultLocalMcpPort: number;
  readonly defaultLanPort: number;
  readonly lanMdnsServiceType: string;
  readonly defaultCloudServerUrl: string;
  readonly cliCommandNames: readonly [string, string];
  readonly cliWinBinDirName: string;
  readonly cliManagedMarker: string;
  readonly cliPathMarker: string;
}

export interface ResolveChannelOptions {
  alpha?: boolean;
  channel?: string;
  env?: NodeJS.ProcessEnv;
}

const CHANNEL_PROFILES: Readonly<Record<AppChannel, ChannelIdentity>> = {
  release: {
    channel: "release",
    dotDirName: ".agents-anywhere",
    defaultLocalMcpPort: 18940,
    defaultLanPort: 17420,
    lanMdnsServiceType: "_agents-anywhere._tcp.local",
    defaultCloudServerUrl: "https://v3.agents-anywhere.com/api/control",
    cliCommandNames: ["orches", "anywhere-cli"],
    cliWinBinDirName: "AgentsAnywhere",
    cliManagedMarker: "Agents Anywhere",
    cliPathMarker: "Agents Anywhere CLI",
  },
  alpha: {
    channel: "alpha",
    dotDirName: ".agents-anywhere-alpha",
    defaultLocalMcpPort: 18941,
    defaultLanPort: 17430,
    lanMdnsServiceType: "_agents-anywhere-alpha._tcp.local",
    defaultCloudServerUrl: "https://alpha.agents-anywhere.com/api/control",
    cliCommandNames: ["orches-alpha", "anywhere-cli-alpha"],
    cliWinBinDirName: "AgentsAnywhereAlpha",
    cliManagedMarker: "Agents Anywhere Alpha",
    cliPathMarker: "Agents Anywhere Alpha CLI",
  },
};

function parseChannelValue(raw: string | undefined): AppChannel | null {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "alpha") return "alpha";
  if (normalized === "release" || normalized === "stable" || normalized === "beta") return "release";
  return null;
}

/**
 * Resolves the active Connector channel with precedence:
 *   1. `opts.alpha === true` -> `"alpha"`
 *   2. explicit `opts.channel`
 *   3. `env.AA_CHANNEL`
 *   4. `DEFAULT_APP_CHANNEL`
 */
export function resolveChannel(opts?: ResolveChannelOptions): AppChannel {
  if (opts?.alpha === true) return "alpha";
  const explicit = parseChannelValue(opts?.channel);
  if (explicit) return explicit;
  const env = opts?.env ?? process.env;
  const fromEnv = parseChannelValue(env.AA_CHANNEL);
  if (fromEnv) return fromEnv;
  return DEFAULT_APP_CHANNEL;
}

export function getChannelProfile(channel: AppChannel = DEFAULT_APP_CHANNEL): ChannelIdentity {
  return CHANNEL_PROFILES[channel];
}

export function getActiveChannelProfile(opts?: ResolveChannelOptions): ChannelIdentity {
  return CHANNEL_PROFILES[resolveChannel(opts)];
}
