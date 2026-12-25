#!/usr/bin/env node
/**
 * Localhost relay for `agy --hub` inside DevSandbox.
 *
 * `agy --hub` binds strictly to `127.0.0.1:4400` and validates Host/Origin.
 * This zero-dependency Node 24 proxy listens on `0.0.0.0:4401`, strips external
 * identity/auth headers, rewrites `Host` and `Origin` to `localhost:4400` for
 * both HTTP and WebSocket upgrades, and rewrites loopback `Location` headers.
 */
import http from "node:http";
import net from "node:net";
import { fileURLToPath } from "node:url";

const DEFAULT_LISTEN_HOST = "0.0.0.0";
const DEFAULT_LISTEN_PORT = 4401;
const DEFAULT_TARGET_HOST = "127.0.0.1";
const DEFAULT_TARGET_PORT = 4400;

function isStrippedHeader(name) {
  const lower = name.toLowerCase();
  return (
    lower === "cookie" ||
    lower === "authorization" ||
    lower === "cf-connecting-ip" ||
    lower === "cf-ray" ||
    lower === "cf-ipcountry" ||
    lower === "cf-visitor" ||
    lower === "cf-container-target-port" ||
    lower.startsWith("cf-access-") ||
    lower.startsWith("x-af-") ||
    lower.startsWith("x-sandbox-") ||
    lower.startsWith("x-forwarded-")
  );
}

export function sanitizeRequestHeaders(rawHeaders, targetPort = DEFAULT_TARGET_PORT) {
  const out = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined) continue;
    if (isStrippedHeader(k)) continue;
    out[k.toLowerCase()] = v;
  }
  out.host = `localhost:${targetPort}`;
  out.origin = `http://localhost:${targetPort}`;
  return out;
}

export function rewriteUpstreamLocation(location, targetPort = DEFAULT_TARGET_PORT) {
  if (!location || typeof location !== "string") return location;
  const prefixes = [
    `http://localhost:${targetPort}`,
    `http://127.0.0.1:${targetPort}`,
  ];
  for (const prefix of prefixes) {
    if (location === prefix) return "/";
    if (location.startsWith(`${prefix}/`)) return location.slice(prefix.length);
  }
  return location;
}

export function createRelayServer({
  targetHost = DEFAULT_TARGET_HOST,
  targetPort = DEFAULT_TARGET_PORT,
} = {}) {
  const server = http.createServer((req, res) => {
    const headers = sanitizeRequestHeaders(req.headers, targetPort);
    const upstreamReq = http.request(
      {
        hostname: targetHost,
        port: targetPort,
        method: req.method,
        path: req.url,
        headers,
      },
      (upstreamRes) => {
        const outHeaders = { ...upstreamRes.headers };
        if (typeof outHeaders.location === "string") {
          outHeaders.location = rewriteUpstreamLocation(outHeaders.location, targetPort);
        }
        res.writeHead(upstreamRes.statusCode ?? 502, outHeaders);
        upstreamRes.pipe(res);
      },
    );

    upstreamReq.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `agy-hub relay upstream error: ${err.message}` }));
      } else {
        res.destroy();
      }
    });

    req.on("aborted", () => upstreamReq.destroy());
    req.pipe(upstreamReq);
  });

  server.on("upgrade", (req, clientSocket, head) => {
    const headers = sanitizeRequestHeaders(req.headers, targetPort);
    // Preserve raw upgrade header casing where standard; Node lowercases keys.
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (const [key, value] of Object.entries(headers)) {
      if (Array.isArray(value)) {
        for (const item of value) lines.push(`${key}: ${item}`);
      } else if (value !== undefined) {
        lines.push(`${key}: ${value}`);
      }
    }
    const rawRequest = `${lines.join("\r\n")}\r\n\r\n`;

    const upstreamSocket = net.connect(targetPort, targetHost, () => {
      upstreamSocket.write(rawRequest);
      if (head && head.length > 0) upstreamSocket.write(head);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });

    const teardown = () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    };
    upstreamSocket.on("error", () => {
      if (!clientSocket.destroyed) {
        try {
          clientSocket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
        } catch {}
      }
      teardown();
    });
    clientSocket.on("error", teardown);
    upstreamSocket.on("close", () => {
      if (!clientSocket.destroyed) clientSocket.end();
    });
    clientSocket.on("close", () => {
      if (!upstreamSocket.destroyed) upstreamSocket.end();
    });
  });

  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const listenHost = process.env.AGY_RELAY_HOST || DEFAULT_LISTEN_HOST;
  const listenPort = Number(process.env.AGY_RELAY_PORT || DEFAULT_LISTEN_PORT);
  const targetHost = process.env.AGY_HUB_HOST || DEFAULT_TARGET_HOST;
  const targetPort = Number(process.env.AGY_HUB_PORT || DEFAULT_TARGET_PORT);
  const server = createRelayServer({ targetHost, targetPort });
  server.listen(listenPort, listenHost, () => {
    console.log(`[af-agy-hub-relay] listening on ${listenHost}:${listenPort} -> ${targetHost}:${targetPort}`);
  });
}
