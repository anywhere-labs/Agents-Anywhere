import { unlinkSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  ensureSecureDirSync,
  normalizeProjectCwd,
  setSecureFileModeSync,
} from "../common/paths.js";
import { installSqliteWarningFilter } from "../common/warnings.js";

installSqliteWarningFilter();

const CACHE_SCHEMA_VERSION = 1;

export interface CacheEnvelope<T> {
  schemaVersion: number;
  updatedAt: string;
  sourceFingerprint: string | null;
  data: T;
}

export interface CachedSessionSummary {
  agentId: string;
  nativeSessionId: string;
  cwd: string;
  title: string;
  updatedAt: string;
  raw: Record<string, unknown>;
  syncedAt: string;
}

type SqlRow = Record<string, unknown>;

function nowIso(): string {
  return new Date().toISOString();
}

function unlinkQuietly(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch {
    // ignore ENOENT
  }
}

export class CacheDb {
  readonly cacheDir: string;
  readonly dbPath: string;
  private db: DatabaseSync;
  private closed = false;

  constructor(dataDir: string) {
    this.cacheDir = path.join(dataDir, "cache");
    ensureSecureDirSync(this.cacheDir);
    this.dbPath = path.join(this.cacheDir, "cache.db");
    this.db = this.openOrRebuild();
  }

  private removeDbFiles(): void {
    unlinkQuietly(this.dbPath);
    unlinkQuietly(`${this.dbPath}-wal`);
    unlinkQuietly(`${this.dbPath}-shm`);
  }

  private openFresh(): DatabaseSync {
    ensureSecureDirSync(this.cacheDir);
    const db = new DatabaseSync(this.dbPath);
    setSecureFileModeSync(this.dbPath, 0o600);
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS agents_scan (
        agent_id TEXT PRIMARY KEY,
        updated_at TEXT NOT NULL,
        source_fingerprint TEXT,
        data_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_caps (
        agent_id TEXT PRIMARY KEY,
        updated_at TEXT NOT NULL,
        source_fingerprint TEXT,
        data_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cached_sessions (
        agent_id TEXT NOT NULL,
        native_session_id TEXT NOT NULL,
        cwd TEXT NOT NULL,
        title TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        raw_json TEXT NOT NULL DEFAULT '{}',
        synced_at TEXT NOT NULL,
        PRIMARY KEY (agent_id, native_session_id)
      );
      CREATE INDEX IF NOT EXISTS idx_cached_sessions_updated
        ON cached_sessions (updated_at DESC);

      CREATE TABLE IF NOT EXISTS subscription_usage (
        agent_id TEXT PRIMARY KEY,
        updated_at TEXT NOT NULL,
        source_fingerprint TEXT,
        data_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_updates (
        agent_id TEXT PRIMARY KEY,
        updated_at TEXT NOT NULL,
        source_fingerprint TEXT,
        data_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS plugin_manifests (
        agent_id TEXT PRIMARY KEY,
        updated_at TEXT NOT NULL,
        data_json TEXT NOT NULL
      );

      PRAGMA user_version = ${CACHE_SCHEMA_VERSION};
    `);
    return db;
  }

  private openOrRebuild(): DatabaseSync {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(this.dbPath);
      setSecureFileModeSync(this.dbPath, 0o600);
      db.exec("PRAGMA busy_timeout = 5000;");
      const checkRow = db.prepare("PRAGMA quick_check").get() as SqlRow | undefined;
      const checkVal = checkRow ? String(Object.values(checkRow)[0] ?? "") : "";
      if (checkVal.toLowerCase() !== "ok") {
        throw new Error(`cache.db failed quick_check: ${checkVal}`);
      }
      const verRow = db.prepare("PRAGMA user_version").get() as SqlRow | undefined;
      const version = Number(verRow?.user_version ?? 0);
      if (version === 0) {
        db.close();
        return this.openFresh();
      }
      if (version !== CACHE_SCHEMA_VERSION) {
        throw new Error(`cache.db version mismatch: ${version} !== ${CACHE_SCHEMA_VERSION}`);
      }
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS agent_updates (
          agent_id TEXT PRIMARY KEY,
          updated_at TEXT NOT NULL,
          source_fingerprint TEXT,
          data_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS plugin_manifests (
          agent_id TEXT PRIMARY KEY,
          updated_at TEXT NOT NULL,
          data_json TEXT NOT NULL
        );
      `);
      return db;
    } catch (err) {
      try {
        db?.close();
      } catch {
        // ignore close failure
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (/database is locked|SQLITE_BUSY/i.test(msg)) {
        throw err;
      }
      this.removeDbFiles();
      return this.openFresh();
    }
  }

  clearAll(): void {
    if (!this.closed) {
      this.db.close();
    }
    this.removeDbFiles();
    this.db = this.openFresh();
    this.closed = false;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  // --- agents_scan ---

  getAgentsScan<T = unknown>(): Map<string, CacheEnvelope<T>> {
    const rows = this.db.prepare("SELECT * FROM agents_scan ORDER BY agent_id ASC").all() as SqlRow[];
    const map = new Map<string, CacheEnvelope<T>>();
    for (const row of rows) {
      try {
        map.set(String(row.agent_id), {
          schemaVersion: CACHE_SCHEMA_VERSION,
          updatedAt: String(row.updated_at),
          sourceFingerprint: row.source_fingerprint === null ? null : String(row.source_fingerprint),
          data: JSON.parse(String(row.data_json)) as T,
        });
      } catch {
        // drop corrupt row
      }
    }
    return map;
  }

  setAgentsScan<T>(entries: ReadonlyArray<{ agentId: string; data: T }>, fingerprint?: string | null): void {
    const now = nowIso();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM agents_scan").run();
      const stmt = this.db.prepare(
        `INSERT OR REPLACE INTO agents_scan (agent_id, updated_at, source_fingerprint, data_json) VALUES (?, ?, ?, ?)`,
      );
      for (const entry of entries) {
        stmt.run(entry.agentId, now, fingerprint ?? null, JSON.stringify(entry.data));
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }
  }

  invalidateAgentsScan(): void {
    this.db.prepare("DELETE FROM agents_scan").run();
  }

  // --- agent_caps ---

  getAgentCaps<T = unknown>(agentId: string): CacheEnvelope<T> | null {
    const row = this.db
      .prepare("SELECT * FROM agent_caps WHERE agent_id = ?")
      .get(agentId) as SqlRow | undefined;
    if (!row) return null;
    try {
      return {
        schemaVersion: CACHE_SCHEMA_VERSION,
        updatedAt: String(row.updated_at),
        sourceFingerprint: row.source_fingerprint === null ? null : String(row.source_fingerprint),
        data: JSON.parse(String(row.data_json)) as T,
      };
    } catch {
      return null;
    }
  }

  setAgentCaps<T>(agentId: string, data: T, binaryFingerprint?: string | null): void {
    this.db
      .prepare(
        `INSERT INTO agent_caps (agent_id, updated_at, source_fingerprint, data_json) VALUES (?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           updated_at = excluded.updated_at,
           source_fingerprint = excluded.source_fingerprint,
           data_json = excluded.data_json`,
      )
      .run(agentId, nowIso(), binaryFingerprint ?? null, JSON.stringify(data));
  }

  invalidateAgentCaps(agentId?: string): void {
    if (agentId) {
      this.db.prepare("DELETE FROM agent_caps WHERE agent_id = ?").run(agentId);
    } else {
      this.db.prepare("DELETE FROM agent_caps").run();
    }
  }

  // --- cached_sessions ---

  private mapCachedSession(row: SqlRow): CachedSessionSummary {
    let raw: Record<string, unknown> = {};
    try {
      raw = JSON.parse(String(row.raw_json)) as Record<string, unknown>;
    } catch {
      raw = {};
    }
    return {
      agentId: String(row.agent_id),
      nativeSessionId: String(row.native_session_id),
      cwd: String(row.cwd),
      title: String(row.title),
      updatedAt: String(row.updated_at),
      raw,
      syncedAt: String(row.synced_at),
    };
  }

  listCachedSessions(agentId?: string): CachedSessionSummary[] {
    const rows = agentId
      ? (this.db
          .prepare("SELECT * FROM cached_sessions WHERE agent_id = ? ORDER BY updated_at DESC")
          .all(agentId) as SqlRow[])
      : (this.db
          .prepare("SELECT * FROM cached_sessions ORDER BY updated_at DESC")
          .all() as SqlRow[]);
    return rows.map((r) => this.mapCachedSession(r));
  }

  replaceAgentCachedSessions(
    agentId: string,
    sessions: ReadonlyArray<{
      nativeSessionId: string;
      cwd: string;
      title?: string;
      updatedAt?: string;
      raw?: Record<string, unknown>;
    }>,
    options?: { preserveUnlisted: ReadonlySet<string> | "all" },
  ): void {
    const syncedAt = nowIso();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // A truncated list can only upsert. For a complete list keep concurrent
      // writes intact, including raw data and their original sync timestamps.
      const preserve = options?.preserveUnlisted;
      if (preserve !== "all") {
        if (preserve?.size) {
          this.db.prepare(
            `DELETE FROM cached_sessions WHERE agent_id = ?
             AND native_session_id NOT IN (SELECT value FROM json_each(?))`,
          ).run(agentId, JSON.stringify([...preserve]));
        } else {
          this.db.prepare("DELETE FROM cached_sessions WHERE agent_id = ?").run(agentId);
        }
      }
      const stmt = this.db.prepare(
        `INSERT OR REPLACE INTO cached_sessions (agent_id, native_session_id, cwd, title, updated_at, raw_json, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const s of sessions) {
        stmt.run(
          agentId,
          s.nativeSessionId,
          normalizeProjectCwd(s.cwd),
          s.title ?? "",
          s.updatedAt ?? syncedAt,
          JSON.stringify(s.raw ?? {}),
          syncedAt,
        );
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }
  }

  upsertCachedSession(
    agentId: string,
    session: {
      nativeSessionId: string;
      cwd: string;
      title?: string;
      updatedAt?: string;
      raw?: Record<string, unknown>;
    },
  ): void {
    const syncedAt = nowIso();
    this.db
      .prepare(
        `INSERT INTO cached_sessions (agent_id, native_session_id, cwd, title, updated_at, raw_json, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent_id, native_session_id) DO UPDATE SET
           cwd = excluded.cwd,
           title = excluded.title,
           updated_at = excluded.updated_at,
           raw_json = excluded.raw_json,
           synced_at = excluded.synced_at`,
      )
      .run(
        agentId,
        session.nativeSessionId,
        normalizeProjectCwd(session.cwd),
        session.title ?? "",
        session.updatedAt ?? syncedAt,
        JSON.stringify(session.raw ?? {}),
        syncedAt,
      );
  }

  deleteCachedSession(agentId: string, nativeSessionId: string): void {
    this.db
      .prepare("DELETE FROM cached_sessions WHERE agent_id = ? AND native_session_id = ?")
      .run(agentId, nativeSessionId);
  }

  deleteAgentCachedSessions(agentId: string): void {
    this.db.prepare("DELETE FROM cached_sessions WHERE agent_id = ?").run(agentId);
  }

  // --- subscription_usage ---

  getSubscriptionUsage<T = unknown>(agentId: string): CacheEnvelope<T> | null {
    const row = this.db
      .prepare("SELECT * FROM subscription_usage WHERE agent_id = ?")
      .get(agentId) as SqlRow | undefined;
    if (!row) return null;
    try {
      return {
        schemaVersion: CACHE_SCHEMA_VERSION,
        updatedAt: String(row.updated_at),
        sourceFingerprint: row.source_fingerprint === null ? null : String(row.source_fingerprint),
        data: JSON.parse(String(row.data_json)) as T,
      };
    } catch {
      return null;
    }
  }

  setSubscriptionUsage<T>(
    agentId: string,
    data: T,
    providerFingerprint?: string | null,
    updatedAt?: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO subscription_usage (agent_id, updated_at, source_fingerprint, data_json) VALUES (?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           updated_at = excluded.updated_at,
           source_fingerprint = excluded.source_fingerprint,
           data_json = excluded.data_json`,
      )
      .run(agentId, updatedAt ?? nowIso(), providerFingerprint ?? null, JSON.stringify(data));
  }

  invalidateSubscriptionUsage(agentId?: string): void {
    if (agentId) {
      this.db.prepare("DELETE FROM subscription_usage WHERE agent_id = ?").run(agentId);
    } else {
      this.db.prepare("DELETE FROM subscription_usage").run();
    }
  }

  // --- agent_updates ---

  getAgentUpdate<T = unknown>(agentId: string): CacheEnvelope<T> | null {
    const row = this.db
      .prepare("SELECT * FROM agent_updates WHERE agent_id = ?")
      .get(agentId) as SqlRow | undefined;
    if (!row) return null;
    try {
      return {
        schemaVersion: CACHE_SCHEMA_VERSION,
        updatedAt: String(row.updated_at),
        sourceFingerprint: row.source_fingerprint === null ? null : String(row.source_fingerprint),
        data: JSON.parse(String(row.data_json)) as T,
      };
    } catch {
      return null;
    }
  }

  setAgentUpdate<T>(
    agentId: string,
    data: T,
    sourceFingerprint?: string | null,
    updatedAt?: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO agent_updates (agent_id, updated_at, source_fingerprint, data_json) VALUES (?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           updated_at = excluded.updated_at,
           source_fingerprint = excluded.source_fingerprint,
           data_json = excluded.data_json`,
      )
      .run(agentId, updatedAt ?? nowIso(), sourceFingerprint ?? null, JSON.stringify(data));
  }

  invalidateAgentUpdates(agentId?: string): void {
    if (agentId) {
      this.db.prepare("DELETE FROM agent_updates WHERE agent_id = ?").run(agentId);
    } else {
      this.db.prepare("DELETE FROM agent_updates").run();
    }
  }

  // --- plugin_manifests ---

  getPluginManifests<T = unknown>(): T[] {
    const rows = this.db
      .prepare("SELECT data_json FROM plugin_manifests ORDER BY rowid ASC")
      .all() as SqlRow[];
    const out: T[] = [];
    for (const row of rows) {
      try {
        out.push(JSON.parse(String(row.data_json)) as T);
      } catch {
        // drop corrupt row
      }
    }
    return out;
  }

  setPluginManifests<T extends { id: string }>(manifests: readonly T[]): void {
    const updatedAt = nowIso();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM plugin_manifests").run();
      const stmt = this.db.prepare(
        `INSERT OR REPLACE INTO plugin_manifests (agent_id, updated_at, data_json) VALUES (?, ?, ?)`,
      );
      for (const manifest of manifests) {
        stmt.run(manifest.id, updatedAt, JSON.stringify(manifest));
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }
  }
}
