/**
 * `PairingAndLanPeersService`: Cordis v4 service owning SAS pairing workflows,
 * cloud/LAN paired client allow-lists, mDNS peer discovery, and outbound
 * `LanPeerPool` lifecycle (disposed automatically on Fiber unload).
 */

import { Context, Service, type Disposable } from "cordis";
import { MeshCallError } from "meshcall";

import {
  dedupeEndpoints,
  discoverLanDevicesViaMdns,
  LAN_PAIRING_PROFILE_ID,
  LanPeerPool,
  parseEndpointString,
  type LanDiscoveredDevice,
  type LanEndpointSpec,
  type LanHelloPayload,
  type LanPairedClientInfo,
  type LanPeerInfo,
  type PollLanPeerPairingResult,
  type StartLanPeerPairingResult,
} from "../../runtime/lan/index.js";
import type { DeviceGate } from "../../security/device-gate.js";
import type {
  SasPairingDecision,
  SasPairingListener,
  SasPairingManager,
  SasPairingResolveResult,
  SasPairingView,
} from "../../security/sas-pairing.js";
import type { PairedClientRecord, ProfileRecord, StateDb } from "../../storage/state-db.js";
import "./host-bus.js";

export interface PairingAndLanPeersServiceConfig {
  readonly stateDb: StateDb;
  readonly sas: SasPairingManager;
  readonly gate: DeviceGate;
  readonly defaultLanPort: number;
  readonly lanMdnsServiceType: string;
  readonly disableMdns: boolean;
  readonly getActiveProfile: () => ProfileRecord | null;
  readonly requireProfile: () => ProfileRecord;
  readonly getDeviceName: () => string;
  readonly onNotifySettingsChanged: () => void;
  readonly onNotifyPairedClientsChanged: () => void;
  readonly onRecordLanPairingTelemetry: () => void;
  readonly onLog: (level: "info" | "warn", message: string, fields?: Record<string, unknown>) => void;
}

export class PairingAndLanPeersService extends Service {
  static readonly name = "pairing";
  static readonly inject = ["hostBus"] as const;

  readonly lanPeers: LanPeerPool;
  private readonly config: PairingAndLanPeersServiceConfig;

  constructor(ctx: Context, config: PairingAndLanPeersServiceConfig) {
    super(ctx, "pairing");
    this.config = config;
    this.lanPeers = new LanPeerPool({
      stateDb: config.stateDb,
      getClientIdentity: () => config.stateDb.getOrCreateLanClientIdentity(),
      getSelfDeviceIds: () => {
        const ids = new Set<string>([
          config.stateDb.getMachineId(),
          config.stateDb.getOrCreateLanIdentity().deviceId,
        ]);
        const activeCloudId = config.getActiveProfile()?.binding?.deviceId;
        if (activeCloudId) ids.add(activeCloudId);
        return ids;
      },
      getSelfE2EPublicKey: () => config.stateDb.getOrCreateLanIdentity().e2ePublicKey,
      getSelfLanDeviceId: () => config.stateDb.getOrCreateLanIdentity().deviceId,
      getSelfDeviceName: config.getDeviceName,
      getDefaultClientLabel: config.getDeviceName,
      defaultPort: config.defaultLanPort,
      onPeerChanged: () => {
        config.onNotifySettingsChanged();
        this.ctx.hostBus.emit("status:changed");
      },
      onLog: config.onLog,
    });
  }

  [Service.init](): Disposable<Promise<void>> {
    return async () => {
      await this.lanPeers.dispose().catch(() => undefined);
    };
  }

  listPairings(includeTerminal: boolean): SasPairingView[] {
    const lanPairings = this.config.sas.listPairings(LAN_PAIRING_PROFILE_ID, { includeTerminal });
    const profile = this.config.getActiveProfile();
    const cloudPairings = profile
      ? this.config.sas.listPairings(profile.profileId, { includeTerminal })
      : [];
    return [...lanPairings, ...cloudPairings].sort((a, b) =>
      b.created_at.localeCompare(a.created_at),
    );
  }

  watchPairings(listener: SasPairingListener): () => void {
    return this.config.sas.watchPairings((event) => {
      if (event.profile_id === LAN_PAIRING_PROFILE_ID) {
        listener(event);
        return;
      }
      const active = this.config.stateDb.getActiveProfileId();
      if (active && event.profile_id === active) listener(event);
    });
  }

  resolvePairing(input: {
    pairingId: string;
    decision: SasPairingDecision;
    expectedSasCode?: string;
  }): SasPairingResolveResult {
    const lanMatch = this.config.sas
      .listPairings(LAN_PAIRING_PROFILE_ID, { includeTerminal: true })
      .some((p) => p.pairing_id === input.pairingId);
    if (lanMatch) {
      const result = this.config.sas.resolvePairing({
        profileId: LAN_PAIRING_PROFILE_ID,
        pairingId: input.pairingId,
        decision: input.decision,
        ...(input.expectedSasCode !== undefined ? { expectedSasCode: input.expectedSasCode } : {}),
      });
      if (result.paired_client !== null) {
        this.config.onRecordLanPairingTelemetry();
        this.ctx.hostBus.emit("status:changed");
      }
      return result;
    }
    const profile = this.config.requireProfile();
    const result = this.config.sas.resolvePairing({
      profileId: profile.profileId,
      pairingId: input.pairingId,
      decision: input.decision,
      ...(input.expectedSasCode !== undefined ? { expectedSasCode: input.expectedSasCode } : {}),
    });
    if (result.paired_client !== null) {
      this.config.onNotifyPairedClientsChanged();
    }
    return result;
  }

  listClients(): { profileId: string | null; clients: PairedClientRecord[] } {
    const profile = this.config.getActiveProfile();
    if (!profile) return { profileId: null, clients: [] };
    return {
      profileId: profile.profileId,
      clients: this.config.stateDb.listPairedClients(profile.profileId),
    };
  }

  addClient(input: {
    clientPubKey: string;
    clientLabel: string;
    platform?: string;
  }): PairedClientRecord {
    const profile = this.config.requireProfile();
    const record = this.config.stateDb.upsertPairedClient({
      profileId: profile.profileId,
      clientPubKey: input.clientPubKey,
      clientLabel: input.clientLabel,
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
    });
    this.config.onNotifyPairedClientsChanged();
    return record;
  }

  revokeClient(clientPubKey: string): boolean {
    const profile = this.config.requireProfile();
    const revoked = this.config.gate.revokeClient(profile.profileId, clientPubKey);
    if (revoked) {
      this.config.onNotifyPairedClientsChanged();
    }
    return revoked;
  }

  listLanPairedClients(): LanPairedClientInfo[] {
    return this.config.stateDb.listLanPairedClients().map((c) => ({
      client_pub_key: c.clientPubKey,
      client_label: c.clientLabel,
      platform: c.platform,
      allow_relay_through: c.allowRelayThrough,
      paired_at: c.pairedAt,
      last_seen_at: c.lastSeenAt,
    }));
  }

  updateLanPairedClient(input: {
    clientPubKey: string;
    allowRelayThrough?: boolean;
    clientLabel?: string;
  }): LanPairedClientInfo {
    const updated = this.config.stateDb.updateLanPairedClient(input.clientPubKey, {
      ...(input.allowRelayThrough !== undefined
        ? { allowRelayThrough: input.allowRelayThrough }
        : {}),
      ...(input.clientLabel !== undefined ? { clientLabel: input.clientLabel } : {}),
    });
    if (!updated) {
      throw new MeshCallError("not_found", "Unknown LAN paired client", {
        retryable: false,
        details: { reason: "lan_client_not_found" },
      });
    }
    return {
      client_pub_key: updated.clientPubKey,
      client_label: updated.clientLabel,
      platform: updated.platform,
      allow_relay_through: updated.allowRelayThrough,
      paired_at: updated.pairedAt,
      last_seen_at: updated.lastSeenAt,
    };
  }

  revokeLanPairedClient(clientPubKey: string): boolean {
    const revoked = this.config.gate.revokeLanClient(clientPubKey);
    if (revoked) this.ctx.hostBus.emit("status:changed");
    return revoked;
  }

  async discoverLanDevices(input: {
    timeoutMs?: number;
    knownDeviceIds?: string[];
  }): Promise<LanDiscoveredDevice[]> {
    const selfIds = new Set<string>([
      this.config.stateDb.getMachineId(),
      this.config.stateDb.getOrCreateLanIdentity().deviceId,
    ]);
    const activeCloudId = this.config.getActiveProfile()?.binding?.deviceId;
    if (activeCloudId) selfIds.add(activeCloudId);

    const discovered = this.config.disableMdns
      ? []
      : await discoverLanDevicesViaMdns({
          timeoutMs: input.timeoutMs,
          excludeDeviceIds: selfIds,
          serviceType: this.config.lanMdnsServiceType,
        });

    const knownIds = new Set<string>(input.knownDeviceIds ?? []);
    for (const peer of this.config.stateDb.listLanPeers()) {
      knownIds.add(peer.peerDeviceId);
      if (peer.cloudDeviceId) knownIds.add(peer.cloudDeviceId);
    }

    return discovered.map((d) => ({
      ...d,
      already_in_list:
        knownIds.has(d.device_id) ||
        Boolean(d.cloud_device_id && knownIds.has(d.cloud_device_id)),
    }));
  }

  probeLanEndpoints(input: {
    endpoints: string[];
    expectedDeviceId?: string;
    expectedE2EPublicKey?: string;
  }): Promise<{
    reachable: boolean;
    endpoint: string | null;
    hello: LanHelloPayload | null;
    latency_ms: number | null;
    error: string | null;
  }> {
    return this.lanPeers.probeEndpoints(input);
  }

  startLanPeerPairing(input: {
    uri?: string;
    endpoints?: string[];
    clientLabel?: string;
    allowRelay?: boolean;
    knownDeviceIds?: string[];
  }): Promise<StartLanPeerPairingResult> {
    return this.lanPeers.startPairing(input);
  }

  pollLanPeerPairing(pairingId: string): Promise<PollLanPeerPairingResult> {
    return this.lanPeers.pollPairing(pairingId);
  }

  cancelLanPeerPairing(pairingId: string): boolean {
    return this.lanPeers.cancelPairing(pairingId);
  }

  listLanPeers(): LanPeerInfo[] {
    return this.lanPeers.listPeers();
  }

  updateLanPeer(input: {
    peerDeviceId: string;
    allowRelay?: boolean;
    pinnedEndpoint?: string | null;
    customEndpoints?: string[];
    name?: string;
  }): LanPeerInfo {
    const existing = this.config.stateDb.getLanPeer(input.peerDeviceId);
    if (!existing) {
      throw new MeshCallError("not_found", `Unknown LAN peer: ${input.peerDeviceId}`, {
        retryable: false,
        details: { reason: "lan_peer_not_found" },
      });
    }
    let nextEndpoints = existing.endpoints;
    if (input.customEndpoints !== undefined) {
      const nonCustom = existing.endpoints.filter((e) => e.kind !== "custom");
      const custom: LanEndpointSpec[] = [];
      for (const raw of input.customEndpoints) {
        const parsed = parseEndpointString(raw, this.config.defaultLanPort, "custom");
        if (parsed) custom.push({ ...parsed, kind: "custom", label: "Custom" });
      }
      nextEndpoints = dedupeEndpoints([...custom, ...nonCustom]);
    }
    const updated = this.config.stateDb.upsertLanPeer({
      ...existing,
      ...(input.name !== undefined ? { name: input.name.trim() || existing.name } : {}),
      ...(input.allowRelay !== undefined ? { allowRelay: input.allowRelay } : {}),
      ...(input.pinnedEndpoint !== undefined ? { pinnedEndpoint: input.pinnedEndpoint } : {}),
      endpoints: nextEndpoints,
    });
    if (input.pinnedEndpoint !== undefined && input.pinnedEndpoint !== existing.pinnedEndpoint) {
      void this.lanPeers.disconnectPeer(input.peerDeviceId);
    }
    this.config.onNotifySettingsChanged();
    this.ctx.hostBus.emit("status:changed");
    return this.lanPeers.toPeerInfo(updated);
  }

  removeLanPeer(peerDeviceId: string): Promise<boolean> {
    return this.lanPeers.removePeer(peerDeviceId);
  }

  reconnectLanPeer(peerDeviceId: string): Promise<LanPeerInfo> {
    return this.lanPeers.reconnectPeer(peerDeviceId);
  }
}

declare module "cordis" {
  interface Context {
    pairing: PairingAndLanPeersService;
  }
}
