// src/auth/provider.ts
//
// How the core server gets a Canvas access token. The core never reads files
// or environment variables itself; a provider does it for the runtime.

import { refreshAccessToken, RefreshTokenExpiredError } from './token-refresh.js';

export type TokenRequestReason = 'missing' | 'unauthorized';

export interface AuthenticateResult {
  access_token: string;
  user?: unknown;
}

export interface CanvasAuthProvider {
  /**
   * Get a usable access token.
   * 'missing': the request has no token yet. 'unauthorized': Canvas returned 401.
   * Returns null when no token can be got.
   */
  refresh(reason: TokenRequestReason): Promise<string | null>;
  /** Extra fields for canvas_check_auth. Never include secrets. */
  status(): Record<string, unknown>;
  /** Interactive login. Only on runtimes that can run a browser. */
  authenticate?(credentials: { email?: string; password?: string }): Promise<AuthenticateResult>;
  readonly missingAuthSuggestion: string;
}

export class NoAuthProvider implements CanvasAuthProvider {
  readonly missingAuthSuggestion = 'Set CANVAS_API_TOKEN to a Canvas access token.';

  async refresh(): Promise<string | null> {
    return null;
  }

  status(): Record<string, unknown> {
    return { token_source: 'config' };
  }
}

export interface RequestCredentials {
  domain: string;
  hasAccessToken: boolean;
  refreshToken?: string;
  clientId?: string;
  clientSecret?: string;
}

/**
 * Stateless provider: every credential comes from the HTTP request that the
 * MCP client sends. A refreshed access token lives only for that request.
 */
export class RequestCredentialsAuthProvider implements CanvasAuthProvider {
  readonly missingAuthSuggestion =
    'Send a Canvas access token in the "Authorization: Bearer <token>" or "X-Canvas-Token" header, ' +
    'or send X-Canvas-Refresh-Token, X-Canvas-Client-Id and X-Canvas-Client-Secret headers. ' +
    'See the "Connect an agent" section of the README.';

  private lastRefreshError: string | undefined;

  constructor(private readonly credentials: RequestCredentials) {}

  private get canRefresh(): boolean {
    const { refreshToken, clientId, clientSecret } = this.credentials;
    return !!(refreshToken && clientId && clientSecret);
  }

  async refresh(): Promise<string | null> {
    const { domain, refreshToken, clientId, clientSecret } = this.credentials;
    if (!refreshToken || !clientId || !clientSecret) {
      return null;
    }

    try {
      const result = await refreshAccessToken({ domain, clientId, clientSecret, refreshToken });
      this.lastRefreshError = undefined;
      return result.access_token;
    } catch (error) {
      this.lastRefreshError = error instanceof RefreshTokenExpiredError
        ? 'refresh_token_rejected'
        : 'refresh_failed';
      console.error('[Auth] Token refresh from request credentials failed:', error instanceof Error ? error.message : error);
      return null;
    }
  }

  status(): Record<string, unknown> {
    return {
      token_source: this.credentials.hasAccessToken ? 'request_header' : (this.canRefresh ? 'refresh_headers' : 'none'),
      has_refresh_token: this.canRefresh,
      server_state: 'stateless (credentials are not stored on the server)',
      ...(this.lastRefreshError ? { refresh_error: this.lastRefreshError } : {})
    };
  }
}
