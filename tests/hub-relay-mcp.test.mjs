import http from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  createRelayServer,
  rewriteUpstreamLocation,
  sanitizeRequestHeaders,
} from "../container/af-agy-hub-relay.mjs";
import {
  createMcpHandler,
  validateAllowedFilePath,
  validateRelativeKanbanPath,
} from "../container/af-hermes-kanban-mcp.mjs";

describe("af-agy-hub-relay", () => {
  it("strips external auth/identity headers and rewrites Host and Origin", () => {
    const out = sanitizeRequestHeaders(
      {
        Host: "agents.example.com",
        Origin: "https://agents.example.com",
        Cookie: "CF_Authorization=abc",
        Authorization: "Bearer x",
        "CF-Access-Jwt-Assertion": "jwt",
        "X-AF-User": "spoof",
        "X-Sandbox-Key": "spoof",
        "X-Forwarded-For": "1.2.3.4",
        Accept: "text/html",
      },
      4400,
    );
    expect(out.host).toBe("localhost:4400");
    expect(out.origin).toBe("http://localhost:4400");
    expect(out.accept).toBe("text/html");
    expect(out.cookie).toBeUndefined();
    expect(out.authorization).toBeUndefined();
    expect(out["cf-access-jwt-assertion"]).toBeUndefined();
    expect(out["x-af-user"]).toBeUndefined();
    expect(out["x-sandbox-key"]).toBeUndefined();
    expect(out["x-forwarded-for"]).toBeUndefined();
  });

  it("rewrites loopback Location headers to root-relative paths", () => {
    expect(rewriteUpstreamLocation("http://localhost:4400/chat?a=1", 4400)).toBe("/chat?a=1");
    expect(rewriteUpstreamLocation("http://127.0.0.1:4400/", 4400)).toBe("/");
    expect(rewriteUpstreamLocation("https://accounts.google.com/o/oauth2", 4400)).toBe(
      "https://accounts.google.com/o/oauth2",
    );
  });

  it("proxies HTTP requests while rewriting Host/Origin/Location and stripping headers", async () => {
    let seenHeaders = {};
    const upstream = http.createServer((req, res) => {
      seenHeaders = req.headers;
      res.writeHead(302, { Location: `http://localhost:${upstream.address().port}/ready` });
      res.end("ok");
    });
    await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = upstream.address().port;

    const relay = createRelayServer({ targetHost: "127.0.0.1", targetPort: upstreamPort });
    await new Promise((resolve) => relay.listen(0, "127.0.0.1", resolve));
    const relayPort = relay.address().port;

    try {
      const res = await fetch(`http://127.0.0.1:${relayPort}/hello`, {
        redirect: "manual",
        headers: {
          Origin: "https://agents.example.com",
          Cookie: "secret=1",
          Authorization: "Bearer secret",
          "X-AF-User": "evil",
        },
      });
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/ready");
      expect(seenHeaders.host).toBe(`localhost:${upstreamPort}`);
      expect(seenHeaders.origin).toBe(`http://localhost:${upstreamPort}`);
      expect(seenHeaders.cookie).toBeUndefined();
      expect(seenHeaders.authorization).toBeUndefined();
      expect(seenHeaders["x-af-user"]).toBeUndefined();
    } finally {
      await new Promise((resolve) => relay.close(() => resolve()));
      await new Promise((resolve) => upstream.close(() => resolve()));
    }
  });
});

describe("af-hermes-kanban-mcp", () => {
  it("validates relative kanban paths and allowed file paths", () => {
    expect(validateRelativeKanbanPath("board")).toBe("board");
    expect(validateRelativeKanbanPath("/api/plugins/kanban/tasks/123")).toBe("tasks/123");
    expect(() => validateRelativeKanbanPath("../env")).toThrow();
    expect(() => validateRelativeKanbanPath("tasks/%2e%2e/env")).toThrow();
    expect(() => validateRelativeKanbanPath("https://evil.test/x")).toThrow();
    expect(() => validateRelativeKanbanPath("board?foo=1")).toThrow();

    expect(validateAllowedFilePath("/tmp/test.txt")).toBe("/tmp/test.txt");
    expect(validateAllowedFilePath("/workspace/a/b.png")).toBe("/workspace/a/b.png");
    expect(() => validateAllowedFilePath("/etc/passwd")).toThrow();
    expect(() => validateAllowedFilePath("/workspace/../etc/passwd")).toThrow();
  });

  it("handles initialize, tools/list (3 thin tools), kanban_read/write, 503 asleep, file upload/download, and resource read", async () => {
    const calls = [];
    let nextRes = () => Response.json({ columns: [] });
    const mockFetch = async (url, init) => {
      calls.push({ url: String(url), method: init?.method || "GET", body: init?.body });
      return nextRes();
    };
    const handle = createMcpHandler({
      baseUrl: "https://hermes-kanban.dev",
      fetchImpl: mockFetch,
      apiDocsPath: "container/skills/hermes-kanban/references/api.md",
    });

    const init = await handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect(init?.result.serverInfo.name).toBe("hermes-kanban");

    const list = await handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(list?.result.tools.map((t) => t.name)).toEqual([
      "kanban_read",
      "kanban_write",
      "kanban_file",
    ]);

    const readOk = await handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "kanban_read", arguments: { path: "board", query: { board: "main", include_archived: false } } },
    });
    expect(readOk?.result.isError).toBeUndefined();
    expect(calls[0].url).toBe("https://hermes-kanban.dev/api/plugins/kanban/board?board=main&include_archived=false");

    nextRes = () => Response.json({ error: "go wake the sandbox" }, { status: 503 });
    const asleep = await handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "kanban_write", arguments: { method: "POST", path: "tasks", body: { title: "Hi" } } },
    });
    expect(asleep?.result.isError).toBe(true);
    expect(asleep?.result.content[0].text).toContain("go wake the sandbox");

    const tmp = mkdtempSync(join(tmpdir(), "af-kanban-mcp-"));
    try {
      const up = join(tmp, "note.txt");
      const down = join(tmp, "out.bin");
      writeFileSync(up, "hello-attachment");
      nextRes = () => Response.json({ id: 7 });
      const uploadRes = await handle({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "kanban_file", arguments: { action: "upload_attachment", task_id: "t1", file_path: up } },
      });
      expect(uploadRes?.result.isError).toBeUndefined();
      expect(calls.at(-1).body).toBeInstanceOf(FormData);

      nextRes = () => new Response(new Uint8Array([1, 2, 3, 4]), { headers: { "content-type": "application/octet-stream" } });
      const downloadRes = await handle({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "kanban_file", arguments: { action: "download_attachment", attachment_id: 7, file_path: down } },
      });
      expect(downloadRes?.result.isError).toBeUndefined();
      expect(Array.from(readFileSync(down))).toEqual([1, 2, 3, 4]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    const resRead = await handle({
      jsonrpc: "2.0",
      id: 7,
      method: "resources/read",
      params: { uri: "kanban://api-reference" },
    });
    expect(resRead?.result.contents[0].text).toContain("CreateTaskBody");
  });
});

describe("hub-assets.ts sync", () => {
  it("matches container/ source files verbatim", () => {
    const src = readFileSync("src/hub-assets.ts", "utf8");
    const extract = (name) => {
      const m = src.match(new RegExp(`export const ${name} = "([^"]*)";`));
      if (!m) throw new Error(`missing ${name}`);
      return m[1];
    };
    expect(extract("HUB_ASSETS_VERSION")).toMatch(/^hub-assets-[0-9a-f]{16}$/);
    expect(Buffer.from(extract("HUB_RELAY_JS_B64"), "base64").toString("utf8")).toBe(
      readFileSync("container/af-agy-hub-relay.mjs", "utf8"),
    );
    expect(Buffer.from(extract("KANBAN_MCP_JS_B64"), "base64").toString("utf8")).toBe(
      readFileSync("container/af-hermes-kanban-mcp.mjs", "utf8"),
    );
    expect(Buffer.from(extract("KANBAN_SKILL_MD_B64"), "base64").toString("utf8")).toBe(
      readFileSync("container/skills/hermes-kanban/SKILL.md", "utf8"),
    );
    expect(Buffer.from(extract("KANBAN_API_MD_B64"), "base64").toString("utf8")).toBe(
      readFileSync("container/skills/hermes-kanban/references/api.md", "utf8"),
    );
  });
});
