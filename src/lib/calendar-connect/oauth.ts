/**
 * OAuth connection manager: authorization URL (PKCE S256 + state),
 * code exchange, refresh with rotation, revoke, and fresh-token guarantee.
 *
 * Provider client credentials come from env (never hardcoded):
 *   CALENDAR_CONNECT_MICROSOFT_CLIENT_ID / _CLIENT_SECRET
 *   CALENDAR_CONNECT_GOOGLE_CLIENT_ID / _CLIENT_SECRET
 *   CALENDAR_CONNECT_ZOOM_CLIENT_ID / _CLIENT_SECRET
 *   CALENDAR_CONNECT_REDIRECT_URI (or pass redirectUri explicitly)
 * Tenant override for Microsoft: CALENDAR_CONNECT_MICROSOFT_TENANT (default "common").
 */
import { createHash, randomBytes } from "node:crypto";
import { decryptJson, encryptJson, sha256Hex, type Keyring } from "./crypto";
import { CalendarConnectError, providerJson } from "./errors";
import type { OAuthStateRecord, ProviderId } from "./types";

export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  /** epoch ms */
  expiresAt: number;
  tokenType: string;
  scope?: string;
  accountEmail?: string;
  providerAccountId?: string;
  /** Non-OAuth bundles (CalDAV password, ICS url) ride along encrypted. */
  extra?: Record<string, string>;
}

export interface OAuthProviderConfig {
  provider: ProviderId;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  scopes: string[];
  /** Extra authorize params (Google offline access, MS prompt...). */
  extraAuthParams?: Record<string, string>;
  clientIdEnv: string;
  clientSecretEnv: string;
  /** Zoom uses HTTP Basic for token calls; Google/MS use body params. */
  tokenAuth: "body" | "basic";
}

export function oauthConfigFor(provider: ProviderId, env: Record<string, string | undefined> = process.env): OAuthProviderConfig {
  switch (provider) {
    case "microsoft": {
      const tenant = env.CALENDAR_CONNECT_MICROSOFT_TENANT ?? "common";
      return {
        provider,
        authorizationEndpoint: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
        tokenEndpoint: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
        // Microsoft has no token revocation endpoint; disconnect = delete local tokens.
        scopes: ["openid", "profile", "offline_access", "User.Read", "Calendars.ReadWrite", "OnlineMeetings.ReadWrite"],
        clientIdEnv: "CALENDAR_CONNECT_MICROSOFT_CLIENT_ID",
        clientSecretEnv: "CALENDAR_CONNECT_MICROSOFT_CLIENT_SECRET",
        tokenAuth: "body",
      };
    }
    case "google":
      return {
        provider,
        authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
        tokenEndpoint: "https://oauth2.googleapis.com/token",
        revocationEndpoint: "https://oauth2.googleapis.com/revoke",
        scopes: [
          "openid", "email",
          "https://www.googleapis.com/auth/calendar",
          "https://www.googleapis.com/auth/calendar.events",
        ],
        extraAuthParams: { access_type: "offline", prompt: "consent", include_granted_scopes: "true" },
        clientIdEnv: "CALENDAR_CONNECT_GOOGLE_CLIENT_ID",
        clientSecretEnv: "CALENDAR_CONNECT_GOOGLE_CLIENT_SECRET",
        tokenAuth: "body",
      };
    case "zoom":
      return {
        provider,
        authorizationEndpoint: "https://zoom.us/oauth/authorize",
        tokenEndpoint: "https://zoom.us/oauth/token",
        revocationEndpoint: "https://zoom.us/oauth/revoke",
        scopes: ["meeting:write", "meeting:read", "user:read"],
        clientIdEnv: "CALENDAR_CONNECT_ZOOM_CLIENT_ID",
        clientSecretEnv: "CALENDAR_CONNECT_ZOOM_CLIENT_SECRET",
        tokenAuth: "basic",
      };
    default:
      throw new CalendarConnectError("unsupported", `Provider ${provider} does not use OAuth (CalDAV/ICS use credentials/URL)`);
  }
}

export function isOAuthConfigured(provider: ProviderId, env: Record<string, string | undefined> = process.env): boolean {
  try {
    const cfg = oauthConfigFor(provider, env);
    return !!env[cfg.clientIdEnv] && !!env[cfg.clientSecretEnv];
  } catch {
    return false;
  }
}

// ---- PKCE + state ----------------------------------------------------------

export function generateCodeVerifier(): string {
  return randomBytes(48).toString("base64url");
}
export function codeChallengeFor(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}
export function generateState(): string {
  return randomBytes(32).toString("base64url");
}
/** Only the hash is persisted (ConnectOAuthState.stateHash). */
export function hashState(state: string): string {
  return sha256Hex(state);
}

export interface OAuthManagerOptions {
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  scopes?: string[];
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
  scope?: string;
}

export class OAuthConnectionManager {
  readonly config: OAuthProviderConfig;
  private env: Record<string, string | undefined>;
  private fetchFn: typeof fetch;
  private clientId?: string;
  private clientSecret?: string;
  private redirectUri?: string;
  private scopes?: string[];

  constructor(provider: ProviderId, opts: OAuthManagerOptions = {}) {
    this.env = opts.env ?? process.env;
    this.config = oauthConfigFor(provider, this.env);
    this.fetchFn = opts.fetch ?? fetch;
    this.clientId = opts.clientId;
    this.clientSecret = opts.clientSecret;
    this.redirectUri = opts.redirectUri;
    this.scopes = opts.scopes;
  }

  private credentials(): { clientId: string; clientSecret: string } {
    const clientId = this.clientId ?? this.env[this.config.clientIdEnv];
    const clientSecret = this.clientSecret ?? this.env[this.config.clientSecretEnv];
    if (!clientId || !clientSecret) {
      throw new CalendarConnectError(
        "validation",
        `${this.config.provider} OAuth is not configured: set ${this.config.clientIdEnv} and ${this.config.clientSecretEnv}`,
      );
    }
    return { clientId, clientSecret };
  }

  private resolveRedirect(redirectUri?: string): string {
    const uri = redirectUri ?? this.redirectUri ?? this.env.CALENDAR_CONNECT_REDIRECT_URI;
    if (!uri) throw new CalendarConnectError("validation", "redirectUri is required (or set CALENDAR_CONNECT_REDIRECT_URI)");
    return uri;
  }

  buildAuthorizationUrl(opts: { state: string; codeChallenge: string; redirectUri?: string; loginHint?: string }): string {
    const { clientId } = this.credentials();
    const params = new URLSearchParams({
      client_id: clientId,
      response_type: "code",
      redirect_uri: this.resolveRedirect(opts.redirectUri),
      scope: (this.scopes ?? this.config.scopes).join(" "),
      state: opts.state,
      code_challenge: opts.codeChallenge,
      code_challenge_method: "S256",
      ...this.config.extraAuthParams,
    });
    if (opts.loginHint) params.set("login_hint", opts.loginHint);
    return `${this.config.authorizationEndpoint}?${params.toString()}`;
  }

  /** Convenience: mint state+PKCE and the state row to persist (ConnectOAuthState). */
  beginAuthorization(opts: {
    tenantId: string; userId: string; redirectUri?: string; redirectAfter?: string;
    connectionId?: string; keyring?: Keyring; ttlMs?: number;
  }): { authorizationUrl: string; state: string; codeVerifier: string; stateRecord: OAuthStateRecord } {
    const state = generateState();
    const codeVerifier = generateCodeVerifier();
    const authorizationUrl = this.buildAuthorizationUrl({
      state, codeChallenge: codeChallengeFor(codeVerifier), redirectUri: opts.redirectUri,
    });
    return {
      authorizationUrl,
      state,
      codeVerifier,
      stateRecord: {
        stateHash: hashState(state),
        tenantId: opts.tenantId,
        userId: opts.userId,
        provider: this.config.provider,
        codeVerifierEncrypted: opts.keyring ? encryptJson({ codeVerifier }, opts.keyring) : null,
        redirectAfter: opts.redirectAfter ?? null,
        expiresAt: new Date(Date.now() + (opts.ttlMs ?? 10 * 60_000)),
        connectionId: opts.connectionId,
      },
    };
  }

  private async tokenRequest(params: Record<string, string>, what: string): Promise<TokenResponse> {
    const { clientId, clientSecret } = this.credentials();
    const body = new URLSearchParams(params);
    const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
    if (this.config.tokenAuth === "basic") {
      headers.Authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
    } else {
      body.set("client_id", clientId);
      body.set("client_secret", clientSecret);
    }
    return providerJson<TokenResponse>(this.fetchFn, String(this.config.provider), what, this.config.tokenEndpoint, {
      method: "POST", headers, body: body.toString(),
    });
  }

  private toTokenSet(res: TokenResponse, previous?: TokenSet): TokenSet {
    return {
      accessToken: res.access_token,
      // Refresh-token rotation: providers may return a new refresh token;
      // when they don't, the old one remains valid and must be kept.
      refreshToken: res.refresh_token ?? previous?.refreshToken,
      expiresAt: Date.now() + (res.expires_in ?? 3600) * 1000,
      tokenType: res.token_type ?? "Bearer",
      scope: res.scope ?? previous?.scope,
      accountEmail: previous?.accountEmail,
      providerAccountId: previous?.providerAccountId,
      extra: previous?.extra,
    };
  }

  async exchangeCode(opts: { code: string; codeVerifier: string; redirectUri?: string }): Promise<TokenSet> {
    const res = await this.tokenRequest({
      grant_type: "authorization_code",
      code: opts.code,
      redirect_uri: this.resolveRedirect(opts.redirectUri),
      code_verifier: opts.codeVerifier,
    }, "token exchange");
    return this.toTokenSet(res);
  }

  async refreshTokens(refreshToken: string, previous?: TokenSet): Promise<TokenSet> {
    const res = await this.tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken }, "token refresh");
    return this.toTokenSet(res, previous ?? { accessToken: "", refreshToken, expiresAt: 0, tokenType: "Bearer" });
  }

  /** Returns false when the provider has no revocation endpoint (Microsoft). */
  async revokeTokens(tokens: TokenSet): Promise<boolean> {
    if (!this.config.revocationEndpoint) return false;
    const token = tokens.refreshToken ?? tokens.accessToken;
    const { clientId, clientSecret } = this.credentials();
    const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
    const body = new URLSearchParams({ token });
    if (this.config.tokenAuth === "basic") {
      headers.Authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
    } else {
      body.set("client_id", clientId);
      body.set("client_secret", clientSecret);
    }
    await providerJson(this.fetchFn, String(this.config.provider), "token revoke", this.config.revocationEndpoint, {
      method: "POST", headers, body: body.toString(),
    });
    return true;
  }

  isExpiringSoon(tokens: TokenSet, skewMs = 60_000): boolean {
    return tokens.expiresAt - Date.now() <= skewMs;
  }

  /**
   * Return a usable token set, refreshing (with rotation) when expiring.
   * `persist` is called with the new set so the host can re-encrypt + save.
   * A revoked refresh token surfaces as auth_revoked — caller marks the
   * connection revoked and prompts reconnect; it is never retried blindly.
   */
  async ensureFreshTokens(tokens: TokenSet, persist?: (t: TokenSet) => Promise<void>): Promise<TokenSet> {
    if (!this.isExpiringSoon(tokens)) return tokens;
    if (!tokens.refreshToken) {
      throw new CalendarConnectError("auth_expired", `${this.config.provider} access token expired and no refresh token is stored`);
    }
    const fresh = await this.refreshTokens(tokens.refreshToken, tokens);
    if (persist) await persist(fresh);
    return fresh;
  }
}

export function createOAuthManager(provider: ProviderId, opts?: OAuthManagerOptions): OAuthConnectionManager {
  return new OAuthConnectionManager(provider, opts);
}

// Functional wrappers (host-friendly signatures).
export function buildAuthorizationUrl(
  provider: ProviderId,
  opts: { state: string; codeChallenge: string; redirectUri?: string; env?: Record<string, string | undefined>; fetch?: typeof fetch },
): string {
  return createOAuthManager(provider, opts).buildAuthorizationUrl(opts);
}
export function exchangeCode(
  provider: ProviderId,
  opts: { code: string; codeVerifier: string; redirectUri?: string; env?: Record<string, string | undefined>; fetch?: typeof fetch },
): Promise<TokenSet> {
  return createOAuthManager(provider, opts).exchangeCode(opts);
}
export function refreshTokens(
  provider: ProviderId,
  refreshToken: string,
  opts?: OAuthManagerOptions,
): Promise<TokenSet> {
  return createOAuthManager(provider, opts).refreshTokens(refreshToken);
}
export function revokeTokens(provider: ProviderId, tokens: TokenSet, opts?: OAuthManagerOptions): Promise<boolean> {
  return createOAuthManager(provider, opts).revokeTokens(tokens);
}

// ---- Encrypted credential store -------------------------------------------

export interface CredentialStore {
  load(connectionId: string): Promise<TokenSet | undefined>;
  save(connectionId: string, tokens: TokenSet): Promise<void>;
  delete(connectionId: string): Promise<void>;
}

/**
 * Reference store: keeps only AES-256-GCM ciphertext in memory.
 * Host implementation persists the same blob to CalendarConnection.encryptedTokens.
 */
export class EncryptedMemoryCredentialStore implements CredentialStore {
  private blobs = new Map<string, string>();
  constructor(private keyring: Keyring) {}
  async load(connectionId: string) {
    const blob = this.blobs.get(connectionId);
    return blob ? decryptJson<TokenSet>(blob, this.keyring) : undefined;
  }
  async save(connectionId: string, tokens: TokenSet) {
    this.blobs.set(connectionId, encryptJson(tokens, this.keyring));
  }
  async delete(connectionId: string) {
    this.blobs.delete(connectionId);
  }
  /** Exposed for tests/audits: prove only ciphertext is held. */
  rawBlob(connectionId: string): string | undefined {
    return this.blobs.get(connectionId);
  }
}
