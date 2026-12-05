#!/usr/bin/env node

// src/index.ts
//
// Node entry: stdio for local agents, or a stateless streamable-http server.
// The Cloudflare Worker entry is src/worker.ts.

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import * as dotenv from "dotenv";
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { type Readable, type Writable } from "node:stream";
import { type AddressInfo } from "node:net";
import { timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CanvasClient } from "./client.js";
import { CanvasMCPCore, parseToolAllowlist, parseToolsets } from "./server.js";
import type { MCPServerConfig } from "./types.js";
import type { CanvasAuthProvider } from "./auth/provider.js";
import { FileTokenAuthProvider } from "./auth/file-provider.js";
import { loadTokens } from "./auth/token-store.js";

export { CanvasMCPCore, getToolsForToolsets, getToolset, parseToolsets, parseToolAllowlist, ALL_TOOLSETS } from "./server.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export class CanvasMCPServer extends CanvasMCPCore {
  private httpServer: HttpServer | undefined;
  private stdioServer: ReturnType<CanvasMCPCore["createProtocolServer"]> | undefined;

  constructor(config: MCPServerConfig, client?: CanvasClient, auth?: CanvasAuthProvider) {
    super(
      config,
      client,
      auth ?? new FileTokenAuthProvider({
        domain: config.canvas.domain,
        repoRoot: REPO_ROOT,
        hasEnvToken: !!process.env.CANVAS_API_TOKEN,
        env: process.env
      })
    );
  }

  private getHttpConfig() {
    return {
      host: this.config.transport?.http?.host ?? "127.0.0.1",
      port: this.config.transport?.http?.port ?? 3000,
      path: this.config.transport?.http?.path ?? "/mcp",
      enableJsonResponse: this.config.transport?.http?.enableJsonResponse ?? true,
      allowedOrigins: this.config.transport?.http?.allowedOrigins ?? [],
      bearerToken: this.config.transport?.http?.bearerToken,
      maxRequestBytes: this.config.transport?.http?.maxRequestBytes ?? 1_048_576
    };
  }

  private async parseHttpRequestBody(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const maxRequestBytes = this.getHttpConfig().maxRequestBytes;
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buffer.length;
      if (totalBytes > maxRequestBytes) {
        throw new Error("request_body_too_large");
      }
      chunks.push(buffer);
    }

    const rawBody = Buffer.concat(chunks).toString("utf8").trim();
    return rawBody ? JSON.parse(rawBody) : undefined;
  }

  private hasValidBearerToken(req: IncomingMessage): boolean {
    const expected = this.getHttpConfig().bearerToken;
    if (!expected) return false;
    const provided = req.headers.authorization;
    if (!provided?.startsWith("Bearer ")) return false;
    const expectedBuffer = Buffer.from(expected);
    const actualBuffer = Buffer.from(provided.slice("Bearer ".length));
    return expectedBuffer.length === actualBuffer.length && timingSafeEqual(expectedBuffer, actualBuffer);
  }

  private isAllowedOrigin(req: IncomingMessage): boolean {
    const { allowedOrigins } = this.getHttpConfig();
    const origin = req.headers.origin;
    return allowedOrigins.length === 0 || !origin || allowedOrigins.includes(origin);
  }

  async connectStdio(stdin?: Readable, stdout?: Writable): Promise<void> {
    this.stdioServer = this.createProtocolServer();
    await this.stdioServer.connect(new StdioServerTransport(stdin, stdout));
    console.error(`${this.config.name} running on stdio`);
  }

  // Stateless: a fresh protocol server and transport for each request. No
  // session IDs are issued and nothing is kept between requests.
  async connectStreamableHttp(): Promise<void> {
    if (this.httpServer) {
      return;
    }

    const httpConfig = this.getHttpConfig();
    const sendJson = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
      res.end(JSON.stringify(body));
    };

    const requestHandler = async (req: IncomingMessage, res: ServerResponse) => {
      try {
        const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
        if (url.pathname !== httpConfig.path) {
          sendJson(res, 404, { error: "Not Found" });
          return;
        }
        if (!this.hasValidBearerToken(req)) {
          sendJson(res, 401, { error: "Unauthorized" }, { "www-authenticate": "Bearer" });
          return;
        }
        if (!this.isAllowedOrigin(req)) {
          sendJson(res, 403, { error: "Forbidden origin" });
          return;
        }
        if ((req.method ?? "GET").toUpperCase() !== "POST") {
          // No sessions, so no GET event stream and nothing to DELETE.
          sendJson(res, 405, { error: "Method Not Allowed" }, { allow: "POST" });
          return;
        }

        let parsedBody: unknown;
        try {
          parsedBody = await this.parseHttpRequestBody(req);
        } catch (error) {
          const tooLarge = error instanceof Error && error.message === "request_body_too_large";
          sendJson(res, tooLarge ? 413 : 400, { error: "Invalid JSON body" });
          return;
        }

        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: httpConfig.enableJsonResponse
        });
        const server = this.createProtocolServer();
        res.on("close", () => {
          void transport.close();
          void server.close();
        });
        await server.connect(transport);
        await transport.handleRequest(req, res, parsedBody);
      } catch (error) {
        console.error(`Error handling streamable-http request:`, error);
        if (!res.headersSent) {
          sendJson(res, 500, { jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
        }
      }
    };

    const httpServer = createHttpServer((req, res) => {
      void requestHandler(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(httpConfig.port, httpConfig.host, () => resolve());
    });

    this.httpServer = httpServer;
    console.error(
      `${this.config.name} running on stateless streamable-http at http://${httpConfig.host}:${httpConfig.port}${httpConfig.path}`
    );
  }

  getStreamableHttpUrl(): string | undefined {
    const address = this.httpServer?.address();
    if (!address || typeof address === "string") {
      return undefined;
    }
    const httpConfig = this.getHttpConfig();
    return `http://${httpConfig.host}:${(address as AddressInfo).port}${httpConfig.path}`;
  }

  async close(): Promise<void> {
    if (this.httpServer) {
      const httpServer = this.httpServer;
      this.httpServer = undefined;
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => {
        httpServer.close((error) => (error ? reject(error) : resolve()));
      });
    }
    if (this.stdioServer) {
      await this.stdioServer.close();
      this.stdioServer = undefined;
    }
  }

  async run(): Promise<void> {
    if ((this.config.transport?.mode ?? "stdio") === "streamable-http") {
      await this.connectStreamableHttp();
      return;
    }
    await this.connectStdio();
  }
}

export function loadEnvironmentVariables(): void {
  const envPaths = [
    ".env",
    "src/.env",
    path.join(process.cwd(), ".env"),
    path.join(REPO_ROOT, ".env")
  ];

  for (const envPath of envPaths) {
    const result = dotenv.config({ path: envPath, quiet: true });
    if (result.parsed) {
      console.error(`Loaded environment from: ${envPath}`);
      return;
    }
  }
  console.error("Warning: No .env file found");
}

export function loadConfigFromEnvironment(env: Record<string, string | undefined> = process.env): MCPServerConfig {
  const domain = env.CANVAS_DOMAIN;
  if (!domain) {
    throw new Error("Missing required environment variable: CANVAS_DOMAIN is required.");
  }

  // Token priority: env var > token store > undefined (auth required)
  let token = env.CANVAS_API_TOKEN;
  if (!token) {
    token = loadTokens(domain)?.access_token || undefined;
    console.error(token
      ? "[Auth] Loaded access token from token store."
      : "[Auth] No access token found. Use canvas_authenticate tool to log in.");
  }

  const transportMode = env.MCP_TRANSPORT === "streamable-http" ? "streamable-http" : "stdio";
  const bearerToken = env.MCP_BEARER_TOKEN?.trim();
  if (transportMode === "streamable-http" && !bearerToken) {
    throw new Error("MCP_BEARER_TOKEN is required for streamable-http transport.");
  }

  return {
    name: "canvas-mcp-server",
    version: "2.4.0",
    toolsets: parseToolsets(env.CANVAS_TOOLSETS),
    toolAllowlist: parseToolAllowlist(env.MCP_TOOL_ALLOWLIST),
    canvas: {
      token,
      domain,
      maxRetries: parseInt(env.CANVAS_MAX_RETRIES || "3", 10),
      retryDelay: parseInt(env.CANVAS_RETRY_DELAY || "1000", 10),
      timeout: parseInt(env.CANVAS_TIMEOUT || "30000", 10),
      allowWrites: env.CANVAS_API_ALLOW_WRITES === "true"
    },
    logging: {
      level: (env.LOG_LEVEL as "debug" | "info" | "warn" | "error") || "info"
    },
    transport: {
      mode: transportMode,
      http: {
        host: env.MCP_HTTP_HOST || "127.0.0.1",
        port: parseInt(env.MCP_HTTP_PORT || "3000", 10),
        path: env.MCP_HTTP_PATH || "/mcp",
        enableJsonResponse: (env.MCP_HTTP_JSON_RESPONSE || "true") !== "false",
        allowedOrigins: (env.MCP_HTTP_ALLOWED_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean),
        bearerToken,
        maxRequestBytes: parseInt(env.MCP_HTTP_MAX_REQUEST_BYTES || "1048576", 10)
      }
    }
  };
}

export async function main(): Promise<void> {
  loadEnvironmentVariables();

  let server: CanvasMCPServer | undefined;
  try {
    server = new CanvasMCPServer(loadConfigFromEnvironment(process.env));

    const shutdown = async (signal: string) => {
      console.error(`Received ${signal}, shutting down...`);
      await server?.close();
      process.exit(0);
    };
    process.on("SIGINT", () => void shutdown("SIGINT"));
    process.on("SIGTERM", () => void shutdown("SIGTERM"));

    await server.run();
  } catch (error) {
    console.error("Fatal error:", error);
    await server?.close().catch((closeError) => {
      console.error("Error while closing server:", closeError);
    });
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main();
}
