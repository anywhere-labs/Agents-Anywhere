/**
 * Live host load sampling for `aa.v3.Device/watch_load`.
 *
 * One `SystemLoadSampler` per Connector: it only ticks while at least one subscriber is attached, so an idle
 * device pays nothing, and every concurrent viewer shares the same samples (one set of OS reads per tick, not one per
 * viewer). CPU usage and disk / network rates are differences between two ticks, never averages since boot. Slow
 * facts (volumes, swap, the default interface) are refreshed every 30 seconds and repeated in between.
 */

import os from "node:os";

import {
  readDefaultInterface,
  readDiskCounters,
  readGpus,
  readHostMemory,
  readNetCounters,
  readSwap,
  readVolumes,
  type DiskCounters,
  type GpuReading,
  type MemoryReading,
  type NetCounter,
  type SwapReading,
  type VolumeReading,
} from "./load-sources.js";

export {
  parseDarwinVmStat,
  parseLinuxMeminfo,
  readHostMemory,
  type MemoryReading,
} from "./load-sources.js";

export interface LoadMemoryPart {
  key: string;
  bytes: number;
}

export interface LoadVolume {
  id: string;
  name: string;
  mount: string;
  used_bytes: number;
  total_bytes: number;
}

export interface LoadNetInterface {
  id: string;
  name: string;
  rx_bytes_per_sec: number;
  tx_bytes_per_sec: number;
  is_default: boolean;
}

export interface LoadGpu {
  name: string;
  utilization_percent: number;
  memory_used_bytes?: number;
  memory_total_bytes?: number;
  temperature_c?: number;
  power_watts?: number;
  core_count?: number;
}

export interface SystemLoadSample {
  sampled_at: string;
  interval_ms: number;
  /** Busy share of all logical cores since the previous tick, 0–100. */
  cpu_percent: number;
  /** Busy share of each logical core since the previous tick, 0–100. */
  cpu_cores: number[];
  /** 1, 5 and 15 minute load averages; `null` on Windows, which has none. */
  load_avg: number[] | null;
  memory_total_bytes: number;
  /** Memory applications hold (excludes reclaimable file cache), so it matches the OS's own monitor. */
  memory_used_bytes: number;
  memory_breakdown?: LoadMemoryPart[];
  swap_used_bytes?: number;
  swap_total_bytes?: number;
  disks?: LoadVolume[];
  disk_read_bytes_per_sec?: number;
  disk_write_bytes_per_sec?: number;
  network?: LoadNetInterface[];
  gpus?: LoadGpu[];
}

export interface CpuTimes {
  user: number;
  nice: number;
  sys: number;
  idle: number;
  irq: number;
}

export interface SystemLoadSamplerOptions {
  intervalMs?: number;
  /** Delay before the first sample after the sampler wakes (rates need two readings). */
  firstSampleDelayMs?: number;
  /** How often volumes, swap and the default interface are re-read. */
  slowIntervalMs?: number;
  readCpuTimes?: () => CpuTimes[];
  readMemory?: () => Promise<MemoryReading>;
  readLoadAvg?: () => number[] | null;
  readSwap?: () => Promise<SwapReading | null>;
  readVolumes?: () => Promise<VolumeReading[] | null>;
  readDiskCounters?: () => Promise<DiskCounters | null>;
  readNetCounters?: () => Promise<NetCounter[] | null>;
  readDefaultInterface?: () => Promise<string | null>;
  readGpus?: () => Promise<GpuReading[] | null>;
  now?: () => number;
}

export const DEFAULT_LOAD_INTERVAL_MS = 2000;
const DEFAULT_FIRST_SAMPLE_DELAY_MS = 1000;
const DEFAULT_SLOW_INTERVAL_MS = 30_000;

type Listener = (sample: SystemLoadSample) => void;

interface SlowFacts {
  readAt: number;
  swap: SwapReading | null;
  volumes: VolumeReading[] | null;
  defaultInterface: string | null;
}

async function settle<T>(promise: Promise<T>, fallback: T): Promise<T> {
  try {
    return await promise;
  } catch {
    return fallback;
  }
}

/** Bytes per second between two cumulative counters; a counter that went backwards (reset, wrap) reads 0. */
export function ratePerSecond(previous: number, current: number, elapsedMs: number): number {
  if (!(elapsedMs > 0) || current < previous) return 0;
  return Math.round(((current - previous) * 1000) / elapsedMs);
}

export class SystemLoadSampler {
  readonly intervalMs: number;
  private readonly firstSampleDelayMs: number;
  private readonly slowIntervalMs: number;
  private readonly readCpuTimes: () => CpuTimes[];
  private readonly readMemory: () => Promise<MemoryReading>;
  private readonly readLoadAvg: () => number[] | null;
  private readonly readSwapFn: () => Promise<SwapReading | null>;
  private readonly readVolumesFn: () => Promise<VolumeReading[] | null>;
  private readonly readDiskCountersFn: () => Promise<DiskCounters | null>;
  private readonly readNetCountersFn: () => Promise<NetCounter[] | null>;
  private readonly readDefaultInterfaceFn: () => Promise<string | null>;
  private readonly readGpusFn: () => Promise<GpuReading[] | null>;
  private readonly now: () => number;
  private readonly listeners = new Set<Listener>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private previousCpu: CpuTimes[] | null = null;
  private previousDisk: { at: number; counters: DiskCounters } | null = null;
  private previousNet: { at: number; counters: Map<string, NetCounter> } | null = null;
  private slow: SlowFacts | null = null;
  private latest: SystemLoadSample | null = null;
  /** Bumped on every stop so a tick still awaiting reads after the last viewer left is dropped. */
  private generation = 0;

  constructor(options: SystemLoadSamplerOptions = {}) {
    this.intervalMs = options.intervalMs ?? DEFAULT_LOAD_INTERVAL_MS;
    this.firstSampleDelayMs = options.firstSampleDelayMs ?? DEFAULT_FIRST_SAMPLE_DELAY_MS;
    this.slowIntervalMs = options.slowIntervalMs ?? DEFAULT_SLOW_INTERVAL_MS;
    this.readCpuTimes = options.readCpuTimes ?? readOsCpuTimes;
    this.readMemory = options.readMemory ?? (() => readHostMemory());
    this.readLoadAvg = options.readLoadAvg ?? readOsLoadAvg;
    this.readSwapFn = options.readSwap ?? (() => readSwap());
    this.readVolumesFn = options.readVolumes ?? (() => readVolumes());
    this.readDiskCountersFn = options.readDiskCounters ?? (() => readDiskCounters());
    this.readNetCountersFn = options.readNetCounters ?? (() => readNetCounters());
    this.readDefaultInterfaceFn = options.readDefaultInterface ?? (() => readDefaultInterface());
    this.readGpusFn = options.readGpus ?? (() => readGpus());
    this.now = options.now ?? Date.now;
  }

  /** Most recent sample while the sampler is running, so a new viewer sees numbers at once. */
  current(): SystemLoadSample | null {
    return this.latest;
  }

  get subscriberCount(): number {
    return this.listeners.size;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.start();
    return () => {
      if (!this.listeners.delete(listener)) return;
      if (this.listeners.size === 0) this.stop();
    };
  }

  private start(): void {
    const generation = this.generation;
    this.previousCpu = this.readCpuTimes();
    // Take the first counter readings now so the first sample already has rates.
    void this.readCounters().then(({ disk, net, at }) => {
      if (generation !== this.generation) return;
      if (disk) this.previousDisk = { at, counters: disk };
      if (net) this.previousNet = { at, counters: new Map(net.map((c) => [c.id, c])) };
    });
    this.schedule(this.firstSampleDelayMs);
  }

  private stop(): void {
    this.generation += 1;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.previousCpu = null;
    this.previousDisk = null;
    this.previousNet = null;
    this.slow = null;
    this.latest = null;
  }

  private schedule(delayMs: number): void {
    const generation = this.generation;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick(generation);
    }, delayMs);
    this.timer.unref?.();
  }

  private async readCounters(): Promise<{ disk: DiskCounters | null; net: NetCounter[] | null; at: number }> {
    const [disk, net] = await Promise.all([
      settle(this.readDiskCountersFn(), null),
      settle(this.readNetCountersFn(), null),
    ]);
    return { disk, net, at: this.now() };
  }

  private async readSlow(): Promise<SlowFacts> {
    if (this.slow && this.now() - this.slow.readAt < this.slowIntervalMs) return this.slow;
    const [swap, volumes, defaultInterface] = await Promise.all([
      settle(this.readSwapFn(), null),
      settle(this.readVolumesFn(), null),
      settle(this.readDefaultInterfaceFn(), null),
    ]);
    this.slow = { readAt: this.now(), swap, volumes, defaultInterface };
    return this.slow;
  }

  private async tick(generation: number): Promise<void> {
    const startedAt = this.now();
    let sample: SystemLoadSample | null = null;
    try {
      const cpu = this.readCpuTimes();
      const { total: cpuPercent, cores } = cpuUsage(this.previousCpu ?? cpu, cpu);
      this.previousCpu = cpu;
      const [memory, counters, gpus, slow] = await Promise.all([
        this.readMemory(),
        this.readCounters(),
        settle(this.readGpusFn(), null),
        this.readSlow(),
      ]);
      if (generation !== this.generation) return;
      sample = {
        sampled_at: new Date(this.now()).toISOString(),
        interval_ms: this.intervalMs,
        cpu_percent: cpuPercent,
        cpu_cores: cores,
        load_avg: this.readLoadAvg(),
        memory_total_bytes: Math.max(0, Math.round(memory.total)),
        memory_used_bytes: Math.max(0, Math.min(Math.round(memory.used), Math.round(memory.total))),
      };
      if (memory.breakdown && memory.breakdown.length > 0) {
        sample.memory_breakdown = memory.breakdown.map((p) => ({ key: p.key, bytes: Math.max(0, Math.round(p.bytes)) }));
      }
      if (slow.swap) {
        sample.swap_used_bytes = Math.max(0, Math.round(slow.swap.used));
        sample.swap_total_bytes = Math.max(0, Math.round(slow.swap.total));
      }
      if (slow.volumes && slow.volumes.length > 0) {
        sample.disks = slow.volumes.map((v) => ({
          id: v.id,
          name: v.name,
          mount: v.mount,
          used_bytes: Math.max(0, Math.round(v.used)),
          total_bytes: Math.max(0, Math.round(v.total)),
        }));
      }
      if (counters.disk) {
        if (this.previousDisk) {
          const elapsed = counters.at - this.previousDisk.at;
          sample.disk_read_bytes_per_sec = ratePerSecond(this.previousDisk.counters.readBytes, counters.disk.readBytes, elapsed);
          sample.disk_write_bytes_per_sec = ratePerSecond(this.previousDisk.counters.writeBytes, counters.disk.writeBytes, elapsed);
        }
        this.previousDisk = { at: counters.at, counters: counters.disk };
      }
      if (counters.net) {
        const previous = this.previousNet;
        if (previous) {
          const elapsed = counters.at - previous.at;
          const network = counters.net
            .filter((c) => previous.counters.has(c.id))
            .map((c) => {
              const before = previous.counters.get(c.id)!;
              return {
                id: c.id,
                name: c.name,
                rx_bytes_per_sec: ratePerSecond(before.rxBytes, c.rxBytes, elapsed),
                tx_bytes_per_sec: ratePerSecond(before.txBytes, c.txBytes, elapsed),
                is_default: c.id === slow.defaultInterface,
              };
            });
          if (network.length > 0) sample.network = network;
        }
        this.previousNet = { at: counters.at, counters: new Map(counters.net.map((c) => [c.id, c])) };
      }
      if (gpus && gpus.length > 0) {
        sample.gpus = gpus.map((g) => {
          const gpu: LoadGpu = { name: g.name, utilization_percent: Math.min(100, Math.max(0, Math.round(g.utilization))) };
          if (g.memoryUsed !== undefined && g.memoryTotal !== undefined) {
            gpu.memory_used_bytes = Math.max(0, Math.round(g.memoryUsed));
            gpu.memory_total_bytes = Math.max(0, Math.round(g.memoryTotal));
          }
          if (g.temperatureC !== undefined) gpu.temperature_c = g.temperatureC;
          if (g.powerWatts !== undefined) gpu.power_watts = g.powerWatts;
          if (g.coreCount !== undefined) gpu.core_count = g.coreCount;
          return gpu;
        });
      }
    } catch {
      // A failed core reading (CPU / memory) skips one tick; the next one tries again.
    }
    if (generation !== this.generation) return;
    if (sample) {
      this.latest = sample;
      for (const listener of [...this.listeners]) listener(sample);
    }
    const elapsed = this.now() - startedAt;
    this.schedule(Math.max(0, this.intervalMs - elapsed));
  }
}

/** The sampler's samples until `signal` aborts, newest first when the consumer is slow (older ones are skipped). */
export async function* watchLoadSamples(
  sampler: SystemLoadSampler,
  signal: AbortSignal,
): AsyncGenerator<SystemLoadSample, void, void> {
  let pending: SystemLoadSample | null = sampler.current();
  let wake: (() => void) | null = null;
  const wakeUp = () => {
    const resolve = wake;
    wake = null;
    resolve?.();
  };
  const unsubscribe = sampler.subscribe((sample) => {
    pending = sample;
    wakeUp();
  });
  signal.addEventListener("abort", wakeUp, { once: true });
  try {
    while (!signal.aborted) {
      if (pending) {
        const sample: SystemLoadSample = pending;
        pending = null;
        yield sample;
        continue;
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  } finally {
    unsubscribe();
    signal.removeEventListener("abort", wakeUp);
  }
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function busyShare(prev: CpuTimes | undefined, next: CpuTimes): { busy: number; total: number } {
  const p = prev ?? { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 };
  const idle = Math.max(0, next.idle - p.idle);
  const busy =
    Math.max(0, next.user - p.user) +
    Math.max(0, next.nice - p.nice) +
    Math.max(0, next.sys - p.sys) +
    Math.max(0, next.irq - p.irq);
  return { busy, total: busy + idle };
}

/** Busy share between two `os.cpus()` readings, overall and per core (0–100, one decimal). */
export function cpuUsage(prev: CpuTimes[], next: CpuTimes[]): { total: number; cores: number[] } {
  let busySum = 0;
  let totalSum = 0;
  const cores = next.map((times, index) => {
    const { busy, total } = busyShare(prev[index], times);
    busySum += busy;
    totalSum += total;
    return total > 0 ? round1((busy / total) * 100) : 0;
  });
  return { total: totalSum > 0 ? round1((busySum / totalSum) * 100) : 0, cores };
}

function readOsCpuTimes(): CpuTimes[] {
  return os.cpus().map((cpu) => cpu.times);
}

function readOsLoadAvg(): number[] | null {
  if (process.platform === "win32") return null;
  const round2 = (value: number) => Math.round(value * 100) / 100;
  return os.loadavg().map(round2);
}
