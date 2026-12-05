// src/auth/file-provider.ts
//
// Node-only provider for local (stdio) use: reads and writes ~/.canvas-mcp/tokens.json
// and can run the interactive mobile OAuth login.

import path from 'node:path';
import { loadTokens, saveTokens, clearAccessToken } from './token-store.js';
import { refreshAccessToken, RefreshTokenExpiredError } from './token-refresh.js';
import { fetchMobileCredentials } from './mobile-verify.js';
import { ensurePythonVenv } from './setup-venv.js';
import { runPythonAuth } from './python-auth.js';
import type { AuthenticateResult, CanvasAuthProvider, TokenRequestReason } from './provider.js';

export interface FileTokenAuthOptions {
  domain: string;
  repoRoot: string;
  hasEnvToken: boolean;
  env: Record<string, string | undefined>;
}

export class FileTokenAuthProvider implements CanvasAuthProvider {
  readonly missingAuthSuggestion =
    'Call canvas_authenticate to log in (credentials are read from CANVAS_EMAIL/CANVAS_PASSWORD env vars), or set CANVAS_API_TOKEN.';

  constructor(private readonly options: FileTokenAuthOptions) {}

  async refresh(reason: TokenRequestReason): Promise<string | null> {
    const stored = loadTokens(this.options.domain);

    // A token may have been saved after startup.
    if (reason === 'missing' && stored?.access_token) {
      return stored.access_token;
    }

    if (!stored?.refresh_token || !stored?.client_id || !stored?.client_secret) {
      console.error('[Auth] No refresh token available — re-authentication required.');
      return null;
    }

    try {
      console.error('[Auth] Refreshing access token...');
      const result = await refreshAccessToken({
        domain: this.options.domain,
        clientId: stored.client_id,
        clientSecret: stored.client_secret,
        refreshToken: stored.refresh_token,
      });
      saveTokens({ ...stored, access_token: result.access_token, last_refreshed_at: new Date().toISOString() });
      console.error('[Auth] Token refreshed successfully.');
      return result.access_token;
    } catch (error) {
      if (error instanceof RefreshTokenExpiredError) {
        console.error('[Auth] Refresh token expired or revoked. Re-authentication required.');
        clearAccessToken();
      }
      return null;
    }
  }

  status(): Record<string, unknown> {
    const stored = loadTokens(this.options.domain);
    const status: Record<string, unknown> = {
      token_source: this.options.hasEnvToken ? 'environment_variable' : (stored?.access_token ? 'token_store' : 'none'),
      has_refresh_token: !!stored?.refresh_token,
    };
    if (stored) {
      status.user = stored.user;
      status.obtained_at = stored.obtained_at;
      status.last_refreshed_at = stored.last_refreshed_at;
      status.access_token_age_minutes = Math.round((Date.now() - new Date(stored.last_refreshed_at).getTime()) / 60000);
    }
    return status;
  }

  async authenticate(credentials: { email?: string; password?: string }): Promise<AuthenticateResult> {
    const email = credentials.email || this.options.env.CANVAS_EMAIL;
    const password = credentials.password || this.options.env.CANVAS_PASSWORD;
    if (!email || !password) {
      throw new Error(
        'Missing credentials. Either pass email/password as arguments, or set CANVAS_EMAIL and CANVAS_PASSWORD environment variables.'
      );
    }

    const domain = this.options.domain;
    console.error('[Auth] Starting Canvas authentication flow...');
    const creds = await fetchMobileCredentials(domain);
    const pythonPath = await ensurePythonVenv(this.options.repoRoot);
    const tokens = await runPythonAuth({
      pythonPath,
      scriptPath: path.join(this.options.repoRoot, 'auth', 'get_canvas_token.py'),
      clientId: creds.client_id,
      clientSecret: creds.client_secret,
      domain,
      email,
      password,
    });

    const now = new Date().toISOString();
    saveTokens({
      canvas_domain: domain,
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      client_id: creds.client_id,
      client_secret: creds.client_secret,
      obtained_at: now,
      last_refreshed_at: now,
      user: tokens.user,
    });

    return { access_token: tokens.access_token, user: tokens.user };
  }
}
