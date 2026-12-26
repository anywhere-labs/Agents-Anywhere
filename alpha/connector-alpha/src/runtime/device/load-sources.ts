/**
 * Platform readers behind `aa.v3.Device/watch_load`: memory breakdown and swap, volumes, disk I/O counters, network
 * interface counters and GPUs. Each reader returns `null` when the platform (or this machine) cannot answer, so the
 * client hides that card; nothing here throws for a missing tool. Parsers are pure functions so tests feed them
 * captured command output.
 *
 * Coverage: macOS and Linux read everything below (GPU: Apple Silicon / AMD via the OS, NVIDIA via `nvidia-smi`).
 * Windows reads memory, volumes and NVIDIA GPUs; its disk I/O and per-interface counters need performance counters
 * whose names are localised, so they stay `null` until verified on real machines.
 */

import { execFile } from "node:child_process";
import { readdir, readFile, statfs } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const COMMAND_TIMEOUT_MS = 1500;

export interface MemoryPart {
  /** `app` | `wired` | `compressed` | `cache` | `used` | `free` (clients fall back to the raw key for others). */
  key: string;
  bytes: number;
}

export interface MemoryReading {
  total: number;
  /** Memory applications hold, excluding reclaimable cache. */
  used: number;
  breakdown?: MemoryPart[];
}

export interface SwapReading {
  used: number;
  total: number;
}

export interface VolumeReading {
  id: string;
  name: string;
  mount: string;
  used: number;
  total: number;
}

export interface DiskCounters {
  readBytes: number;
  writeBytes: number;
}

export interface NetCounter {
  id: string;
  name: string;
  rxBytes: number;
  txBytes: number;
}

export interface GpuReading {
  name: string;
  utilization: number;
  memoryUsed?: number;
  memoryTotal?: number;
  temperatureC?: number;
  powerWatts?: number;
  coreCount?: number;
}

export function runCommand(file: string, args: string[] = []): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: COMMAND_TIMEOUT_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

function finite(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

// ── memory ──────────────────────────────────────────────────────────────────────────────────────────────────────

export function parseLinuxMeminfo(text: string): MemoryReading | null {
  const field = (name: string): number | null => {
    const match = new RegExp(`^${name}:\\s+(\\d+)\\s*kB`, "m").exec(text);
    return match ? Number(match[1]) * 1024 : null;
  };
  const total = field("MemTotal");
  const available = field("MemAvailable");
  if (total === null || available === null) return null;
  const used = Math.max(0, total - available);
  const reclaimable = (field("Buffers") ?? 0) + (field("Cached") ?? 0) + (field("SReclaimable") ?? 0) - (field("Shmem") ?? 0);
  const cache = Math.max(0, Math.min(reclaimable, available));
  return {
    total,
    used,
    breakdown: [
      { key: "used", bytes: used },
      { key: "cache", bytes: cache },
      { key: "free", bytes: Math.max(0, total - used - cache) },
    ],
  };
}

export function parseLinuxSwap(text: string): SwapReading | null {
  const total = /^SwapTotal:\s+(\d+)\s*kB/m.exec(text);
  const free = /^SwapFree:\s+(\d+)\s*kB/m.exec(text);
  if (!total || !free) return null;
  const totalBytes = Number(total[1]) * 1024;
  if (totalBytes <= 0) return null;
  return { total: totalBytes, used: Math.max(0, totalBytes - Number(free[1]) * 1024) };
}

/**
 * Activity Monitor's split: App Memory (anonymous − purgeable), Wired, Compressed, Cached Files (file-backed +
 * purgeable); "used" is the first three.
 */
export function parseDarwinVmStat(text: string, total: number): MemoryReading | null {
  const pageSizeMatch = /page size of (\d+) bytes/.exec(text);
  if (!pageSizeMatch) return null;
  const pageSize = Number(pageSizeMatch[1]);
  const pages = (label: string): number | null => {
    const match = new RegExp(`^${label}:\\s+(\\d+)\\.?`, "m").exec(text);
    return match ? Number(match[1]) : null;
  };
  const anonymous = pages("Anonymous pages");
  const wired = pages("Pages wired down");
  if (anonymous === null || wired === null) return null;
  const purgeable = pages("Pages purgeable") ?? 0;
  const compressed = pages("Pages occupied by compressor") ?? 0;
  const fileBacked = pages("File-backed pages") ?? 0;
  const app = Math.max(0, anonymous - purgeable) * pageSize;
  const wiredBytes = wired * pageSize;
  const compressedBytes = compressed * pageSize;
  const used = Math.min(total, app + wiredBytes + compressedBytes);
  const cache = Math.max(0, Math.min((fileBacked + purgeable) * pageSize, total - used));
  return {
    total,
    used,
    breakdown: [
      { key: "app", bytes: app },
      { key: "wired", bytes: wiredBytes },
      { key: "compressed", bytes: compressedBytes },
      { key: "cache", bytes: cache },
      { key: "free", bytes: Math.max(0, total - used - cache) },
    ],
  };
}

/** `sysctl -n vm.swapusage`: `total = 6144.00M  used = 5829.81M  free = 314.19M  (encrypted)`. */
export function parseDarwinSwap(text: string): SwapReading | null {
  const unit = (value: string, suffix: string) =>
    Number(value) * (suffix === "G" ? 1024 ** 3 : suffix === "K" ? 1024 : 1024 ** 2);
  const total = /total\s*=\s*([\d.]+)([KMG])/.exec(text);
  const used = /used\s*=\s*([\d.]+)([KMG])/.exec(text);
  if (!total?.[1] || !total[2] || !used?.[1] || !used[2]) return null;
  const totalBytes = unit(total[1], total[2]);
  if (!(totalBytes > 0)) return null;
  return { total: Math.round(totalBytes), used: Math.round(unit(used[1], used[2])) };
}

export async function readHostMemory(platform: NodeJS.Platform = process.platform): Promise<MemoryReading> {
  const total = os.totalmem();
  try {
    if (platform === "linux") {
      const reading = parseLinuxMeminfo(await readFile("/proc/meminfo", "utf8"));
      if (reading) return reading;
    } else if (platform === "darwin") {
      const reading = parseDarwinVmStat(await runCommand("/usr/bin/vm_stat"), total);
      if (reading) return reading;
    }
  } catch {
    // Fall back to libuv's figure below.
  }
  // Windows reports available physical memory as "free"; there is no cache split to show.
  const used = Math.max(0, total - os.freemem());
  return {
    total,
    used,
    breakdown: [
      { key: "used", bytes: used },
      { key: "free", bytes: Math.max(0, total - used) },
    ],
  };
}

export async function readSwap(platform: NodeJS.Platform = process.platform): Promise<SwapReading | null> {
  try {
    if (platform === "linux") return parseLinuxSwap(await readFile("/proc/meminfo", "utf8"));
    if (platform === "darwin") return parseDarwinSwap(await runCommand("/usr/sbin/sysctl", ["-n", "vm.swapusage"]));
  } catch {
    // No swap figure.
  }
  return null;
}

// ── volumes ─────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * `df -kP` on macOS: the root volume and anything under `/Volumes/`. APFS volumes share a container, so "used" is
 * capacity − available (what Finder shows), not the volume's own Used column.
 */
export function parseDarwinDf(text: string, rootName?: string): VolumeReading[] {
  const out: VolumeReading[] = [];
  // APFS volumes of one container (the system volume, Recovery, …) report the same capacity and free space: keep the
  // first, which is the root volume because `df` lists it first.
  const containers = new Set<string>();
  for (const line of text.split("\n").slice(1)) {
    const match = /^(\/dev\/\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(.+)$/.exec(line.trim());
    if (!match) continue;
    const [, device, blocks, , available, mount] = match;
    if (!device || !blocks || !available || !mount) continue;
    if (mount !== "/" && !mount.startsWith("/Volumes/")) continue;
    const total = Number(blocks) * 1024;
    if (!(total > 0)) continue;
    const container = `${blocks}:${available}`;
    if (containers.has(container)) continue;
    containers.add(container);
    out.push({
      id: device,
      name: mount === "/" ? rootName || "/" : path.posix.basename(mount),
      mount,
      total,
      used: Math.max(0, total - Number(available) * 1024),
    });
  }
  return out;
}

const LINUX_REAL_FS = new Set(["ext2", "ext3", "ext4", "xfs", "btrfs", "zfs", "f2fs", "vfat", "exfat", "ntfs", "ntfs3", "fuseblk", "jfs", "reiserfs", "bcachefs"]);

/** Mounts worth showing from `/proc/mounts`: real filesystems, one entry per device, skipping snap/boot noise. */
export function parseLinuxMounts(text: string): { device: string; mount: string }[] {
  const seen = new Set<string>();
  const out: { device: string; mount: string }[] = [];
  for (const line of text.split("\n")) {
    const [device, rawMount, fsType] = line.split(/\s+/);
    if (!device || !rawMount || !fsType || !LINUX_REAL_FS.has(fsType)) continue;
    const mount = rawMount.replace(/\\040/g, " ");
    if (mount.startsWith("/snap/") || mount === "/boot/efi" || mount.startsWith("/var/lib/docker")) continue;
    if (seen.has(device)) continue;
    seen.add(device);
    out.push({ device, mount });
  }
  return out;
}

async function statVolume(id: string, name: string, mount: string): Promise<VolumeReading | null> {
  const stats = await statfs(mount);
  const total = stats.blocks * stats.bsize;
  if (!(total > 0)) return null;
  return { id, name, mount, total, used: Math.max(0, (stats.blocks - stats.bfree) * stats.bsize) };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([promise.catch(() => null), new Promise<null>((resolve) => setTimeout(() => resolve(null), ms).unref?.())]);
}

let darwinRootName: string | undefined;

export async function readVolumes(platform: NodeJS.Platform = process.platform): Promise<VolumeReading[] | null> {
  try {
    if (platform === "darwin") {
      if (darwinRootName === undefined) {
        const info = await runCommand("/usr/sbin/diskutil", ["info", "/"]).catch(() => "");
        darwinRootName = /Volume Name:\s+(.+)/.exec(info)?.[1]?.trim() ?? "";
      }
      const volumes = parseDarwinDf(await runCommand("/bin/df", ["-kP"]), darwinRootName);
      return volumes.length > 0 ? volumes : null;
    }
    if (platform === "linux") {
      const mounts = parseLinuxMounts(await readFile("/proc/mounts", "utf8"));
      const results = await Promise.all(mounts.map((m) => withTimeout(statVolume(m.device, m.mount, m.mount), 1000)));
      const volumes = results.filter((v): v is VolumeReading => v !== null);
      return volumes.length > 0 ? volumes : null;
    }
    if (platform === "win32") {
      // statfs on each drive letter: absent letters fail fast; a slow network drive is cut off by the timeout.
      const letters = "CDEFGHIJKLMNOPQRSTUVWXYZ".split("");
      const results = await Promise.all(letters.map((l) => withTimeout(statVolume(`${l}:`, `${l}:`, `${l}:\\`), 1000)));
      const volumes = results.filter((v): v is VolumeReading => v !== null);
      return volumes.length > 0 ? volumes : null;
    }
  } catch {
    // No volume list.
  }
  return null;
}

// ── disk I/O ────────────────────────────────────────────────────────────────────────────────────────────────────

/** Sum of `"Bytes (Read)"` / `"Bytes (Write)"` over every `IOBlockStorageDriver` statistics block. */
export function parseDarwinIoreg(text: string): DiskCounters | null {
  let readBytes = 0;
  let writeBytes = 0;
  let found = false;
  for (const match of text.matchAll(/"Bytes \(Read\)"=(\d+)/g)) {
    readBytes += Number(match[1]);
    found = true;
  }
  for (const match of text.matchAll(/"Bytes \(Write\)"=(\d+)/g)) writeBytes += Number(match[1]);
  return found ? { readBytes, writeBytes } : null;
}

/** Whole disks only (partitions, device-mapper and md arrays would count the same bytes twice). */
export function isLinuxWholeDisk(name: string): boolean {
  return !/^(loop|ram|zram|dm-|md|sr|fd|nbd)/.test(name);
}

/** `/proc/diskstats`: sectors read (field 6) and written (field 10), always 512-byte units. */
export function parseLinuxDiskstats(text: string, wholeDisks: Set<string>): DiskCounters | null {
  let readBytes = 0;
  let writeBytes = 0;
  let found = false;
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 10 || !fields[2] || !wholeDisks.has(fields[2])) continue;
    readBytes += Number(fields[5]) * 512;
    writeBytes += Number(fields[9]) * 512;
    found = true;
  }
  return found ? { readBytes, writeBytes } : null;
}

export async function readDiskCounters(platform: NodeJS.Platform = process.platform): Promise<DiskCounters | null> {
  try {
    if (platform === "darwin") return parseDarwinIoreg(await runCommand("/usr/sbin/ioreg", ["-c", "IOBlockStorageDriver", "-r", "-w", "0"]));
    if (platform === "linux") {
      const disks = new Set((await readdir("/sys/block")).filter(isLinuxWholeDisk));
      return parseLinuxDiskstats(await readFile("/proc/diskstats", "utf8"), disks);
    }
  } catch {
    // No disk counters.
  }
  return null;
}

// ── network ─────────────────────────────────────────────────────────────────────────────────────────────────────

const DARWIN_VIRTUAL_IF = /^(lo|gif|stf|utun|awdl|llw|anpi|bridge|ap\d|vmenet|vmnet|ipsec|XHC|p2p|pktap|feth)/;
const LINUX_VIRTUAL_IF = /^(lo$|docker|veth|br-|virbr|vnet|cni|flannel|cali|kube|lxc|lxd|vxlan|genev|dummy|ifb|sit|ip6tnl|tunl)/;

/**
 * `netstat -ibn` link rows (`<Link#N>`): the last seven columns are Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll,
 * so they are read from the end (the Address column is empty for some interfaces). Down interfaces (`en1*`), virtual
 * ones and interfaces that never moved a byte are left out.
 */
export function parseDarwinNetstat(text: string, names: Map<string, string> = new Map()): NetCounter[] {
  const out: NetCounter[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes("<Link#")) continue;
    const fields = line.trim().split(/\s+/);
    if (fields.length < 10) continue;
    const raw = fields[0];
    if (!raw || raw.endsWith("*")) continue;
    if (DARWIN_VIRTUAL_IF.test(raw)) continue;
    const rx = Number(fields[fields.length - 5] ?? Number.NaN);
    const tx = Number(fields[fields.length - 2] ?? Number.NaN);
    if (!finite(rx) || !finite(tx) || rx + tx === 0) continue;
    out.push({ id: raw, name: names.get(raw) ?? raw, rxBytes: rx, txBytes: tx });
  }
  return out;
}

/** `networksetup -listallhardwareports` → device → port name (`en0` → `Wi-Fi`). */
export function parseDarwinHardwarePorts(text: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const block of text.split(/\n\s*\n/)) {
    const port = /Hardware Port:\s*(.+)/.exec(block)?.[1]?.trim();
    const device = /Device:\s*(\S+)/.exec(block)?.[1]?.trim();
    if (port && device) names.set(device, port);
  }
  return names;
}

/** `/proc/net/dev`: receive bytes is the first number after the colon, transmit bytes the ninth. */
export function parseLinuxNetDev(text: string): NetCounter[] {
  const out: NetCounter[] = [];
  for (const line of text.split("\n")) {
    const match = /^\s*([^:\s]+):\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, id, rest] = match;
    if (!id || rest === undefined || LINUX_VIRTUAL_IF.test(id)) continue;
    const fields = rest.trim().split(/\s+/).map(Number);
    if (fields.length < 9) continue;
    const rx = fields[0] ?? Number.NaN;
    const tx = fields[8] ?? Number.NaN;
    if (!finite(rx) || !finite(tx) || rx + tx === 0) continue;
    out.push({ id, name: id, rxBytes: rx, txBytes: tx });
  }
  return out;
}

/** `/proc/net/route`: the interface of the row whose destination is 00000000. */
export function parseLinuxDefaultRoute(text: string): string | null {
  for (const line of text.split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (fields[1] === "00000000") return fields[0] ?? null;
  }
  return null;
}

let darwinPortNames: Map<string, string> | null = null;

export async function readNetCounters(platform: NodeJS.Platform = process.platform): Promise<NetCounter[] | null> {
  try {
    if (platform === "darwin") {
      if (!darwinPortNames) {
        darwinPortNames = parseDarwinHardwarePorts(
          await runCommand("/usr/sbin/networksetup", ["-listallhardwareports"]).catch(() => ""),
        );
      }
      const counters = parseDarwinNetstat(await runCommand("/usr/sbin/netstat", ["-ibn"]), darwinPortNames);
      return counters.length > 0 ? counters : null;
    }
    if (platform === "linux") {
      const counters = parseLinuxNetDev(await readFile("/proc/net/dev", "utf8"));
      return counters.length > 0 ? counters : null;
    }
  } catch {
    // No network counters.
  }
  return null;
}

export async function readDefaultInterface(platform: NodeJS.Platform = process.platform): Promise<string | null> {
  try {
    if (platform === "darwin") {
      const out = await runCommand("/sbin/route", ["-n", "get", "default"]);
      return /interface:\s*(\S+)/.exec(out)?.[1] ?? null;
    }
    if (platform === "linux") return parseLinuxDefaultRoute(await readFile("/proc/net/route", "utf8"));
  } catch {
    // No default route (offline, or no permission).
  }
  return null;
}

// ── GPU ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * `ioreg -r -d 1 -w 0 -c IOAccelerator`: one `+-o` block per GPU with `"model"`, `"gpu-core-count"` and a
 * `"PerformanceStatistics"` dictionary (`"Device Utilization %"`, Apple Silicon's `"In use system memory"` /
 * `"Alloc system memory"`).
 */
export function parseDarwinAccelerators(text: string): GpuReading[] {
  const out: GpuReading[] = [];
  for (const block of text.split(/^\+-o /m).slice(1)) {
    const util = /"Device Utilization %"=(\d+)/.exec(block);
    if (!util) continue;
    const name = /"model" = "([^"]+)"/.exec(block)?.[1] ?? /^(\S+)/.exec(block)?.[1] ?? "GPU";
    const cores = /"gpu-core-count" = (\d+)/.exec(block);
    const inUse = /"In use system memory"=(\d+)/.exec(block);
    const alloc = /"Alloc system memory"=(\d+)/.exec(block);
    const gpu: GpuReading = { name, utilization: Math.min(100, Number(util[1] ?? 0)) };
    if (cores?.[1]) gpu.coreCount = Number(cores[1]);
    if (inUse?.[1] && alloc?.[1] && Number(alloc[1]) > 0) {
      gpu.memoryUsed = Number(inUse[1]);
      gpu.memoryTotal = Number(alloc[1]);
    }
    out.push(gpu);
  }
  return out;
}

/**
 * `nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw
 * --format=csv,noheader,nounits` (MiB, °C, W; unsupported fields read `[N/A]`).
 */
export function parseNvidiaSmi(text: string): GpuReading[] {
  const out: GpuReading[] = [];
  for (const line of text.split("\n")) {
    const parts = line.split(",").map((p) => p.trim());
    if (parts.length < 6 || !parts[0]) continue;
    const num = (value: string | undefined) => {
      if (value === undefined || value === "") return undefined;
      const n = Number(value);
      return Number.isFinite(n) ? n : undefined;
    };
    const util = num(parts[1]);
    if (util === undefined) continue;
    const gpu: GpuReading = { name: parts[0], utilization: Math.min(100, Math.max(0, util)) };
    const used = num(parts[2]);
    const total = num(parts[3]);
    if (used !== undefined && total !== undefined && total > 0) {
      gpu.memoryUsed = used * 1024 * 1024;
      gpu.memoryTotal = total * 1024 * 1024;
    }
    const temp = num(parts[4]);
    if (temp !== undefined) gpu.temperatureC = temp;
    const power = num(parts[5]);
    if (power !== undefined) gpu.powerWatts = Math.round(power);
    out.push(gpu);
  }
  return out;
}

const NVIDIA_QUERY = [
  "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw",
  "--format=csv,noheader,nounits",
];

/** Tools that are missing are not asked again for a minute, so a GPU-less host spawns nothing every tick. */
const missingUntil = new Map<string, number>();

async function tryTool(key: string, run: () => Promise<GpuReading[]>): Promise<GpuReading[]> {
  const until = missingUntil.get(key) ?? 0;
  if (Date.now() < until) return [];
  try {
    const gpus = await run();
    if (gpus.length === 0) missingUntil.set(key, Date.now() + 60_000);
    return gpus;
  } catch {
    missingUntil.set(key, Date.now() + 60_000);
    return [];
  }
}

async function readLinuxAmdGpus(): Promise<GpuReading[]> {
  const out: GpuReading[] = [];
  for (const card of (await readdir("/sys/class/drm")).filter((n) => /^card\d+$/.test(n))) {
    const dir = `/sys/class/drm/${card}/device`;
    const busy = await readFile(`${dir}/gpu_busy_percent`, "utf8").catch(() => null);
    if (busy === null) continue;
    const gpu: GpuReading = { name: "AMD GPU", utilization: Math.min(100, Number(busy.trim()) || 0) };
    const used = Number((await readFile(`${dir}/mem_info_vram_used`, "utf8").catch(() => "")).trim());
    const total = Number((await readFile(`${dir}/mem_info_vram_total`, "utf8").catch(() => "")).trim());
    if (used > 0 && total > 0) {
      gpu.memoryUsed = used;
      gpu.memoryTotal = total;
    }
    const hwmons = await readdir(`${dir}/hwmon`).catch(() => [] as string[]);
    for (const hwmon of hwmons) {
      const temp = Number((await readFile(`${dir}/hwmon/${hwmon}/temp1_input`, "utf8").catch(() => "")).trim());
      if (temp > 0) {
        gpu.temperatureC = Math.round(temp / 1000);
        break;
      }
    }
    out.push(gpu);
  }
  return out;
}

export async function readGpus(platform: NodeJS.Platform = process.platform): Promise<GpuReading[] | null> {
  let gpus: GpuReading[] = [];
  if (platform === "darwin") {
    gpus = await tryTool("ioreg-accel", async () =>
      parseDarwinAccelerators(await runCommand("/usr/sbin/ioreg", ["-r", "-d", "1", "-w", "0", "-c", "IOAccelerator"])),
    );
  } else if (platform === "linux" || platform === "win32") {
    gpus = await tryTool("nvidia-smi", async () => parseNvidiaSmi(await runCommand("nvidia-smi", NVIDIA_QUERY)));
    if (gpus.length === 0 && platform === "win32") {
      gpus = await tryTool("nvidia-smi-system32", async () =>
        parseNvidiaSmi(await runCommand(path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "nvidia-smi.exe"), NVIDIA_QUERY)),
      );
    }
    if (gpus.length === 0 && platform === "linux") gpus = await tryTool("amdgpu-sysfs", readLinuxAmdGpus);
  }
  return gpus.length > 0 ? gpus : null;
}
