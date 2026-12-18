import { JsonObject, JsonValue } from "meshcall";

export function optString(obj: JsonObject, key: string): string | undefined {
  const v: JsonValue | undefined = obj.get(key);
  if (v === undefined || v.isNull) {
    return undefined;
  }
  return v.asString();
}

export function reqString(obj: JsonObject, key: string, fallback: string = ""): string {
  return optString(obj, key) ?? fallback;
}

export function optBool(obj: JsonObject, key: string, fallback: boolean = false): boolean {
  const v: JsonValue | undefined = obj.get(key);
  if (v === undefined || v.isNull) {
    return fallback;
  }
  return v.asBool() ?? fallback;
}

export function optInt(obj: JsonObject, key: string): number | undefined {
  const v: JsonValue | undefined = obj.get(key);
  if (v === undefined || v.isNull) {
    return undefined;
  }
  return v.asInt();
}

export class AuthConfigResponse {
  public readonly authMode: string;
  public readonly needsBootstrap: boolean;
  public readonly registrationOpen: boolean;
  public readonly oauthEnabled: boolean;
  public readonly oauthProviderLabel?: string;
  public readonly termsUrl?: string;
  public readonly privacyUrl?: string;
  public readonly webOrigin?: string;
  public readonly serverTime: string;

  public constructor(
    authMode: string,
    needsBootstrap: boolean,
    registrationOpen: boolean,
    oauthEnabled: boolean,
    serverTime: string,
    oauthProviderLabel?: string,
    termsUrl?: string,
    privacyUrl?: string,
    webOrigin?: string,
  ) {
    this.authMode = authMode;
    this.needsBootstrap = needsBootstrap;
    this.registrationOpen = registrationOpen;
    this.oauthEnabled = oauthEnabled;
    this.serverTime = serverTime;
    this.oauthProviderLabel = oauthProviderLabel;
    this.termsUrl = termsUrl;
    this.privacyUrl = privacyUrl;
    this.webOrigin = webOrigin;
  }

  public static decode(raw: JsonValue): AuthConfigResponse {
    const obj: JsonObject | undefined = raw.asObject();
    if (obj === undefined) {
      throw new Error("Invalid AuthConfigResponse JSON");
    }
    return new AuthConfigResponse(
      reqString(obj, "auth_mode", "local"),
      optBool(obj, "needs_bootstrap", false),
      optBool(obj, "registration_open", false),
      optBool(obj, "oauth_enabled", false),
      reqString(obj, "server_time", ""),
      optString(obj, "oauth_provider_label"),
      optString(obj, "terms_url"),
      optString(obj, "privacy_url"),
      optString(obj, "web_origin"),
    );
  }
}

export class UserView {
  public readonly id: string;
  public readonly email: string;
  public readonly displayName?: string;
  public readonly role?: string;
  public readonly isAdmin: boolean;
  public readonly avatarUrl?: string;
  public readonly plan?: string;

  public constructor(
    id: string,
    email: string,
    displayName?: string,
    role?: string,
    isAdmin: boolean = false,
    avatarUrl?: string,
    plan?: string,
  ) {
    this.id = id;
    this.email = email;
    this.displayName = displayName;
    this.role = role;
    this.isAdmin = isAdmin;
    this.avatarUrl = avatarUrl;
    this.plan = plan;
  }

  public get label(): string {
    if (this.displayName !== undefined && this.displayName.trim().length > 0) {
      return this.displayName.trim();
    }
    return this.email.length > 0 ? this.email : this.id;
  }

  public get initials(): string {
    const src: string = this.label.trim();
    if (src.length === 0) {
      return "?";
    }
    return src.slice(0, 1).toUpperCase();
  }

  public toJsonString(): string {
    const obj: JsonObject = new Map<string, JsonValue>();
    obj.set("id", JsonValue.fromString(this.id));
    obj.set("email", JsonValue.fromString(this.email));
    if (this.displayName !== undefined) {
      obj.set("display_name", JsonValue.fromString(this.displayName));
    }
    if (this.role !== undefined) {
      obj.set("role", JsonValue.fromString(this.role));
    }
    obj.set("is_admin", JsonValue.fromBool(this.isAdmin));
    if (this.avatarUrl !== undefined) {
      obj.set("avatar_url", JsonValue.fromString(this.avatarUrl));
    }
    if (this.plan !== undefined) {
      obj.set("plan", JsonValue.fromString(this.plan));
    }
    return JsonValue.fromObject(obj).toJsonString();
  }

  public static decode(raw: JsonValue): UserView {
    const obj: JsonObject | undefined = raw.asObject();
    if (obj === undefined) {
      throw new Error("Invalid UserView JSON");
    }
    const role: string | undefined = optString(obj, "role");
    const isAdmin: boolean = optBool(obj, "is_admin", role === "admin");
    const avatar: string | undefined = optString(obj, "avatar") ?? optString(obj, "avatar_url");
    return new UserView(
      reqString(obj, "id"),
      reqString(obj, "email"),
      optString(obj, "display_name"),
      role,
      isAdmin,
      avatar,
      optString(obj, "plan"),
    );
  }
}

export class AuthTokenResponse {
  public readonly user: UserView;
  public readonly accessToken: string;
  public readonly refreshToken?: string;
  public readonly expiresIn?: number;
  public readonly accessLevel?: string;

  public constructor(
    user: UserView,
    accessToken: string,
    refreshToken?: string,
    expiresIn?: number,
    accessLevel?: string,
  ) {
    this.user = user;
    this.accessToken = accessToken;
    this.refreshToken = refreshToken;
    this.expiresIn = expiresIn;
    this.accessLevel = accessLevel;
  }

  public static decode(raw: JsonValue): AuthTokenResponse {
    const obj: JsonObject | undefined = raw.asObject();
    if (obj === undefined) {
      throw new Error("Invalid AuthTokenResponse JSON");
    }
    const userVal: JsonValue | undefined = obj.get("user");
    if (userVal === undefined) {
      throw new Error("Missing user in AuthTokenResponse");
    }
    return new AuthTokenResponse(
      UserView.decode(userVal),
      reqString(obj, "access_token"),
      optString(obj, "refresh_token"),
      optInt(obj, "expires_in"),
      optString(obj, "access_level"),
    );
  }
}

export class DeviceAuthStartResponse {
  public readonly deviceCode: string;
  public readonly userCode: string;
  public readonly verificationUri: string;
  public readonly verificationUriComplete?: string;
  public readonly expiresIn: number;
  public readonly interval: number;

  public constructor(
    deviceCode: string,
    userCode: string,
    verificationUri: string,
    expiresIn: number,
    interval: number,
    verificationUriComplete?: string,
  ) {
    this.deviceCode = deviceCode;
    this.userCode = userCode;
    this.verificationUri = verificationUri;
    this.expiresIn = expiresIn;
    this.interval = interval;
    this.verificationUriComplete = verificationUriComplete;
  }

  public static decode(raw: JsonValue): DeviceAuthStartResponse {
    const obj: JsonObject | undefined = raw.asObject();
    if (obj === undefined) {
      throw new Error("Invalid DeviceAuthStartResponse JSON");
    }
    return new DeviceAuthStartResponse(
      reqString(obj, "device_code"),
      reqString(obj, "user_code"),
      reqString(obj, "verification_uri"),
      optInt(obj, "expires_in") ?? 600,
      Math.max(1, optInt(obj, "interval") ?? 2),
      optString(obj, "verification_uri_complete"),
    );
  }
}

export enum DeviceFlowPollKind {
  APPROVED = "approved",
  PENDING = "pending",
  DENIED = "denied",
  EXPIRED = "expired",
}

export class DeviceFlowPollOutcome {
  public readonly kind: DeviceFlowPollKind;
  public readonly tokens?: AuthTokenResponse;
  public readonly interval: number;

  public constructor(kind: DeviceFlowPollKind, tokens?: AuthTokenResponse, interval: number = 2) {
    this.kind = kind;
    this.tokens = tokens;
    this.interval = interval;
  }
}

export class RouterTokenEntry {
  public readonly routerId?: string;
  public readonly routerUrl: string;
  public readonly token: string;
  public readonly expiresAt: string;

  public constructor(routerUrl: string, token: string, expiresAt: string, routerId?: string) {
    this.routerUrl = routerUrl;
    this.token = token;
    this.expiresAt = expiresAt;
    this.routerId = routerId;
  }

  public static decode(raw: JsonValue): RouterTokenEntry {
    const obj: JsonObject | undefined = raw.asObject();
    if (obj === undefined) {
      throw new Error("Invalid RouterTokenEntry");
    }
    return new RouterTokenEntry(
      reqString(obj, "router_url"),
      reqString(obj, "token"),
      reqString(obj, "expires_at"),
      optString(obj, "router_id"),
    );
  }
}

export class ClientRouterTokenResponse {
  public readonly tokens: Array<RouterTokenEntry>;

  public constructor(tokens: Array<RouterTokenEntry>) {
    this.tokens = tokens;
  }

  public static decode(raw: JsonValue): ClientRouterTokenResponse {
    const obj: JsonObject | undefined = raw.asObject();
    if (obj === undefined) {
      throw new Error("Invalid ClientRouterTokenResponse");
    }
    const arr: Array<JsonValue> = obj.get("tokens")?.asArray() ?? [];
    const out: Array<RouterTokenEntry> = [];
    for (let i = 0; i < arr.length; i++) {
      out.push(RouterTokenEntry.decode(arr[i]));
    }
    return new ClientRouterTokenResponse(out);
  }
}

export class MobileLoginRequestResponse {
  public readonly requestSecret: string;
  public readonly status: string;
  public readonly expiresAt?: string;

  public constructor(requestSecret: string, status: string, expiresAt?: string) {
    this.requestSecret = requestSecret;
    this.status = status;
    this.expiresAt = expiresAt;
  }

  public static decode(raw: JsonValue): MobileLoginRequestResponse {
    const obj: JsonObject | undefined = raw.asObject();
    if (obj === undefined) {
      throw new Error("Invalid MobileLoginRequestResponse");
    }
    return new MobileLoginRequestResponse(
      reqString(obj, "request_secret"),
      reqString(obj, "status", "pending"),
      optString(obj, "expires_at"),
    );
  }
}

export class MobileLoginStatusResponse {
  public readonly status: string;

  public constructor(status: string) {
    this.status = status;
  }

  public static decode(raw: JsonValue): MobileLoginStatusResponse {
    const obj: JsonObject | undefined = raw.asObject();
    if (obj === undefined) {
      throw new Error("Invalid MobileLoginStatusResponse");
    }
    return new MobileLoginStatusResponse(reqString(obj, "status", "pending"));
  }
}

export class ProxyHttpResult {
  public readonly status: number;
  public readonly headers: Map<string, string>;
  public readonly bodyBase64: string;
  public readonly error?: string;

  public constructor(status: number, headers: Map<string, string>, bodyBase64: string, error?: string) {
    this.status = status;
    this.headers = headers;
    this.bodyBase64 = bodyBase64;
    this.error = error;
  }
}
