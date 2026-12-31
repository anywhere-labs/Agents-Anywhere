import { createHash } from "node:crypto";
import { AapError } from "@anywhere-labs/aap";
import type { StateDb } from "../../storage/state-db.js";

export const digest = (...keys: string[]) => createHash("sha256").update(JSON.stringify(keys)).digest("hex");
export const uncertain = () => new AapError("busy", "Desktop delivery unconfirmed. Check Codex before sending again.");
type Receipt = { client: string; fingerprint: string; queue?: string };

// Reserve before dispatch. A crash or lost response leaves the thread closed
// until the owner confirms the exact message in a terminal turn.
export class OwnerReceipts {
  private readonly key: string;

  constructor(private readonly db: StateDb, thread: string) {
    this.key = "codex-owner-queue:" + digest(thread);
  }

  private read(key: string) {
    const row = this.db.getKv<Receipt>(key, "strict");
    if (row === null) return null;
    if (!row?.client || typeof row.client !== "string" || !row.fingerprint || typeof row.fingerprint !== "string" ||
        (row.queue !== undefined && (!row.queue || typeof row.queue !== "string"))) throw uncertain();
    return row;
  }

  active() { return this.read(this.key); }

  previous(client: string) { return this.read(this.key + ":" + digest(client)); }

  private write(row: Receipt) {
    this.db.setKv(this.key, row);
    this.db.setKv(this.key + ":" + digest(row.client), row);
  }

  reserve(client: string, fingerprint: string) {
    this.db.transaction(() => {
      if (this.active() || this.previous(client)) throw uncertain();
      this.write({ client, fingerprint });
    });
  }

  acknowledge(client: string, fingerprint: string, queue: string) {
    this.db.transaction(() => {
      const row = this.active();
      if (!queue || typeof queue !== "string" || row?.client !== client || row.fingerprint !== fingerprint) throw uncertain();
      this.write({ ...row, queue });
    });
  }

  finish(client: string) {
    this.db.transaction(() => {
      if (this.active()?.client !== client) throw uncertain();
      this.db.deleteKv(this.key);
    });
  }
}
