/**
 * Zero-dependency RFC 6762 mDNS advertiser and one-shot browser for `_agents-anywhere._tcp.local`.
 *
 * Gracefully no-ops in restricted/headless sandboxes where UDP multicast (224.0.0.251:5353)
 * cannot bind or join membership.
 */

import dgram from "node:dgram";
import os from "node:os";

import { resolveLanMdnsServiceType, type LanDiscoveredDevice, type LanEndpointSpec } from "./types.js";
import { resolveMdnsHostname } from "./network-interfaces.js";

const MDNS_ADDR = "224.0.0.251";
const MDNS_PORT = 5353;

const TYPE_A = 1;
const TYPE_PTR = 12;
const TYPE_TXT = 16;
const TYPE_SRV = 33;
const TYPE_ANY = 255;
const CLASS_IN = 1;
const CLASS_IN_FLUSH = 0x8001;

function encodeDnsName(name: string): Buffer {
  const clean = name.replace(/\.$/, "");
  if (!clean) return Buffer.from([0]);
  const parts = clean.split(".");
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const buf = Buffer.from(part, "utf8");
    if (buf.length === 0 || buf.length > 63) continue;
    chunks.push(Buffer.from([buf.length]), buf);
  }
  chunks.push(Buffer.from([0]));
  return Buffer.concat(chunks);
}

function decodeDnsName(packet: Buffer, offset: number, depth = 0): { name: string; nextOffset: number } | null {
  if (depth > 16 || offset < 0 || offset >= packet.length) return null;
  const labels: string[] = [];
  let cursor = offset;
  let jumped = false;
  let endOffset = offset;

  while (cursor < packet.length) {
    const len = packet[cursor]!;
    if (len === 0) {
      if (!jumped) endOffset = cursor + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (cursor + 1 >= packet.length) return null;
      const ptr = ((len & 0x3f) << 8) | packet[cursor + 1]!;
      if (!jumped) endOffset = cursor + 2;
      const resolved = decodeDnsName(packet, ptr, depth + 1);
      if (!resolved) return null;
      if (resolved.name) labels.push(resolved.name);
      jumped = true;
      break;
    }
    if (len > 63 || cursor + 1 + len > packet.length) return null;
    labels.push(packet.subarray(cursor + 1, cursor + 1 + len).toString("utf8"));
    cursor += 1 + len;
    if (!jumped) endOffset = cursor;
  }

  return { name: labels.join("."), nextOffset: endOffset };
}

interface DnsRecord {
  name: string;
  type: number;
  cls: number;
  ttl: number;
  rdata: Buffer;
}

function encodeRecord(r: DnsRecord): Buffer {
  const nameBuf = encodeDnsName(r.name);
  const header = Buffer.alloc(10);
  header.writeUInt16BE(r.type, 0);
  header.writeUInt16BE(r.cls, 2);
  header.writeUInt32BE(r.ttl, 4);
  header.writeUInt16BE(r.rdata.length, 8);
  return Buffer.concat([nameBuf, header, r.rdata]);
}

function encodeTxtData(entries: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(entries)) {
    const kv = Buffer.from(`${k}=${v}`, "utf8");
    if (kv.length === 0 || kv.length > 255) continue;
    parts.push(Buffer.from([kv.length]), kv);
  }
  return parts.length > 0 ? Buffer.concat(parts) : Buffer.from([0]);
}

function decodeTxtData(rdata: Buffer): Record<string, string> {
  const result: Record<string, string> = {};
  let offset = 0;
  while (offset < rdata.length) {
    const len = rdata[offset]!;
    offset += 1;
    if (len === 0 || offset + len > rdata.length) break;
    const str = rdata.subarray(offset, offset + len).toString("utf8");
    offset += len;
    const eq = str.indexOf("=");
    if (eq > 0) {
      result[str.slice(0, eq)] = str.slice(eq + 1);
    }
  }
  return result;
}

function encodeIpv4(ip: string): Buffer | null {
  const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return Buffer.from(parts);
}

function buildPtrQuery(serviceName: string): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0); // id
  header.writeUInt16BE(0, 2); // flags: standard query
  header.writeUInt16BE(1, 4); // qdcount = 1
  const qname = encodeDnsName(serviceName);
  const qtail = Buffer.alloc(4);
  qtail.writeUInt16BE(TYPE_PTR, 0);
  qtail.writeUInt16BE(CLASS_IN, 2);
  return Buffer.concat([header, qname, qtail]);
}

function buildResponsePacket(answers: DnsRecord[], additionals: DnsRecord[] = []): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0);
  header.writeUInt16BE(0x8400, 2); // QR=1, AA=1
  header.writeUInt16BE(0, 4); // qdcount
  header.writeUInt16BE(answers.length, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(additionals.length, 10);
  return Buffer.concat([header, ...answers.map(encodeRecord), ...additionals.map(encodeRecord)]);
}

interface ParsedDnsPacket {
  isResponse: boolean;
  questions: Array<{ name: string; type: number }>;
  records: DnsRecord[];
}

function parseDnsPacket(buf: Buffer): ParsedDnsPacket | null {
  if (buf.length < 12) return null;
  const flags = buf.readUInt16BE(2);
  const isResponse = (flags & 0x8000) !== 0;
  const qdCount = buf.readUInt16BE(4);
  const anCount = buf.readUInt16BE(6);
  const nsCount = buf.readUInt16BE(8);
  const arCount = buf.readUInt16BE(10);

  let offset = 12;
  const questions: Array<{ name: string; type: number }> = [];
  for (let i = 0; i < qdCount; i++) {
    const decoded = decodeDnsName(buf, offset);
    if (!decoded || decoded.nextOffset + 4 > buf.length) return null;
    const type = buf.readUInt16BE(decoded.nextOffset);
    questions.push({ name: decoded.name.toLowerCase(), type });
    offset = decoded.nextOffset + 4;
  }

  const totalRecords = anCount + nsCount + arCount;
  const records: DnsRecord[] = [];
  for (let i = 0; i < totalRecords; i++) {
    const decoded = decodeDnsName(buf, offset);
    if (!decoded || decoded.nextOffset + 10 > buf.length) break;
    const type = buf.readUInt16BE(decoded.nextOffset);
    const cls = buf.readUInt16BE(decoded.nextOffset + 2) & 0x7fff;
    const ttl = buf.readUInt32BE(decoded.nextOffset + 4);
    const rdlen = buf.readUInt16BE(decoded.nextOffset + 8);
    const dataStart = decoded.nextOffset + 10;
    if (dataStart + rdlen > buf.length) break;
    records.push({
      name: decoded.name.toLowerCase(),
      type,
      cls,
      ttl,
      rdata: buf.subarray(dataStart, dataStart + rdlen),
    });
    offset = dataStart + rdlen;
  }

  return { isResponse, questions, records };
}

export interface LanMdnsAdvertiserDescriptor {
  deviceId: string;
  deviceName: string;
  deviceColor: string | null;
  platform: string;
  port: number;
  ipv4Addresses: string[];
}

export class LanMdnsAdvertiser {
  private socket: dgram.Socket | null = null;
  private getDescriptor: () => LanMdnsAdvertiserDescriptor | null;
  private serviceType: string;
  private onLog?: (level: "debug" | "info" | "warn", msg: string, fields?: Record<string, unknown>) => void;
  private running = false;

  constructor(options: {
    getDescriptor: () => LanMdnsAdvertiserDescriptor | null;
    serviceType?: string;
    onLog?: (level: "debug" | "info" | "warn", msg: string, fields?: Record<string, unknown>) => void;
  }) {
    this.getDescriptor = options.getDescriptor;
    this.serviceType = options.serviceType ?? resolveLanMdnsServiceType();
    this.onLog = options.onLog;
  }

  get isRunning(): boolean {
    return this.running;
  }

  async start(): Promise<boolean> {
    if (this.running) return true;
    try {
      const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
      await new Promise<void>((resolve, reject) => {
        const onErr = (err: Error) => {
          sock.off("listening", onListen);
          reject(err);
        };
        const onListen = () => {
          sock.off("error", onErr);
          resolve();
        };
        sock.once("error", onErr);
        sock.once("listening", onListen);
        sock.bind(MDNS_PORT);
      });
      sock.on("error", (err) => {
        this.onLog?.("debug", "lan mdns socket error", { error: err.message });
      });
      try {
        sock.addMembership(MDNS_ADDR);
        sock.setMulticastTTL(255);
        sock.setMulticastLoopback(true);
      } catch (err) {
        this.onLog?.("debug", "lan mdns multicast membership skipped", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      sock.on("message", (msg) => {
        this.handlePacket(msg);
      });
      this.socket = sock;
      this.running = true;
      this.announce(120);
      return true;
    } catch (err) {
      this.onLog?.("debug", "lan mdns advertiser unavailable (continuing without mDNS)", {
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  announce(ttl = 120): void {
    const sock = this.socket;
    if (!sock || !this.running) return;
    const desc = this.getDescriptor();
    if (!desc) return;
    const packet = this.buildAnnouncement(desc, ttl);
    sock.send(packet, MDNS_PORT, MDNS_ADDR, () => undefined);
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    try {
      this.announce(0); // goodbye packet
    } catch {
      // ignore
    }
    this.running = false;
    const sock = this.socket;
    this.socket = null;
    if (sock) {
      await new Promise<void>((resolve) => {
        try {
          sock.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
  }

  private handlePacket(msg: Buffer): void {
    const parsed = parseDnsPacket(msg);
    if (!parsed || parsed.isResponse) return;
    const desc = this.getDescriptor();
    if (!desc) return;
    const serviceLower = this.serviceType.toLowerCase();
    const instanceName = this.instanceFqdn(desc.deviceId).toLowerCase();
    const matched = parsed.questions.some(
      (q) =>
        (q.name === serviceLower && (q.type === TYPE_PTR || q.type === TYPE_ANY)) ||
        (q.name === instanceName && (q.type === TYPE_SRV || q.type === TYPE_TXT || q.type === TYPE_ANY)),
    );
    if (matched) {
      this.announce(120);
    }
  }

  private instanceFqdn(deviceId: string): string {
    const shortId = deviceId.replace(/[^A-Za-z0-9-]/g, "").slice(0, 16) || "device";
    return `aa-${shortId}.${this.serviceType}`;
  }

  private buildAnnouncement(desc: LanMdnsAdvertiserDescriptor, ttl: number): Buffer {
    const instanceName = this.instanceFqdn(desc.deviceId);
    const hostFqdn = resolveMdnsHostname(os.hostname()) ?? `${instanceName.split(".")[0]}.local`;

    const ptrRdata = encodeDnsName(instanceName);
    const srvPrefix = Buffer.alloc(6);
    srvPrefix.writeUInt16BE(0, 0);
    srvPrefix.writeUInt16BE(0, 2);
    srvPrefix.writeUInt16BE(desc.port, 4);
    const srvRdata = Buffer.concat([srvPrefix, encodeDnsName(hostFqdn)]);

    const txtEntries: Record<string, string> = {
      v: "1",
      id: desc.deviceId,
      name: desc.deviceName.slice(0, 64),
      p: String(desc.port),
      plat: desc.platform,
    };
    if (desc.deviceColor) txtEntries.c = desc.deviceColor;
    const txtRdata = encodeTxtData(txtEntries);

    const answers: DnsRecord[] = [
      { name: this.serviceType, type: TYPE_PTR, cls: CLASS_IN, ttl, rdata: ptrRdata },
      { name: instanceName, type: TYPE_SRV, cls: CLASS_IN_FLUSH, ttl, rdata: srvRdata },
      { name: instanceName, type: TYPE_TXT, cls: CLASS_IN_FLUSH, ttl, rdata: txtRdata },
    ];

    const additionals: DnsRecord[] = [];
    for (const ip of desc.ipv4Addresses) {
      const encoded = encodeIpv4(ip);
      if (!encoded) continue;
      additionals.push({ name: hostFqdn, type: TYPE_A, cls: CLASS_IN_FLUSH, ttl, rdata: encoded });
    }
    return buildResponsePacket(answers, additionals);
  }
}

export async function discoverLanDevicesViaMdns(options: {
  timeoutMs?: number;
  excludeDeviceIds?: ReadonlySet<string>;
  serviceType?: string;
} = {}): Promise<LanDiscoveredDevice[]> {
  const timeoutMs = Math.max(300, Math.min(options.timeoutMs ?? 2_000, 8_000));
  const exclude = options.excludeDeviceIds ?? new Set<string>();
  const serviceType = options.serviceType ?? resolveLanMdnsServiceType();

  const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
  const srvByInstance = new Map<string, { target: string; port: number }>();
  const txtByInstance = new Map<string, Record<string, string>>();
  const ipsByHost = new Map<string, Set<string>>();
  const senderIpsByInstance = new Map<string, Set<string>>();

  try {
    await new Promise<void>((resolve, reject) => {
      const onErr = (err: Error) => {
        sock.off("listening", onListen);
        reject(err);
      };
      const onListen = () => {
        sock.off("error", onErr);
        resolve();
      };
      sock.once("error", onErr);
      sock.once("listening", onListen);
      sock.bind(0);
    });
  } catch {
    try {
      sock.close();
    } catch {
      // ignore
    }
    return [];
  }

  sock.on("error", () => undefined);
  sock.on("message", (msg, rinfo) => {
    const parsed = parseDnsPacket(msg);
    if (!parsed || !parsed.isResponse) return;

    const serviceSuffix = `.${serviceType.toLowerCase()}`;
    const touchedInstances: string[] = [];

    for (const rec of parsed.records) {
      if (rec.ttl === 0) continue;
      if (rec.type === TYPE_SRV && rec.name.endsWith(serviceSuffix) && rec.rdata.length >= 7) {
        const port = rec.rdata.readUInt16BE(4);
        const target = decodeDnsName(msg, msg.indexOf(rec.rdata) + 6) ?? decodeDnsName(rec.rdata, 6);
        if (port >= 1 && port <= 65535 && target?.name) {
          srvByInstance.set(rec.name, { target: target.name.toLowerCase(), port });
          touchedInstances.push(rec.name);
        }
      } else if (rec.type === TYPE_TXT && rec.name.endsWith(serviceSuffix)) {
        txtByInstance.set(rec.name, decodeTxtData(rec.rdata));
        touchedInstances.push(rec.name);
      } else if (rec.type === TYPE_A && rec.rdata.length === 4) {
        const ip = `${rec.rdata[0]}.${rec.rdata[1]}.${rec.rdata[2]}.${rec.rdata[3]}`;
        let set = ipsByHost.get(rec.name);
        if (!set) {
          set = new Set();
          ipsByHost.set(rec.name, set);
        }
        set.add(ip);
      }
    }

    if (rinfo.address && touchedInstances.length > 0) {
      for (const inst of touchedInstances) {
        let set = senderIpsByInstance.get(inst);
        if (!set) {
          set = new Set();
          senderIpsByInstance.set(inst, set);
        }
        set.add(rinfo.address);
      }
    }
  });

  const query = buildPtrQuery(serviceType);
  sock.send(query, MDNS_PORT, MDNS_ADDR, () => undefined);
  const secondBurst = setTimeout(() => {
    try {
      sock.send(query, MDNS_PORT, MDNS_ADDR, () => undefined);
    } catch {
      // ignore
    }
  }, Math.min(450, Math.floor(timeoutMs / 3)));
  secondBurst.unref?.();

  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
  });
  clearTimeout(secondBurst);
  await new Promise<void>((resolve) => {
    try {
      sock.close(() => resolve());
    } catch {
      resolve();
    }
  });

  const devicesById = new Map<string, LanDiscoveredDevice>();
  for (const [instanceName, txt] of txtByInstance.entries()) {
    const deviceId = txt.id?.trim();
    if (!deviceId || exclude.has(deviceId)) continue;
    const srv = srvByInstance.get(instanceName);
    const port = srv?.port ?? Number.parseInt(txt.p ?? "", 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;

    const endpoints: LanEndpointSpec[] = [];
    const seen = new Set<string>();
    const addIp = (host: string, kind: "lan" | "mdns") => {
      const key = `${host}:${port}`;
      if (seen.has(key)) return;
      seen.add(key);
      endpoints.push({ host, port, kind });
    };

    if (srv) {
      for (const ip of ipsByHost.get(srv.target) ?? []) addIp(ip, "lan");
    }
    for (const ip of senderIpsByInstance.get(instanceName) ?? []) addIp(ip, "lan");
    if (srv?.target && srv.target.endsWith(".local")) addIp(srv.target, "mdns");
    if (endpoints.length === 0) continue;

    devicesById.set(deviceId, {
      device_id: deviceId,
      name: txt.name?.trim() || deviceId.slice(0, 8),
      device_color: txt.c?.trim() || null,
      platform: txt.plat?.trim() || null,
      port,
      endpoints,
    });
  }

  return [...devicesById.values()];
}
