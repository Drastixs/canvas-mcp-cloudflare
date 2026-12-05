#!/usr/bin/env node
// src/cli/client-credentials.ts
//
// Prints the Canvas credentials an MCP client must send to the stateless
// Cloudflare Worker. The Worker stores nothing, so the client keeps these.
//
//   npm run credentials -- [--login] [--format json|env|claude|codex] [--url https://.../mcp]
//
// --login runs the mobile OAuth login (needs CANVAS_EMAIL and CANVAS_PASSWORD) and
// saves the result in ~/.canvas-mcp/worker-client/, so the Worker client has its
// own refresh token. Canvas cancels the old access token on every refresh, so
// two servers that share one refresh token keep cancelling each other's tokens.
// Without --login it reads ~/.canvas-mcp/worker-client/ first, then ~/.canvas-mcp/.

import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { loadTokens, getTokenStorePath } from "../auth/token-store.js";
import { FileTokenAuthProvider } from "../auth/file-provider.js";
import { refreshAccessToken } from "../auth/token-refresh.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function main() {
  const domain = arg("domain") ?? process.env.CANVAS_DOMAIN ?? "canvas.manchester.ac.uk";
  const format = arg("format") ?? "json";
  const url = arg("url") ?? process.env.CANVAS_MCP_URL ?? "https://canvas-mcp.<your-subdomain>.workers.dev/mcp";

  const workerStoreDir = path.join(os.homedir(), ".canvas-mcp", "worker-client");
  if (!process.env.CANVAS_TOKEN_STORE_DIR) {
    const useWorkerStore = process.argv.includes("--login") || fs.existsSync(path.join(workerStoreDir, "tokens.json"));
    if (useWorkerStore) process.env.CANVAS_TOKEN_STORE_DIR = workerStoreDir;
  }

  if (process.argv.includes("--login")) {
    const provider = new FileTokenAuthProvider({ domain, repoRoot: REPO_ROOT, hasEnvToken: false, env: process.env });
    await provider.authenticate({});
  }
  console.error(`Reading credentials from ${getTokenStorePath()}`);

  const stored = loadTokens(domain);
  if (!stored?.refresh_token || !stored.client_id || !stored.client_secret) {
    console.error(`No refresh credentials for ${domain} in ${getTokenStorePath()}.`);
    console.error("Run again with --login (set CANVAS_EMAIL and CANVAS_PASSWORD), or use a Canvas personal access token.");
    process.exit(1);
  }

  // Check the refresh token still works, and get a fresh access token.
  const { access_token } = await refreshAccessToken({
    domain,
    clientId: stored.client_id,
    clientSecret: stored.client_secret,
    refreshToken: stored.refresh_token
  });

  const headers: Record<string, string> = {
    "X-Canvas-Domain": domain,
    "X-Canvas-Refresh-Token": stored.refresh_token,
    "X-Canvas-Client-Id": stored.client_id,
    "X-Canvas-Client-Secret": stored.client_secret
  };
  const env: Record<string, string> = {
    CANVAS_DOMAIN: domain,
    CANVAS_REFRESH_TOKEN: stored.refresh_token,
    CANVAS_CLIENT_ID: stored.client_id,
    CANVAS_CLIENT_SECRET: stored.client_secret
  };

  switch (format) {
    case "env":
      for (const [name, value] of Object.entries(env)) console.log(`export ${name}=${quote(value)}`);
      break;
    case "claude":
      console.log([
        "claude mcp add --transport http canvas",
        quote(url),
        ...Object.entries(headers).map(([name, value]) => `--header ${quote(`${name}: ${value}`)}`)
      ].join(" \\\n  "));
      break;
    case "codex":
      console.log(`[mcp_servers.canvas]\nurl = "${url}"\n\n[mcp_servers.canvas.env_http_headers]`);
      console.log(`"X-Canvas-Domain" = "CANVAS_DOMAIN"`);
      console.log(`"X-Canvas-Refresh-Token" = "CANVAS_REFRESH_TOKEN"`);
      console.log(`"X-Canvas-Client-Id" = "CANVAS_CLIENT_ID"`);
      console.log(`"X-Canvas-Client-Secret" = "CANVAS_CLIENT_SECRET"`);
      console.error("\n# Also export these in the shell that starts Codex:");
      for (const [name, value] of Object.entries(env)) console.error(`export ${name}=${quote(value)}`);
      break;
    default:
      console.log(JSON.stringify({ url, headers, short_lived_access_token: access_token, user: stored.user ?? null }, null, 2));
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
