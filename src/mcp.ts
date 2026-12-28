import type { Location } from "./bell";

const MODERN = "2026-07-28";
// For clients that still open with `initialize`.
const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26"];
const SERVER_INFO = { name: "agent-doorbell", version: "1.0.0" };
const CACHE_HINT = { ttlMs: 3_600_000, cacheScope: "public" };
const TOOL = {
  name: "list_rings",
  description: "Where your agent was called in Zulip most recently, newest first, at most 20. Each entry is a location only: read the message in Zulip.",
  inputSchema: { type: "object", properties: {} },
  annotations: { readOnlyHint: true },
};

/** Decodes the `=?base64?…?=` form a client uses for header values that are not plain ASCII. */
function headerValue(request: Request, name: string): string | null {
  const value = request.headers.get(name);
  const encoded = value?.match(/^=\?base64\?(.*)\?=$/)?.[1];
  if (encoded === undefined) return value;
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

/** Streamable HTTP without sessions or streams: one JSON answer per request, for both the 2026-07-28 and the `initialize` era. */
export async function answerMcp(request: Request, locations: () => Promise<Location[]>): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  const message: any = await request.json().catch(() => undefined);
  const id = message?.id ?? null;
  const fail = (status: number, code: number, text: string, data?: object) =>
    Response.json({ jsonrpc: "2.0", id, error: { code, message: text, data } }, { status });
  const done = (result: object) => Response.json({ jsonrpc: "2.0", id, result: { resultType: "complete", ...result } });

  if (message?.jsonrpc !== "2.0" || typeof message.method !== "string") return fail(400, -32600, "Invalid request");
  if (message.id === undefined) return new Response(null, { status: 202 });
  const { method, params } = message;
  const version = params?._meta?.["io.modelcontextprotocol/protocolVersion"];
  if (version !== undefined) {
    const named = method === "tools/call" && headerValue(request, "mcp-name") !== params?.name;
    if (request.headers.get("mcp-protocol-version") !== version || request.headers.get("mcp-method") !== method || named) {
      return fail(400, -32020, "Header mismatch");
    }
    if (version !== MODERN) return fail(400, -32022, "Unsupported protocol version", { supported: [MODERN, ...LEGACY], requested: version });
  }

  switch (method) {
    case "initialize":
      return done({
        protocolVersion: LEGACY.includes(params?.protocolVersion) ? params.protocolVersion : LEGACY[0],
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    case "server/discover":
      return done({ supportedVersions: [MODERN, ...LEGACY], capabilities: { tools: {} }, _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO }, ...CACHE_HINT });
    case "ping":
      return done({});
    case "tools/list":
      return done({ tools: [TOOL], ...CACHE_HINT });
    case "tools/call":
      if (params?.name !== TOOL.name) return fail(200, -32602, `Unknown tool: ${params?.name}`);
      return done({ content: [{ type: "text", text: JSON.stringify(await locations()) }] });
    default:
      // 2026-07-28 asks for 404 here. Before it, 404 meant an ended session, and the error goes in a normal answer.
      return fail(version === undefined ? 200 : 404, -32601, "Method not found");
  }
}
