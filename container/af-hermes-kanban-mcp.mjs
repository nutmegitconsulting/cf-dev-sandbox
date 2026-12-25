#!/usr/bin/env node
/**
 * Zero-dependency thin stdio MCP server for Hermes Kanban inside DevSandbox.
 *
 * Exposes 3 compact tools (~450 tokens always-on) covering all 47 HTTP routes under
 * `/api/plugins/kanban/*` via Cloudflare's HTTPS outbound intercept (`https://hermes-kanban.dev`):
 *   - kanban_read(path, query?)
 *   - kanban_write(method, path, query?, body?)
 *   - kanban_file(action, file_path, task_id?, attachment_id?, board?)
 * Plus 1 on-demand MCP Resource: `kanban://api-reference`.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const DEFAULT_API_DOCS_PATH = "/root/.gemini/config/skills/hermes-kanban/references/api.md";
const ALLOWED_FILE_ROOTS = ["/workspace", "/tmp"];
const WRITE_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);

export const TOOL_DEFINITIONS = [
  {
    name: "kanban_read",
    description:
      "Send a GET request to Hermes Kanban API (/api/plugins/kanban/<path>). Load the hermes-kanban skill or read resource kanban://api-reference for endpoint paths and query parameters.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Relative path under /api/plugins/kanban/, e.g. 'board', 'tasks/123', 'boards', 'workers/active'.",
        },
        query: {
          type: "object",
          description: "Optional query parameters (e.g. { board: 'main', include_archived: true }).",
          additionalProperties: { type: ["string", "number", "boolean"] },
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "kanban_write",
    description:
      "Send a POST, PATCH, PUT, or DELETE request to Hermes Kanban API (/api/plugins/kanban/<path>). Covers all task, comment, bulk, dispatch, run, link, board, profile, and orchestration mutations.",
    inputSchema: {
      type: "object",
      properties: {
        method: {
          type: "string",
          enum: ["POST", "PATCH", "PUT", "DELETE"],
          description: "HTTP mutation method.",
        },
        path: {
          type: "string",
          description: "Relative path under /api/plugins/kanban/, e.g. 'tasks', 'tasks/123', 'dispatch', 'boards/slug/switch'.",
        },
        query: {
          type: "object",
          description: "Optional query parameters (e.g. { board: 'main', delete: true }).",
          additionalProperties: { type: ["string", "number", "boolean"] },
        },
        body: {
          description: "Optional JSON request body matching the endpoint schema.",
        },
      },
      required: ["method", "path"],
      additionalProperties: false,
    },
  },
  {
    name: "kanban_file",
    description:
      "Upload a file from /workspace or /tmp as a Kanban task attachment, or download an attachment directly to disk without flooding context with binary bytes.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["upload_attachment", "download_attachment"],
        },
        file_path: {
          type: "string",
          description: "Absolute path inside /workspace or /tmp.",
        },
        task_id: {
          type: "string",
          description: "Required for upload_attachment.",
        },
        attachment_id: {
          type: "number",
          description: "Required for download_attachment.",
        },
        board: {
          type: "string",
          description: "Optional board slug.",
        },
      },
      required: ["action", "file_path"],
      additionalProperties: false,
    },
  },
];

export function validateRelativeKanbanPath(rawPath) {
  if (typeof rawPath !== "string") throw new Error("path must be a string");
  let cleaned = rawPath.trim();
  if (cleaned.startsWith("/api/plugins/kanban/")) {
    cleaned = cleaned.slice("/api/plugins/kanban/".length);
  }
  cleaned = cleaned.replace(/^\/+/, "");
  if (!cleaned) throw new Error("path must not be empty");
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cleaned)) throw new Error("path must be relative, not a URL");
  if (cleaned.includes("\\") || cleaned.includes("\0") || cleaned.includes("?") || cleaned.includes("#")) {
    throw new Error("path contains invalid characters (pass query params via 'query' object)");
  }
  if (/%2e|%2f|%5c|%00/i.test(cleaned) || cleaned.includes("//")) {
    throw new Error("path contains disallowed traversal or encoded separator");
  }
  const segments = cleaned.split("/");
  if (segments.some((s) => s === "." || s === "..")) {
    throw new Error("path traversal is not allowed");
  }
  return cleaned;
}

export function validateAllowedFilePath(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw new Error("file_path must be a non-empty string");
  }
  const resolved = path.resolve(filePath);
  const allowed = ALLOWED_FILE_ROOTS.some(
    (root) => resolved === root || resolved.startsWith(`${root}/`),
  );
  if (!allowed) {
    throw new Error("file_path must be under /workspace or /tmp");
  }
  return resolved;
}

function buildUrl(baseUrl, relPath, query) {
  const safe = validateRelativeKanbanPath(relPath);
  const url = new URL(`${baseUrl.replace(/\/+$/, "")}/api/plugins/kanban/${safe}`);
  if (query && typeof query === "object") {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null) continue;
      url.searchParams.set(k, String(v));
    }
  }
  return url;
}

function formatErrorPayload(status, text) {
  try {
    const parsed = JSON.parse(text);
    const msg = parsed?.error || parsed?.detail || text;
    return `HTTP ${status}: ${typeof msg === "string" ? msg : JSON.stringify(msg)}`;
  } catch {
    return `HTTP ${status}: ${text || "request failed"}`;
  }
}

export function createMcpHandler({
  baseUrl = `https://${process.env.HERMES_KANBAN_HOSTNAME || "hermes-kanban.dev"}`,
  fetchImpl = globalThis.fetch,
  apiDocsPath = DEFAULT_API_DOCS_PATH,
} = {}) {
  async function handleToolCall(name, args = {}) {
    if (name === "kanban_read") {
      const url = buildUrl(baseUrl, args.path, args.query);
      const res = await fetchImpl(url, { method: "GET" });
      const text = await res.text();
      if (!res.ok) {
        return { isError: true, content: [{ type: "text", text: formatErrorPayload(res.status, text) }] };
      }
      return { content: [{ type: "text", text }] };
    }

    if (name === "kanban_write") {
      const method = String(args.method || "").toUpperCase();
      if (!WRITE_METHODS.has(method)) {
        throw new Error("method must be POST, PATCH, PUT, or DELETE");
      }
      const url = buildUrl(baseUrl, args.path, args.query);
      const headers = {};
      let body;
      if (args.body !== undefined) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(args.body);
      }
      const res = await fetchImpl(url, { method, headers, body });
      const text = await res.text();
      if (!res.ok) {
        return { isError: true, content: [{ type: "text", text: formatErrorPayload(res.status, text) }] };
      }
      return { content: [{ type: "text", text }] };
    }

    if (name === "kanban_file") {
      const resolvedPath = validateAllowedFilePath(args.file_path);
      const query = args.board ? { board: args.board } : undefined;
      if (args.action === "upload_attachment") {
        if (!args.task_id) throw new Error("task_id is required for upload_attachment");
        const bytes = readFileSync(resolvedPath);
        const form = new FormData();
        form.append("file", new Blob([bytes]), path.basename(resolvedPath));
        const url = buildUrl(baseUrl, `tasks/${encodeURIComponent(String(args.task_id))}/attachments`, query);
        const res = await fetchImpl(url, { method: "POST", body: form });
        const text = await res.text();
        if (!res.ok) {
          return { isError: true, content: [{ type: "text", text: formatErrorPayload(res.status, text) }] };
        }
        return { content: [{ type: "text", text }] };
      }
      if (args.action === "download_attachment") {
        if (args.attachment_id === undefined || args.attachment_id === null) {
          throw new Error("attachment_id is required for download_attachment");
        }
        const url = buildUrl(baseUrl, `attachments/${encodeURIComponent(String(args.attachment_id))}`, query);
        const res = await fetchImpl(url, { method: "GET" });
        if (!res.ok) {
          const text = await res.text();
          return { isError: true, content: [{ type: "text", text: formatErrorPayload(res.status, text) }] };
        }
        const buf = Buffer.from(await res.arrayBuffer());
        mkdirSync(path.dirname(resolvedPath), { recursive: true });
        writeFileSync(resolvedPath, buf);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ok: true,
                saved_to: resolvedPath,
                bytes: buf.length,
                content_type: res.headers.get("content-type") || "application/octet-stream",
              }),
            },
          ],
        };
      }
      throw new Error("action must be upload_attachment or download_attachment");
    }

    throw new Error(`Unknown tool: ${name}`);
  }

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== "object") return null;
    const { id, method, params } = msg;
    const hasId = id !== undefined && id !== null;
    try {
      if (method === "initialize") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion || "2024-11-05",
            capabilities: {
              tools: {},
              resources: {},
            },
            serverInfo: {
              name: "hermes-kanban",
              version: "1.0.0",
            },
          },
        };
      }
      if (method === "notifications/initialized" || method === "notifications/cancelled") {
        return null;
      }
      if (method === "ping") {
        return { jsonrpc: "2.0", id, result: {} };
      }
      if (method === "tools/list") {
        return { jsonrpc: "2.0", id, result: { tools: TOOL_DEFINITIONS } };
      }
      if (method === "tools/call") {
        const result = await handleToolCall(params?.name, params?.arguments);
        return { jsonrpc: "2.0", id, result };
      }
      if (method === "resources/list") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            resources: [
              {
                uri: "kanban://api-reference",
                name: "Hermes Kanban API Reference",
                description: "Complete endpoint and payload reference for all 47 Hermes Kanban HTTP routes.",
                mimeType: "text/markdown",
              },
            ],
          },
        };
      }
      if (method === "resources/read") {
        if (params?.uri !== "kanban://api-reference") {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32002, message: `Unknown resource: ${params?.uri}` },
          };
        }
        const text = readFileSync(apiDocsPath, "utf8");
        return {
          jsonrpc: "2.0",
          id,
          result: {
            contents: [{ uri: "kanban://api-reference", mimeType: "text/markdown", text }],
          },
        };
      }
      if (!hasId) return null;
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
    } catch (err) {
      if (!hasId) return null;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        },
      };
    }
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const handleMessage = createMcpHandler();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`,
      );
      return;
    }
    const resp = await handleMessage(msg);
    if (resp) {
      process.stdout.write(`${JSON.stringify(resp)}\n`);
    }
  });
}
