import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { MeshCallError, type RpcContext } from "meshcall";

import {
  isLinuxWholeDisk,
  parseDarwinAccelerators,
  parseDarwinDf,
  parseDarwinHardwarePorts,
  parseDarwinIoreg,
  parseDarwinNetstat,
  parseDarwinSwap,
  parseDarwinVmStat,
  parseLinuxDefaultRoute,
  parseLinuxDiskstats,
  parseLinuxMeminfo,
  parseLinuxMounts,
  parseLinuxNetDev,
  parseLinuxSwap,
  parseNvidiaSmi,
} from "../src/runtime/device/load-sources.js";
import { cpuUsage, ratePerSecond, SystemLoadSampler, type CpuTimes } from "../src/runtime/device/system-load.js";
import { DeviceLoadSampleSchema } from "../src/runtime/device/load-schemas.js";
import { DeviceService } from "../src/services/device-service.js";
import { StateDb } from "../src/storage/state-db.js";

function cpu(busy: number, idle: number): CpuTimes {
  return { user: busy, nice: 0, sys: 0, idle, irq: 0 };
}

test("cpuUsage reports the busy share between two readings, overall and per core", () => {
  const prev = [cpu(100, 900), cpu(100, 900)];
  const next = [cpu(150, 950), cpu(100, 1000)];
  const usage = cpuUsage(prev, next);
  assert.deepEqual(usage.cores, [50, 0]);
  assert.equal(usage.total, 25);
  // No elapsed time (first reading compared with itself) reads as idle, never NaN.
  assert.deepEqual(cpuUsage(next, next), { total: 0, cores: [0, 0] });
});

test("ratePerSecond reads a counter reset as zero", () => {
  assert.equal(ratePerSecond(1000, 5000, 2000), 2000);
  assert.equal(ratePerSecond(5000, 10, 2000), 0);
  assert.equal(ratePerSecond(0, 10, 0), 0);
});

test("memory parsers match the OS monitors and reject unknown formats", () => {
  const meminfo = [
    "MemTotal:       16000000 kB",
    "MemFree:          500000 kB",
    "MemAvailable:    6000000 kB",
    "Buffers:          200000 kB",
    "Cached:          5000000 kB",
    "SReclaimable:     400000 kB",
    "Shmem:            100000 kB",
    "SwapTotal:       2000000 kB",
    "SwapFree:        1500000 kB",
  ].join("\n");
  const linux = parseLinuxMeminfo(meminfo);
  assert.equal(linux?.used, 10000000 * 1024);
  assert.deepEqual(
    linux?.breakdown?.map((p) => p.key),
    ["used", "cache", "free"],
  );
  assert.equal(
    linux!.breakdown!.reduce((sum, p) => sum + p.bytes, 0),
    16000000 * 1024,
    "the parts add up to total memory",
  );
  assert.equal(parseLinuxMeminfo("MemTotal: 1 kB\n"), null);
  assert.deepEqual(parseLinuxSwap(meminfo), { total: 2000000 * 1024, used: 500000 * 1024 });
  assert.equal(parseLinuxSwap("SwapTotal: 0 kB\nSwapFree: 0 kB\n"), null);

  const vmStat = [
    "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
    "Pages free:                                     5425.",
    "Pages wired down:                               200.",
    "Pages purgeable:                                 10.",
    "File-backed pages:                              300.",
    "Anonymous pages:                               1000.",
    "Pages occupied by compressor:                    50.",
  ].join("\n");
  const total = 4000 * 16384;
  const mac = parseDarwinVmStat(vmStat, total);
  assert.equal(mac?.used, (1000 - 10 + 200 + 50) * 16384);
  assert.deepEqual(
    mac?.breakdown?.map((p) => [p.key, p.bytes / 16384]),
    [
      ["app", 990],
      ["wired", 200],
      ["compressed", 50],
      ["cache", 310],
      ["free", 4000 - 1240 - 310],
    ],
  );
  assert.equal(parseDarwinVmStat("garbage", total), null);
  assert.deepEqual(parseDarwinSwap("total = 6144.00M  used = 5829.81M  free = 314.19M  (encrypted)"), {
    total: 6144 * 1024 ** 2,
    used: Math.round(5829.81 * 1024 ** 2),
  });
  assert.equal(parseDarwinSwap("total = 0.00M  used = 0.00M  free = 0.00M"), null);
});

test("volume parsers keep real volumes and report Finder's used space", () => {
  const df = [
    "Filesystem     1024-blocks      Used Available Capacity  Mounted on",
    "/dev/disk3s5s1   482797652  13336312  20392792    40%    /",
    "devfs                  346       346         0   100%    /dev",
    "/dev/disk3s6     482797652   5242980  20392792    21%    /System/Volumes/VM",
    "/dev/disk3s3     482797652   1100000  20392792     6%    /Volumes/Recovery",
    "/dev/disk5s1    1953514552 653000000 1300514552    34%    /Volumes/T7 Shield",
  ].join("\n");
  const volumes = parseDarwinDf(df, "Macintosh HD");
  assert.deepEqual(
    volumes.map((v) => [v.name, v.mount]),
    [
      ["Macintosh HD", "/"],
      ["T7 Shield", "/Volumes/T7 Shield"],
    ],
  );
  assert.equal(volumes[0]?.used, (482797652 - 20392792) * 1024);

  const mounts = [
    "/dev/nvme0n1p2 / ext4 rw,relatime 0 0",
    "tmpfs /run tmpfs rw 0 0",
    "/dev/nvme0n1p1 /boot/efi vfat rw 0 0",
    "/dev/loop3 /snap/core/1 squashfs ro 0 0",
    "/dev/sdb1 /mnt/my\\040data xfs rw 0 0",
    "/dev/nvme0n1p2 /var/lib/docker ext4 rw 0 0",
  ].join("\n");
  assert.deepEqual(parseLinuxMounts(mounts), [
    { device: "/dev/nvme0n1p2", mount: "/" },
    { device: "/dev/sdb1", mount: "/mnt/my data" },
  ]);
});

test("disk counter parsers sum whole disks only", () => {
  const ioreg = '"Statistics" = {"Bytes (Read)"=1000,"Bytes (Write)"=500}\n"Statistics" = {"Bytes (Read)"=24,"Bytes (Write)"=6}';
  assert.deepEqual(parseDarwinIoreg(ioreg), { readBytes: 1024, writeBytes: 506 });
  assert.equal(parseDarwinIoreg("nothing"), null);

  const disks = new Set(["nvme0n1", "loop0", "dm-0", "sda"].filter(isLinuxWholeDisk));
  assert.deepEqual([...disks], ["nvme0n1", "sda"]);
  const diskstats = [
    " 259       0 nvme0n1 100 0 2000 0 50 0 4000 0 0 0 0",
    " 259       1 nvme0n1p1 10 0 200 0 5 0 400 0 0 0 0",
    "   7       0 loop0 1 0 999 0 0 0 0 0 0 0 0",
    "   8       0 sda 1 0 8 0 1 0 16 0 0 0 0",
  ].join("\n");
  assert.deepEqual(parseLinuxDiskstats(diskstats, disks), { readBytes: 2008 * 512, writeBytes: 4016 * 512 });
});

test("network parsers keep physical interfaces with traffic and find the default route", () => {
  const netstat = [
    "Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll",
    "lo0        16384 <Link#1>                      14014693     0 29639369567 14014693     0 29639369567     0",
    "gif0*      1280  <Link#2>                             0     0          0        0     0          0     0",
    "en3        1500  <Link#6>    46:b6:d9:a7:2f:2c        0     0          0        0     0          0     0",
    "en0        1500  <Link#11>   68:5e:dd:3e:45:35 40700129     0 40578871370 24870377     0 9400498645     0",
    "en0        1500  fe80::cbd:1 fe80:b::cbd:1673: 40700129     - 40578871370 24870377     - 9400498645     -",
    "utun3      1380  <Link#20>                          10     0       5000       12     0       6000     0",
  ].join("\n");
  const names = parseDarwinHardwarePorts("Hardware Port: Wi-Fi\nDevice: en0\nEthernet Address: 68:5e\n\nHardware Port: Thunderbolt Bridge\nDevice: bridge0\n");
  assert.deepEqual(parseDarwinNetstat(netstat, names), [
    { id: "en0", name: "Wi-Fi", rxBytes: 40578871370, txBytes: 9400498645 },
  ]);

  const netDev = [
    "Inter-|   Receive                                                |  Transmit",
    " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
    "    lo: 5000 10 0 0 0 0 0 0 5000 10 0 0 0 0 0 0",
    "  eth0: 123456 100 0 0 0 0 0 0 654321 90 0 0 0 0 0 0",
    "docker0: 99 1 0 0 0 0 0 0 99 1 0 0 0 0 0 0",
    " wlan0: 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0",
  ].join("\n");
  assert.deepEqual(parseLinuxNetDev(netDev), [{ id: "eth0", name: "eth0", rxBytes: 123456, txBytes: 654321 }]);
  const route = "Iface\tDestination\tGateway\tFlags\nwlan0\t0010A8C0\t00000000\t0001\neth0\t00000000\t0100A8C0\t0003\n";
  assert.equal(parseLinuxDefaultRoute(route), "eth0");
});

test("GPU parsers read Apple Silicon and NVIDIA figures", () => {
  const ioreg = [
    "+-o AGXAcceleratorG16G  <class AGXAcceleratorG16G, id 0x100000375, registered>",
    '    {',
    '      "model" = "Apple M4"',
    '      "gpu-core-count" = 10',
    '      "PerformanceStatistics" = {"Alloc system memory"=3473031168,"Device Utilization %"=41,"In use system memory"=758169600}',
    "    }",
  ].join("\n");
  assert.deepEqual(parseDarwinAccelerators(ioreg), [
    { name: "Apple M4", utilization: 41, coreCount: 10, memoryUsed: 758169600, memoryTotal: 3473031168 },
  ]);

  const smi = "NVIDIA GeForce RTX 4070, 63, 9523, 12282, 68, 182.45\nTesla T4, 0, 0, 15360, [N/A], [N/A]\n";
  assert.deepEqual(parseNvidiaSmi(smi), [
    { name: "NVIDIA GeForce RTX 4070", utilization: 63, memoryUsed: 9523 * 1024 ** 2, memoryTotal: 12282 * 1024 ** 2, temperatureC: 68, powerWatts: 182 },
    { name: "Tesla T4", utilization: 0, memoryUsed: 0, memoryTotal: 15360 * 1024 ** 2 },
  ]);
});

test("SystemLoadSampler shares samples, computes rates, and only runs while subscribed", async () => {
  let reads = 0;
  let busy = 0;
  let netBytes = 0;
  let diskBytes = 0;
  let volumeReads = 0;
  const sampler = new SystemLoadSampler({
    intervalMs: 20,
    firstSampleDelayMs: 5,
    slowIntervalMs: 10_000,
    readCpuTimes: () => {
      reads += 1;
      busy += 10;
      return [cpu(busy, busy)];
    },
    readMemory: async () => ({ total: 1000, used: 400, breakdown: [{ key: "used", bytes: 400 }, { key: "free", bytes: 600 }] }),
    readLoadAvg: () => [1, 2, 3],
    readSwap: async () => ({ used: 10, total: 100 }),
    readVolumes: async () => {
      volumeReads += 1;
      return [{ id: "/dev/a", name: "A", mount: "/", used: 5, total: 10 }];
    },
    readDiskCounters: async () => {
      diskBytes += 1000;
      return { readBytes: diskBytes, writeBytes: diskBytes / 2 };
    },
    readNetCounters: async () => {
      netBytes += 500;
      return [
        { id: "en0", name: "Wi-Fi", rxBytes: netBytes, txBytes: netBytes },
        { id: "en5", name: "Ethernet", rxBytes: 0, txBytes: 0 },
      ];
    },
    readDefaultInterface: async () => "en0",
    readGpus: async () => null,
  });

  assert.equal(reads, 0, "constructing a sampler reads nothing");
  const a: number[] = [];
  const b: number[] = [];
  const offA = sampler.subscribe((s) => a.push(s.cpu_percent));
  const offB = sampler.subscribe((s) => b.push(s.cpu_percent));
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.ok(a.length >= 2, `expected several samples, got ${a.length}`);
  assert.deepEqual(a, b, "both subscribers see the same samples");
  assert.equal(a[0], 50);

  const sample = DeviceLoadSampleSchema.parse(sampler.current());
  assert.equal(sample.swap_total_bytes, 100);
  assert.equal(sample.disks?.[0]?.name, "A");
  assert.ok((sample.disk_read_bytes_per_sec ?? 0) > 0, "disk rate computed from two readings");
  assert.deepEqual(
    sample.network?.map((n) => [n.id, n.is_default]),
    [
      ["en0", true],
      ["en5", false],
    ],
  );
  assert.ok((sample.network?.[0]?.rx_bytes_per_sec ?? 0) > 0);
  assert.equal(sample.gpus, undefined, "a host without GPUs leaves the field out");
  assert.equal(volumeReads, 1, "volumes are re-read on the slow cadence, not every tick");

  offA();
  offB();
  assert.equal(sampler.current(), null);
  const readsAfterStop = reads;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(reads, readsAfterStop, "no sampling once the last subscriber leaves");
});

test("a sample without any optional field (an earlier Connector's shape) still decodes", () => {
  const earlier = {
    sampled_at: "2026-12-16T00:00:00Z",
    interval_ms: 2000,
    cpu_percent: 12.5,
    cpu_cores: [10, 15],
    load_avg: null,
    memory_total_bytes: 1024,
    memory_used_bytes: 512,
  };
  const parsed = DeviceLoadSampleSchema.parse(earlier);
  assert.equal(parsed.memory_breakdown, undefined);
  assert.equal(parsed.network, undefined);
  assert.equal(parsed.gpus, undefined);
});

test("watch_load streams contract-valid samples and refuses the control plane", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-device-load-"));
  const stateDb = new StateDb(dir);
  let busy = 0;
  const sampler = new SystemLoadSampler({
    intervalMs: 15,
    firstSampleDelayMs: 5,
    readCpuTimes: () => {
      busy += 5;
      return [cpu(busy, busy * 3), cpu(busy, busy)];
    },
    readMemory: async () => ({ total: 8 * 1024 ** 3, used: 3 * 1024 ** 3 }),
    readLoadAvg: () => null,
    readSwap: async () => null,
    readVolumes: async () => null,
    readDiskCounters: async () => null,
    readNetCounters: async () => null,
    readDefaultInterface: async () => null,
    readGpus: async () => [{ name: "NVIDIA GeForce RTX 4070", utilization: 63, temperatureC: 68 }],
  });
  let callerKind: "remote_plain_client" | "control_plane" = "remote_plain_client";
  const service = new DeviceService({
    stateDb,
    dataDir: dir,
    loadSampler: sampler,
    resolveCaller: () => ({
      surface: "remote",
      kind: callerKind,
      clientId: "share:collab-1",
      role: "collaborator",
    }),
  });

  // The sampler's timers are unref'd, so waiting for a sample alone would let the test process exit.
  const keepAlive = setInterval(() => undefined, 1_000);
  try {
    const ac = new AbortController();
    const iter = service.watch_load({ signal: ac.signal, metadata: {} } as unknown as RpcContext);
    const first = await iter.next();
    const second = await iter.next();
    for (const result of [first, second]) {
      assert.equal(result.done, false);
      const sample = DeviceLoadSampleSchema.parse(result.value);
      assert.equal(sample.cpu_cores.length, 2);
      assert.equal(sample.load_avg, null);
      assert.equal(sample.memory_used_bytes, 3 * 1024 ** 3);
      assert.equal(sample.disks, undefined);
      assert.equal(sample.gpus?.[0]?.temperature_c, 68);
    }
    assert.equal(sampler.subscriberCount, 1);
    ac.abort();
    await iter.return?.();
    assert.equal(sampler.subscriberCount, 0, "aborting the stream stops sampling");

    callerKind = "control_plane";
    const denied = service.watch_load({ signal: new AbortController().signal, metadata: {} } as unknown as RpcContext);
    await assert.rejects(
      () => denied.next(),
      (err: unknown) => err instanceof MeshCallError && err.code === "permission_denied",
    );
  } finally {
    clearInterval(keepAlive);
    stateDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
