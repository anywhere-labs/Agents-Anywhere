import { E2EKeyPair, HarmonyCrypto, JsonValue, newRandomHexId } from "meshcall";
import { SecretStore } from "../security/SecretStore";
import { AuthTokenResponse, ProxyHttpResult, UserView } from "./AuthModels";
import { ControlHttpClient, ControlHttpError } from "./ControlHttpClient";

const KEY_SERVER_URL: string = "server_url";
const KEY_ACCESS_TOKEN: string = "access_token";
const KEY_REFRESH_TOKEN: string = "refresh_token";
const KEY_USER_JSON: string = "user_json";
const KEY_CLIENT_ID: string = "client_id";
const KEY_E2E_PRIV: string = "e2e_client_private_key";
const KEY_E2E_PUB: string = "e2e_client_public_key";

/**
 * Manages persisted user credentials, single-flight access-token refresh, and
 * this device's persistent X25519 client identity keypair.
 */
export class AuthSession {
  private readonly store: SecretStore;
  private serverUrlValue: string = "";
  private accessTokenValue: string = "";
  private refreshTokenValue: string = "";
  private userValue: UserView | null = null;
  private clientIdValue: string = "";
  private e2ePrivateKeyValue: string = "";
  private e2ePublicKeyValue: string = "";
  private refreshInFlight: Promise<string> | null = null;

  public constructor(store: SecretStore) {
    this.store = store;
    this.serverUrlValue = store.getString(KEY_SERVER_URL) ?? "";
    this.accessTokenValue = store.getString(KEY_ACCESS_TOKEN) ?? "";
    this.refreshTokenValue = store.getString(KEY_REFRESH_TOKEN) ?? "";
    this.clientIdValue = store.getString(KEY_CLIENT_ID) ?? "";
    this.e2ePrivateKeyValue = store.getString(KEY_E2E_PRIV) ?? "";
    this.e2ePublicKeyValue = store.getString(KEY_E2E_PUB) ?? "";
    const userJson: string | undefined = store.getString(KEY_USER_JSON);
    if (userJson !== undefined) {
      try {
        this.userValue = UserView.decode(JsonValue.parse(userJson));
      } catch (_e) {
        this.userValue = null;
      }
    }
  }

  public get isSignedIn(): boolean {
    return this.serverUrlValue.length > 0 && this.accessTokenValue.length > 0 && this.userValue !== null;
  }

  public get serverUrl(): string {
    return this.serverUrlValue;
  }

  public get user(): UserView | null {
    return this.userValue;
  }

  public async clientId(): Promise<string> {
    if (this.clientIdValue.length === 0) {
      this.clientIdValue = "hm-" + newRandomHexId(HarmonyCrypto.INSTANCE).slice(0, 24);
      await this.store.setString(KEY_CLIENT_ID, this.clientIdValue);
    }
    return this.clientIdValue;
  }

  public async clientKeyPair(): Promise<E2EKeyPair> {
    if (this.e2ePrivateKeyValue.length > 0 && this.e2ePublicKeyValue.length > 0) {
      return new E2EKeyPair(this.e2ePrivateKeyValue, this.e2ePublicKeyValue);
    }
    const generated: E2EKeyPair = await E2EKeyPair.generate(HarmonyCrypto.INSTANCE);
    this.e2ePrivateKeyValue = generated.privateKey;
    this.e2ePublicKeyValue = generated.publicKey;
    await this.store.setString(KEY_E2E_PRIV, generated.privateKey);
    await this.store.setString(KEY_E2E_PUB, generated.publicKey);
    return generated;
  }

  public httpClient(): ControlHttpClient {
    if (this.serverUrlValue.length === 0) {
      throw new ControlHttpError(0, "not_signed_in", "尚未配置服务器地址");
    }
    return new ControlHttpClient(this.serverUrlValue);
  }

  public async applyAuthTokens(serverUrl: string, tokens: AuthTokenResponse): Promise<void> {
    const normalized: string = serverUrl.trim().replace(/\/+$/, "");
    this.serverUrlValue = normalized;
    this.accessTokenValue = tokens.accessToken;
    this.refreshTokenValue = tokens.refreshToken ?? this.refreshTokenValue;
    this.userValue = tokens.user;
    await this.store.setString(KEY_SERVER_URL, this.serverUrlValue);
    await this.store.setString(KEY_ACCESS_TOKEN, this.accessTokenValue);
    if (this.refreshTokenValue.length > 0) {
      await this.store.setString(KEY_REFRESH_TOKEN, this.refreshTokenValue);
    }
    await this.store.setString(KEY_USER_JSON, tokens.user.toJsonString());
  }

  public async validAccessToken(): Promise<string> {
    if (this.accessTokenValue.length === 0) {
      throw new ControlHttpError(401, "not_signed_in", "请先登录");
    }
    return this.accessTokenValue;
  }

  public async refreshAccessToken(): Promise<string> {
    if (this.refreshInFlight !== null) {
      return this.refreshInFlight;
    }
    const task: Promise<string> = this.doRefresh();
    this.refreshInFlight = task;
    try {
      return await task;
    } finally {
      if (this.refreshInFlight === task) {
        this.refreshInFlight = null;
      }
    }
  }

  private async doRefresh(): Promise<string> {
    if (this.refreshTokenValue.length === 0) {
      throw new ControlHttpError(401, "no_refresh_token", "登录已过期，请重新登录");
    }
    const http: ControlHttpClient = this.httpClient();
    const refreshed: AuthTokenResponse = await http.refresh(this.refreshTokenValue);
    await this.applyAuthTokens(this.serverUrlValue, refreshed);
    return refreshed.accessToken;
  }

  public async refreshProfile(force: boolean = false): Promise<UserView> {
    const http: ControlHttpClient = this.httpClient();
    try {
      const token: string = await this.validAccessToken();
      const me: UserView = await http.me(token, force);
      this.userValue = me;
      await this.store.setString(KEY_USER_JSON, me.toJsonString());
      return me;
    } catch (err) {
      if (err instanceof ControlHttpError && err.isAuthFailure) {
        const nextToken: string = await this.refreshAccessToken();
        const me: UserView = await http.me(nextToken, force);
        this.userValue = me;
        await this.store.setString(KEY_USER_JSON, me.toJsonString());
        return me;
      }
      throw err instanceof Error ? err : new Error(String(err));
    }
  }

  public async proxyControlHttp(
    method: string,
    relativePath: string,
    headers: Map<string, string>,
    bodyBase64?: string,
  ): Promise<ProxyHttpResult> {
    const http: ControlHttpClient = this.httpClient();
    const token: string = await this.validAccessToken();
    const first: ProxyHttpResult = await http.proxyRequest(method, relativePath, headers, bodyBase64, token);
    if (first.status !== 401 || this.refreshTokenValue.length === 0) {
      return first;
    }
    try {
      const refreshedToken: string = await this.refreshAccessToken();
      return await http.proxyRequest(method, relativePath, headers, bodyBase64, refreshedToken);
    } catch (_e) {
      return first;
    }
  }

  public async signOut(): Promise<void> {
    const rt: string = this.refreshTokenValue;
    const srv: string = this.serverUrlValue;
    this.accessTokenValue = "";
    this.refreshTokenValue = "";
    this.userValue = null;
    await this.store.remove(KEY_ACCESS_TOKEN);
    await this.store.remove(KEY_REFRESH_TOKEN);
    await this.store.remove(KEY_USER_JSON);
    if (srv.length > 0 && rt.length > 0) {
      try {
        const http: ControlHttpClient = new ControlHttpClient(srv);
        await http.logout(rt);
      } catch (_e) {
        // Ignore network errors during logout.
      }
    }
  }
}
