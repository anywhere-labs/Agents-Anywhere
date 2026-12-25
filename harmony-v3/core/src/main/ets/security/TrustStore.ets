import { JsonObject, JsonValue } from "meshcall";
import { SecretStore } from "./SecretStore";

export class PinnedDeviceRecord {
  public readonly deviceId: string;
  public readonly devicePub: string;
  public readonly requireE2ee: boolean;
  public readonly pairedAtMs: number;

  public constructor(deviceId: string, devicePub: string, requireE2ee: boolean = true, pairedAtMs: number = Date.now()) {
    this.deviceId = deviceId;
    this.devicePub = devicePub;
    this.requireE2ee = requireE2ee;
    this.pairedAtMs = pairedAtMs;
  }

  public toJson(): JsonValue {
    const obj: JsonObject = new Map<string, JsonValue>();
    obj.set("device_id", JsonValue.fromString(this.deviceId));
    obj.set("device_pub", JsonValue.fromString(this.devicePub));
    obj.set("require_e2ee", JsonValue.fromBool(this.requireE2ee));
    obj.set("paired_at_ms", JsonValue.fromNumber(this.pairedAtMs));
    return JsonValue.fromObject(obj);
  }

  public static fromJson(raw: JsonValue): PinnedDeviceRecord | null {
    const obj: JsonObject | undefined = raw.asObject();
    if (obj === undefined) {
      return null;
    }
    const id: string | undefined = obj.get("device_id")?.asString();
    const pub: string | undefined = obj.get("device_pub")?.asString();
    if (id === undefined || pub === undefined || id.length === 0 || pub.length === 0) {
      return null;
    }
    const req: boolean = obj.get("require_e2ee")?.asBool() ?? true;
    const at: number = obj.get("paired_at_ms")?.asInt() ?? 0;
    return new PinnedDeviceRecord(id, pub, req, at);
  }
}

const TRUST_STORE_KEY: string = "aa_v3_trust_store";

/**
 * Local device X25519 public-key pinning store. Prevents silent downgrade from
 * encrypted Noise_IK to plaintext tunnels and detects key rotation / tampering.
 */
export class TrustStore {
  private readonly store: SecretStore;
  private readonly records: Map<string, PinnedDeviceRecord> = new Map<string, PinnedDeviceRecord>();

  public constructor(store: SecretStore) {
    this.store = store;
    this.load();
  }

  private load(): void {
    const raw: string | undefined = this.store.getString(TRUST_STORE_KEY);
    if (raw === undefined) {
      return;
    }
    try {
      const arr: Array<JsonValue> | undefined = JsonValue.parse(raw).asArray();
      if (arr === undefined) {
        return;
      }
      for (let i = 0; i < arr.length; i++) {
        const rec: PinnedDeviceRecord | null = PinnedDeviceRecord.fromJson(arr[i]);
        if (rec !== null) {
          this.records.set(rec.deviceId, rec);
        }
      }
    } catch (_err) {
      // Ignore corrupt cache.
    }
  }

  private async persist(): Promise<void> {
    const items: Array<JsonValue> = [];
    this.records.forEach((rec: PinnedDeviceRecord) => {
      items.push(rec.toJson());
    });
    await this.store.setString(TRUST_STORE_KEY, JsonValue.fromArray(items).toJsonString());
  }

  public get(deviceId: string): PinnedDeviceRecord | undefined {
    return this.records.get(deviceId);
  }

  public list(): Array<PinnedDeviceRecord> {
    const out: Array<PinnedDeviceRecord> = [];
    this.records.forEach((rec: PinnedDeviceRecord) => {
      out.push(rec);
    });
    return out;
  }

  public isPaired(deviceId: string): boolean {
    return this.records.has(deviceId);
  }

  public async pin(deviceId: string, devicePub: string): Promise<void> {
    this.records.set(deviceId, new PinnedDeviceRecord(deviceId, devicePub, true, Date.now()));
    await this.persist();
  }

  public async unpin(deviceId: string): Promise<void> {
    this.records.delete(deviceId);
    await this.persist();
  }

  public async clearAll(): Promise<void> {
    this.records.clear();
    await this.store.remove(TRUST_STORE_KEY);
  }
}
