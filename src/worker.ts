// src/worker.ts
//
// Cloudflare Worker entry. Fully stateless:
// - no MCP sessions (no Mcp-Session-Id is issued, GET/DELETE return 405),
// - no Durable Objects, KV or other storage,
// - the MCP client sends its Canvas credentials in headers on every request.
// Each request gets a new Canvas client, protocol server and transport, and
// they are discarded when the response is sent.

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CanvasClient } from "./client.js";
import { CanvasMCPCore, parseToolAllowlist, parseToolsets } from "./server.js";
import { RequestCredentialsAuthProvider } from "./auth/provider.js";
import type { MCPServerConfig } from "./types.js";

export interface Env {
  /** Domain used when the client does not send X-Canvas-Domain. */
  CANVAS_DOMAIN?: string;
  /** Comma-separated domains the client may target. "*.example.com" matches subdomains. */
  ALLOWED_CANVAS_DOMAINS?: string;
  /** Default toolsets (student, instructor, admin, all). The client can override with X-Canvas-Toolsets. */
  CANVAS_TOOLSETS?: string;
  /** Exact tool names to expose. Empty = the default read-only set. */
  MCP_TOOL_ALLOWLIST?: string;
  /** "true" lets canvas_api send POST/PUT/DELETE. */
  CANVAS_API_ALLOW_WRITES?: string;
  /** Optional shared key. When set, clients must send it in X-MCP-Access-Key. */
  MCP_ACCESS_KEY?: string;
  /** Comma-separated browser origins allowed by CORS. Empty = any origin. */
  ALLOWED_ORIGINS?: string;
}

interface WorkerContext {
  waitUntil(promise: Promise<unknown>): void;
}

const SERVER_NAME = "canvas-mcp-server";
const SERVER_VERSION = "2.4.0";
const MCP_PATH = "/mcp";
const MAX_REQUEST_BYTES = 1_048_576;

const CORS_ALLOW_HEADERS = [
  "authorization",
  "content-type",
  "accept",
  "mcp-protocol-version",
  "last-event-id",
  "x-canvas-token",
  "x-canvas-domain",
  "x-canvas-refresh-token",
  "x-canvas-client-id",
  "x-canvas-client-secret",
  "x-canvas-toolsets",
  "x-mcp-access-key"
].join(", ");

function splitList(value: string | undefined): string[] {
  return (value ?? "").split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
}

function corsHeaders(request: Request, env: Env): Record<string, string> {
  const origin = request.headers.get("origin");
  const allowed = splitList(env.ALLOWED_ORIGINS);
  const allowOrigin = allowed.length === 0 ? "*" : (origin && allowed.includes(origin.toLowerCase()) ? origin : "");
  if (!allowOrigin) return {};
  return {
    "access-control-allow-origin": allowOrigin,
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": CORS_ALLOW_HEADERS,
    "access-control-expose-headers": "mcp-protocol-version",
    "access-control-max-age": "86400",
    ...(allowOrigin === "*" ? {} : { vary: "origin" })
  };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
}

function jsonRpcError(status: number, code: number, message: string, headers: Record<string, string> = {}): Response {
  return json(status, { jsonrpc: "2.0", error: { code, message }, id: null }, headers);
}

function withHeaders(response: Response, headers: Record<string, string>): Response {
  const merged = new Headers(response.headers);
  for (const [name, value] of Object.entries(headers)) merged.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: merged });
}

function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  let diff = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function isAllowedCanvasDomain(domain: string, env: Env): boolean {
  if (!HOSTNAME.test(domain)) return false;
  const patterns = splitList(env.ALLOWED_CANVAS_DOMAINS);
  if (patterns.length === 0) {
    // With no allowlist, only the configured default domain is allowed.
    return !!env.CANVAS_DOMAIN && domain === env.CANVAS_DOMAIN.toLowerCase();
  }
  return patterns.some((pattern) =>
    pattern === "*" ||
    pattern === domain ||
    (pattern.startsWith("*.") && domain.endsWith(pattern.slice(1)))
  );
}

/** Reads the Canvas credentials that the MCP client sends with each request. */
export function readRequestCredentials(request: Request, env: Env) {
  const header = (name: string) => request.headers.get(name)?.trim() || undefined;
  const authorization = header("authorization");
  const bearer = authorization?.toLowerCase().startsWith("bearer ")
    ? authorization.slice("bearer ".length).trim() || undefined
    : undefined;

  return {
    domain: (header("x-canvas-domain") ?? env.CANVAS_DOMAIN ?? "").toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, ""),
    accessToken: header("x-canvas-token") ?? bearer,
    refreshToken: header("x-canvas-refresh-token"),
    clientId: header("x-canvas-client-id"),
    clientSecret: header("x-canvas-client-secret"),
    toolsets: header("x-canvas-toolsets")
  };
}

async function handleMcp(request: Request, env: Env, ctx: WorkerContext, cors: Record<string, string>): Promise<Response> {
  if (request.method !== "POST") {
    // Stateless server: no server-to-client event stream and no session to delete.
    return jsonRpcError(405, -32000, "Method not allowed. This server is stateless; send JSON-RPC with POST.", {
      ...cors,
      allow: "POST, OPTIONS"
    });
  }

  if (env.MCP_ACCESS_KEY) {
    const key = request.headers.get("x-mcp-access-key") ?? "";
    if (!constantTimeEqual(key, env.MCP_ACCESS_KEY)) {
      return jsonRpcError(401, -32001, "Missing or wrong X-MCP-Access-Key header.", cors);
    }
  }

  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (contentLength > MAX_REQUEST_BYTES) {
    return jsonRpcError(413, -32600, "Request body too large.", cors);
  }

  const credentials = readRequestCredentials(request, env);
  if (!credentials.domain) {
    return jsonRpcError(400, -32602, "No Canvas domain. Send the X-Canvas-Domain header.", cors);
  }
  if (!isAllowedCanvasDomain(credentials.domain, env)) {
    return jsonRpcError(403, -32602, `Canvas domain "${credentials.domain}" is not allowed on this server.`, cors);
  }

  let toolsets;
  try {
    toolsets = parseToolsets(credentials.toolsets ?? env.CANVAS_TOOLSETS);
  } catch (error) {
    return jsonRpcError(400, -32602, error instanceof Error ? error.message : String(error), cors);
  }

  const config: MCPServerConfig = {
    name: SERVER_NAME,
    version: SERVER_VERSION,
    toolsets,
    toolAllowlist: parseToolAllowlist(env.MCP_TOOL_ALLOWLIST),
    canvas: {
      token: credentials.accessToken,
      domain: credentials.domain,
      maxRetries: 2,
      retryDelay: 500,
      timeout: 25000,
      allowWrites: env.CANVAS_API_ALLOW_WRITES === "true",
      httpAdapter: "fetch"
    }
  };

  const auth = new RequestCredentialsAuthProvider({
    domain: credentials.domain,
    hasAccessToken: !!credentials.accessToken,
    refreshToken: credentials.refreshToken,
    clientId: credentials.clientId,
    clientSecret: credentials.clientSecret
  });
  const client = new CanvasClient(config.canvas.token, config.canvas.domain, {
    maxRetries: config.canvas.maxRetries,
    retryDelay: config.canvas.retryDelay,
    timeout: config.canvas.timeout,
    adapter: "fetch",
    authRetries: 3
  });

  const server = new CanvasMCPCore(config, client, auth).createProtocolServer();
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  });

  try {
    await server.connect(transport);
    const response = await transport.handleRequest(request);
    return withHeaders(response, cors);
  } finally {
    ctx.waitUntil(Promise.allSettled([transport.close(), server.close()]));
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: WorkerContext): Promise<Response> {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    try {
      if (url.pathname === MCP_PATH || url.pathname === `${MCP_PATH}/`) {
        return await handleMcp(request, env, ctx, cors);
      }

      if (url.pathname === "/" || url.pathname === "/health") {
        return json(200, {
          status: "ok",
          name: SERVER_NAME,
          version: SERVER_VERSION,
          transport: "streamable-http (stateless, JSON responses)",
          mcp_endpoint: `${url.origin}${MCP_PATH}`,
          default_canvas_domain: env.CANVAS_DOMAIN ?? null,
          required_headers: ["Authorization: Bearer <canvas access token> (or X-Canvas-Token)"],
          optional_headers: [
            "X-Canvas-Domain",
            "X-Canvas-Refresh-Token + X-Canvas-Client-Id + X-Canvas-Client-Secret",
            "X-Canvas-Toolsets",
            ...(env.MCP_ACCESS_KEY ? ["X-MCP-Access-Key (required on this server)"] : [])
          ]
        }, cors);
      }

      return json(404, { error: "Not Found", mcp_endpoint: MCP_PATH }, cors);
    } catch (error) {
      console.error("Unhandled worker error:", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
      return jsonRpcError(500, -32603, "Internal server error", cors);
    }
  }
};
