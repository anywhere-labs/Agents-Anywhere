import { http } from "@kit.NetworkKit";
import { base64Encode, JsonObject, JsonValue, utf8Decode } from "meshcall";
import {
  AuthConfigResponse,
  AuthTokenResponse,
  ClientRouterTokenResponse,
  DeviceAuthStartResponse,
  DeviceFlowPollKind,
  DeviceFlowPollOutcome,
  MobileLoginRequestResponse,
  MobileLoginStatusResponse,
  optInt,
  optString,
  ProxyHttpResult,
  UserView,
} from "./AuthModels";

// The server's ClientPlatform enum only accepts ios/android/desktop/web.
// Sending "harmony" to the strict `/auth/router-token` (and login) models
// triggers HTTP 422, so we report "web" until the server enum adds harmony.
const CLIENT_PLATFORM: string = "web";

export class ControlHttpError extends Error implements Error {
  public readonly status: number;
  public readonly code: string;

  public constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ControlHttpError";
    this.status = status;
    this.code = code;
  }

  public get isAuthFailure(): boolean {
    return this.status === 401;
  }
}

function decodeBase64Std(input: string): Uint8Array {
  const clean: string = input.replace(/[\r\n\s]/g, "");
  const alphabet: string = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const bytes: Array<number> = [];
  let i: number = 0;
  while (i < clean.length) {
    const c0: number = alphabet.indexOf(clean.charAt(i++));
    const c1: number = i < clean.length ? alphabet.indexOf(clean.charAt(i++)) : -1;
    const ch2: string = i < clean.length ? clean.charAt(i++) : "=";
    const ch3: string = i < clean.length ? clean.charAt(i++) : "=";
    const c2: number = ch2 === "=" ? -1 : alphabet.indexOf(ch2);
    const c3: number = ch3 === "=" ? -1 : alphabet.indexOf(ch3);
    if (c0 < 0 || c1 < 0) {
      break;
    }
    bytes.push((c0 << 2) | (c1 >> 4));
    if (c2 >= 0) {
      bytes.push(((c1 & 0x0f) << 4) | (c2 >> 2));
      if (c3 >= 0) {
        bytes.push(((c2 & 0x03) << 6) | c3);
      }
    }
  }
  const out: Uint8Array = new Uint8Array(bytes.length);
  for (let k = 0; k < bytes.length; k++) {
    out[k] = bytes[k];
  }
  return out;
}

const ALLOWED_PROXY_METHODS: Set<string> = new Set<string>(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);

/**
 * Typed HTTP client for `server-v3` REST endpoints plus the strict relative-path
 * proxy used by `aa.native/3` so WebView Drive/Previews calls never touch raw tokens.
 */
export class ControlHttpClient {
  public readonly baseUrl: string;

  public constructor(rawBaseUrl: string) {
    const trimmed: string = rawBaseUrl.trim().replace(/\/+$/, "");
    if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
      throw new ControlHttpError(0, "invalid_server_url", "无效的服务器地址：" + rawBaseUrl);
    }
    this.baseUrl = trimmed;
  }

  public static validateRelativePath(rawPath: string): string {
    const trimmed: string = rawPath.trim();
    for (let i = 0; i < rawPath.length; i++) {
      const code: number = rawPath.charCodeAt(i);
      if (code < 0x20 || code === 0x7f) {
        throw new ControlHttpError(0, "invalid_relative_path", "不允许的相对路径：" + rawPath);
      }
    }
    if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("://")) {
      throw new ControlHttpError(0, "invalid_relative_path", "不允许的相对路径：" + rawPath);
    }
    const qIdx: number = trimmed.indexOf("?");
    const pathOnly: string = qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed;
    const segments: Array<string> = pathOnly.split("/");
    for (let i = 0; i < segments.length; i++) {
      if (segments[i] === "..") {
        throw new ControlHttpError(0, "invalid_relative_path", "不允许的相对路径：" + rawPath);
      }
    }
    return trimmed;
  }

  public static async resolveControlServer(
    rawServer: string,
    tryApiControlFallback: boolean,
  ): Promise<ResolvedControlServer> {
    const trimmed: string = rawServer.trim().replace(/\/+$/, "");
    const candidate: string =
      trimmed.startsWith("http://") || trimmed.startsWith("https://") ? trimmed : "https://" + trimmed;
    const direct: ControlHttpClient = new ControlHttpClient(candidate);
    const schemeEnd: number = candidate.indexOf("://") + 3;
    const slashIdx: number = candidate.indexOf("/", schemeEnd);
    const hasRootPathOnly: boolean = slashIdx < 0 || candidate.slice(slashIdx) === "/";

    try {
      const cfg: AuthConfigResponse = await direct.authConfig();
      return new ResolvedControlServer(direct.baseUrl, cfg);
    } catch (err) {
      if (!tryApiControlFallback || !hasRootPathOnly) {
        throw err instanceof Error ? err : new Error(String(err));
      }
      const nested: ControlHttpClient = new ControlHttpClient(direct.baseUrl + "/api/control");
      const cfg: AuthConfigResponse = await nested.authConfig();
      return new ResolvedControlServer(nested.baseUrl, cfg);
    }
  }

  public async authConfig(): Promise<AuthConfigResponse> {
    const raw: JsonValue = await this.requestJson(http.RequestMethod.GET, "/auth/config");
    return AuthConfigResponse.decode(raw);
  }

  public async login(email: string, password: string, clientId: string): Promise<AuthTokenResponse> {
    const body: JsonObject = new Map<string, JsonValue>();
    body.set("email", JsonValue.fromString(email));
    body.set("password", JsonValue.fromString(password));
    body.set("client_id", JsonValue.fromString(clientId));
    body.set("client_platform", JsonValue.fromString(CLIENT_PLATFORM));
    const raw: JsonValue = await this.requestJson(http.RequestMethod.POST, "/auth/login", JsonValue.fromObject(body));
    return AuthTokenResponse.decode(raw);
  }

  public async register(
    email: string,
    password: string,
    displayName: string,
    clientId: string,
    setupToken?: string,
  ): Promise<AuthTokenResponse> {
    const body: JsonObject = new Map<string, JsonValue>();
    body.set("email", JsonValue.fromString(email));
    body.set("password", JsonValue.fromString(password));
    body.set("display_name", JsonValue.fromString(displayName));
    if (setupToken !== undefined && setupToken.length > 0) {
      body.set("setup_token", JsonValue.fromString(setupToken));
    }
    body.set("client_id", JsonValue.fromString(clientId));
    body.set("client_platform", JsonValue.fromString(CLIENT_PLATFORM));
    const raw: JsonValue = await this.requestJson(
      http.RequestMethod.POST,
      "/auth/register",
      JsonValue.fromObject(body),
    );
    return AuthTokenResponse.decode(raw);
  }

  public async startDeviceFlow(clientName: string): Promise<DeviceAuthStartResponse> {
    const body: JsonObject = new Map<string, JsonValue>();
    body.set("access_level", JsonValue.fromString("full"));
    body.set("client_name", JsonValue.fromString(clientName));
    body.set("platform", JsonValue.fromString(CLIENT_PLATFORM));
    const raw: JsonValue = await this.requestJson(
      http.RequestMethod.POST,
      "/auth/device/start",
      JsonValue.fromObject(body),
    );
    return DeviceAuthStartResponse.decode(raw);
  }

  public async pollDeviceFlow(deviceCode: string): Promise<DeviceFlowPollOutcome> {
    const body: JsonObject = new Map<string, JsonValue>();
    body.set("device_code", JsonValue.fromString(deviceCode));
    const res: RawHttpResponse = await this.rawRequest(
      http.RequestMethod.POST,
      "/auth/device/poll",
      JsonValue.fromObject(body).toJsonString(),
    );
    if (res.status === 200) {
      return new DeviceFlowPollOutcome(DeviceFlowPollKind.APPROVED, AuthTokenResponse.decode(JsonValue.parse(res.text)));
    }
    if (res.status === 202 || res.status === 400) {
      let interval: number = 2;
      try {
        const parsed: JsonObject | undefined = JsonValue.parse(res.text).asObject();
        if (parsed !== undefined) {
          interval = Math.max(1, optInt(parsed, "interval") ?? 2);
        }
      } catch (_e) {
        // Default interval.
      }
      return new DeviceFlowPollOutcome(DeviceFlowPollKind.PENDING, undefined, interval);
    }
    if (res.status === 403) {
      return new DeviceFlowPollOutcome(DeviceFlowPollKind.DENIED);
    }
    if (res.status === 410) {
      return new DeviceFlowPollOutcome(DeviceFlowPollKind.EXPIRED);
    }
    throw this.parseError(res.status, res.text);
  }

  public async requestMobileLogin(
    userId: string,
    loginToken: string,
    deviceName: string,
    clientId: string,
  ): Promise<MobileLoginRequestResponse> {
    const body: JsonObject = new Map<string, JsonValue>();
    body.set("user_id", JsonValue.fromString(userId));
    body.set("login_token", JsonValue.fromString(loginToken));
    body.set("device_name", JsonValue.fromString(deviceName));
    body.set("client_id", JsonValue.fromString(clientId));
    body.set("client_platform", JsonValue.fromString(CLIENT_PLATFORM));
    const raw: JsonValue = await this.requestJson(
      http.RequestMethod.POST,
      "/auth/mobile-login/request",
      JsonValue.fromObject(body),
    );
    return MobileLoginRequestResponse.decode(raw);
  }

  public async mobileLoginStatus(loginToken: string, requestSecret: string): Promise<MobileLoginStatusResponse> {
    const body: JsonObject = new Map<string, JsonValue>();
    body.set("login_token", JsonValue.fromString(loginToken));
    body.set("request_secret", JsonValue.fromString(requestSecret));
    const raw: JsonValue = await this.requestJson(
      http.RequestMethod.POST,
      "/auth/mobile-login/status",
      JsonValue.fromObject(body),
    );
    return MobileLoginStatusResponse.decode(raw);
  }

  public async exchangeMobileLogin(
    userId: string,
    loginToken: string,
    requestSecret: string,
  ): Promise<AuthTokenResponse> {
    const body: JsonObject = new Map<string, JsonValue>();
    body.set("user_id", JsonValue.fromString(userId));
    body.set("login_token", JsonValue.fromString(loginToken));
    body.set("request_secret", JsonValue.fromString(requestSecret));
    const raw: JsonValue = await this.requestJson(
      http.RequestMethod.POST,
      "/auth/mobile-login/exchange",
      JsonValue.fromObject(body),
    );
    return AuthTokenResponse.decode(raw);
  }

  public async refresh(refreshToken: string): Promise<AuthTokenResponse> {
    const body: JsonObject = new Map<string, JsonValue>();
    body.set("refresh_token", JsonValue.fromString(refreshToken));
    const raw: JsonValue = await this.requestJson(
      http.RequestMethod.POST,
      "/auth/refresh",
      JsonValue.fromObject(body),
    );
    return AuthTokenResponse.decode(raw);
  }

  public async logout(refreshToken: string): Promise<void> {
    const body: JsonObject = new Map<string, JsonValue>();
    body.set("refresh_token", JsonValue.fromString(refreshToken));
    try {
      await this.requestJson(http.RequestMethod.POST, "/auth/logout", JsonValue.fromObject(body));
    } catch (_err) {
      // Best-effort remote logout; local credentials are always cleared.
    }
  }

  public async me(accessToken: string, force: boolean = false): Promise<UserView> {
    const path: string = force ? "/auth/me?force=true" : "/auth/me";
    const raw: JsonValue = await this.requestJson(http.RequestMethod.GET, path, undefined, accessToken);
    return UserView.decode(raw);
  }

  public async issueRouterToken(accessToken: string, clientId: string): Promise<ClientRouterTokenResponse> {
    const body: JsonObject = new Map<string, JsonValue>();
    body.set("client_id", JsonValue.fromString(clientId));
    body.set("platform", JsonValue.fromString(CLIENT_PLATFORM));
    const raw: JsonValue = await this.requestJson(
      http.RequestMethod.POST,
      "/auth/router-token",
      JsonValue.fromObject(body),
      accessToken,
    );
    return ClientRouterTokenResponse.decode(raw);
  }

  /**
   * Strict relative-path HTTP proxy for `aa.native/3` (`http.request`).
   * Strips Authorization / Host / Cookie from WebView headers and injects the native token.
   */
  public async proxyRequest(
    method: string,
    relativePath: string,
    headers: Map<string, string>,
    bodyBase64: string | undefined,
    accessToken: string,
  ): Promise<ProxyHttpResult> {
    const upper: string = method.toUpperCase();
    if (!ALLOWED_PROXY_METHODS.has(upper)) {
      return new ProxyHttpResult(0, new Map<string, string>(), "", "HTTP method not allowed: " + upper);
    }
    let safePath: string;
    try {
      safePath = ControlHttpClient.validateRelativePath(relativePath);
    } catch (err) {
      const msg: string = err instanceof Error ? err.message : String(err);
      return new ProxyHttpResult(0, new Map<string, string>(), "", msg);
    }

    const reqHeaders: Record<string, string> = {};
    headers.forEach((value: string, key: string) => {
      const lower: string = key.toLowerCase();
      if (lower === "authorization" || lower === "host" || lower === "cookie") {
        return;
      }
      reqHeaders[key] = value;
    });
    reqHeaders["Authorization"] = "Bearer " + accessToken;

    const client: http.HttpRequest = http.createHttp();
    try {
      const opts: http.HttpRequestOptions = {
        method: toHttpMethod(upper),
        header: reqHeaders,
        expectDataType: http.HttpDataType.ARRAY_BUFFER,
        connectTimeout: 20000,
        readTimeout: 60000,
      };
      if (bodyBase64 !== undefined && bodyBase64.length > 0 && upper !== "GET" && upper !== "HEAD") {
        opts.extraData = decodeBase64Std(bodyBase64).buffer;
      }
      const resp: http.HttpResponse = await client.request(this.baseUrl + safePath, opts);
      const outHeaders: Map<string, string> = extractHeaders(resp.header);
      const buf: Uint8Array = responseToBytes(resp.result);
      return new ProxyHttpResult(resp.responseCode, outHeaders, base64Encode(buf));
    } catch (err) {
      const msg: string = err instanceof Error ? err.message : String(err);
      return new ProxyHttpResult(0, new Map<string, string>(), "", msg);
    } finally {
      client.destroy();
    }
  }

  private async requestJson(
    method: http.RequestMethod,
    relativePath: string,
    body?: JsonValue,
    accessToken?: string,
  ): Promise<JsonValue> {
    const res: RawHttpResponse = await this.rawRequest(
      method,
      relativePath,
      body !== undefined ? body.toJsonString() : undefined,
      accessToken,
    );
    if (res.status < 200 || res.status >= 300) {
      throw this.parseError(res.status, res.text);
    }
    if (res.text.trim().length === 0) {
      return JsonValue.emptyObject();
    }
    return JsonValue.parse(res.text);
  }

  private async rawRequest(
    method: http.RequestMethod,
    relativePath: string,
    bodyText?: string,
    accessToken?: string,
  ): Promise<RawHttpResponse> {
    const safePath: string = ControlHttpClient.validateRelativePath(relativePath);
    const headers: Record<string, string> = {
      "Accept": "application/json",
    };
    if (bodyText !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (accessToken !== undefined && accessToken.length > 0) {
      headers["Authorization"] = "Bearer " + accessToken;
    }
    const client: http.HttpRequest = http.createHttp();
    try {
      const opts: http.HttpRequestOptions = {
        method: method,
        header: headers,
        expectDataType: http.HttpDataType.STRING,
        connectTimeout: 15000,
        readTimeout: 30000,
      };
      if (bodyText !== undefined) {
        opts.extraData = bodyText;
      }
      const resp: http.HttpResponse = await client.request(this.baseUrl + safePath, opts);
      const text: string = typeof resp.result === "string" ? resp.result : utf8Decode(responseToBytes(resp.result));
      return new RawHttpResponse(resp.responseCode, text);
    } catch (err) {
      const msg: string = err instanceof Error ? err.message : String(err);
      throw new ControlHttpError(0, "network", "网络请求失败：" + msg);
    } finally {
      client.destroy();
    }
  }

  private parseError(status: number, body: string): ControlHttpError {
    let code: string = "http_" + status.toString();
    let msg: string = "";
    try {
      const parsed: JsonObject | undefined = JsonValue.parse(body).asObject();
      if (parsed !== undefined) {
        const detail: JsonValue | undefined = parsed.get("detail");
        if (detail !== undefined && detail.asString() !== undefined) {
          msg = detail.asString() as string;
        } else if (detail !== undefined && detail.asObject() !== undefined) {
          const dObj: JsonObject = detail.asObject() as JsonObject;
          code = optString(dObj, "code") ?? code;
          msg = optString(dObj, "message") ?? "";
        }
        code = optString(parsed, "code") ?? code;
        if (msg.length === 0) {
          msg = optString(parsed, "message") ?? optString(parsed, "error") ?? "";
        }
      }
    } catch (_e) {
      // Plain text error body.
    }
    if (msg.length === 0) {
      if (status === 401) {
        msg = "登录已过期或账号密码错误";
      } else if (status === 403) {
        msg = "没有权限执行此操作";
      } else if (status === 404) {
        msg = "请求的接口不存在";
      } else {
        msg = "服务器错误（HTTP " + status.toString() + "）";
      }
    }
    return new ControlHttpError(status, code, msg);
  }
}

export class ResolvedControlServer {
  public readonly serverUrl: string;
  public readonly config: AuthConfigResponse;

  public constructor(serverUrl: string, config: AuthConfigResponse) {
    this.serverUrl = serverUrl;
    this.config = config;
  }
}

class RawHttpResponse {
  public readonly status: number;
  public readonly text: string;

  public constructor(status: number, text: string) {
    this.status = status;
    this.text = text;
  }
}

function toHttpMethod(method: string): http.RequestMethod {
  switch (method) {
    case "POST":
      return http.RequestMethod.POST;
    case "PUT":
      return http.RequestMethod.PUT;
    case "DELETE":
      return http.RequestMethod.DELETE;
    case "HEAD":
      return http.RequestMethod.HEAD;
    default:
      return http.RequestMethod.GET;
  }
}

function responseToBytes(result: string | Object | ArrayBuffer): Uint8Array {
  if (result instanceof ArrayBuffer) {
    return new Uint8Array(result);
  }
  if (typeof result === "string") {
    const arr: Array<number> = [];
    for (let i = 0; i < result.length; i++) {
      arr.push(result.charCodeAt(i) & 0xff);
    }
    return new Uint8Array(arr);
  }
  return new Uint8Array(0);
}

function extractHeaders(raw: Object): Map<string, string> {
  const out: Map<string, string> = new Map<string, string>();
  try {
    const json: JsonValue = JsonValue.parse(JSON.stringify(raw));
    const obj: JsonObject | undefined = json.asObject();
    if (obj !== undefined) {
      obj.forEach((v: JsonValue, k: string) => {
        const s: string | undefined = v.asString();
        if (s !== undefined) {
          out.set(k.toLowerCase(), s);
        }
      });
    }
  } catch (_e) {
    // Ignore non-string header values.
  }
  return out;
}
