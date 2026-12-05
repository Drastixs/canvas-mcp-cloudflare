import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { CanvasMCPServer, loadConfigFromEnvironment, parseToolsets, getToolsForToolsets } from "../src/index.js";

type JsonRpcMessage = {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: Record<string, unknown>;
};

function createMockClient() {
  return {
    setOnUnauthorized: () => {},
    updateToken: () => {},
    listCourses: async () =>
      Array.from({ length: 8 }, (_, i) => ({ id: i + 1, name: `Course ${i + 1}`, sis_course_id: null })),
    healthCheck: async () => ({
      status: "ok",
      timestamp: "2026-02-24T00:00:00.000Z",
      user: { id: 1, name: "Test User" }
    })
  };
}

function parseJson(text: string) {
  return JSON.parse(text) as Record<string, unknown>;
}

async function waitForResponse(
  responseMap: Map<number | string, JsonRpcMessage>,
  id: number,
  timeoutMs = 3000
): Promise<JsonRpcMessage> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const message = responseMap.get(id);
    if (message) {
      return message;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  throw new Error(`Timed out waiting for JSON-RPC response ${id}`);
}

function buildStdioServer(): CanvasMCPServer {
  const config = loadConfigFromEnvironment({
    CANVAS_API_TOKEN: "test-token",
    CANVAS_DOMAIN: "test.instructure.com",
    MCP_TRANSPORT: "stdio",
    MCP_TOOL_ALLOWLIST: "canvas_health_check,canvas_get_course,canvas_list_courses,canvas_create_course"
  });
  return new CanvasMCPServer(config, createMockClient() as any);
}

const TEST_BEARER = "test-bearer";

function buildHttpServer(allowedOrigins: string[]): CanvasMCPServer {
  const config = loadConfigFromEnvironment({
    CANVAS_API_TOKEN: "test-token",
    CANVAS_DOMAIN: "test.instructure.com",
    MCP_TRANSPORT: "streamable-http",
    MCP_HTTP_HOST: "127.0.0.1",
    MCP_HTTP_PORT: "0",
    MCP_HTTP_PATH: "/mcp",
    MCP_BEARER_TOKEN: TEST_BEARER,
    MCP_HTTP_ALLOWED_ORIGINS: allowedOrigins.join(",")
  });
  return new CanvasMCPServer(config, createMockClient() as any);
}

describe("stdio transport", () => {
  let server: CanvasMCPServer | undefined;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = undefined;
    }
  });

  it("supports initialize, tools/list, tools/call success, and structured tool errors", async () => {
    server = buildStdioServer();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const responses = new Map<number | string, JsonRpcMessage>();
    let buffer = "";

    stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (line) {
          const message = JSON.parse(line) as JsonRpcMessage;
          if (message.id !== undefined) {
            responses.set(message.id, message);
          }
        }
        newlineIndex = buffer.indexOf("\n");
      }
    });

    await server.connectStdio(stdin, stdout);

    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "vitest", version: "1.0.0" }
        }
      })}\n`
    );
    const initializeResponse = await waitForResponse(responses, 1);
    expect(initializeResponse.result).toBeTruthy();

    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
        params: {}
      })}\n`
    );

    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {}
      })}\n`
    );
    const listResponse = await waitForResponse(responses, 2);
    const tools = (listResponse.result?.tools as Array<Record<string, unknown>>) ?? [];
    const healthTool = tools.find((tool) => tool.name === "canvas_health_check");
    expect(healthTool).toBeTruthy();
    expect((healthTool?.inputSchema as Record<string, unknown>)?.additionalProperties).toBe(false);
    expect((healthTool?.annotations as Record<string, unknown>)?.readOnlyHint).toBe(true);
    // include_raw is only offered on list-returning tools
    const healthProps = (healthTool?.inputSchema as Record<string, Record<string, unknown>>).properties;
    expect(healthProps.include_raw).toBeUndefined();
    const listCoursesTool = tools.find((tool) => tool.name === "canvas_list_courses");
    const listProps = (listCoursesTool?.inputSchema as Record<string, Record<string, unknown>>).properties;
    expect(listProps.include_raw).toBeTruthy();
    // default toolset is student-only
    expect(tools.find((tool) => tool.name === "canvas_create_course")).toBeUndefined();
    expect(tools.find((tool) => tool.name === "canvas_create_user")).toBeUndefined();

    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "canvas_health_check", arguments: {} }
      })}\n`
    );
    const callSuccess = await waitForResponse(responses, 3);
    const successText = ((callSuccess.result?.content as Array<Record<string, unknown>>)[0]
      ?.text ?? "{}") as string;
    expect(parseJson(successText).status).toBe("ok");

    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "canvas_get_course", arguments: {} }
      })}\n`
    );
    const callFailure = await waitForResponse(responses, 4);
    const failureResult = callFailure.result as Record<string, unknown>;
    const structuredError = failureResult.structuredContent as Record<string, unknown>;
    expect(failureResult.isError).toBe(true);
    expect(structuredError.status).toBe("error");
    expect(structuredError.retryable).toBe(false);
    expect(structuredError.suggestion).toBeTruthy();

    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "canvas_list_courses", arguments: {} }
      })}\n`
    );
    const listCall = await waitForResponse(responses, 5);
    const listText = ((listCall.result?.content as Array<Record<string, unknown>>)[0]?.text ?? "{}") as string;
    expect(listText).not.toContain("\n");
    const listPayload = parseJson(listText);
    expect(listPayload.count).toBe(8);
    expect(listPayload.has_more).toBe(true);
    const items = listPayload.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(5);
    expect(items[0]).not.toHaveProperty("sis_course_id");

    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "canvas_create_course", arguments: { account_id: 1, name: "X" } }
      })}\n`
    );
    const disabledCall = await waitForResponse(responses, 6);
    const disabledResult = disabledCall.result as Record<string, unknown>;
    expect(disabledResult.isError).toBe(true);
    expect((disabledResult.structuredContent as Record<string, unknown>).message).toContain("CANVAS_TOOLSETS");
  });
});

describe("toolsets", () => {
  it("parses CANVAS_TOOLSETS", () => {
    expect(parseToolsets(undefined)).toEqual(["student"]);
    expect(parseToolsets("")).toEqual(["student"]);
    expect(parseToolsets("admin, student")).toEqual(["student", "admin"]);
    expect(parseToolsets("all")).toEqual(["student", "instructor", "admin"]);
    expect(() => parseToolsets("teacher")).toThrow(/Invalid CANVAS_TOOLSETS/);
  });

  it("filters tools by toolset", () => {
    const allowlist = ["canvas_list_courses", "canvas_submit_grade", "canvas_list_sub_accounts"];
    const student = getToolsForToolsets(["student"], allowlist).map((tool) => tool.name);
    const all = getToolsForToolsets(["student", "instructor", "admin"], allowlist).map((tool) => tool.name);
    expect(student).toContain("canvas_list_courses");
    expect(student).not.toContain("canvas_submit_grade");
    expect(student).not.toContain("canvas_list_sub_accounts");
    expect(all).toContain("canvas_submit_grade");
    expect(all).toContain("canvas_list_sub_accounts");
    expect(all.length).toBeGreaterThan(student.length);
  });

  it("hides write tools by default", () => {
    const all = getToolsForToolsets(["student", "instructor", "admin"]).map((tool) => tool.name);
    expect(all).toContain("canvas_list_courses");
    expect(all).not.toContain("canvas_submit_grade");
  });
});

describe("streamable-http transport", () => {
  let server: CanvasMCPServer | undefined;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = undefined;
    }
  });

  it("is stateless: no session IDs, 405 for GET/DELETE/PUT, bearer token required", async () => {
    server = buildHttpServer([]);
    await server.connectStreamableHttp();

    const url = server.getStreamableHttpUrl();
    expect(url).toBeTruthy();

    const request = async (
      body: Record<string, unknown>,
      options?: { origin?: string; sessionId?: string }
    ) => {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25",
        authorization: `Bearer ${TEST_BEARER}`
      };
      if (options?.origin) {
        headers.origin = options.origin;
      }
      if (options?.sessionId) {
        headers["mcp-session-id"] = options.sessionId;
      }

      return fetch(url as string, {
        method: "POST",
        headers,
        body: JSON.stringify(body)
      });
    };

    const initResponse = await request({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "vitest", version: "1.0.0" }
      }
    });
    expect(initResponse.status).toBe(200);
    // Stateless: no session ID is issued.
    const sessionId = initResponse.headers.get("mcp-session-id");
    expect(sessionId).toBeNull();
    const initJson = (await initResponse.json()) as JsonRpcMessage;
    expect(initJson.result).toBeTruthy();

    const initializedResponse = await request({
      jsonrpc: "2.0",
      method: "notifications/initialized",
      params: {}
    }, { sessionId: sessionId ?? undefined });
    expect(initializedResponse.status).toBe(202);

    const listResponse = await request({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {}
    }, { sessionId: sessionId ?? undefined });
    expect(listResponse.status).toBe(200);
    const listJson = (await listResponse.json()) as JsonRpcMessage;
    expect(((listJson.result?.tools as unknown[]) ?? []).length).toBeGreaterThan(0);

    const successCall = await request({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "canvas_health_check", arguments: {} }
    }, { sessionId: sessionId ?? undefined });
    expect(successCall.status).toBe(200);
    const successJson = (await successCall.json()) as JsonRpcMessage;
    const successText = ((successJson.result?.content as Array<Record<string, unknown>>)[0]
      ?.text ?? "{}") as string;
    expect(parseJson(successText).status).toBe("ok");

    const failedCall = await request({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "canvas_get_course", arguments: {} }
    }, { sessionId: sessionId ?? undefined });
    expect(failedCall.status).toBe(200);
    const failedJson = (await failedCall.json()) as JsonRpcMessage;
    const failedResult = failedJson.result as Record<string, unknown>;
    const structuredError = failedResult.structuredContent as Record<string, unknown>;
    expect(failedResult.isError).toBe(true);
    expect(structuredError.status).toBe("error");
    expect(structuredError.retryable).toBe(false);
    expect(structuredError.suggestion).toBeTruthy();

    for (const method of ["PUT", "GET", "DELETE"]) {
      const response = await fetch(url as string, { method, headers: { authorization: `Bearer ${TEST_BEARER}` } });
      expect(response.status).toBe(405);
    }

    const noBearer = await fetch(url as string, { method: "POST", body: "{}" });
    expect(noBearer.status).toBe(401);
  });

  it("returns 403 for invalid Origin header when allowed origins are configured", async () => {
    server = buildHttpServer(["https://allowed.example"]);
    await server.connectStreamableHttp();
    const url = server.getStreamableHttpUrl();
    expect(url).toBeTruthy();

    const response = await fetch(url as string, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${TEST_BEARER}`,
        origin: "https://malicious.example"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "vitest", version: "1.0.0" }
        }
      })
    });

    expect(response.status).toBe(403);
  });
});
