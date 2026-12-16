/**
 * Host-side 4-stage Commit-Reveal + 8-char Crockford Base32 SAS cross-device pairing state machine
 * (`awaiting_allow -> pending_reveal -> awaiting_approval -> approved|rejected|expired|invalidated`),
 * shared by cloud profiles and `LAN_PAIRING_PROFILE_ID` (`contracts/aa-v3/sas-vectors.json`).
 *
 * Invariants:
 * - `nonce_d` is never generated or returned until the local host user explicitly clicks Allow.
 * - `pairingReveal` is single-use and checks the client commit with `timingSafeEqual` (mismatch
 *   immediately invalidates the session).
 * - Rate-limit isolation: collaborator failures track in per-share/user `collab:<id>` sub-buckets
 *   so collaborator brute-force attempts can never lock out the device owner.
 * - Wall-clock timer safety: `armExpiryTimer` uses `.unref()` and re-arms if `Date.now() < expiresAtMs`.
 *
 * Gotchas:
 * - Terminal records prune from >128 down to 64 per bucket; `pairingId` reuse is rejected per profile.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";

import {
  InvalidArgumentError,
  MeshCallError,
  ResourceExhaustedError,
  UnauthenticatedError,
} from "meshcall";

import { pairingRateLimitedError } from "../common/caller.js";
import {
  computeSasCode,
  computeSasCommit,
  formatSasCode,
  normalizeSasCode,
} from "../common/crockford.js";
import { LAN_PAIRING_PROFILE_ID } from "../runtime/lan/types.js";
import type { PairedClientRecord, PairedClientRole, StateDb } from "../storage/state-db.js";

export const DEFAULT_SAS_PAIRING_TTL_MS = 120_000;
export const DEFAULT_MAX_CONCURRENT_PAIRINGS = 1;
export const DEFAULT_MAX_FAILURES_IN_WINDOW = 5;
export const DEFAULT_FAILURE_WINDOW_MS = 10 * 60_000;
export const DEFAULT_LOCKOUT_DURATION_MS = 10 * 60_000;
export const MAX_PAIRING_ID_BYTES = 128;

export type SasPairingStatus =
  | "awaiting_allow"
  | "pending_reveal"
  | "awaiting_approval"
  | "approved"
  | "rejected"
  | "expired"
  | "invalidated";

export type SasPairingDecision = "allow" | "approve" | "reject";

export type SasPairingFailureReason =
  | "sas_commit_mismatch"
  | "pairing_rejected"
  | "pairing_expired";

export interface SasPairingStartInput {
  profileId: string;
  deviceId: string;
  devicePubKeyBase64Url: string;
  pairingId: string;
  clientPubKeyBase64Url: string;
  clientLabel: string;
  platform?: string | null;
  commitBase64Url: string;
  /** Role requested by control plane (`"collaborator"` for shared devices; default `"owner"`). */
  role?: PairedClientRole;
  shareId?: string | null;
  requesterUserId?: string | null;
  requesterDisplayName?: string | null;
  requesterEmail?: string | null;
}

export interface SasPairingStartResult {
  device_id: string;
  status: SasPairingStatus;
  expires_at: string;
}

export interface SasPairingRevealInput {
  profileId: string;
  pairingId: string;
  nonceCBase64Url: string;
}

export interface SasPairingStatusInput {
  profileId: string;
  pairingId: string;
}

export interface SasPairingStatusResult {
  pairing_id: string;
  device_id: string;
  status: SasPairingStatus;
  expires_at: string;
  d_pub: string | null;
  nonce_d: string | null;
}

export interface SasPairingResolveInput {
  profileId: string;
  pairingId: string;
  decision: SasPairingDecision;
  /** Optional confirmation code (e.g. CLI --code XXXX-XXXX) normalized via Crockford Base32. */
  expectedSasCode?: string;
}

export interface SasPairingView {
  profile_id: string;
  device_id: string;
  pairing_id: string;
  status: SasPairingStatus;
  client_pub: string;
  client_label: string;
  platform: string | null;
  sas_code: string | null;
  created_at: string;
  expires_at: string;
  updated_at: string;
  role: PairedClientRole;
  share_id: string | null;
  requester_user_id: string | null;
  requester_display_name: string | null;
  requester_email: string | null;
}

export interface SasPairingResolveResult {
  pairing_id: string;
  status: SasPairingStatus;
  expires_at: string;
  pairing: SasPairingView;
  paired_client: PairedClientRecord | null;
}

export type SasPairingEvent =
  | {
      type: "pairing_updated";
      profile_id: string;
      pairing_id: string;
      status: SasPairingStatus;
      sas_code: string | null;
      client_label: string;
      platform: string | null;
      expires_at: string;
      pairing: SasPairingView;
    }
  | {
      type: "lockout";
      profile_id: string;
      locked_until: string;
      retry_after_seconds: number;
      failure_count: number;
      reason: SasPairingFailureReason;
    };

export type SasPairingListener = (event: SasPairingEvent) => void;

export interface SasLockoutState {
  locked: boolean;
  locked_until: string | null;
  retry_after_seconds: number;
  recent_failures: number;
}

export interface SasPairingManagerOptions {
  stateDb: StateDb;
  /** Lifetime of a pairing from `pairingStart` in ms. Defaults to 120s. */
  ttlMs?: number;
  /** Max concurrent active (`awaiting_allow` | `pending_reveal` | `awaiting_approval`) pairings per profile. Defaults to 1. */
  maxConcurrentPerProfile?: number;
  /** Failure count in rolling window that triggers lockout. Defaults to 5. */
  maxFailuresInWindow?: number;
  /** Rolling failure window duration in ms. Defaults to 10 minutes. */
  failureWindowMs?: number;
  /** Lockout pause duration in ms. Defaults to 10 minutes. */
  lockoutDurationMs?: number;
  /** Injectable clock for deterministic tests. Defaults to `Date.now`. */
  now?: () => number;
  /** Injectable CSPRNG for deterministic tests. Defaults to `node:crypto.randomBytes`. */
  randomBytes?: (size: number) => Uint8Array;
  /** Whether to arm unref'd expiry timers on `pairingStart`. Defaults to `true`. */
  enableExpiryTimers?: boolean;
}

interface InternalPairingRecord {
  profileId: string;
  deviceId: string;
  pairingId: string;
  devicePubBase64Url: string;
  devicePubBytes: Uint8Array;
  clientPubBase64Url: string;
  clientPubBytes: Uint8Array;
  clientLabel: string;
  platform: string | null;
  role: PairedClientRole;
  shareId: string | null;
  requesterUserId: string | null;
  requesterDisplayName: string | null;
  requesterEmail: string | null;
  /** Anti-DoS failure-bucket key (`"owner"` vs `"collab:<shareId|userId>"`). */
  rateBucketKey: string;
  commitBytes: Uint8Array;
  nonceDBytes: Uint8Array | null;
  nonceDBase64Url: string | null;
  sasCode: string | null;
  status: SasPairingStatus;
  createdAtMs: number;
  expiresAtMs: number;
  updatedAtMs: number;
  expiryTimer?: ReturnType<typeof setTimeout>;
}

interface FailureWindowState {
  failureTimestamps: number[];
  lockedUntilMs: number | null;
}

interface ProfilePairingBucket {
  pairings: Map<string, InternalPairingRecord>;
  failureTimestamps: number[];
  lockedUntilMs: number | null;
  /** Isolated failure/lockout windows per collaborator bucket so collaborator abuse never locks out the owner. */
  subBuckets: Map<string, FailureWindowState>;
}

function isActiveStatus(status: SasPairingStatus): boolean {
  return status === "awaiting_allow" || status === "pending_reveal" || status === "awaiting_approval";
}

function isKeyExchangeUnlocked(record: InternalPairingRecord): boolean {
  return (
    record.nonceDBase64Url !== null &&
    (record.status === "pending_reveal" ||
      record.status === "awaiting_approval" ||
      record.status === "approved")
  );
}

function assertNonEmptyString(field: string, value: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new InvalidArgumentError(`${field} must be a non-empty string`, {
      details: { field, reason: "invalid_argument" },
    });
  }
  return value;
}

function decodeBase64Url32(
  field: string,
  value: string,
): { bytes: Uint8Array; canonical: string } {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+=?$/.test(value)) {
    throw new InvalidArgumentError(`${field} must be valid base64url encoding 32 bytes`, {
      details: { field, reason: "invalid_base64url" },
    });
  }
  const stripped = value.replace(/=+$/, "");
  const decoded = Buffer.from(stripped, "base64url");
  if (decoded.byteLength !== 32 || decoded.toString("base64url") !== stripped) {
    throw new InvalidArgumentError(`${field} must decode to exactly 32 bytes`, {
      details: {
        field,
        reason: "invalid_byte_length",
        expected_bytes: 32,
        actual_bytes: decoded.byteLength,
      },
    });
  }
  return {
    bytes: new Uint8Array(decoded),
    canonical: stripped,
  };
}

function toView(record: InternalPairingRecord): SasPairingView {
  return {
    profile_id: record.profileId,
    device_id: record.deviceId,
    pairing_id: record.pairingId,
    status: record.status,
    client_pub: record.clientPubBase64Url,
    client_label: record.clientLabel,
    platform: record.platform,
    sas_code: record.sasCode,
    created_at: new Date(record.createdAtMs).toISOString(),
    expires_at: new Date(record.expiresAtMs).toISOString(),
    updated_at: new Date(record.updatedAtMs).toISOString(),
    role: record.role,
    share_id: record.shareId,
    requester_user_id: record.requesterUserId,
    requester_display_name: record.requesterDisplayName,
    requester_email: record.requesterEmail,
  };
}

/**
 * Commit-Reveal + 8-char Crockford Base32 SAS (`XXXX-XXXX`) pairing state machine
 * per AA v3 architecture spec §1.9.
 *
 * Security invariants enforced locally regardless of untrusted relay / Server behavior:
 * - Every `pairingId` is single-use (never reused, reveal allowed at most once).
 * - Commit verification uses constant-time comparison (`timingSafeEqual`); mismatch
 *   immediately invalidates the pairing and counts as a failure.
 * - Only explicit local `resolvePairing({ decision: "approve" })` while `awaiting_approval`
 *   and unexpired writes `clientPubKey` into `StateDb.upsertPairedClient`.
 * - Per-profile exclusivity & anti-brute-force: at most 1 active pairing at a time by default
 *   (new requests are rejected across `awaiting_allow`, `pending_reveal`, and `awaiting_approval`
 *   until the current pairing finishes, is rejected, or expires); 5 failures (rejected, expired,
 *   or commit mismatch) within rolling 10 minutes pauses new pairings for 10 minutes and emits
 *   a `lockout` alert to `watchPairings` subscribers.
 */
export class SasPairingManager {
  private readonly stateDb: StateDb;
  private readonly ttlMs: number;
  private readonly maxConcurrentPerProfile: number;
  private readonly maxFailuresInWindow: number;
  private readonly failureWindowMs: number;
  private readonly lockoutDurationMs: number;
  private readonly now: () => number;
  private readonly randomBytesFn: (size: number) => Uint8Array;
  private readonly enableExpiryTimers: boolean;

  private readonly buckets = new Map<string, ProfilePairingBucket>();
  private readonly listeners = new Set<SasPairingListener>();
  private disposed = false;

  constructor(options: SasPairingManagerOptions) {
    this.stateDb = options.stateDb;
    this.ttlMs = options.ttlMs ?? DEFAULT_SAS_PAIRING_TTL_MS;
    this.maxConcurrentPerProfile =
      options.maxConcurrentPerProfile ?? DEFAULT_MAX_CONCURRENT_PAIRINGS;
    this.maxFailuresInWindow = options.maxFailuresInWindow ?? DEFAULT_MAX_FAILURES_IN_WINDOW;
    this.failureWindowMs = options.failureWindowMs ?? DEFAULT_FAILURE_WINDOW_MS;
    this.lockoutDurationMs = options.lockoutDurationMs ?? DEFAULT_LOCKOUT_DURATION_MS;
    this.now = options.now ?? (() => Date.now());
    this.randomBytesFn = options.randomBytes ?? ((size) => new Uint8Array(randomBytes(size)));
    this.enableExpiryTimers = options.enableExpiryTimers ?? true;

    if (!Number.isFinite(this.ttlMs) || this.ttlMs <= 0) {
      throw new RangeError("ttlMs must be a positive finite number");
    }
    if (!Number.isInteger(this.maxConcurrentPerProfile) || this.maxConcurrentPerProfile < 1) {
      throw new RangeError("maxConcurrentPerProfile must be a positive integer");
    }
    if (!Number.isInteger(this.maxFailuresInWindow) || this.maxFailuresInWindow < 1) {
      throw new RangeError("maxFailuresInWindow must be a positive integer");
    }
    if (!Number.isFinite(this.failureWindowMs) || this.failureWindowMs <= 0) {
      throw new RangeError("failureWindowMs must be a positive finite number");
    }
    if (!Number.isFinite(this.lockoutDurationMs) || this.lockoutDurationMs <= 0) {
      throw new RangeError("lockoutDurationMs must be a positive finite number");
    }
  }

  private getOrCreateBucket(profileId: string): ProfilePairingBucket {
    let bucket = this.buckets.get(profileId);
    if (!bucket) {
      bucket = {
        pairings: new Map(),
        failureTimestamps: [],
        lockedUntilMs: null,
        subBuckets: new Map(),
      };
      this.buckets.set(profileId, bucket);
    }
    return bucket;
  }

  private getFailureState(bucket: ProfilePairingBucket, rateBucketKey: string): FailureWindowState {
    if (rateBucketKey === "owner") {
      return bucket;
    }
    let state = bucket.subBuckets.get(rateBucketKey);
    if (!state) {
      state = { failureTimestamps: [], lockedUntilMs: null };
      bucket.subBuckets.set(rateBucketKey, state);
    }
    return state;
  }

  private clearTimer(record: InternalPairingRecord): void {
    if (record.expiryTimer !== undefined) {
      clearTimeout(record.expiryTimer);
      record.expiryTimer = undefined;
    }
  }

  private emit(event: SasPairingEvent): void {
    if (this.disposed) return;
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures from the pairing state machine.
      }
    }
  }

  private emitPairingUpdate(record: InternalPairingRecord): void {
    const view = toView(record);
    this.emit({
      type: "pairing_updated",
      profile_id: view.profile_id,
      pairing_id: view.pairing_id,
      status: view.status,
      sas_code: view.sas_code,
      client_label: view.client_label,
      platform: view.platform,
      expires_at: view.expires_at,
      pairing: view,
    });
  }

  private recordFailure(
    profileId: string,
    reason: SasPairingFailureReason,
    atMs: number,
    rateBucketKey = "owner",
  ): void {
    const bucket = this.getOrCreateBucket(profileId);
    const state = this.getFailureState(bucket, rateBucketKey);
    const cutoff = atMs - this.failureWindowMs;
    state.failureTimestamps = state.failureTimestamps.filter((ts) => ts > cutoff);
    state.failureTimestamps.push(atMs);

    const failureCount = state.failureTimestamps.length;
    if (failureCount >= this.maxFailuresInWindow) {
      const wasLocked = state.lockedUntilMs !== null && atMs < state.lockedUntilMs;
      state.lockedUntilMs = atMs + this.lockoutDurationMs;
      state.failureTimestamps = [];
      if (!wasLocked) {
        this.emit({
          type: "lockout",
          profile_id: profileId,
          locked_until: new Date(state.lockedUntilMs).toISOString(),
          retry_after_seconds: Math.max(1, Math.ceil(this.lockoutDurationMs / 1000)),
          failure_count: failureCount,
          reason,
        });
      }
    }
  }

  /**
   * Arms the unref'd expiry timer for a pairing. The timer fires on the monotonic clock while
   * `expiresAtMs` is wall-clock, so on a loaded or coarse-clock host it can fire a tick before the
   * deadline: re-arm for the remainder instead of leaving the pairing to expire only when something
   * else happens to call `expireDuePairings`.
   */
  private armExpiryTimer(record: InternalPairingRecord, delayMs: number): void {
    const timer = setTimeout(() => {
      if (this.disposed || !isActiveStatus(record.status)) return;
      const currentMs = this.now();
      if (currentMs >= record.expiresAtMs) {
        this.expireRecord(record, currentMs);
        return;
      }
      this.armExpiryTimer(record, Math.max(1, record.expiresAtMs - currentMs));
    }, Math.max(1, delayMs));
    timer.unref?.();
    record.expiryTimer = timer;
  }

  private expireRecord(record: InternalPairingRecord, atMs: number): void {
    if (!isActiveStatus(record.status)) return;
    this.clearTimer(record);
    record.status = "expired";
    record.updatedAtMs = atMs;
    this.emitPairingUpdate(record);
    this.recordFailure(record.profileId, "pairing_expired", atMs, record.rateBucketKey);
  }

  private expireDuePairings(profileId?: string): void {
    const currentMs = this.now();
    const targetBuckets =
      profileId !== undefined
        ? (() => {
            const b = this.buckets.get(profileId);
            return b ? [b] : [];
          })()
        : [...this.buckets.values()];

    for (const bucket of targetBuckets) {
      if (bucket.lockedUntilMs !== null && currentMs >= bucket.lockedUntilMs) {
        bucket.lockedUntilMs = null;
      }
      for (const sub of bucket.subBuckets.values()) {
        if (sub.lockedUntilMs !== null && currentMs >= sub.lockedUntilMs) {
          sub.lockedUntilMs = null;
        }
      }
      for (const record of bucket.pairings.values()) {
        if (isActiveStatus(record.status) && currentMs >= record.expiresAtMs) {
          this.expireRecord(record, currentMs);
        }
      }
      // Keep terminal pairing history bounded so long-lived connectors do not accumulate records forever.
      if (bucket.pairings.size > 128) {
        for (const [id, record] of bucket.pairings) {
          if (bucket.pairings.size <= 64) break;
          if (!isActiveStatus(record.status) && currentMs >= record.expiresAtMs) {
            this.clearTimer(record);
            bucket.pairings.delete(id);
          }
        }
      }
    }
  }

  /**
   * Step 1 (`C -> D`): registers client's commit before revealing `nonce_d`.
   */
  pairingStart(input: SasPairingStartInput): SasPairingStartResult {
    const profileId = assertNonEmptyString("profileId", input.profileId);
    this.expireDuePairings(profileId);

    const nowMs = this.now();
    const bucket = this.getOrCreateBucket(profileId);
    const role: PairedClientRole = input.role === "collaborator" ? "collaborator" : "owner";
    const shareId =
      role === "collaborator" && typeof input.shareId === "string" && input.shareId.trim().length > 0
        ? input.shareId.trim()
        : null;
    const requesterUserId =
      role === "collaborator" &&
      typeof input.requesterUserId === "string" &&
      input.requesterUserId.trim().length > 0
        ? input.requesterUserId.trim()
        : null;
    const requesterDisplayName =
      role === "collaborator" &&
      typeof input.requesterDisplayName === "string" &&
      input.requesterDisplayName.trim().length > 0
        ? input.requesterDisplayName.trim()
        : null;
    const requesterEmail =
      role === "collaborator" &&
      typeof input.requesterEmail === "string" &&
      input.requesterEmail.trim().length > 0
        ? input.requesterEmail.trim()
        : null;
    const rateBucketKey =
      role === "collaborator"
        ? `collab:${shareId ?? requesterUserId ?? "unknown"}`
        : "owner";
    const failureState = this.getFailureState(bucket, rateBucketKey);

    if (failureState.lockedUntilMs !== null) {
      if (nowMs < failureState.lockedUntilMs) {
        const retryAfterSeconds = Math.max(1, Math.ceil((failureState.lockedUntilMs - nowMs) / 1000));
        throw pairingRateLimitedError(retryAfterSeconds);
      }
      failureState.lockedUntilMs = null;
    }

    const deviceId = assertNonEmptyString("deviceId", input.deviceId);
    const pairingId = assertNonEmptyString("pairingId", input.pairingId);
    if (Buffer.byteLength(pairingId, "utf8") > MAX_PAIRING_ID_BYTES) {
      throw new InvalidArgumentError(
        `pairingId exceeds maximum length of ${MAX_PAIRING_ID_BYTES} UTF-8 bytes`,
        { details: { field: "pairingId", reason: "pairing_id_too_long" } },
      );
    }
    const clientLabel = assertNonEmptyString("clientLabel", input.clientLabel).trim();
    const platform =
      typeof input.platform === "string" && input.platform.trim().length > 0
        ? input.platform.trim()
        : null;

    if (bucket.pairings.has(pairingId)) {
      throw new InvalidArgumentError("pairingId has already been used", {
        details: { field: "pairingId", reason: "pairing_id_reused" },
      });
    }

    const devicePub = decodeBase64Url32("devicePubKeyBase64Url", input.devicePubKeyBase64Url);
    const clientPub = decodeBase64Url32("clientPubKeyBase64Url", input.clientPubKeyBase64Url);
    const commit = decodeBase64Url32("commitBase64Url", input.commitBase64Url);

    let activeCount = 0;
    for (const existing of bucket.pairings.values()) {
      if (isActiveStatus(existing.status) && existing.rateBucketKey === rateBucketKey) {
        activeCount += 1;
      }
    }
    if (activeCount >= this.maxConcurrentPerProfile) {
      if (this.maxConcurrentPerProfile === 1) {
        throw new ResourceExhaustedError(
          "Another pairing is already in progress for this device",
          {
            retryable: true,
            details: {
              reason: "pairing_in_progress",
              max_concurrent: 1,
            },
          },
        );
      }
      throw new ResourceExhaustedError("Too many concurrent pending pairings for this profile", {
        retryable: true,
        details: {
          reason: "too_many_pending_pairings",
          max_concurrent: this.maxConcurrentPerProfile,
        },
      });
    }

    const expiresAtMs = nowMs + this.ttlMs;

    const record: InternalPairingRecord = {
      profileId,
      deviceId,
      pairingId,
      devicePubBase64Url: devicePub.canonical,
      devicePubBytes: devicePub.bytes,
      clientPubBase64Url: clientPub.canonical,
      clientPubBytes: clientPub.bytes,
      clientLabel,
      platform,
      role,
      shareId,
      requesterUserId,
      requesterDisplayName,
      requesterEmail,
      rateBucketKey,
      commitBytes: commit.bytes,
      nonceDBytes: null,
      nonceDBase64Url: null,
      sasCode: null,
      status: "awaiting_allow",
      createdAtMs: nowMs,
      expiresAtMs,
      updatedAtMs: nowMs,
    };

    if (this.enableExpiryTimers && !this.disposed) {
      this.armExpiryTimer(record, this.ttlMs);
    }

    bucket.pairings.set(pairingId, record);
    this.emitPairingUpdate(record);

    return {
      device_id: record.deviceId,
      status: record.status,
      expires_at: new Date(record.expiresAtMs).toISOString(),
    };
  }

  /**
   * Step 3 (`C -> D`): single-use reveal of `nonce_c` after host allowed pairing,
   * verifies commit in constant time, computes `XXXX-XXXX` SAS code, and transitions
   * to `awaiting_approval`.
   */
  pairingReveal(input: SasPairingRevealInput): SasPairingStatusResult {
    const profileId = assertNonEmptyString("profileId", input.profileId);
    const pairingId = assertNonEmptyString("pairingId", input.pairingId);
    this.expireDuePairings(profileId);

    const record = this.buckets.get(profileId)?.pairings.get(pairingId);
    if (!record) {
      throw new MeshCallError("not_found", "Unknown pairing_id", {
        retryable: false,
        details: { reason: "pairing_not_found" },
      });
    }

    if (record.status === "expired") {
      throw new MeshCallError("failed_precondition", "Pairing has expired", {
        retryable: false,
        details: { reason: "pairing_expired" },
      });
    }

    if (record.status === "awaiting_allow") {
      throw new MeshCallError(
        "failed_precondition",
        "Pairing must be allowed on the target device before key exchange",
        {
          retryable: false,
          details: { reason: "pairing_not_allowed", status: record.status },
        },
      );
    }

    if (record.status !== "pending_reveal" || !record.nonceDBytes) {
      throw new MeshCallError("failed_precondition", "Pairing reveal already consumed or closed", {
        retryable: false,
        details: { reason: "pairing_already_revealed", status: record.status },
      });
    }

    const nonceC = decodeBase64Url32("nonceCBase64Url", input.nonceCBase64Url);
    const expectedCommit = computeSasCommit({
      deviceId: record.deviceId,
      pairingId: record.pairingId,
      clientPub: record.clientPubBytes,
      nonceC: nonceC.bytes,
    });

    const nowMs = this.now();
    if (!timingSafeEqual(expectedCommit, record.commitBytes)) {
      this.clearTimer(record);
      record.status = "invalidated";
      record.updatedAtMs = nowMs;
      this.emitPairingUpdate(record);
      this.recordFailure(profileId, "sas_commit_mismatch", nowMs, record.rateBucketKey);
      throw new UnauthenticatedError("SAS commit mismatch", {
        retryable: false,
        details: { reason: "sas_commit_mismatch" },
      });
    }

    const rawSas = computeSasCode({
      deviceId: record.deviceId,
      pairingId: record.pairingId,
      clientPub: record.clientPubBytes,
      devicePub: record.devicePubBytes,
      nonceC: nonceC.bytes,
      nonceD: record.nonceDBytes,
    });
    record.sasCode = formatSasCode(normalizeSasCode(rawSas));
    record.status = "awaiting_approval";
    record.updatedAtMs = nowMs;

    this.emitPairingUpdate(record);

    return {
      pairing_id: record.pairingId,
      device_id: record.deviceId,
      status: record.status,
      expires_at: new Date(record.expiresAtMs).toISOString(),
      d_pub: record.devicePubBase64Url,
      nonce_d: record.nonceDBase64Url,
    };
  }

  /**
   * Advisory pairing status query for remote UI polling (never returns `sas_code`
   * and never acts as a trust signal). Releases `d_pub` and `nonce_d` only after
   * the target device user clicks Allow (`status === "pending_reveal"` or later).
   */
  pairingStatus(input: SasPairingStatusInput): SasPairingStatusResult {
    const profileId = assertNonEmptyString("profileId", input.profileId);
    const pairingId = assertNonEmptyString("pairingId", input.pairingId);
    this.expireDuePairings(profileId);

    const record = this.buckets.get(profileId)?.pairings.get(pairingId);
    if (!record) {
      throw new MeshCallError("not_found", "Unknown pairing_id", {
        retryable: false,
        details: { reason: "pairing_not_found" },
      });
    }

    const unlocked = isKeyExchangeUnlocked(record);
    return {
      pairing_id: record.pairingId,
      device_id: record.deviceId,
      status: record.status,
      expires_at: new Date(record.expiresAtMs).toISOString(),
      d_pub: unlocked ? record.devicePubBase64Url : null,
      nonce_d: unlocked ? record.nonceDBase64Url : null,
    };
  }

  /**
   * LocalAdmin API: lists pairings (active pairings by default; pass `{ includeTerminal: true }`
   * to also include finalized/expired pairings).
   */
  listPairings(
    profileId?: string,
    options?: { includeTerminal?: boolean },
  ): SasPairingView[] {
    this.expireDuePairings(profileId);
    const includeTerminal = options?.includeTerminal ?? false;
    const views: SasPairingView[] = [];

    const targetBuckets =
      profileId !== undefined
        ? (() => {
            const b = this.buckets.get(profileId);
            return b ? [b] : [];
          })()
        : [...this.buckets.values()];

    for (const bucket of targetBuckets) {
      for (const record of bucket.pairings.values()) {
        if (includeTerminal || isActiveStatus(record.status)) {
          views.push(toView(record));
        }
      }
    }

    views.sort((a, b) => b.created_at.localeCompare(a.created_at));
    return views;
  }

  /**
   * LocalAdmin API: subscribes to pairing updates and brute-force lockout alerts.
   * Returns an unsubscribe function.
   */
  watchPairings(listener: SasPairingListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * LocalAdmin API: locally allows, approves, or rejects a pairing.
   * - `"allow"` while `"awaiting_allow"` generates `nonce_d`, unlocks key exchange (`pending_reveal`),
   *   and refreshes the expiry window without touching `paired_clients`.
   * - `"approve"` while `"awaiting_approval"` and unexpired writes `clientPubKey` into `StateDb.upsertPairedClient`.
   * - `"reject"` cancels any active pairing and records a failure.
   */
  resolvePairing(input: SasPairingResolveInput): SasPairingResolveResult {
    const profileId = assertNonEmptyString("profileId", input.profileId);
    const pairingId = assertNonEmptyString("pairingId", input.pairingId);
    if (input.decision !== "allow" && input.decision !== "approve" && input.decision !== "reject") {
      throw new InvalidArgumentError('decision must be "allow", "approve", or "reject"', {
        details: { field: "decision", reason: "invalid_decision" },
      });
    }

    this.expireDuePairings(profileId);

    const record = this.buckets.get(profileId)?.pairings.get(pairingId);
    if (!record) {
      throw new MeshCallError("not_found", "Unknown pairing_id", {
        retryable: false,
        details: { reason: "pairing_not_found" },
      });
    }

    if (record.status === "expired") {
      throw new MeshCallError("failed_precondition", "Pairing has expired", {
        retryable: false,
        details: { reason: "pairing_expired" },
      });
    }

    const nowMs = this.now();

    if (input.decision === "allow") {
      if (record.status !== "awaiting_allow") {
        throw new MeshCallError(
          "failed_precondition",
          "Pairing can only be allowed while awaiting_allow",
          {
            retryable: false,
            details: { reason: "pairing_not_awaiting_allow", status: record.status },
          },
        );
      }
      const nonceDBytes = Uint8Array.from(this.randomBytesFn(32));
      if (nonceDBytes.byteLength !== 32) {
        throw new RangeError(`Expected 32-byte nonce_d, got ${nonceDBytes.byteLength}`);
      }
      record.nonceDBytes = nonceDBytes;
      record.nonceDBase64Url = Buffer.from(nonceDBytes).toString("base64url");
      record.status = "pending_reveal";
      record.updatedAtMs = nowMs;
      record.expiresAtMs = Math.max(record.expiresAtMs, nowMs + this.ttlMs);
      this.clearTimer(record);
      if (this.enableExpiryTimers && !this.disposed) {
        this.armExpiryTimer(record, Math.max(1, record.expiresAtMs - nowMs));
      }
      this.emitPairingUpdate(record);

      const view = toView(record);
      return {
        pairing_id: view.pairing_id,
        status: view.status,
        expires_at: view.expires_at,
        pairing: view,
        paired_client: null,
      };
    }

    if (input.decision === "approve") {
      if (record.status !== "awaiting_approval" || record.sasCode === null) {
        throw new MeshCallError(
          "failed_precondition",
          "Pairing can only be approved while awaiting_approval",
          {
            retryable: false,
            details: { reason: "pairing_not_awaiting_approval", status: record.status },
          },
        );
      }

      if (input.expectedSasCode !== undefined) {
        let normalizedExpected: string;
        try {
          normalizedExpected = normalizeSasCode(input.expectedSasCode);
        } catch (err) {
          throw new InvalidArgumentError(
            err instanceof Error ? err.message : "Invalid expectedSasCode",
            { details: { field: "expectedSasCode", reason: "invalid_sas_code" } },
          );
        }
        const normalizedActual = normalizeSasCode(record.sasCode);
        if (
          !timingSafeEqual(
            Buffer.from(normalizedExpected, "ascii"),
            Buffer.from(normalizedActual, "ascii"),
          )
        ) {
          throw new InvalidArgumentError("Provided SAS code does not match pairing", {
            details: { field: "expectedSasCode", reason: "sas_code_mismatch" },
          });
        }
      }

      this.clearTimer(record);
      const pairedAtIso = new Date(nowMs).toISOString();
      let pairedClient: PairedClientRecord;
      if (record.profileId === LAN_PAIRING_PROFILE_ID) {
        const lanClient = this.stateDb.upsertLanPairedClient({
          clientPubKey: record.clientPubBase64Url,
          clientLabel: record.clientLabel,
          platform: record.platform,
          pairedAt: pairedAtIso,
        });
        pairedClient = {
          profileId: LAN_PAIRING_PROFILE_ID,
          clientPubKey: lanClient.clientPubKey,
          clientLabel: lanClient.clientLabel,
          platform: lanClient.platform,
          pairedAt: lanClient.pairedAt,
          lastSeenAt: lanClient.lastSeenAt,
          role: "owner",
          shareId: null,
          userId: null,
          userDisplayName: null,
        };
      } else {
        pairedClient = this.stateDb.upsertPairedClient({
          profileId: record.profileId,
          clientPubKey: record.clientPubBase64Url,
          clientLabel: record.clientLabel,
          platform: record.platform,
          pairedAt: pairedAtIso,
          role: record.role,
          shareId: record.shareId,
          userId: record.requesterUserId,
          userDisplayName: record.requesterDisplayName,
        });
      }
      record.status = "approved";
      record.updatedAtMs = nowMs;
      this.emitPairingUpdate(record);

      const view = toView(record);
      return {
        pairing_id: view.pairing_id,
        status: view.status,
        expires_at: view.expires_at,
        pairing: view,
        paired_client: pairedClient,
      };
    }

    // decision === "reject"
    if (!isActiveStatus(record.status)) {
      throw new MeshCallError("failed_precondition", "Pairing is already finalized", {
        retryable: false,
        details: { reason: "pairing_already_finalized", status: record.status },
      });
    }

    this.clearTimer(record);
    record.status = "rejected";
    record.updatedAtMs = nowMs;
    this.emitPairingUpdate(record);
    this.recordFailure(profileId, "pairing_rejected", nowMs, record.rateBucketKey);

    const view = toView(record);
    return {
      pairing_id: view.pairing_id,
      status: view.status,
      expires_at: view.expires_at,
      pairing: view,
      paired_client: null,
    };
  }

  /** Inspect current lockout / failure window state for a profile. */
  getLockoutState(profileId: string): SasLockoutState {
    this.expireDuePairings(profileId);
    const nowMs = this.now();
    const bucket = this.buckets.get(profileId);
    if (!bucket) {
      return {
        locked: false,
        locked_until: null,
        retry_after_seconds: 0,
        recent_failures: 0,
      };
    }
    const cutoff = nowMs - this.failureWindowMs;
    bucket.failureTimestamps = bucket.failureTimestamps.filter((ts) => ts > cutoff);
    const locked = bucket.lockedUntilMs !== null && nowMs < bucket.lockedUntilMs;
    return {
      locked,
      locked_until: locked && bucket.lockedUntilMs !== null
        ? new Date(bucket.lockedUntilMs).toISOString()
        : null,
      retry_after_seconds:
        locked && bucket.lockedUntilMs !== null
          ? Math.max(1, Math.ceil((bucket.lockedUntilMs - nowMs) / 1000))
          : 0,
      recent_failures: bucket.failureTimestamps.length,
    };
  }

  /** Clears all pending expiry timers and listeners. */
  dispose(): void {
    this.disposed = true;
    for (const bucket of this.buckets.values()) {
      for (const record of bucket.pairings.values()) {
        this.clearTimer(record);
      }
    }
    this.listeners.clear();
  }
}
