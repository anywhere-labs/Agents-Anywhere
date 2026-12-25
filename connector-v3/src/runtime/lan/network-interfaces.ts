import os from "node:os";

import { dedupeEndpoints, parseEndpointString } from "./crypto.js";
import type { LanEndpointSpec, LanInterfaceInfo, LanSettings } from "./types.js";

const VIRTUAL_BRIDGE_IFACE_RE =
  /^(?:docker\d*|br-[0-9a-f]+|veth.*|virbr\d*|.*vmnet\d*.*|.*vboxnet\d*.*|virtualbox.*|bridge\d*|anpi\d*|awdl\d*|llw\d*|ap\d*|podman\d*|cni\d*|flannel\..*|kube-ipvs\d*|lo\d*|vEthernet.*WSL.*)$/i;

const VPN_IFACE_RE =
  /^(?:tailscale\d*|ts\d*|zt[a-z0-9]*|wg\d*|wireguard.*|easytier.*|utun\d*|tun\d*|tap\d*|nebula\d*|nordlynx|mullvad.*|clash.*|mihomo.*|sing-box.*|ppp\d*|ipsec\d*)$/i;

const WIFI_IFACE_RE = /^(?:en0|wlan\d*|wl\w+|wi-?fi.*)$/i;
const ETHERNET_IFACE_RE = /^(?:en\d+|eth\d+|eno\d+|enp\w+|ethernet.*|以太网.*)$/i;

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number.parseInt(p, 10));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums as [number, number, number, number];
}

export function isCgnatIpv4(ip: string): boolean {
  const o = parseIpv4Octets(ip);
  if (!o) return false;
  // 100.64.0.0/10 (Tailscale, Headscale, EasyTier, Nebula, CGNAT overlay VPNs)
  return o[0] === 100 && o[1] >= 64 && o[1] <= 127;
}

export function isLinkLocalOrLoopbackIpv4(ip: string): boolean {
  const o = parseIpv4Octets(ip);
  if (!o) return false;
  return o[0] === 127 || o[0] === 0 || (o[0] === 169 && o[1] === 254);
}

export function isPrivateIpv4(ip: string): boolean {
  const o = parseIpv4Octets(ip);
  if (!o) return false;
  if (o[0] === 10) return true;
  if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;
  if (o[0] === 192 && o[1] === 168) return true;
  return false;
}

export function isDockerDefaultBridgeIpv4(ip: string): boolean {
  const o = parseIpv4Octets(ip);
  return o !== null && o[0] === 172 && o[1] === 17;
}

export function isUlaIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  return lower.startsWith("fc") || lower.startsWith("fd");
}

export function isLinkLocalOrLoopbackIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  return lower === "::1" || lower === "::" || lower.startsWith("fe80:") || lower.startsWith("::ffff:127.");
}

function classifyVpnLabel(name: string, address: string): string {
  const lower = name.toLowerCase();
  if (lower.startsWith("tailscale") || lower.startsWith("ts") || isCgnatIpv4(address)) {
    return `VPN / Tailscale (${name})`;
  }
  if (lower.startsWith("zt")) return `ZeroTier (${name})`;
  if (lower.startsWith("easytier")) return `EasyTier (${name})`;
  if (lower.startsWith("wg") || lower.includes("wireguard")) return `WireGuard (${name})`;
  return `VPN (${name})`;
}

function classifyLanLabel(name: string): string {
  if (WIFI_IFACE_RE.test(name)) return `Wi-Fi (${name})`;
  if (ETHERNET_IFACE_RE.test(name)) return `LAN (${name})`;
  return `LAN (${name})`;
}

export function classifyInterfaceAddress(
  name: string,
  address: string,
  family: "ipv4" | "ipv6",
): LanInterfaceInfo | null {
  if (family === "ipv4") {
    if (isLinkLocalOrLoopbackIpv4(address)) return null;
  } else {
    if (isLinkLocalOrLoopbackIpv6(address)) return null;
    // Only include ULA (fc00::/7) for IPv6 LAN/VPN by default so we don't expose ISP public IPv6 unexpectedly
    if (!isUlaIpv6(address)) return null;
  }

  // Always check explicit container/VM bridges first (unless CGNAT overlay)
  if (VIRTUAL_BRIDGE_IFACE_RE.test(name) && !(family === "ipv4" && isCgnatIpv4(address))) {
    return {
      name,
      address,
      family,
      kind: "virtual_bridge",
      label: `Virtual (${name})`,
      default_included: false,
    };
  }

  if (family === "ipv4" && isCgnatIpv4(address)) {
    return {
      name,
      address,
      family,
      kind: "vpn",
      label: classifyVpnLabel(name, address),
      default_included: true,
    };
  }

  if (VPN_IFACE_RE.test(name)) {
    // Only include VPN tunnel interfaces that have a private / CGNAT / ULA address
    const validOverlay = family === "ipv4" ? isPrivateIpv4(address) || isCgnatIpv4(address) : isUlaIpv6(address);
    if (!validOverlay) return null;
    return {
      name,
      address,
      family,
      kind: "vpn",
      label: classifyVpnLabel(name, address),
      default_included: true,
    };
  }

  if (family === "ipv4" && isDockerDefaultBridgeIpv4(address) && /bridge|docker|wsl/i.test(name)) {
    return {
      name,
      address,
      family,
      kind: "virtual_bridge",
      label: `Virtual (${name})`,
      default_included: false,
    };
  }

  return {
    name,
    address,
    family,
    kind: "lan",
    label: classifyLanLabel(name),
    default_included: family === "ipv4",
  };
}

export function inspectNetworkInterfaces(
  rawInterfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): LanInterfaceInfo[] {
  const list: LanInterfaceInfo[] = [];
  const seen = new Set<string>();
  for (const [name, entries] of Object.entries(rawInterfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.internal) continue;
      const familyStr = String(entry.family);
      const family: "ipv4" | "ipv6" | null =
        familyStr === "IPv4" || familyStr === "4"
          ? "ipv4"
          : familyStr === "IPv6" || familyStr === "6"
            ? "ipv6"
            : null;
      if (!family) continue;
      const addr = entry.address.split("%")[0]!.trim();
      if (!addr) continue;
      const key = `${name}:${addr}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const info = classifyInterfaceAddress(name, addr, family);
      if (info) list.push(info);
    }
  }
  const order = { lan: 0, vpn: 1, virtual_bridge: 2 } as const;
  list.sort((a, b) => {
    const kindDiff = order[a.kind] - order[b.kind];
    if (kindDiff !== 0) return kindDiff;
    if (a.family !== b.family) return a.family === "ipv4" ? -1 : 1;
    return a.name.localeCompare(b.name) || a.address.localeCompare(b.address);
  });
  return list;
}

export function resolveMdnsHostname(hostname: string = os.hostname()): string | null {
  const clean = hostname.trim().replace(/\.local\.?$/i, "").replace(/[^A-Za-z0-9-]/g, "-").replace(/^-+|-+$/g, "");
  if (!clean || clean.toLowerCase() === "localhost") return null;
  return `${clean}.local`;
}

/**
 * Builds the ordered list of advertised LAN/VPN endpoints:
 *   1. User-added `customEndpoints`
 *   2. Selected / default-included `lan` interfaces
 *   3. Selected / default-included `vpn` interfaces (Tailscale / ZeroTier / EasyTier / WireGuard)
 *   4. `<hostname>.local` mDNS hostname (when `mdnsEnabled`)
 */
export function buildAdvertisedEndpoints(
  settings: LanSettings,
  actualPort: number,
  interfaces: readonly LanInterfaceInfo[] = inspectNetworkInterfaces(),
  hostname: string = os.hostname(),
): LanEndpointSpec[] {
  const custom: LanEndpointSpec[] = [];
  for (const raw of settings.customEndpoints) {
    const parsed = parseEndpointString(raw, actualPort, "custom");
    if (parsed) {
      custom.push({ ...parsed, kind: "custom", label: "Custom" });
    }
  }

  const selectedSet = new Set(settings.selectedInterfaces);
  const useExplicitSelection = settings.bindMode === "selected" && selectedSet.size > 0;

  const lanEps: LanEndpointSpec[] = [];
  const vpnEps: LanEndpointSpec[] = [];
  for (const iface of interfaces) {
    const included = useExplicitSelection ? selectedSet.has(iface.name) : iface.default_included;
    if (!included) continue;
    const ep: LanEndpointSpec = {
      host: iface.address,
      port: actualPort,
      kind: iface.kind === "vpn" ? "vpn" : "lan",
      label: iface.label,
      interface_name: iface.name,
    };
    if (ep.kind === "vpn") vpnEps.push(ep);
    else lanEps.push(ep);
  }

  const mdnsEps: LanEndpointSpec[] = [];
  if (settings.mdnsEnabled && lanEps.length > 0) {
    const mdnsHost = resolveMdnsHostname(hostname);
    if (mdnsHost) {
      mdnsEps.push({
        host: mdnsHost,
        port: actualPort,
        kind: "mdns",
        label: "mDNS",
      });
    }
  }

  return dedupeEndpoints([...custom, ...lanEps, ...vpnEps, ...mdnsEps]);
}
