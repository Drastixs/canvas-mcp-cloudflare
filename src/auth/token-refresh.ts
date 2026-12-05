// src/auth/token-refresh.ts
//
// Uses the global fetch, so it runs on Node 18+ and on Cloudflare Workers.

export class RefreshTokenExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RefreshTokenExpiredError';
  }
}

export interface RefreshParams {
  domain: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export async function refreshAccessToken(params: RefreshParams): Promise<{ access_token: string }> {
  const response = await fetch(`https://${params.domain}/login/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: params.clientId,
      client_secret: params.clientSecret,
      refresh_token: params.refreshToken,
    }).toString(),
    signal: AbortSignal.timeout(15000),
  });

  if (response.status === 400 || response.status === 401) {
    throw new RefreshTokenExpiredError(
      `Refresh token rejected (${response.status}): token may have been revoked`
    );
  }
  if (!response.ok) {
    throw new Error(`Token refresh failed with HTTP ${response.status}`);
  }

  const data = (await response.json()) as { access_token?: string };
  if (!data.access_token) {
    throw new RefreshTokenExpiredError('Token refresh returned no access_token');
  }

  return { access_token: data.access_token };
}
