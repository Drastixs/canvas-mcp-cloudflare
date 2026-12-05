import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { isAllowedCanvasDomain, type Env } from "../src/worker.js";

const ENV: Env = {
  CANVAS_DOMAIN: "canvas.example.ac.uk",
  ALLOWED_CANVAS_DOMAINS: "canvas.example.ac.uk,*.instructure.com",
  CANVAS_TOOLSETS: "student"
};

const ctx = { waitUntil: (_promise: Promise<unknown>) => {} };

type CanvasCall = { url: string; method: string; authorization: string | null };

let canvasCalls: CanvasCall[];
let validToken: string;
let refreshCount: number;
let rotateOnRefresh: boolean;

function installCanvasMock() {
  canvasCalls = [];
  validToken = "good-token";
  refreshCount = 0;
  rotateOnRefresh = false;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const authorization = request.headers.get("authorization");
    canvasCalls.push({ url: request.url, method: request.method, authorization });
    const url = new URL(request.url);

    if (url.pathname === "/login/oauth2/token") {
      const form = new URLSearchParams(await request.text());
      if (form.get("refresh_token") === "good-refresh") {
        // Like real Canvas: each refresh can issue a new token and cancel the old one.
        refreshCount++;
        if (rotateOnRefresh) validToken = `rotated-${refreshCount}`;
        return Response.json({ access_token: validToken });
      }
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }

    if (authorization !== `Bearer ${validToken}`) {
      return Response.json({ errors: [{ message: "Invalid access token." }] }, { status: 401 });
    }

    if (url.pathname === "/api/v1/courses") {
      // Give parallel requests time to cancel each other's tokens.
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (authorization !== `Bearer ${validToken}`) {
        return Response.json({ errors: [{ message: "Invalid access token." }] }, { status: 401 });
      }
      return Response.json([{ id: 1, name: "Algorithms", course_code: "COMP101" }]);
    }
    return Response.json({ errors: [{ message: "not found" }] }, { status: 404 });
  }));
}

async function rpc(body: Record<string, unknown>, headers: Record<string, string> = {}, env: Env = ENV) {
  const response = await worker.fetch(new Request("https://canvas-mcp.example.workers.dev/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers
    },
    body: JSON.stringify(body)
  }), env, ctx);
  return response;
}

async function callTool(name: string, headers: Record<string, string>, args: Record<string, unknown> = {}) {
  const response = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, headers);
  expect(response.status).toBe(200);
  const body = await response.json() as { result: { content: Array<{ text: string }>; isError?: boolean } };
  return { result: body.result, payload: JSON.parse(body.result.content[0].text) as Record<string, unknown> };
}

describe("cloudflare worker (stateless)", () => {
  beforeEach(installCanvasMock);
  afterEach(() => vi.unstubAllGlobals());

  it("initializes without issuing a session ID", async () => {
    const response = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "vitest", version: "1" } }
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("mcp-session-id")).toBeNull();
    const body = await response.json() as { result: { serverInfo: { name: string } } };
    expect(body.result.serverInfo.name).toBe("canvas-mcp-server");
  });

  it("lists tools on a request with no prior initialize and no credentials", async () => {
    const response = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    expect(response.status).toBe(200);
    const body = await response.json() as { result: { tools: Array<{ name: string }> } };
    const names = body.result.tools.map((tool) => tool.name);
    expect(names).toContain("canvas_list_courses");
    expect(names).not.toContain("canvas_authenticate");
  });

  it("uses the Canvas token from the Authorization header", async () => {
    const { result, payload } = await callTool("canvas_list_courses", { authorization: "Bearer good-token" });
    expect(result.isError).toBeFalsy();
    expect(payload.count).toBe(1);
    expect(canvasCalls[0].url).toContain("https://canvas.example.ac.uk/api/v1/courses");
    expect(canvasCalls[0].authorization).toBe("Bearer good-token");
  });

  it("accepts X-Canvas-Token and X-Canvas-Domain", async () => {
    const { payload } = await callTool("canvas_list_courses", {
      "x-canvas-token": "good-token",
      "x-canvas-domain": "school.instructure.com"
    });
    expect(payload.count).toBe(1);
    expect(canvasCalls[0].url).toContain("https://school.instructure.com/api/v1/courses");
  });

  it("refreshes with client-sent refresh credentials when the access token is expired", async () => {
    const refreshHeaders = {
      "x-canvas-refresh-token": "good-refresh",
      "x-canvas-client-id": "cid",
      "x-canvas-client-secret": "csecret"
    };
    const { payload } = await callTool("canvas_list_courses", { authorization: "Bearer expired", ...refreshHeaders });
    expect(payload.count).toBe(1);
    expect(canvasCalls.map((call) => new URL(call.url).pathname)).toEqual([
      "/api/v1/courses",
      "/login/oauth2/token",
      "/api/v1/courses"
    ]);

    // Nothing is kept: the next request must refresh again.
    canvasCalls = [];
    await callTool("canvas_list_courses", { authorization: "Bearer expired", ...refreshHeaders });
    expect(canvasCalls.some((call) => call.url.endsWith("/login/oauth2/token"))).toBe(true);
  });

  it("survives parallel requests that cancel each other's access tokens", async () => {
    rotateOnRefresh = true;
    const headers = {
      "x-canvas-refresh-token": "good-refresh",
      "x-canvas-client-id": "cid",
      "x-canvas-client-secret": "csecret"
    };
    const results = await Promise.all([1, 2, 3].map(() => callTool("canvas_list_courses", headers)));
    for (const { result, payload } of results) {
      expect(result.isError).toBeFalsy();
      expect(payload.count).toBe(1);
    }
  });

  it("check_auth refreshes when only refresh credentials are sent", async () => {
    const { payload } = await callTool("canvas_check_auth", {
      "x-canvas-refresh-token": "good-refresh",
      "x-canvas-client-id": "cid",
      "x-canvas-client-secret": "csecret"
    });
    expect(payload.authenticated).toBe(true);
    expect(payload.token_source).toBe("refresh_headers");
  });

  it("works with only refresh credentials (no access token)", async () => {
    const { payload } = await callTool("canvas_list_courses", {
      "x-canvas-refresh-token": "good-refresh",
      "x-canvas-client-id": "cid",
      "x-canvas-client-secret": "csecret"
    });
    expect(payload.count).toBe(1);
  });

  it("returns auth_required when no credentials are sent", async () => {
    const { result, payload } = await callTool("canvas_list_courses", {});
    expect(result.isError).toBe(true);
    expect(payload.code).toBe("auth_required");
    expect(String(payload.suggestion)).toContain("Authorization");
    expect(canvasCalls).toHaveLength(0);
  });

  it("reports stateless auth status without secrets", async () => {
    const { payload } = await callTool("canvas_check_auth", { authorization: "Bearer good-token" });
    expect(payload.authenticated).toBe(true);
    expect(payload.token_source).toBe("request_header");
    expect(JSON.stringify(payload)).not.toContain("good-token");
  });

  it("rejects Canvas domains that are not on the allowlist", async () => {
    const response = await rpc(
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { "x-canvas-domain": "evil.example.com" }
    );
    expect(response.status).toBe(403);
    expect(isAllowedCanvasDomain("a.instructure.com", ENV)).toBe(true);
    expect(isAllowedCanvasDomain("instructure.com.evil.com", ENV)).toBe(false);
    expect(isAllowedCanvasDomain("canvas.example.ac.uk:8443", ENV)).toBe(false);
  });

  it("returns 405 for GET and DELETE (no sessions)", async () => {
    for (const method of ["GET", "DELETE"]) {
      const response = await worker.fetch(new Request("https://x.workers.dev/mcp", { method }), ENV, ctx);
      expect(response.status).toBe(405);
    }
  });

  it("requires X-MCP-Access-Key when MCP_ACCESS_KEY is set", async () => {
    const env = { ...ENV, MCP_ACCESS_KEY: "k3y" };
    const body = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
    expect((await rpc(body, {}, env)).status).toBe(401);
    expect((await rpc(body, { "x-mcp-access-key": "wrong" }, env)).status).toBe(401);
    expect((await rpc(body, { "x-mcp-access-key": "k3y" }, env)).status).toBe(200);
  });

  it("answers CORS preflight and the health route", async () => {
    const preflight = await worker.fetch(new Request("https://x.workers.dev/mcp", {
      method: "OPTIONS",
      headers: { origin: "https://app.example", "access-control-request-method": "POST" }
    }), ENV, ctx);
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-headers")).toContain("x-canvas-token");

    const health = await worker.fetch(new Request("https://x.workers.dev/health"), ENV, ctx);
    expect(health.status).toBe(200);
  });
});
