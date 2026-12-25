import { JsonObject, JsonValue, MeshCallError } from "meshcall";
import { PairingError } from "../security/SasPairing";

export const BRIDGE_PROTOCOL_VERSION: number = 3;

export class BridgeInsets {
  public readonly top: number;
  public readonly bottom: number;
  public readonly left: number;
  public readonly right: number;

  public constructor(top: number = 0, bottom: number = 0, left: number = 0, right: number = 0) {
    this.top = top;
    this.bottom = bottom;
    this.left = left;
    this.right = right;
  }

  public toJson(): JsonValue {
    const o: JsonObject = new Map<string, JsonValue>();
    o.set("top", JsonValue.fromNumber(this.top));
    o.set("bottom", JsonValue.fromNumber(this.bottom));
    o.set("left", JsonValue.fromNumber(this.left));
    o.set("right", JsonValue.fromNumber(this.right));
    return JsonValue.fromObject(o);
  }
}

export class NativeBarAction {
  public readonly id: string;
  public readonly label: string;
  public readonly symbol: string;
  public readonly destructive: boolean;
  public readonly disabled: boolean;

  public constructor(
    id: string,
    label: string,
    symbol: string,
    destructive: boolean = false,
    disabled: boolean = false,
  ) {
    this.id = id;
    this.label = label;
    this.symbol = symbol;
    this.destructive = destructive;
    this.disabled = disabled;
  }
}

export class NativeMenuOption {
  public readonly id: string;
  public readonly label: string;
  public readonly symbol?: string;
  public readonly destructive: boolean;
  public readonly disabled: boolean;

  public constructor(
    id: string,
    label: string,
    symbol?: string,
    destructive: boolean = false,
    disabled: boolean = false,
  ) {
    this.id = id;
    this.label = label;
    this.symbol = symbol;
    this.destructive = destructive;
    this.disabled = disabled;
  }
}

export class BridgeErrorInfo {
  public readonly code: string;
  public readonly message: string;

  public constructor(code: string, message: string) {
    this.code = code;
    this.message = message;
  }
}

export function mapBridgeError(err: Error): BridgeErrorInfo {
  if (err instanceof PairingError) {
    return new BridgeErrorInfo(err.code, err.message);
  }
  if (err instanceof MeshCallError) {
    const reason: string | undefined = err.reason;
    if (
      reason === "e2e_handshake_failed" ||
      reason === "tunnel_revoked" ||
      reason === "e2e_not_paired" ||
      reason === "device_pub_mismatch"
    ) {
      return new BridgeErrorInfo(reason, err.message);
    }
    return new BridgeErrorInfo(err.code, err.message);
  }
  return new BridgeErrorInfo("internal", err.message);
}

/**
 * Escapes JSON text for safe embedding inside `runJavaScript("window.aa && window.aa.receive(<json>);")`.
 */
export function escapeJsonForEval(json: string): string {
  return json.replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

/**
 * Buffers native->web messages before `ready` and coalesces them into 16ms `batch`
 * envelopes once the embedded WebView signals `ready`.
 */
export class BridgeOutboundQueue {
  private readonly flushFn: (payloadJson: string) => void;
  private pending: Array<JsonValue> = [];
  private isReady: boolean = false;
  private timerId: number | null = null;

  public constructor(flushFn: (payloadJson: string) => void) {
    this.flushFn = flushFn;
  }

  public markReady(): void {
    this.isReady = true;
    this.flushNow();
  }

  public reset(): void {
    this.isReady = false;
    this.pending = [];
    if (this.timerId !== null) {
      clearTimeout(this.timerId);
      this.timerId = null;
    }
  }

  public enqueue(message: JsonValue): void {
    this.pending.push(message);
    if (!this.isReady) {
      return;
    }
    if (this.timerId === null) {
      this.timerId = setTimeout(() => {
        this.timerId = null;
        this.flushNow();
      }, 16);
    }
  }

  public enqueueImmediate(message: JsonValue): void {
    this.pending.push(message);
    if (this.isReady) {
      this.flushNow();
    }
  }

  public flushNow(): void {
    if (this.timerId !== null) {
      clearTimeout(this.timerId);
      this.timerId = null;
    }
    if (this.pending.length === 0) {
      return;
    }
    const items: Array<JsonValue> = this.pending;
    this.pending = [];
    let envelope: JsonValue;
    if (items.length === 1) {
      envelope = items[0];
    } else {
      const obj: JsonObject = new Map<string, JsonValue>();
      obj.set("v", JsonValue.fromNumber(BRIDGE_PROTOCOL_VERSION));
      obj.set("type", JsonValue.fromString("batch"));
      obj.set("messages", JsonValue.fromArray(items));
      envelope = JsonValue.fromObject(obj);
    }
    this.flushFn(envelope.toJsonString());
  }
}

export function makeBridgeMessage(type: string): JsonObject {
  const obj: JsonObject = new Map<string, JsonValue>();
  obj.set("v", JsonValue.fromNumber(BRIDGE_PROTOCOL_VERSION));
  obj.set("type", JsonValue.fromString(type));
  return obj;
}
