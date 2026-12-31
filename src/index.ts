/**
 * cf-dev-sandbox: one persistent Linux sandbox per key, for a Hermes terminal backend.
 *
 * Each key is a Durable Object that owns one container (durable_object scheduling policy). The
 * container keeps its files across stops with Container snapshots: an idle sandbox is saved and
 * stopped, and the next command starts a new instance from the snapshot. Snapshots expire 30 days
 * after they are created or last restored, so a sandbox nobody uses is woken briefly before then.
 *
 * Endpoints (header X-Sandbox-Key names the sandbox):
 *   POST /exec    {command, timeout_s?, stdin?} -> {stdout, stderr, exit_code}
 *   GET  /home    -> {home}
 *   GET  /status  -> lifecycle state, no command output
 *   POST /reset   discard the snapshot and stop: the next command starts from the image
 *   GET  /pty     WebSocket: an interactive shell. Query cols, rows, cwd. Binary frames are the
 *                 terminal's bytes both ways; text frames are control: {"resize":[cols,rows]} in,
 *                 {"exit":code} or {"error":message} out, just before the close.
 *
 * Reachability is the caller's job. Deployed with workers_dev: false and no routes, the only way in
 * is a service binding, and the binding owner decides the key. With SANDBOX_TOKEN set, every request
 * must also carry it as a bearer token, for deployments that add a route.
 */
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import {
  CHECK_INTERVAL_MS,
  CHECKPOINT_INTERVAL_MS,
  IDLE_LIMIT_MS,
  INACTIVITY_TIMEOUT_MS,
  KEEPALIVE_HOLD_MS,
  MAX_COMMAND_BYTES,
  MAX_PTY_SESSIONS,
  MAX_STDIN_BYTES,
  PTY_ACTIVE_MS,
  PTY_ACTIVITY_WRITE_MS,
  PTY_DEFAULT_CWD,
  clampTimeout,
  checkpointIntervalMs,
  checkpointMaxDeferMs,
  codeIdleLimitMs,
  decodeCapped,
  keepaliveDue,
  leaseView,
  nextLease,
  parseLeaseHours,
  ptyControl,
  ptyCwd,
  ptySize,
  sameSecret,
  shouldCheckpoint,
  validKey,
  wakeBlockReason,
} from "./schedule";
import {
  HUB_ASSETS_VERSION,
  HUB_RELAY_JS_B64,
  KANBAN_API_MD_B64,
  KANBAN_MCP_JS_B64,
  KANBAN_SKILL_MD_B64,
} from "./hub-assets";
import {
  TTL_EXT_JS_B64,
  TTL_EXT_PACKAGE_JSON_B64,
  TTL_EXT_VERSION,
} from "./ttl-extension";

export interface Env {
  DEV_SANDBOX: DurableObjectNamespace<DevSandbox>;
  /** Optional. When set, requests must send `Authorization: Bearer <token>`. */
  SANDBOX_TOKEN?: string;
  /** "false" blocks outbound Internet from the sandbox. Default true. */
  ENABLE_INTERNET?: string;
  /** Instance size: lite, basic, standard-1 ... standard-4. Default lite. */
  SANDBOX_INSTANCE?: string;
  /** Optional Workers VPC Service binding for a private inference endpoint. */
  LOCAL_INFERENCE?: Fetcher;
  /** Optional Service binding to cf-ai-proxy for curated AI Gateway access. */
  AI_PROXY?: Fetcher;
  /** Intercepted HTTPS hostname for AI_PROXY (default cf-aig-proxy.dev). */
  AI_PROXY_HOSTNAME?: string;
  /** Optional Service binding to agent-flare's `KanbanGateway` entrypoint. */
  AGENT_FLARE?: Fetcher;
  /** Intercepted HTTPS hostname for Hermes Kanban bridge (default hermes-kanban.dev). */
  HERMES_KANBAN_HOSTNAME?: string;
  /** Optional idle timeout in minutes when VS Code or agy --hub is active (default 60). */
  CODE_IDLE_MINUTES?: string;
  /** Optional background checkpoint snapshot interval in minutes (default 15). */
  CHECKPOINT_INTERVAL_MINUTES?: string;
  /** Optional maximum checkpoint deferral in minutes during active UI use (default 60). */
  CHECKPOINT_MAX_DEFER_MINUTES?: string;
  /** Optional public hostname for code-server (e.g. code-dev.hermes-test.app). */
  CODE_HOSTNAME?: string;
}

const EMAIL_RE = /^[^\s@<>"']{1,128}@[^\s@<>"']{1,128}$/;
const CODE_HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;

/**
 * Fake hostname the container uses to reach the private inference endpoint. The
 * outbound intercept registered on the container routes it to the VPC Service
 * binding, which carries the real host/port.
 */
const LOCAL_INFERENCE_INTERNAL_HOST = "local-inference.internal";
const DEFAULT_AI_PROXY_HOSTNAME = "cf-aig-proxy.dev";
const DEFAULT_HERMES_KANBAN_HOSTNAME = "hermes-kanban.dev";
const SANDBOX_CTL_INTERNAL_HOST = "sandbox-ctl.internal";
const CODE_PORT = 3000;
const AGY_HUB_PORT = 4400;
const AGY_RELAY_PORT = 4401;
const AGY_VERSION = "1.6.4";
const AGY_MIN_VERSION = "1.6.2";
const AGY_TARBALL_URL =
  "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4-4620199824064512/linux-x64/cli_linux_x64.tar.gz";
const AGY_TARBALL_SHA512 =
  "ec5844c3130cd78b9ccdb10ec9bf6f6ec960933b4cc3efe7c23c6a80b4635591d2a4b3cc9d8e25c5afe0b60adddca3452cbea67112bade42f09240ad5e1d3272";
const CODE_SERVER_VERSION = "4.151.0";
const CODE_SERVER_TARBALL_URL = `https://github.com/coder/code-server/releases/download/v${CODE_SERVER_VERSION}/code-server-${CODE_SERVER_VERSION}-linux-amd64.tar.gz`;
export const CODE_SERVER_TARBALL_SHA256 = "91df6a8166151ff511b353a9e6b55eb07ac510c72f22d1ec2b6283e97a3bdd1a";
const CODE_USER_DATA_DIR = "/root/.local/share/code-server";
const CODE_EXTENSIONS_DIR = "/root/.local/share/code-server/extensions";
const ANTIGRAVITY_EXT_ID = "Google.google-antigravity";

export interface AiProxyGatewayProps {
  sub: string;
  email?: string;
}

/**
 * Outbound HTTP intercept gateway for `http://ai.internal/v1` from inside DevSandbox.
 * Strips container-supplied auth/identity headers and stamps verified `X-AF-User`,
 * optional `X-AF-User-Label`, and `X-AF-Surface: vscode`.
 */
export class AiProxyGateway extends WorkerEntrypoint<Env, AiProxyGatewayProps> {
  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith("/v1/")) {
      return json({ error: "forbidden path" }, 403);
    }
    if (!this.env.AI_PROXY) {
      return json({ error: "AI_PROXY is not bound" }, 503);
    }
    const headers = new Headers(request.headers);
    for (const name of [...headers.keys()]) {
      const lower = name.toLowerCase();
      if (
        lower === "authorization" ||
        lower === "cookie" ||
        lower.startsWith("x-af-") ||
        lower.startsWith("cf-access-") ||
        lower.startsWith("x-sandbox-")
      ) {
        headers.delete(name);
      }
    }
    headers.set("X-AF-User", this.ctx.props.sub);
    if (this.ctx.props.email) {
      headers.set("X-AF-User-Label", this.ctx.props.email);
    }
    headers.set("X-AF-Surface", "vscode");
    return this.env.AI_PROXY.fetch(new Request(request, { headers }));
  }
}

export interface SandboxControlGatewayProps {
  sandboxKey: string;
}

const SANDBOX_CTL_ROUTES = new Map<string, string>([
  ["/__af/code/status", "/status"],
  ["/__af/code/activity", "/code/activity"],
  ["/__af/code/lease", "/code/lease"],
  ["/__af/code/stop", "/code/stop"],
  ["/__af/code/wake", "/code/wake"],
]);

/**
 * Outbound HTTP intercept gateway for `http://sandbox-ctl.internal` from inside DevSandbox.
 * Allows the in-container `af-sandbox-ttl` VS Code extension to reach this sandbox's DO
 * control endpoints without Cloudflare Access cookies.
 */
export class SandboxControlGateway extends WorkerEntrypoint<Env, SandboxControlGatewayProps> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const mappedPath = SANDBOX_CTL_ROUTES.get(url.pathname);
    if (!mappedPath) {
      return json({ error: "not found" }, 404);
    }
    const targetUrl = new URL(url.toString());
    targetUrl.pathname = mappedPath;
    const headers = new Headers(request.headers);
    headers.set("X-Sandbox-Key", this.ctx.props.sandboxKey);
    return this.env.DEV_SANDBOX.getByName(this.ctx.props.sandboxKey).fetch(
      new Request(targetUrl.toString(), {
        method: request.method,
        headers,
        body: request.body,
        ...(request.body ? { duplex: "half" } : {}),
      } as RequestInit),
    );
  }
}

export interface KanbanProxyGatewayProps {
  sandboxKey: string;
  userSub?: string;
}

/**
 * Outbound HTTPS intercept gateway for `https://hermes-kanban.dev` from inside DevSandbox.
 * Strips untrusted container headers, stamps `X-AF-User-Sub` from DO-trusted props (falling
 * back to an internal DO read if the container booted before `userSub` was persisted), and
 * forwards to `AGENT_FLARE` (bound to `dev-agent-flare`'s `KanbanGateway` entrypoint).
 */
export class KanbanProxyGateway extends WorkerEntrypoint<Env, KanbanProxyGatewayProps> {
  async fetch(request: Request): Promise<Response> {
    if (!this.env.AGENT_FLARE) {
      return json({ error: "AGENT_FLARE is not bound" }, 503);
    }
    let userSub = this.ctx.props.userSub?.trim() || "";
    if (!userSub && validKey(this.ctx.props.sandboxKey)) {
      const lookup = await this.env.DEV_SANDBOX.getByName(this.ctx.props.sandboxKey).fetch(
        new Request("https://dev-sandbox.internal/_internal/user-sub", {
          headers: { "X-Sandbox-Key": this.ctx.props.sandboxKey },
        }),
      );
      if (lookup.ok) {
        const data = (await lookup.json().catch(() => null)) as { userSub?: string } | null;
        if (typeof data?.userSub === "string") userSub = data.userSub.trim();
      }
    }
    if (!userSub) {
      return json({ error: "sandbox has no user identity" }, 500);
    }
    const headers = new Headers(request.headers);
    for (const name of [...headers.keys()]) {
      const lower = name.toLowerCase();
      if (
        lower === "authorization" ||
        lower === "cookie" ||
        lower === "cf-container-target-port" ||
        lower.startsWith("x-af-") ||
        lower.startsWith("cf-access-") ||
        lower.startsWith("x-sandbox-")
      ) {
        headers.delete(name);
      }
    }
    headers.set("X-AF-User-Sub", userSub);
    return this.env.AGENT_FLARE.fetch(
      new Request(request.url, {
        method: request.method,
        headers,
        body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
        ...(request.body && request.method !== "GET" && request.method !== "HEAD" ? { duplex: "half" } : {}),
      } as RequestInit),
    );
  }
}

/** Durable Object storage. Times are epoch milliseconds. */
interface State {
  snapshotId?: string;
  /** When the snapshot was created or last restored: its 30 days run from here. */
  snapshotAnchor?: number;
  /** When the files on disk last matched the snapshot (saved, or restored). */
  savedAt?: number;
  lastActivity?: number;
  lastCodeActivity?: number;
  /** Set while a keep-alive wake is running: stop at this time unless someone used it. */
  keepaliveUntil?: number;
  /** Epoch ms when a manual keep-awake lease expires. */
  leaseUntil?: number;
  lastTapAt?: number;
  /** True after an idle or user stop: background/WS requests cannot auto-wake. */
  parked?: boolean;
  /** Why the sandbox was parked (shown to the browser sleep screen). */
  parkedReason?: "idle" | "user-stop";
  /** True once code-server has been started in the current container instance. */
  codeRunning?: boolean;
  /** True once agy --hub + relay have been started in the current container instance. */
  hubRunning?: boolean;
  /** Default-deny flag synced from X-Sandbox-Antigravity-Allowed header. */
  antigravityAllowed?: boolean;
  /** Sandbox key (from X-Sandbox-Key) used as X-AF-User for ai.internal. */
  sandboxKey?: string;
  /** Verified Access subject (from X-Sandbox-User-Sub) used by KanbanProxyGateway. */
  userSub?: string;
  /** Verified Access email (from X-Sandbox-User-Email) forwarded as X-AF-User-Label. */
  userEmail?: string;
  /** Public code-server hostname (from X-Sandbox-Code-Hostname) for AGY_ALLOWED_DOMAINS. */
  codeHostname?: string;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

type Instance = NonNullable<ContainerStartupOptions["instance"]>;

/** One open interactive shell. */
interface PtySession {
  socket: WebSocket;
  /** Names the shell's pid file in the container. */
  id: string;
  proc: ExecProcess;
  lastTraffic: number;
}

// The shell notes its own pid, which is the only name the hangup below can find it by. It falls back
// to the workspace when its folder is gone, so a stale tab still opens.
const PTY_RUN = "/run/sandbox-pty";
// The image's prompt names the host, which here is a 64-character container id. Once the shell's
// own files have run, a prompt still of that form becomes `sandbox:/workspace# `; one the user set is kept.
const PTY_PROMPT = `'case $PS1 in *"\\u@\\h"*) PS1="sandbox:\\w\\\\$ ";; esac; unset PROMPT_COMMAND'`;
const PTY_SCRIPT = `mkdir -p ${PTY_RUN} && echo $$ > ${PTY_RUN}/"$2"; cd -- "$1" 2>/dev/null || cd ${PTY_DEFAULT_CWD} 2>/dev/null; export TERM=xterm-256color; export PROMPT_COMMAND=${PTY_PROMPT}; exec bash -l`;
// Hang up everything on the shell's terminal, as a real terminal closing does (the shell leads its
// session, so the session is its pid), then make sure of the shell itself: a bash waiting on a
// command doesn't act on a hangup until that command ends.
const PTY_HANGUP = `f=${PTY_RUN}/"$1"; pid=$(cat "$f" 2>/dev/null); rm -f "$f"; [ -n "$pid" ] || exit 0; pkill -HUP -s "$pid"; sleep 1; kill -KILL "$pid" 2>/dev/null; true`;

export class DevSandbox extends DurableObject<Env> {
  private queue: Promise<unknown> = Promise.resolve();
  /** Commands in flight, counted before they wait for the lock, so a save never stops one. */
  private busy = 0;
  /** Open interactive shells. They live in memory only: a Durable Object restart closes them. */
  private ptys = new Set<PtySession>();
  private ptyActivityWritten = 0;
  /** True once ensureCodeServer() has verified code-server & af-sandbox-ttl in this DO instance. */
  private codeEnsured = false;
  /** True when code-server config headers changed or a fresh container booted. */
  private codeConfigDirty = false;
  /** In-memory timestamp of the most recent code-server or agy-hub proxy request (never persisted). */
  private lastProxyTraffic = 0;
  /** True once ensureAgyHub() has verified agy --hub & relay in this DO instance. */
  private hubEnsured = false;
  /** True while an idle or user-requested save+destroy sequence is in flight. */
  private stopping = false;

  /** A command is in flight, or someone is typing in or reading from a shell. */
  private inUse(now = Date.now()): boolean {
    if (this.busy > 0) return true;
    for (const session of this.ptys) if (now - session.lastTraffic < PTY_ACTIVE_MS) return true;
    return false;
  }

  /** Close every shell: the instance under them is going away. */
  private closePtys(reason: string): void {
    for (const session of [...this.ptys]) this.endPty(session, { error: reason });
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // The inactivity timeout and outbound-intercept registrations don't survive a Durable
    // Object restart: re-apply both while the container keeps running.
    const container = ctx.container;
    if (container?.running) {
      void ctx.blockConcurrencyWhile(async () => {
        await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
        await this.registerLocalInferenceIntercept();
        await this.registerAiProxyIntercept();
        await this.registerKanbanIntercept();
        await this.registerSandboxControlIntercept();
        const s = await this.state();
        console.log(
          JSON.stringify({
            event: "do.resume",
            codeRunning: Boolean(s.codeRunning),
            hubRunning: Boolean(s.hubRunning),
            parked: Boolean(s.parked),
          }),
        );
      });
    }
  }

  // --- state -------------------------------------------------------------------------------------

  /**
   * Registers the outbound intercept for the private inference endpoint. Fail-soft: an
   * unavailable or failing intercept surface must not prevent the sandbox from booting.
   */
  private async registerLocalInferenceIntercept(): Promise<void> {
    const binding = this.env.LOCAL_INFERENCE;
    if (!binding) return;
    const container = this.ctx.container;
    if (!container || typeof container.interceptOutboundHttp !== "function") {
      console.warn("[cf-dev-sandbox] container intercept surface unavailable");
      return;
    }
    try {
      await container.interceptOutboundHttp(LOCAL_INFERENCE_INTERNAL_HOST, binding);
    } catch (err) {
      console.warn(`[cf-dev-sandbox] local inference intercept failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private get aiProxyHostname(): string {
    return (this.env.AI_PROXY_HOSTNAME || DEFAULT_AI_PROXY_HOSTNAME).trim() || DEFAULT_AI_PROXY_HOSTNAME;
  }

  private get hermesKanbanHostname(): string {
    return (this.env.HERMES_KANBAN_HOSTNAME || DEFAULT_HERMES_KANBAN_HOSTNAME).trim() || DEFAULT_HERMES_KANBAN_HOSTNAME;
  }

  /**
   * Registers the HTTPS outbound intercept for `HERMES_KANBAN_HOSTNAME` (default
   * `hermes-kanban.dev`), routing through `KanbanProxyGateway` -> `AGENT_FLARE` (`KanbanGateway`).
   * Must be registered before `container.start()`. Fail-soft.
   */
  private async registerKanbanIntercept(): Promise<void> {
    if (!this.env.AGENT_FLARE) return;
    const container = this.ctx.container;
    if (!container || typeof container.interceptOutboundHttps !== "function") {
      console.warn("[cf-dev-sandbox] container HTTPS intercept surface unavailable for kanban");
      return;
    }
    try {
      const s = await this.state();
      const sandboxKey = s.sandboxKey || this.ctx.id?.name || null;
      if (!validKey(sandboxKey)) {
        console.warn("[cf-dev-sandbox] skipping kanban intercept: no valid sandbox identity");
        return;
      }
      const exportsObj = (
        this.ctx as unknown as {
          exports?: { KanbanProxyGateway?: (opts: { props: KanbanProxyGatewayProps }) => Fetcher };
        }
      ).exports;
      if (!exportsObj?.KanbanProxyGateway) {
        console.warn("[cf-dev-sandbox] skipping kanban intercept: KanbanProxyGateway export unavailable");
        return;
      }
      await container.interceptOutboundHttps(
        this.hermesKanbanHostname,
        exportsObj.KanbanProxyGateway({
          props: { sandboxKey, ...(s.userSub ? { userSub: s.userSub } : {}) },
        }),
      );
    } catch (err) {
      console.warn(`[cf-dev-sandbox] kanban intercept failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Registers the HTTPS outbound intercept for `AI_PROXY_HOSTNAME` (default `cf-aig-proxy.dev`),
   * routing through `AiProxyGateway` so `X-AF-User` and `X-AF-Surface: vscode` are stamped
   * outside the container. Must be registered before `container.start()`. Fail-soft.
   */
  private async registerAiProxyIntercept(): Promise<void> {
    if (!this.env.AI_PROXY) return;
    const container = this.ctx.container;
    if (!container || typeof container.interceptOutboundHttps !== "function") {
      console.warn("[cf-dev-sandbox] container HTTPS intercept surface unavailable");
      return;
    }
    try {
      const s = await this.state();
      const sub = s.sandboxKey || this.ctx.id?.name || null;
      if (!validKey(sub)) {
        console.warn("[cf-dev-sandbox] skipping ai proxy intercept: no valid sandbox identity");
        return;
      }
      const exportsObj = (
        this.ctx as unknown as {
          exports?: { AiProxyGateway?: (opts: { props: AiProxyGatewayProps }) => Fetcher };
        }
      ).exports;
      if (!exportsObj?.AiProxyGateway) {
        console.warn("[cf-dev-sandbox] skipping ai proxy intercept: AiProxyGateway export unavailable");
        return;
      }
      await container.interceptOutboundHttps(
        this.aiProxyHostname,
        exportsObj.AiProxyGateway({
          props: { sub, ...(s.userEmail ? { email: s.userEmail } : {}) },
        }),
      );
    } catch (err) {
      console.warn(`[cf-dev-sandbox] ai proxy intercept failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Registers the outbound intercept for `sandbox-ctl.internal`, routing `af-sandbox-ttl`
   * extension requests back to this Durable Object's control endpoints. Fail-soft.
   */
  private async registerSandboxControlIntercept(): Promise<void> {
    const container = this.ctx.container;
    if (!container || typeof container.interceptOutboundHttp !== "function") {
      return;
    }
    try {
      const s = await this.state();
      const sandboxKey = s.sandboxKey || this.ctx.id?.name || null;
      if (!validKey(sandboxKey)) {
        console.warn("[cf-dev-sandbox] skipping sandbox control intercept: no valid sandbox identity");
        return;
      }
      const exportsObj = (
        this.ctx as unknown as {
          exports?: { SandboxControlGateway?: (opts: { props: SandboxControlGatewayProps }) => Fetcher };
        }
      ).exports;
      if (!exportsObj?.SandboxControlGateway) return;
      await container.interceptOutboundHttp(
        SANDBOX_CTL_INTERNAL_HOST,
        exportsObj.SandboxControlGateway({ props: { sandboxKey } }),
      );
    } catch (err) {
      console.warn(
        `[cf-dev-sandbox] sandbox control intercept failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async state(): Promise<State> {
    const entries = await this.ctx.storage.get<number | string | boolean>([
      "snapshotId",
      "snapshotAnchor",
      "savedAt",
      "lastActivity",
      "lastCodeActivity",
      "keepaliveUntil",
      "leaseUntil",
      "lastTapAt",
      "parked",
      "parkedReason",
      "codeRunning",
      "hubRunning",
      "antigravityAllowed",
      "sandboxKey",
      "userSub",
      "userEmail",
      "codeHostname",
    ]);
    return Object.fromEntries(entries) as State;
  }

  /**
   * Shell snippet that materializes/upgrades the agy hub relay, thin kanban MCP server,
   * global `hermes-kanban` Antigravity skill, and idempotently merges `mcp_config.json`.
   * Safe to run on both fresh images and older snapshots without touching /workspace data.
   */
  private kanbanAssetsScript(): string {
    return [
      'hub_assets_dir="/usr/local/lib/af-hub"',
      'skill_dir="/root/.gemini/config/skills/hermes-kanban"',
      `hub_assets_ver="${HUB_ASSETS_VERSION}"`,
      'if [ "$(cat "$hub_assets_dir/.af-version" 2>/dev/null || true)" != "$hub_assets_ver" ] || [ ! -f "$hub_assets_dir/af-agy-hub-relay.mjs" ] || [ ! -f "$hub_assets_dir/af-hermes-kanban-mcp.mjs" ] || [ ! -f "$skill_dir/SKILL.md" ] || [ ! -f "$skill_dir/references/api.md" ]; then',
      '  mkdir -p "$hub_assets_dir" "$skill_dir/references"',
      `  printf '%s' '${HUB_RELAY_JS_B64}' | base64 -d > "$hub_assets_dir/af-agy-hub-relay.mjs"`,
      `  printf '%s' '${KANBAN_MCP_JS_B64}' | base64 -d > "$hub_assets_dir/af-hermes-kanban-mcp.mjs"`,
      `  printf '%s' '${KANBAN_SKILL_MD_B64}' | base64 -d > "$skill_dir/SKILL.md"`,
      `  printf '%s' '${KANBAN_API_MD_B64}' | base64 -d > "$skill_dir/references/api.md"`,
      '  chmod 0755 "$hub_assets_dir/af-agy-hub-relay.mjs" "$hub_assets_dir/af-hermes-kanban-mcp.mjs"',
      '  printf \'%s\\n\' "$hub_assets_ver" > "$hub_assets_dir/.af-version"',
      "fi",
      `node -e 'const fs=require("fs"),p="/root/.gemini/config/mcp_config.json";let cfg={};try{const raw=fs.readFileSync(p,"utf8").trim();if(raw)cfg=JSON.parse(raw);}catch{}if(!cfg.mcpServers||typeof cfg.mcpServers!=="object")cfg.mcpServers={};const cur=cfg.mcpServers["hermes-kanban"];const want={command:"node",args:["/usr/local/lib/af-hub/af-hermes-kanban-mcp.mjs"],env:{HERMES_KANBAN_HOSTNAME:${JSON.stringify(this.hermesKanbanHostname)}}};if(JSON.stringify(cur)!==JSON.stringify(want)){cfg.mcpServers["hermes-kanban"]=want;fs.mkdirSync("/root/.gemini/config",{recursive:true});fs.writeFileSync(p,JSON.stringify(cfg,null,2)+"\\n");}'`,
    ].join("\n");
  }

  private get container(): Container {
    const container = this.ctx.container;
    if (!container) throw new Error("no container is configured for DevSandbox");
    return container;
  }

  /** Start, save and stop run one at a time. */
  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.catch(() => {});
    return result;
  }

  /** Set the alarm to `at` unless one is already due sooner. */
  private async alarmBy(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  /**
   * Refreshes the system CA trust store from Cloudflare's ephemeral outbound-HTTPS CA mount
   * on every boot/restore (snapshots persist /usr/local/share/ca-certificates/). Works even on
   * older snapshots that predate /usr/local/bin/trust-cf-ca.sh. Fail-soft.
   */
  private async trustCloudflareCa(): Promise<void> {
    const container = this.ctx.container;
    if (!container || typeof container.exec !== "function") return;
    try {
      const caScript = [
        "if [ ! -f /usr/local/bin/trust-cf-ca.sh ]; then",
        "  mkdir -p /usr/local/bin /usr/local/share/ca-certificates",
        "  printf '#!/bin/sh\\nif [ -s /etc/cloudflare/certs/cloudflare-containers-ca.crt ]; then\\n  mkdir -p /usr/local/share/ca-certificates\\n  cp /etc/cloudflare/certs/cloudflare-containers-ca.crt /usr/local/share/ca-certificates/cloudflare-container.crt\\n  update-ca-certificates >/dev/null 2>&1 || true\\nfi\\n' > /usr/local/bin/trust-cf-ca.sh",
        "  chmod +x /usr/local/bin/trust-cf-ca.sh",
        "fi",
        "if [ ! -f /etc/profile.d/cf-ca.sh ]; then",
        "  printf 'export NODE_EXTRA_CA_CERTS=/etc/cloudflare/certs/cloudflare-containers-ca.crt\\nexport SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt\\n' > /etc/profile.d/cf-ca.sh",
        "fi",
        "if [ -s /etc/cloudflare/certs/cloudflare-containers-ca.crt ]; then",
        "  mkdir -p /usr/local/share/ca-certificates",
        "  cp /etc/cloudflare/certs/cloudflare-containers-ca.crt /usr/local/share/ca-certificates/cloudflare-container.crt",
        "  update-ca-certificates >/dev/null 2>&1 || true",
        "fi",
      ].join("\n");
      const proc = await container.exec(["sh", "-c", caScript]);
      await proc.output();
    } catch (err) {
      console.warn(`[cf-dev-sandbox] trust-cf-ca failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // --- lifecycle ---------------------------------------------------------------------------------
  /** Start the instance from the snapshot, or from the image when there is none. */
  private async boot(): Promise<void> {
    const container = this.container;
    if (container.running) return;
    const { snapshotId } = await this.state();
    const now = Date.now();
    // Register outbound intercepts (especially interceptOutboundHttps) BEFORE container.start().
    await this.registerLocalInferenceIntercept();
    await this.registerAiProxyIntercept();
    await this.registerKanbanIntercept();
    await this.registerSandboxControlIntercept();
    container.start({
      ...(snapshotId ? { containerSnapshot: { id: snapshotId } } : { image: container.images.sandbox }),
      entrypoint: ["sleep", "infinity"],
      enableInternet: this.env.ENABLE_INTERNET !== "false",
      instance: (this.env.SANDBOX_INSTANCE || "lite") as Instance,
    });
    // A restore resets the snapshot's 30 days. With no snapshot, nothing is on disk worth saving yet.
    this.codeEnsured = false;
    this.codeConfigDirty = false;
    this.hubEnsured = false;
    await this.ctx.storage.put(
      snapshotId
        ? { snapshotAnchor: now, savedAt: now, codeRunning: false, hubRunning: false }
        : { savedAt: now, codeRunning: false, hubRunning: false },
    );
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    await this.trustCloudflareCa();
  }

  private async ensureRunning(): Promise<Container> {
    await this.exclusive(async () => {
      await this.boot();
      // Real use ends a keep-alive wake and clears parked: the sandbox now follows the idle rules.
      await this.ctx.storage.delete("keepaliveUntil");
      await this.ctx.storage.delete("parked");
      await this.ctx.storage.delete("parkedReason");
      await this.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    });
    await this.alarmBy(Date.now() + CHECK_INTERVAL_MS);
    return this.container;
  }

  /**
   * Lazy-starts coder/code-server on port 3000, serialized via exclusive().
   * Includes a one-time zero-data-loss in-place upgrade for older snapshots that
   * predate /opt/code-server (removing legacy openvscode-server files without touching /workspace).
   */
  private async ensureCodeServer(force = false): Promise<Container> {
    await this.exclusive(async () => {
      if (!force && this.ctx.container?.running && this.codeEnsured && !this.codeConfigDirty) return;
      await this.boot();
      await this.ctx.storage.delete("keepaliveUntil");
      await this.ctx.storage.delete("parked");
      await this.ctx.storage.delete("parkedReason");
      await this.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);

      const sBefore = await this.state();
      const rawCodeHost = (sBefore.codeHostname || this.env.CODE_HOSTNAME || "").trim().toLowerCase();
      const codeHost = CODE_HOST_RE.test(rawCodeHost) ? rawCodeHost : "";
      const agyAllowed = sBefore.antigravityAllowed === true;
      const agyAllowedDomains = codeHost || "";

      const script = [
        "set -euo pipefail",
        // Kill processes referencing a prefix without ever matching this `bash -lc` script itself.
        `kill_prefix() { node -e 'const fs=require("fs"),prefix=process.argv[1],skip=new Set([String(process.pid),String(process.ppid)]);for(const e of fs.readdirSync("/proc")){if(!/^\\d+$/.test(e)||skip.has(e))continue;try{const a=fs.readFileSync("/proc/"+e+"/cmdline","utf8").split("\\0").filter(Boolean);if(!a.length||a.includes("-c")||a.includes("-lc")||a.includes("-e"))continue;if(a.some((s)=>s.startsWith(prefix))){try{process.kill(Number(e),"SIGTERM")}catch{}}}catch{}}' "$1"; }`,
        `code_has_flag() { node -e 'const fs=require("fs"),prefix=process.argv[1],flag=process.argv[2],skip=new Set([String(process.pid),String(process.ppid)]);let ok=false;for(const e of fs.readdirSync("/proc")){if(!/^\\d+$/.test(e)||skip.has(e))continue;try{const a=fs.readFileSync("/proc/"+e+"/cmdline","utf8").split("\\0").filter(Boolean);if(!a.length||a.includes("-c")||a.includes("-lc")||a.includes("-e"))continue;if(a.some((s)=>s.startsWith(prefix))&&a.includes(flag)){ok=true;break}}catch{}}process.exit(ok?0:1)' "/opt/code-server/" "$1"; }`,
        `code_has_env() { node -e 'const fs=require("fs"),prefix=process.argv[1],entry=process.argv[2],skip=new Set([String(process.pid),String(process.ppid)]);let ok=false;for(const e of fs.readdirSync("/proc")){if(!/^\\d+$/.test(e)||skip.has(e))continue;try{const a=fs.readFileSync("/proc/"+e+"/cmdline","utf8").split("\\0").filter(Boolean);if(!a.length||a.includes("-c")||a.includes("-lc")||a.includes("-e"))continue;if(!a.some((s)=>s.startsWith(prefix)))continue;const envs=fs.readFileSync("/proc/"+e+"/environ","utf8").split("\\0");if(envs.includes(entry)){ok=true;break}}catch{}}process.exit(ok?0:1)' "/opt/code-server/" "$1"; }`,
        `code_has_env_prefix() { node -e 'const fs=require("fs"),prefix=process.argv[1],envPrefix=process.argv[2],skip=new Set([String(process.pid),String(process.ppid)]);let ok=false;for(const e of fs.readdirSync("/proc")){if(!/^\\d+$/.test(e)||skip.has(e))continue;try{const a=fs.readFileSync("/proc/"+e+"/cmdline","utf8").split("\\0").filter(Boolean);if(!a.length||a.includes("-c")||a.includes("-lc")||a.includes("-e"))continue;if(!a.some((s)=>s.startsWith(prefix)))continue;const envs=fs.readFileSync("/proc/"+e+"/environ","utf8").split("\\0");if(envs.some((v)=>v.startsWith(envPrefix))){ok=true;break}}catch{}}process.exit(ok?0:1)' "/opt/code-server/" "$1"; }`,
        "if [ -d /opt/openvscode-server ] || [ -d /root/.openvscode-server ]; then",
        "  kill_prefix '/opt/openvscode-server/'",
        "  sleep 0.5",
        "  rm -rf /opt/openvscode-server /root/.openvscode-server",
        "fi",
        `cs_ver="${CODE_SERVER_VERSION}"`,
        `installed_ver="$(cat /opt/code-server/.af-version 2>/dev/null || true)"`,
        'if [ ! -x /opt/code-server/bin/code-server ] || [ "$installed_ver" != "$cs_ver" ]; then',
        "  kill_prefix '/opt/code-server/'",
        "  rm -rf /opt/code-server",
        `  mkdir -p /opt/code-server "${CODE_USER_DATA_DIR}/User" "${CODE_USER_DATA_DIR}/Machine" "${CODE_EXTENSIONS_DIR}"`,
        `  (trap 'rm -f /tmp/code-server.tar.gz' EXIT; curl -fsSL -o /tmp/code-server.tar.gz "${CODE_SERVER_TARBALL_URL}" && printf '%s  /tmp/code-server.tar.gz\\n' "${CODE_SERVER_TARBALL_SHA256}" | sha256sum -c - && tar -xzf /tmp/code-server.tar.gz -C /opt/code-server --strip-components=1)`,
        "  test -x /opt/code-server/bin/code-server",
        '  printf \'%s\\n\' "$cs_ver" > /opt/code-server/.af-version',
        "  if [ ! -f /etc/profile.d/ai-proxy.sh ]; then",
        `    printf 'export OPENAI_BASE_URL=https://${this.aiProxyHostname}/v1\\nexport OPENAI_API_KEY=sandbox-proxy\\n' > /etc/profile.d/ai-proxy.sh`,
        "  fi",
        "fi",
        `mkdir -p "${CODE_USER_DATA_DIR}/User" "${CODE_USER_DATA_DIR}/Machine" "${CODE_EXTENSIONS_DIR}"`,
        `settings_changed="$(node -e 'const fs=require("fs");const defs={"workbench.colorTheme":"Default Dark Modern","security.workspace.trust.enabled":false,"chat.editor.preferCopilotHarness":false,"chat.defaultToCopilotHarness":false,"chat.editor.localAgent.enabled":true,"chat.byokUtilityModelDefault":"mainAgent","search.exclude":{"**/.secrets/**":true,"**/node_modules/**":true},"files.watcherExclude":{"**/.secrets/**":true,"**/node_modules/**":true}};let any=false;for(const p of ["${CODE_USER_DATA_DIR}/User/settings.json","${CODE_USER_DATA_DIR}/Machine/settings.json"]){let s={};try{s=JSON.parse(fs.readFileSync(p,"utf8"))}catch{}let changed=false;for(const [k,v] of Object.entries(defs)){if(s[k]===undefined){s[k]=v;changed=true}}if(changed){fs.writeFileSync(p,JSON.stringify(s,null,2)+"\\n");any=true}}console.log(any?"1":"0")')"`,
        ...(agyAllowed
          ? [
              `if ! ls -d "${CODE_EXTENSIONS_DIR}"/google.google-antigravity-* >/dev/null 2>&1; then`,
              `  /opt/code-server/bin/code-server --user-data-dir "${CODE_USER_DATA_DIR}" --extensions-dir "${CODE_EXTENSIONS_DIR}" --install-extension "${ANTIGRAVITY_EXT_ID}" || true`,
              "fi",
            ]
          : []),
        'ext_dir="/opt/code-server/lib/vscode/extensions/af-sandbox-ttl"',
        `ext_ver="${TTL_EXT_VERSION}"`,
        "ext_changed=0",
        'if [ "$(cat "$ext_dir/.af-version" 2>/dev/null || true)" != "$ext_ver" ] || [ ! -f "$ext_dir/extension.js" ] || [ ! -f "$ext_dir/package.json" ]; then',
        '  mkdir -p "$ext_dir"',
        `  printf '%s' '${TTL_EXT_PACKAGE_JSON_B64}' | base64 -d > "$ext_dir/package.json"`,
        `  printf '%s' '${TTL_EXT_JS_B64}' | base64 -d > "$ext_dir/extension.js"`,
        '  printf \'%s\\n\' "$ext_ver" > "$ext_dir/.af-version"',
        "  ext_changed=1",
        "fi",
        "ca_changed=0",
        "if [ ! -f /usr/local/bin/trust-cf-ca.sh ]; then",
        "  mkdir -p /usr/local/bin /usr/local/share/ca-certificates",
        "  printf '#!/bin/sh\\nif [ -s /etc/cloudflare/certs/cloudflare-containers-ca.crt ]; then\\n  mkdir -p /usr/local/share/ca-certificates\\n  cp /etc/cloudflare/certs/cloudflare-containers-ca.crt /usr/local/share/ca-certificates/cloudflare-container.crt\\n  update-ca-certificates >/dev/null 2>&1 || true\\nfi\\n' > /usr/local/bin/trust-cf-ca.sh",
        "  chmod +x /usr/local/bin/trust-cf-ca.sh",
        "fi",
        "if [ ! -f /etc/profile.d/cf-ca.sh ]; then",
        "  printf 'export NODE_EXTRA_CA_CERTS=/etc/cloudflare/certs/cloudflare-containers-ca.crt\\nexport SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt\\n' > /etc/profile.d/cf-ca.sh",
        "fi",
        "if [ -s /etc/cloudflare/certs/cloudflare-containers-ca.crt ]; then",
        "  mkdir -p /usr/local/share/ca-certificates",
        '  ca_line="$(sed -n \'2p\' /etc/cloudflare/certs/cloudflare-containers-ca.crt || true)"',
        '  if [ ! -f /usr/local/share/ca-certificates/cloudflare-container.crt ] || ! cmp -s /etc/cloudflare/certs/cloudflare-containers-ca.crt /usr/local/share/ca-certificates/cloudflare-container.crt || ( [ -n "$ca_line" ] && ! grep -Fq "$ca_line" /etc/ssl/certs/ca-certificates.crt 2>/dev/null ); then',
        "    cp /etc/cloudflare/certs/cloudflare-containers-ca.crt /usr/local/share/ca-certificates/cloudflare-container.crt",
        "    update-ca-certificates >/dev/null 2>&1 || true",
        "    ca_changed=1",
        "  fi",
        "fi",
        `export AF_SANDBOX_RELAY_URL="http://${SANDBOX_CTL_INTERNAL_HOST}"`,
        `export AF_CODE_USER_DATA_DIR="${CODE_USER_DATA_DIR}"`,
        `export AI_PROXY_HOSTNAME="${this.aiProxyHostname}"`,
        `export HERMES_KANBAN_HOSTNAME="${this.hermesKanbanHostname}"`,
        `export NODE_EXTRA_CA_CERTS="/etc/cloudflare/certs/cloudflare-containers-ca.crt"`,
        `export SSL_CERT_FILE="/etc/ssl/certs/ca-certificates.crt"`,
        this.kanbanAssetsScript(),
        `unset VSCODE_PROXY_URI`,
        ...(codeHost
          ? [
              `export AGY_ALLOWED_DOMAINS="${agyAllowedDomains}"`,
            ]
          : []),
        `node -e 'require("/opt/code-server/lib/vscode/extensions/af-sandbox-ttl/extension.js").syncAiModels().catch(()=>{})' || true`,
        `check_port() { node -e "require('net').connect(${CODE_PORT},'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))" 2>/dev/null; }`,
        `mkdir -p "${CODE_USER_DATA_DIR}/User/globalStorage"`,
        `state_db="${CODE_USER_DATA_DIR}/User/globalStorage/state.vscdb"`,
        `state_needs_fix="$(python3 -c 'import json, os, sqlite3, sys; p, allow_agy = sys.argv[1], sys.argv[2] == "1";\nif not os.path.exists(p): print("1"); raise SystemExit(0)\ntry:\n  con = sqlite3.connect(f"file:{p}?mode=ro", uri=True, timeout=2.0)\n  row = con.execute("SELECT value FROM ItemTable WHERE key = ?", ("builtinChatExtensionEnablementMigration",)).fetchone()\n  mig = row[0].decode() if isinstance(row[0], bytes) else str(row[0]) if row else ""\n  drow = con.execute("SELECT value FROM ItemTable WHERE key = ?", ("extensionsIdentifiers/disabled",)).fetchone()\n  con.close()\n  if mig != "true": print("1"); raise SystemExit(0)\n  arr = []\n  if drow:\n    raw = drow[0].decode() if isinstance(drow[0], bytes) else str(drow[0])\n    parsed = json.loads(raw)\n    if isinstance(parsed, list): arr = parsed\n  if any(isinstance(x, dict) and str(x.get("id", "")).lower() == "github.copilot-chat" for x in arr): print("1"); raise SystemExit(0)\n  has_agy_disabled = any(isinstance(x, dict) and str(x.get("id", "")).lower() == "google.google-antigravity" for x in arr)\n  if (not allow_agy and not has_agy_disabled) or (allow_agy and has_agy_disabled): print("1"); raise SystemExit(0)\n  print("0")\nexcept sqlite3.OperationalError as e:\n  msg = str(e).lower()\n  print("0" if ("locked" in msg or "busy" in msg) else "1")\nexcept Exception:\n  print("1")' "$state_db" "${agyAllowed ? "1" : "0"}")"`,
        'code_env_needs_restart=0',
        `if check_port && code_has_env_prefix "VSCODE_PROXY_URI="; then code_env_needs_restart=1; fi`,
        ...(codeHost
          ? [
              `if check_port && ! code_has_env "AGY_ALLOWED_DOMAINS=${agyAllowedDomains}"; then code_env_needs_restart=1; fi`,
            ]
          : []),
        'if check_port && ( [ "$ext_changed" = "1" ] || [ "$settings_changed" = "1" ] || [ "$state_needs_fix" = "1" ] || [ "$ca_changed" = "1" ] || [ "$code_env_needs_restart" = "1" ] || ! code_has_flag "--disable-workspace-trust" ); then',
        "  kill_prefix '/opt/code-server/'",
        "  for i in $(seq 1 20); do",
        "    if ! check_port; then break; fi",
        "    sleep 0.25",
        "  done",
        "fi",
        'if [ "$state_needs_fix" = "1" ]; then',
        `  python3 -c 'import json, sqlite3, sys; p, allow_agy = sys.argv[1], sys.argv[2] == "1"; con = sqlite3.connect(p); con.execute("CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)"); con.execute("INSERT INTO ItemTable (key, value) VALUES (?, ?)", ("builtinChatExtensionEnablementMigration", "true")); drow = con.execute("SELECT value FROM ItemTable WHERE key = ?", ("extensionsIdentifiers/disabled",)).fetchone();\narr = []\nif drow:\n  raw = drow[0].decode() if isinstance(drow[0], bytes) else str(drow[0])\n  try:\n    parsed = json.loads(raw)\n    if isinstance(parsed, list): arr = parsed\n  except Exception:\n    pass\nfiltered = [x for x in arr if not (isinstance(x, dict) and str(x.get("id", "")).lower() in ("github.copilot-chat", "google.google-antigravity"))]\nif not allow_agy:\n  filtered.append({"id": "google.google-antigravity"})\nif filtered != arr:\n  con.execute("INSERT INTO ItemTable (key, value) VALUES (?, ?)", ("extensionsIdentifiers/disabled", json.dumps(filtered, separators=(",", ":"))))\ncon.commit(); con.close()' "$state_db" "${agyAllowed ? "1" : "0"}"`,
        "fi",
        "if ! check_port; then",
        // Intentional tradeoff under Cloudflare Container isolation (workers_dev: false, preview_urls: false,
        // no public routes): --bind-addr 0.0.0.0:3000 is required by getTcpPort(3000), --auth none relies on
        // service-binding-only access, and --disable-workspace-trust lets af-sandbox-ttl and chat extensions
        // run in this isolated single-user container (see commit 0902a08).
        `  nohup /opt/code-server/bin/code-server --bind-addr 0.0.0.0:${CODE_PORT} --auth none --disable-telemetry --disable-update-check --disable-workspace-trust --user-data-dir "${CODE_USER_DATA_DIR}" --extensions-dir "${CODE_EXTENSIONS_DIR}" /workspace >/tmp/code-server.log 2>&1 &`,
        "  for i in $(seq 1 120); do",
        "    if check_port; then exit 0; fi",
        "    sleep 0.25",
        "  done",
        "  echo 'code-server failed to listen on port 3000' >&2",
        "  tail -n 40 /tmp/code-server.log >&2 || true",
        "  exit 1",
        "fi",
      ].join("\n");

      const proc = await this.container.exec(["bash", "-lc", script]);
      const output = await proc.output();
      if (output.exitCode !== 0) {
        const errText = new TextDecoder().decode(output.stderr).trim();
        throw new Error(`failed to start code-server: ${errText || `exit ${output.exitCode}`}`);
      }

      const now = Date.now();
      const s = await this.state();
      this.codeEnsured = true;
      this.codeConfigDirty = false;
      await this.ctx.storage.put({
        codeRunning: true,
        ...(s.lastActivity ? {} : { lastActivity: now }),
        ...(s.lastCodeActivity ? {} : { lastCodeActivity: now }),
      });
    });
    await this.alarmBy(Date.now() + CHECK_INTERVAL_MS);
    return this.container;
  }

  /**
   * Lazy-starts `agy --hub` (127.0.0.1:4400) + `af-agy-hub-relay.mjs` (0.0.0.0:4401).
   * Materializes/upgrades relay, MCP server, skill, and `agy` binary in-place on older snapshots.
   * Captures `#t=<token>` strictly into `/run/af-agy-hub/token` (0600) — never logged.
   */
  private async ensureAgyHub(): Promise<string> {
    let token = "";
    await this.exclusive(async () => {
      await this.boot();
      await this.ctx.storage.delete("keepaliveUntil");
      await this.ctx.storage.delete("parked");
      await this.ctx.storage.delete("parkedReason");
      await this.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);

      const script = [
        "set -euo pipefail",
        `export NODE_EXTRA_CA_CERTS="/etc/cloudflare/certs/cloudflare-containers-ca.crt"`,
        `export SSL_CERT_FILE="/etc/ssl/certs/ca-certificates.crt"`,
        `export AI_PROXY_HOSTNAME="${this.aiProxyHostname}"`,
        `export HERMES_KANBAN_HOSTNAME="${this.hermesKanbanHostname}"`,
        "if [ -s /etc/cloudflare/certs/cloudflare-containers-ca.crt ]; then",
        "  mkdir -p /usr/local/share/ca-certificates",
        "  cp /etc/cloudflare/certs/cloudflare-containers-ca.crt /usr/local/share/ca-certificates/cloudflare-container.crt",
        "  update-ca-certificates >/dev/null 2>&1 || true",
        "fi",
        this.kanbanAssetsScript(),
        // Locate or upgrade agy binary (>= AGY_MIN_VERSION) in-place without losing snapshot data.
        'agy_bin=""',
        'for cand in /usr/local/bin/agy /root/.gemini/bin/agy /root/.local/bin/agy; do',
        '  if [ -x "$cand" ]; then agy_bin="$cand"; break; fi',
        "done",
        `ver_ok() { node -e 'const [a,b]=process.argv.slice(1).map(s=>(s.match(/\\d+/g)||[]).slice(0,3).map(Number));for(let i=0;i<3;i++){if((a[i]||0)!==(b[i]||0))process.exit((a[i]||0)>(b[i]||0)?0:1)}process.exit(0)' -- "$1" "${AGY_MIN_VERSION}"; }`,
        'need_agy=1',
        'if [ -n "$agy_bin" ]; then',
        '  cur_ver="$("$agy_bin" --version 2>/dev/null || true)"',
        '  if ver_ok "$cur_ver"; then need_agy=0; fi',
        "fi",
        'if [ "$need_agy" = "1" ]; then',
        `  (trap 'rm -rf /tmp/agy.tar.gz /tmp/agy-extract' EXIT; mkdir -p /tmp/agy-extract && curl -fsSL -o /tmp/agy.tar.gz "${AGY_TARBALL_URL}" && printf '%s  /tmp/agy.tar.gz\\n' "${AGY_TARBALL_SHA512}" | sha512sum -c - && tar -xzf /tmp/agy.tar.gz -C /tmp/agy-extract && install -m 0755 /tmp/agy-extract/antigravity /usr/local/bin/agy && printf '%s\\n' "${AGY_VERSION}" > /usr/local/bin/.af-agy-version)`,
        '  agy_bin="/usr/local/bin/agy"',
        "fi",
        `check_port() { node -e "require('net').connect(Number(process.argv[1]),'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))" -- "$1" 2>/dev/null; }`,
        `kill_match() { node -e 'const fs=require("fs"),needle=process.argv[1],skip=new Set([String(process.pid),String(process.ppid)]);for(const e of fs.readdirSync("/proc")){if(!/^\\d+$/.test(e)||skip.has(e))continue;try{const a=fs.readFileSync("/proc/"+e+"/cmdline","utf8").split("\\0").filter(Boolean);if(!a.length||a.includes("-c")||a.includes("-lc")||a.includes("-e"))continue;if(a.some((s)=>s.includes(needle))){try{process.kill(Number(e),"SIGTERM")}catch{}}}catch{}}' -- "$1"; }`,
        'tok_file="/run/af-agy-hub/token"',
        'mkdir -p /run/af-agy-hub && chmod 700 /run/af-agy-hub',
        'hub_ok=0',
        `if check_port ${AGY_HUB_PORT} && check_port ${AGY_RELAY_PORT} && [ -s "$tok_file" ]; then hub_ok=1; fi`,
        'if [ "$hub_ok" = "0" ]; then',
        '  kill_match "af-agy-hub-relay.mjs"',
        '  kill_match "--hub-port"',
        '  rm -f "$tok_file"',
        '  for i in $(seq 1 20); do',
        `    if ! check_port ${AGY_HUB_PORT} && ! check_port ${AGY_RELAY_PORT}; then break; fi`,
        "    sleep 0.2",
        "  done",
        // Spawn agy --hub via a tiny Node launcher that extracts #t=<token> into 0600 tok_file and redacts it from logs.
        `  nohup node -e 'const {spawn}=require("child_process"),fs=require("fs");const [bin,tokFile,port]=process.argv.slice(1);const log=fs.openSync("/tmp/af-agy-hub.log","a",0o600);const p=spawn(bin,["--hub","--hub-port",port,"--add-dir","/workspace"],{cwd:"/workspace",stdio:["ignore","pipe","pipe"],env:process.env});const handle=(buf)=>{const s=buf.toString();const m=s.match(/#t=([A-Za-z0-9._~-]+)/);if(m){fs.writeFileSync(tokFile,m[1],{mode:0o600});}fs.writeSync(log,s.replace(/#t=[A-Za-z0-9._~-]+/g,"#t=<REDACTED>"));};p.stdout.on("data",handle);p.stderr.on("data",handle);p.on("exit",code=>process.exit(code??0));process.on("SIGTERM",()=>{try{p.kill("SIGTERM")}catch{}});' -- "$agy_bin" "$tok_file" "${AGY_HUB_PORT}" >/dev/null 2>&1 &`,
        `  nohup env AGY_HUB_PORT=${AGY_HUB_PORT} AGY_RELAY_PORT=${AGY_RELAY_PORT} node /usr/local/lib/af-hub/af-agy-hub-relay.mjs >/tmp/af-agy-hub-relay.log 2>&1 &`,
        "  for i in $(seq 1 120); do",
        `    if check_port ${AGY_HUB_PORT} && check_port ${AGY_RELAY_PORT} && [ -s "$tok_file" ]; then break; fi`,
        "    sleep 0.25",
        "  done",
        `  if ! check_port ${AGY_HUB_PORT} || ! check_port ${AGY_RELAY_PORT} || [ ! -s "$tok_file" ]; then`,
        '    echo "agy --hub failed to start" >&2',
        '    tail -n 30 /tmp/af-agy-hub.log >&2 || true',
        '    tail -n 20 /tmp/af-agy-hub-relay.log >&2 || true',
        "    exit 1",
        "  fi",
        "fi",
        'cat "$tok_file"',
      ].join("\n");

      const proc = await this.container.exec(["bash", "-lc", script]);
      const output = await proc.output();
      if (output.exitCode !== 0) {
        const errText = new TextDecoder().decode(output.stderr).trim();
        throw new Error(`failed to start agy --hub: ${errText || `exit ${output.exitCode}`}`);
      }
      token = new TextDecoder().decode(output.stdout).trim();
      if (!token) {
        throw new Error("agy --hub did not emit a session token");
      }

      const now = Date.now();
      const s = await this.state();
      this.hubEnsured = true;
      await this.ctx.storage.put({
        hubRunning: true,
        ...(s.lastActivity ? {} : { lastActivity: now }),
        ...(s.lastCodeActivity ? {} : { lastCodeActivity: now }),
      });
    });
    await this.alarmBy(Date.now() + CHECK_INTERVAL_MS);
    return token;
  }

  private async save(reason: "checkpoint" | "idle" | "user-stop" = "checkpoint"): Promise<void> {
    if (typeof this.container.exec === "function") {
      try {
        const stopProc = await this.container.exec([
          "sh",
          "-c",
          'if [ -S /var/run/docker.sock ]; then ids=$(/usr/bin/docker ps -q 2>/dev/null); [ -n "$ids" ] && /usr/bin/docker stop -t 5 $ids >/dev/null 2>&1 || true; fi',
        ]);
        await stopProc.output();
      } catch {
        // Best-effort: inner Docker may not be running.
      }
    }
    const startedAt = Date.now();
    const snapshot = await this.container.snapshotContainer({ name: "dev-sandbox" });
    await this.ctx.storage.put({ snapshotId: snapshot.id, snapshotAnchor: startedAt, savedAt: startedAt });
    console.log(JSON.stringify({ event: "save.ok", reason, durationMs: Date.now() - startedAt }));
  }

  /** Stopped with a snapshot: the next alarm is the keep-alive wake. */
  private async scheduleKeepalive(): Promise<void> {
    const { snapshotId, snapshotAnchor } = await this.state();
    if (snapshotId && snapshotAnchor) await this.ctx.storage.setAlarm(keepaliveDue(snapshotAnchor));
    else await this.ctx.storage.deleteAlarm();
  }

  async alarm(): Promise<void> {
    await this.exclusive(async () => {
      const container = this.container;
      const now = Date.now();
      const s = await this.state();

      if (!container.running) {
        await this.ctx.storage.delete("keepaliveUntil");
        if (s.snapshotId && s.snapshotAnchor && now >= keepaliveDue(s.snapshotAnchor)) {
          // Restore only to reset the snapshot's 30 days. Stop again shortly, with no new save.
          await this.boot();
          await this.ctx.storage.put("keepaliveUntil", now + KEEPALIVE_HOLD_MS);
          await this.ctx.storage.setAlarm(now + KEEPALIVE_HOLD_MS);
          console.log(JSON.stringify({ event: "keepalive.wake", snapshotAnchor: s.snapshotAnchor }));
          return;
        }
        await this.scheduleKeepalive();
        return;
      }

      if (s.keepaliveUntil) {
        if (!this.inUse(now) && now >= s.keepaliveUntil) {
          this.closePtys("the sandbox stopped");
          await container.destroy("keepalive");
          await this.ctx.storage.delete("keepaliveUntil");
          console.log(JSON.stringify({ event: "keepalive.stop" }));
          await this.scheduleKeepalive();
          return;
        }
        await this.ctx.storage.setAlarm(Math.max(s.keepaliveUntil, now + CHECK_INTERVAL_MS));
        return;
      }

      const lastActivity = s.lastActivity ?? 0;
      const lastCodeActivity = s.lastCodeActivity ?? 0;
      const uiRunning = Boolean(s.codeRunning || s.hubRunning);
      const activityAt = uiRunning ? Math.max(lastCodeActivity, lastActivity) : lastActivity;
      const savedAt = s.savedAt ?? 0;
      const changed = activityAt > savedAt;
      const lastUiTrafficAt = uiRunning ? Math.max(this.lastProxyTraffic, lastCodeActivity) : 0;
      const checkpoint = shouldCheckpoint(
        now,
        savedAt,
        lastUiTrafficAt,
        this.inUse(now),
        changed,
        checkpointIntervalMs(this.env.CHECKPOINT_INTERVAL_MINUTES),
        checkpointMaxDeferMs(this.env.CHECKPOINT_MAX_DEFER_MINUTES),
      );

      // Active manual keep-awake lease holds off idle sleep (no hard session cap).
      if (s.leaseUntil && now < s.leaseUntil) {
        if (checkpoint) {
          try {
            await this.save("checkpoint");
          } catch (err) {
            console.error(JSON.stringify({ event: "save.failed", error: String(err) }));
          }
        }
        await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
        await this.ctx.storage.setAlarm(Math.min(s.leaseUntil, now + CHECK_INTERVAL_MS));
        return;
      }

      if (s.leaseUntil && now >= s.leaseUntil) {
        await this.ctx.storage.delete("leaseUntil");
      }

      const idleLimit = uiRunning ? codeIdleLimitMs(this.env.CODE_IDLE_MINUTES) : IDLE_LIMIT_MS;
      const idle = !this.inUse(now) && now - activityAt > idleLimit;

      if (idle) this.stopping = true;
      try {
        if ((idle && changed) || checkpoint) {
          try {
            await this.save(idle ? "idle" : "checkpoint");
          } catch (err) {
            // Keep the instance and try again at the next check.
            console.error(JSON.stringify({ event: "save.failed", error: String(err) }));
            await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
            await this.ctx.storage.setAlarm(now + CHECK_INTERVAL_MS);
            return;
          }
        }
        // A command or code activity that arrived during the save keeps the instance running.
        const latestActivity = await this.ctx.storage.get<number>("lastActivity");
        const latestCodeActivity = await this.ctx.storage.get<number>("lastCodeActivity");
        const usedDuringSave =
          this.inUse() || latestActivity !== s.lastActivity || latestCodeActivity !== s.lastCodeActivity;
        if (idle && !usedDuringSave) {
          this.closePtys("the sandbox stopped after inactivity");
          await container.destroy("idle");
          this.codeEnsured = false;
          this.hubEnsured = false;
          await this.ctx.storage.put({ parked: true, parkedReason: "idle", codeRunning: false, hubRunning: false });
          await this.ctx.storage.delete("leaseUntil");
          console.log(
            JSON.stringify({
              event: "idle.stop",
              codeRunning: Boolean(s.codeRunning),
              hubRunning: Boolean(s.hubRunning),
              idleMs: now - activityAt,
              idleLimit,
            }),
          );
          await this.scheduleKeepalive();
          return;
        }
      } finally {
        if (idle) this.stopping = false;
      }
      await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
      await this.ctx.storage.setAlarm(now + CHECK_INTERVAL_MS);
    });
  }

  // --- endpoints ---------------------------------------------------------------------------------
  async fetch(request: Request): Promise<Response> {
    const key = request.headers.get("X-Sandbox-Key");
    if (key) {
      const existing = await this.ctx.storage.get<string>("sandboxKey");
      if (existing !== key) await this.ctx.storage.put("sandboxKey", key);
    }

    const userSubHeader = request.headers.get("X-Sandbox-User-Sub")?.trim();
    if (userSubHeader && userSubHeader.length <= 256 && !/[\r\n\0]/.test(userSubHeader)) {
      const existingSub = await this.ctx.storage.get<string>("userSub");
      if (existingSub !== userSubHeader) {
        await this.ctx.storage.put("userSub", userSubHeader);
        if (this.ctx.container?.running) {
          await this.registerKanbanIntercept();
        }
      }
    }

    const emailHeader = request.headers.get("X-Sandbox-User-Email")?.trim().toLowerCase();
    if (emailHeader && EMAIL_RE.test(emailHeader)) {
      const existingEmail = await this.ctx.storage.get<string>("userEmail");
      if (existingEmail !== emailHeader) {
        await this.ctx.storage.put("userEmail", emailHeader);
        if (this.ctx.container?.running) {
          await this.registerAiProxyIntercept();
        }
      }
    }

    const codeHostHeader = request.headers.get("X-Sandbox-Code-Hostname")?.trim().toLowerCase();
    if (codeHostHeader && CODE_HOST_RE.test(codeHostHeader)) {
      const existingHost = await this.ctx.storage.get<string>("codeHostname");
      if (existingHost !== codeHostHeader) {
        await this.ctx.storage.put("codeHostname", codeHostHeader);
        this.codeEnsured = false;
        this.codeConfigDirty = true;
      }
    }

    const agyAllowedHeader = request.headers.get("X-Sandbox-Antigravity-Allowed")?.trim();
    if (agyAllowedHeader === "1" || agyAllowedHeader === "0") {
      const allowed = agyAllowedHeader === "1";
      const existingAllowed = await this.ctx.storage.get<boolean>("antigravityAllowed");
      if (existingAllowed !== allowed) {
        await this.ctx.storage.put("antigravityAllowed", allowed);
        this.codeEnsured = false;
        this.codeConfigDirty = true;
      }
    }

    const surface = request.headers.get("X-Sandbox-Surface");
    if (surface === "code") {
      try {
        return await this.proxyCode(request);
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : String(err) }, 500);
      }
    }
    if (surface === "agy-hub") {
      try {
        return await this.proxyAgyHub(request);
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : String(err) }, 500);
      }
    }

    const { pathname } = new URL(request.url);
    try {
      if (pathname === "/_internal/user-sub" && request.method === "GET") {
        const userSub = await this.ctx.storage.get<string>("userSub");
        return json({ userSub: userSub ?? null });
      }
      if (pathname === "/exec" && request.method === "POST") return await this.exec(request);
      if (pathname === "/home" && request.method === "GET") return await this.home();
      if (pathname === "/status" && request.method === "GET") return await this.status();
      if (pathname === "/reset" && request.method === "POST") return await this.reset();
      if (pathname === "/pty" && request.method === "GET") return await this.pty(request);
      if (pathname === "/code/activity" && request.method === "POST") return await this.codeActivity(request);
      if (pathname === "/code/lease" && request.method === "GET") return await this.codeGetLease();
      if (pathname === "/code/lease" && request.method === "POST") return await this.codeSetLease(request);
      if (pathname === "/code/stop" && request.method === "POST") return await this.codeStop();
      if (pathname === "/code/wake" && request.method === "POST") return await this.codeWake();
      if (pathname === "/agy/wake" && request.method === "POST") return await this.agyWake();
      if (pathname === "/agy/activity" && request.method === "POST") return await this.codeActivity(request);
      return json({ error: "not found" }, 404);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  }

  private async proxyCode(request: Request): Promise<Response> {
    this.lastProxyTraffic = Date.now();
    const running = this.ctx.container?.running ?? false;
    const s = await this.state();
    const blocked = wakeBlockReason(running, Boolean(s.parked), request.headers.get("X-Sandbox-May-Start"));
    if (blocked) {
      return json(
        {
          state: blocked,
          ...(blocked === "parked" ? { reason: s.parkedReason ?? "idle" } : {}),
        },
        503,
      );
    }
    const upstreamUrl = new URL(request.url);
    if (upstreamUrl.protocol === "https:") {
      upstreamUrl.protocol = "http:";
    }
    const canRetry =
      request.method === "GET" ||
      request.method === "HEAD" ||
      request.headers.get("upgrade")?.toLowerCase() === "websocket";

    if (running && s.codeRunning && !this.codeEnsured && !this.codeConfigDirty) {
      try {
        const res = await this.container
          .getTcpPort(CODE_PORT)
          .fetch(new Request(upstreamUrl.toString(), request));
        this.codeEnsured = true;
        console.log(JSON.stringify({ event: "code.fast_recover" }));
        return res;
      } catch (err) {
        console.warn(
          JSON.stringify({
            event: "code.fast_recover_failed",
            error: err instanceof Error ? err.message : String(err),
          }),
        );
        await this.ensureCodeServer(true);
        if (!canRetry) throw err;
        return await this.container
          .getTcpPort(CODE_PORT)
          .fetch(new Request(upstreamUrl.toString(), request));
      }
    }

    const container =
      running && s.codeRunning && this.codeEnsured && !this.codeConfigDirty
        ? this.container
        : await this.ensureCodeServer();
    try {
      return await container.getTcpPort(CODE_PORT).fetch(new Request(upstreamUrl.toString(), request));
    } catch (err) {
      console.warn(
        JSON.stringify({
          event: "proxy.code_error",
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      this.codeEnsured = false;
      throw err;
    }
  }

  private async codeActivity(request: Request): Promise<Response> {
    const now = Date.now();
    let activityAt = now;
    try {
      const text = await request.text();
      if (text.trim()) {
        const body = JSON.parse(text) as { at?: unknown };
        if (typeof body?.at === "number" && Number.isFinite(body.at)) {
          activityAt = Math.min(now, Math.max(now - 120_000, Math.floor(body.at)));
        }
      }
    } catch {
      // Fail-soft: empty or non-JSON bodies default to current time.
    }
    const s = await this.state();
    const nextActivity = Math.max(s.lastActivity ?? 0, activityAt);
    const nextCodeActivity = Math.max(s.lastCodeActivity ?? 0, activityAt);
    await this.ctx.storage.put({ lastActivity: nextActivity, lastCodeActivity: nextCodeActivity });
    await this.alarmBy(now + CHECK_INTERVAL_MS);
    return json({ ok: true, last_activity: activityAt });
  }

  private async proxyAgyHub(request: Request): Promise<Response> {
    this.lastProxyTraffic = Date.now();
    const running = this.ctx.container?.running ?? false;
    const s = await this.state();
    const blocked = wakeBlockReason(running, Boolean(s.parked), request.headers.get("X-Sandbox-May-Start"));
    if (blocked) {
      return json(
        {
          state: blocked,
          ...(blocked === "parked" ? { reason: s.parkedReason ?? "idle" } : {}),
        },
        503,
      );
    }
    if (!s.hubRunning) {
      return json({ state: "asleep" }, 503);
    }
    const upstreamUrl = new URL(request.url);
    if (upstreamUrl.protocol === "https:") {
      upstreamUrl.protocol = "http:";
    }
    if (!this.hubEnsured) {
      try {
        const res = await this.container
          .getTcpPort(AGY_RELAY_PORT)
          .fetch(new Request(upstreamUrl.toString(), request));
        this.hubEnsured = true;
        console.log(JSON.stringify({ event: "hub.fast_recover" }));
        return res;
      } catch (err) {
        this.hubEnsured = false;
        console.warn(
          JSON.stringify({
            event: "hub.fast_recover_failed",
            error: err instanceof Error ? err.message : String(err),
          }),
        );
        return json({ state: "asleep" }, 503);
      }
    }
    try {
      return await this.container.getTcpPort(AGY_RELAY_PORT).fetch(new Request(upstreamUrl.toString(), request));
    } catch (err) {
      console.warn(
        JSON.stringify({
          event: "proxy.hub_error",
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      this.hubEnsured = false;
      throw err;
    }
  }

  private async agyWake(): Promise<Response> {
    const now = Date.now();
    await this.ctx.storage.delete("parked");
    await this.ctx.storage.delete("parkedReason");
    const token = await this.ensureAgyHub();
    await this.ctx.storage.put({ lastActivity: now, lastCodeActivity: now });
    const s = await this.state();
    return Response.json(
      {
        ok: true,
        running: this.ctx.container?.running ?? false,
        hub_running: Boolean(s.hubRunning),
        parked: false,
        hubUrl: `/agy-hub/#t=${token}`,
        lease: this.currentLeaseView(s, now),
      },
      { status: 200, headers: { "cache-control": "no-store" } },
    );
  }

  private currentLeaseView(s: State, now = Date.now()) {
    const uiActive = Boolean(this.ctx.container?.running && (s.codeRunning || s.hubRunning));
    const idleLimit = uiActive ? codeIdleLimitMs(this.env.CODE_IDLE_MINUTES) : IDLE_LIMIT_MS;
    const idleAnchor = uiActive
      ? Math.max(s.lastCodeActivity ?? 0, s.lastActivity ?? 0)
      : (s.lastActivity ?? 0);
    return leaseView({ leaseUntil: s.leaseUntil, lastTapAt: s.lastTapAt }, idleAnchor, idleLimit, now);
  }

  private async codeGetLease(): Promise<Response> {
    const s = await this.state();
    const running = Boolean(this.ctx.container?.running);
    return json({
      lease: this.currentLeaseView(s),
      code_running: Boolean(running && s.codeRunning),
      hub_running: Boolean(running && s.hubRunning),
      parked: Boolean(s.parked),
    });
  }

  private async codeSetLease(request: Request): Promise<Response> {
    let body: { hours?: unknown };
    try {
      body = await request.json();
    } catch {
      return json({ error: "body must be JSON" }, 400);
    }
    const hours = parseLeaseHours(body.hours);
    if (hours === null) {
      return json({ error: "hours must be an integer between 1 and 10" }, 400);
    }
    const now = Date.now();
    const lease = nextLease(hours, now);
    await this.ctx.storage.put({
      leaseUntil: lease.leaseUntil,
      lastTapAt: lease.lastTapAt,
      lastActivity: now,
      lastCodeActivity: now,
    });
    await this.alarmBy(now + CHECK_INTERVAL_MS);
    const s = await this.state();
    return json({ ok: true, lease: this.currentLeaseView(s, now) });
  }

  private async codeStop(): Promise<Response> {
    if (this.busy > 0) return json({ error: "a command is running" }, 409);
    await this.exclusive(async () => {
      this.stopping = true;
      try {
        if (this.container.running) {
          await this.save("user-stop");
          this.closePtys("the sandbox was stopped");
          await this.container.destroy("user-stop");
        }
        this.codeEnsured = false;
        this.hubEnsured = false;
        await this.ctx.storage.put({ parked: true, parkedReason: "user-stop", codeRunning: false, hubRunning: false });
        await this.ctx.storage.delete("leaseUntil");
        await this.ctx.storage.delete("keepaliveUntil");
        await this.scheduleKeepalive();
      } finally {
        this.stopping = false;
      }
    });
    return json({ ok: true, parked: true });
  }

  private async codeWake(): Promise<Response> {
    const now = Date.now();
    await this.ctx.storage.delete("parked");
    await this.ctx.storage.delete("parkedReason");
    await this.ensureCodeServer(true);
    await this.ctx.storage.put({ lastActivity: now, lastCodeActivity: now });
    const s = await this.state();
    return json({
      ok: true,
      running: this.ctx.container?.running ?? false,
      code_running: Boolean(s.codeRunning),
      parked: false,
      lease: this.currentLeaseView(s, now),
    });
  }

  private async exec(request: Request): Promise<Response> {
    let body: { command?: unknown; timeout_s?: unknown; stdin?: unknown };
    try {
      body = await request.json();
    } catch {
      return json({ error: "body must be JSON" }, 400);
    }
    const command = typeof body.command === "string" ? body.command : "";
    const stdin = typeof body.stdin === "string" ? body.stdin : "";
    if (!command) return json({ error: "command is required" }, 400);
    if (new TextEncoder().encode(command).length > MAX_COMMAND_BYTES) return json({ error: "command too large" }, 413);
    if (new TextEncoder().encode(stdin).length > MAX_STDIN_BYTES) return json({ error: "stdin too large" }, 413);
    const timeout = clampTimeout(body.timeout_s);

    this.busy++;
    try {
      const container = await this.ensureRunning();
      await this.ctx.storage.put("lastActivity", Date.now());
      // `timeout` stops the whole process group, so children of the bash script stop too.
      const argv = ["timeout", "--kill-after=5", String(timeout), "bash", "-lc", command];
      // Stop the command when the caller goes away. Never abort after it exits (docs: internal error).
      const controller = new AbortController();
      const abort = () => controller.abort();
      if (request.signal.aborted) abort();
      else request.signal.addEventListener("abort", abort, { once: true });
      const proc = await container.exec(argv, {
        signal: controller.signal,
        ...(stdin ? { stdin: new Blob([stdin]).stream() } : {}),
      });
      void proc.exitCode.finally(() => request.signal.removeEventListener("abort", abort));
      const output = await proc.output();
      return json({
        stdout: decodeCapped(output.stdout),
        stderr: decodeCapped(output.stderr),
        exit_code: output.exitCode,
      });
    } finally {
      this.busy--;
      await this.ctx.storage.put("lastActivity", Date.now());
    }
  }

  private async home(): Promise<Response> {
    this.busy++;
    try {
      const container = await this.ensureRunning();
      const proc = await container.exec(["sh", "-c", "cd ~ && pwd"]);
      const output = await proc.output();
      return json({ home: new TextDecoder().decode(output.stdout).trim() || "/root" });
    } finally {
      this.busy--;
    }
  }

  // --- interactive shell -------------------------------------------------------------------------
  private async pty(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "/pty is a WebSocket" }, 426);
    }
    if (this.ptys.size >= MAX_PTY_SESSIONS) {
      return json({ error: `${MAX_PTY_SESSIONS} shells are already open in this sandbox` }, 429);
    }
    const query = new URL(request.url).searchParams;
    const size = ptySize(query.get("cols"), query.get("rows"));
    const cwd = ptyCwd(query.get("cwd"));

    let proc: ExecProcess;
    const id = crypto.randomUUID();
    this.busy++;
    try {
      const container = await this.ensureRunning();
      await this.ctx.storage.put("lastActivity", Date.now());
      proc = await container.exec(["bash", "-c", PTY_SCRIPT, "sandbox", cwd, id], { pty: size, stdin: "pipe" });
    } finally {
      this.busy--;
    }

    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    const session: PtySession = { socket: server, id, proc, lastTraffic: Date.now() };
    this.ptys.add(session);
    const input = proc.stdin?.getWriter();
    let writes: Promise<unknown> = Promise.resolve();
    // Without this a binary frame arrives as a Blob, which is read asynchronously.
    server.binaryType = "arraybuffer";

    server.addEventListener("message", (event) => {
      this.ptyTraffic(session);
      if (typeof event.data === "string") {
        const control = ptyControl(event.data);
        if (control) {
          try {
            proc.resize(control.resize.cols, control.resize.rows);
          } catch {
            // the shell has just exited
          }
        }
        return;
      }
      // Writes are chained so keystrokes keep their order whichever form a frame arrives in.
      const data = event.data as ArrayBuffer | Blob;
      writes = writes
        .then(async () => input?.write(new Uint8Array(data instanceof ArrayBuffer ? data : await data.arrayBuffer())))
        .catch(() => {});
    });
    const gone = () => this.endPty(session);
    server.addEventListener("close", gone);
    server.addEventListener("error", gone);

    const output = (async () => {
      if (!proc.stdout) return;
      for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) {
        if (!this.ptys.has(session)) return;
        this.ptyTraffic(session);
        server.send(chunk);
      }
    })().catch(() => {});
    void proc.exitCode.then(
      async (code) => {
        // The last output can arrive just after the exit code.
        await Promise.race([output, new Promise((resolve) => setTimeout(resolve, 1000))]);
        this.endPty(session, { exit: code });
      },
      (err) => this.endPty(session, { error: String(err) }),
    );

    return new Response(null, { status: 101, webSocket: client });
  }

  /** Input or output on a shell is activity, written down at most every few seconds. */
  private ptyTraffic(session: PtySession): void {
    const now = Date.now();
    session.lastTraffic = now;
    if (now - this.ptyActivityWritten < PTY_ACTIVITY_WRITE_MS) return;
    this.ptyActivityWritten = now;
    this.ctx.waitUntil(this.ctx.storage.put("lastActivity", now));
  }

  /** Close a shell once: say why, close the socket, and stop the process if it is still there. */
  private endPty(session: PtySession, last?: { exit: number } | { error: string }): void {
    if (!this.ptys.delete(session)) return;
    try {
      if (last) session.socket.send(JSON.stringify(last));
      session.socket.close(1000);
    } catch {
      // already closed
    }
    const container = this.ctx.container;
    if (!container?.running) return;
    // The shell exited and only its pid file is left, or the tab closed under a running shell.
    const exited = last !== undefined && "exit" in last;
    const argv = exited ? ["rm", "-f", `${PTY_RUN}/${session.id}`] : ["sh", "-c", PTY_HANGUP, "hangup", session.id];
    this.ctx.waitUntil(
      container.exec(argv, { stdout: "ignore", stderr: "ignore" })
        .then((proc) => proc.exitCode)
        .catch(() => {}),
    );
  }

  private async status(): Promise<Response> {
    const s = await this.state();
    const running = this.ctx.container?.running ?? false;
    return json({
      running,
      code_running: Boolean(running && s.codeRunning),
      hub_running: Boolean(running && s.hubRunning),
      parked: Boolean(s.parked),
      parked_reason: s.parked ? (s.parkedReason ?? "idle") : null,
      lease: this.currentLeaseView(s),
      snapshot: Boolean(s.snapshotId),
      snapshot_anchor: s.snapshotAnchor ?? null,
      keepalive_due: s.snapshotAnchor ? keepaliveDue(s.snapshotAnchor) : null,
      keepalive_until: s.keepaliveUntil ?? null,
      last_activity: s.lastActivity ?? null,
      last_code_activity: s.lastCodeActivity ?? null,
      busy: this.busy > 0,
      stopping: this.stopping,
      idle_limit_ms: running && (s.codeRunning || s.hubRunning) ? codeIdleLimitMs(this.env.CODE_IDLE_MINUTES) : IDLE_LIMIT_MS,
      saved_at: s.savedAt ?? null,
      next_alarm: await this.ctx.storage.getAlarm(),
      shells: this.ptys.size,
    });
  }

  /** A snapshot that can't be restored (expired, or gone) fails every start: this is the way out. */
  private async reset(): Promise<Response> {
    if (this.busy > 0) return json({ error: "a command is running" }, 409);
    await this.exclusive(async () => {
      this.closePtys("the sandbox was reset");
      if (this.container.running) await this.container.destroy("reset");
      this.codeEnsured = false;
      this.hubEnsured = false;
      await this.ctx.storage.deleteAll();
      await this.ctx.storage.deleteAlarm();
    });
    return json({ reset: true });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (env.SANDBOX_TOKEN) {
      const auth = request.headers.get("Authorization") ?? "";
      if (!auth.startsWith("Bearer ") || !sameSecret(auth.slice(7), env.SANDBOX_TOKEN)) {
        return json({ error: "unauthorized" }, 401);
      }
    }
    const key = request.headers.get("X-Sandbox-Key");
    if (!validKey(key)) return json({ error: "X-Sandbox-Key must be 1-64 of A-Z a-z 0-9 _ -" }, 400);
    return env.DEV_SANDBOX.getByName(key).fetch(request);
  },
} satisfies ExportedHandler<Env>;
