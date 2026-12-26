/** Wire schemas of `aa.v3.Device/watch_load` (live host load). */

import { z } from "meshcall";

export const DeviceLoadMemoryPartSchema = z
  .object({
    /** `app` | `wired` | `compressed` | `cache` | `used` | `free`; clients show unknown keys as they are. */
    key: z.string(),
    bytes: z.number().nonnegative(),
  })
  .meta({ id: "DeviceLoadMemoryPart" });

export const DeviceLoadVolumeSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    mount: z.string(),
    used_bytes: z.number().nonnegative(),
    total_bytes: z.number().nonnegative(),
  })
  .meta({ id: "DeviceLoadVolume" });

export const DeviceLoadNetInterfaceSchema = z
  .object({
    id: z.string(),
    /** Friendly name where the OS has one (`Wi-Fi`), otherwise the interface id. */
    name: z.string(),
    rx_bytes_per_sec: z.number().nonnegative(),
    tx_bytes_per_sec: z.number().nonnegative(),
    /** Carries the default route. */
    is_default: z.boolean(),
  })
  .meta({ id: "DeviceLoadNetInterface" });

export const DeviceLoadGpuSchema = z
  .object({
    name: z.string(),
    utilization_percent: z.number().min(0).max(100),
    memory_used_bytes: z.number().nonnegative().optional(),
    memory_total_bytes: z.number().nonnegative().optional(),
    temperature_c: z.number().optional(),
    power_watts: z.number().nonnegative().optional(),
    core_count: z.number().int().positive().optional(),
  })
  .meta({ id: "DeviceLoadGpu" });

/**
 * Everything after `memory_used_bytes` is optional: a field is left out when the platform (or this machine) cannot
 * read it, and clients hide that card.
 */
export const DeviceLoadSampleSchema = z
  .object({
    sampled_at: z.string(),
    /** How often samples arrive, so a client can size its history window. */
    interval_ms: z.number().int().positive(),
    /** Busy share of all logical cores since the previous sample, 0–100. */
    cpu_percent: z.number().min(0).max(100),
    /** Busy share of each logical core since the previous sample, 0–100. */
    cpu_cores: z.array(z.number().min(0).max(100)),
    /** `[1 min, 5 min, 15 min]` load averages; null on Windows, which has none. */
    load_avg: z.array(z.number().nonnegative()).max(3).nullable(),
    memory_total_bytes: z.number().nonnegative(),
    /** Memory held by applications, excluding reclaimable file cache. */
    memory_used_bytes: z.number().nonnegative(),
    /** Parts of physical memory that add up to `memory_total_bytes`. */
    memory_breakdown: z.array(DeviceLoadMemoryPartSchema).optional(),
    swap_used_bytes: z.number().nonnegative().optional(),
    swap_total_bytes: z.number().nonnegative().optional(),
    /** Mounted volumes (refreshed every 30 seconds). */
    disks: z.array(DeviceLoadVolumeSchema).optional(),
    disk_read_bytes_per_sec: z.number().nonnegative().optional(),
    disk_write_bytes_per_sec: z.number().nonnegative().optional(),
    /** Physical network interfaces (virtual and idle ones left out). */
    network: z.array(DeviceLoadNetInterfaceSchema).optional(),
    gpus: z.array(DeviceLoadGpuSchema).optional(),
  })
  .meta({ id: "DeviceLoadSample" });
