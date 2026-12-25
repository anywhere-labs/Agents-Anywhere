import { z } from "meshcall";

import {
  DEFAULT_APP_CHANNEL,
  getChannelProfile,
  resolveChannel,
  type ResolveChannelOptions,
} from "../../common/channel.js";

export const DEFAULT_LAN_PORT = getChannelProfile(DEFAULT_APP_CHANNEL).defaultLanPort;
export const LAN_PORT_FALLBACK_RANGE = 20;
export const LAN_PAIRING_PROFILE_ID = "__lan__";
export const LAN_HOP_METADATA_KEY = "aa-lan-hop";
export const LAN_PROTOCOL_VERSION = 1;
export const LAN_MDNS_SERVICE_TYPE = getChannelProfile(DEFAULT_APP_CHANNEL).lanMdnsServiceType;

export function resolveDefaultLanPort(opts?: ResolveChannelOptions): number {
  return getChannelProfile(resolveChannel(opts)).defaultLanPort;
}

export function resolveLanMdnsServiceType(opts?: ResolveChannelOptions): string {
  return getChannelProfile(resolveChannel(opts)).lanMdnsServiceType;
}
export const LAN_TUNNEL_PROOF_DOMAIN = "aa-lan-tunnel-v1\0";
export const LAN_TUNNEL_TTL_SECONDS = 4 * 3600;
export const DEFAULT_LAN_QR_TTL_SECONDS = 5 * 60;
export const MAX_LAN_QR_TTL_SECONDS = 30 * 60;

export const LanEndpointKindSchema = z.enum(["lan", "vpn", "mdns", "custom"]);
export type LanEndpointKind = z.infer<typeof LanEndpointKindSchema>;

export const LanBindModeSchema = z.enum(["all", "selected"]);
export type LanBindMode = z.infer<typeof LanBindModeSchema>;

export const LanEndpointSpecSchema = z
  .object({
    host: z.string().min(1).max(255),
    port: z.number().int().min(1).max(65535),
    kind: LanEndpointKindSchema,
    label: z.string().max(120).optional(),
    interface_name: z.string().max(64).optional(),
  })
  .meta({ id: "LanEndpointSpec" });
export type LanEndpointSpec = z.infer<typeof LanEndpointSpecSchema>;

export const LanInterfaceInfoSchema = z
  .object({
    name: z.string(),
    address: z.string(),
    family: z.enum(["ipv4", "ipv6"]),
    kind: z.enum(["lan", "vpn", "virtual_bridge"]),
    label: z.string(),
    default_included: z.boolean(),
  })
  .meta({ id: "LanInterfaceInfo" });
export type LanInterfaceInfo = z.infer<typeof LanInterfaceInfoSchema>;

export interface LanIdentity {
  deviceId: string;
  e2ePublicKey: string;
  e2ePrivateKey: string;
  createdAt: string;
}

export interface LanClientIdentity {
  clientPublicKey: string;
  clientPrivateKey: string;
  createdAt: string;
}

export interface LanSettings {
  enabled: boolean;
  port: number;
  bindMode: LanBindMode;
  selectedInterfaces: string[];
  customEndpoints: string[];
  mdnsEnabled: boolean;
  /** Whether directly connected LAN clients may use this machine as a 1-hop jump host. */
  allowJumpRelay: boolean;
  /** Whether paired LAN peers are allowed to relay 1-hop calls into this machine. */
  allowBeingRelayed: boolean;
}

export const DEFAULT_LAN_SETTINGS: LanSettings = {
  enabled: false,
  port: DEFAULT_LAN_PORT,
  bindMode: "all",
  selectedInterfaces: [],
  customEndpoints: [],
  mdnsEnabled: true,
  allowJumpRelay: true,
  allowBeingRelayed: true,
};

export interface LanPairedClientRecord {
  clientPubKey: string;
  clientLabel: string;
  platform: string | null;
  allowRelayThrough: boolean;
  pairedAt: string;
  lastSeenAt: string | null;
}

export interface LanPeerRecord {
  peerDeviceId: string;
  cloudDeviceId: string | null;
  name: string;
  deviceColor: string | null;
  platform: string | null;
  e2ePublicKey: string;
  endpoints: LanEndpointSpec[];
  lastGoodEndpoint: string | null;
  pinnedEndpoint: string | null;
  allowRelay: boolean;
  addedAt: string;
  lastConnectedAt: string | null;
}

export const LanHelloPayloadSchema = z
  .object({
    protocol_version: z.literal(LAN_PROTOCOL_VERSION),
    device_id: z.string().min(1),
    cloud_device_id: z.string().nullable().optional(),
    device_name: z.string(),
    device_color: z.string().nullable().optional(),
    platform: z.string(),
    connector_version: z.string(),
    e2e_public_key: z.string().min(1),
    endpoints: z.array(LanEndpointSpecSchema),
    server_time_ms: z.number().int().nonnegative(),
  })
  .meta({ id: "LanHelloPayload" });
export type LanHelloPayload = z.infer<typeof LanHelloPayloadSchema>;

export const LanPairedClientInfoSchema = z
  .object({
    client_pub_key: z.string(),
    client_label: z.string(),
    platform: z.string().nullable(),
    allow_relay_through: z.boolean(),
    paired_at: z.string(),
    last_seen_at: z.string().nullable(),
  })
  .meta({ id: "LanPairedClientInfo" });
export type LanPairedClientInfo = z.infer<typeof LanPairedClientInfoSchema>;

export const LanPeerStatusEnumSchema = z.enum(["online", "offline", "connecting", "revoked", "error"]);
export type LanPeerStatus = z.infer<typeof LanPeerStatusEnumSchema>;

export const LanPeerInfoSchema = z
  .object({
    peer_device_id: z.string(),
    cloud_device_id: z.string().nullable().optional(),
    name: z.string(),
    device_color: z.string().nullable().optional(),
    platform: z.string().nullable(),
    e2e_public_key: z.string(),
    endpoints: z.array(LanEndpointSpecSchema),
    last_good_endpoint: z.string().nullable(),
    pinned_endpoint: z.string().nullable(),
    active_endpoint: z.string().nullable().optional(),
    active_endpoint_kind: LanEndpointKindSchema.nullable().optional(),
    allow_relay: z.boolean(),
    status: LanPeerStatusEnumSchema,
    last_error: z.string().nullable(),
    added_at: z.string(),
    last_connected_at: z.string().nullable(),
  })
  .meta({ id: "LanPeerInfo" });
export type LanPeerInfo = z.infer<typeof LanPeerInfoSchema>;

/** Minimal peer record exposed over `aa.v3.Device/lan_list_peers` to a direct (`hop = 0`) LAN client. */
export const LanRelayedPeerInfoSchema = z
  .object({
    peer_device_id: z.string(),
    cloud_device_id: z.string().nullable().optional(),
    name: z.string(),
    device_color: z.string().nullable().optional(),
    platform: z.string().nullable(),
    e2e_public_key: z.string().optional(),
    status: LanPeerStatusEnumSchema,
    last_error: z.string().nullable().optional(),
    relay_host_device_id: z.string(),
    relay_host_name: z.string(),
    allow_relay: z.boolean().optional(),
    active_endpoint: z.string().nullable().optional(),
    active_endpoint_kind: LanEndpointKindSchema.nullable().optional(),
  })
  .meta({ id: "LanRelayedPeerInfo" });
export type LanRelayedPeerInfo = z.infer<typeof LanRelayedPeerInfoSchema>;

export const LanDiscoveredDeviceSchema = z
  .object({
    device_id: z.string(),
    cloud_device_id: z.string().nullable().optional(),
    name: z.string(),
    device_color: z.string().nullable().optional(),
    platform: z.string().nullable(),
    port: z.number().int().min(1).max(65535),
    endpoints: z.array(LanEndpointSpecSchema),
    e2e_public_key: z.string().nullable().optional(),
    already_in_list: z.boolean().optional(),
  })
  .meta({ id: "LanDiscoveredDevice" });
export type LanDiscoveredDevice = z.infer<typeof LanDiscoveredDeviceSchema>;

export const LanStatusSchema = z
  .object({
    enabled: z.boolean(),
    running: z.boolean(),
    port: z.number().int().min(0).max(65535),
    actual_port: z.number().int().min(1).max(65535).nullable(),
    bind_mode: LanBindModeSchema,
    selected_interfaces: z.array(z.string()),
    custom_endpoints: z.array(z.string()),
    mdns_enabled: z.boolean(),
    allow_jump_relay: z.boolean(),
    allow_being_relayed: z.boolean(),
    device_id: z.string(),
    device_name: z.string(),
    device_color: z.string().nullable(),
    e2e_public_key: z.string(),
    endpoints: z.array(LanEndpointSpecSchema),
    interfaces: z.array(LanInterfaceInfoSchema),
    paired_clients_count: z.number().int().nonnegative(),
    peers_count: z.number().int().nonnegative(),
    last_error: z.string().nullable(),
  })
  .meta({ id: "LanStatus" });
export type LanStatus = z.infer<typeof LanStatusSchema>;

export interface LanPairingUriPayload {
  version: 1;
  deviceId: string;
  e2ePublicKey: string;
  port: number;
  endpoints: LanEndpointSpec[];
  deviceName?: string;
  deviceColor?: string;
  pairToken?: string;
}

export function normalizeLanSettings(
  raw: Partial<LanSettings> | null | undefined,
  defaultPort: number = resolveDefaultLanPort(),
): LanSettings {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_LAN_SETTINGS, port: defaultPort };
  const port =
    typeof raw.port === "number" && Number.isInteger(raw.port) && raw.port >= 0 && raw.port <= 65535
      ? raw.port
      : defaultPort;
  const bindMode: LanBindMode = raw.bindMode === "selected" ? "selected" : "all";
  const selectedInterfaces = Array.isArray(raw.selectedInterfaces)
    ? [...new Set(raw.selectedInterfaces.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim()))]
    : [];
  const customEndpoints = Array.isArray(raw.customEndpoints)
    ? [...new Set(raw.customEndpoints.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim()))]
    : [];
  return {
    enabled: Boolean(raw.enabled),
    port,
    bindMode,
    selectedInterfaces,
    customEndpoints,
    mdnsEnabled: raw.mdnsEnabled !== false,
    allowJumpRelay: raw.allowJumpRelay !== false,
    allowBeingRelayed: raw.allowBeingRelayed !== false,
  };
}
