import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => {
  class MockDurableObject {
    constructor(
      public ctx: unknown,
      public env: unknown,
    ) {}
  }
  class MockWorkerEntrypoint {
    constructor(
      public ctx: unknown,
      public env: unknown,
    ) {}
  }
  return { DurableObject: MockDurableObject, WorkerEntrypoint: MockWorkerEntrypoint };
});

import {
  AiProxyGateway,
  CODE_SERVER_TARBALL_SHA256,
  DevSandbox,
  KanbanProxyGateway,
  SandboxControlGateway,
} from "../src/index";
import { TTL_EXT_JS_B64, TTL_EXT_PACKAGE_JSON_B64, TTL_EXT_VERSION } from "../src/ttl-extension";


function fakeSandbox(options: {
  interceptOutboundHttp?: (addr: string, binding: Fetcher) => Promise<void> | void;
  interceptOutboundHttps?: (addr: string, binding: Fetcher) => Promise<void> | void;
  interceptThrows?: boolean;
  running?: boolean;
  snapshotId?: string;
  initialStorage?: Record<string, unknown>;
  withAiProxy?: boolean;
  aiProxyHostname?: string;
  withAgentFlare?: boolean;
  hermesKanbanHostname?: string;
  execExitCode?: number;
  execStderr?: string;
  execStdout?: string;
}) {
  const calls: Array<{ addr: string; binding: Fetcher; https?: boolean }> = [];
  const events: string[] = [];
  const storageMap = new Map<string, unknown>(Object.entries(options.initialStorage ?? {}));
  if (options.snapshotId) storageMap.set("snapshotId", options.snapshotId);
  let alarmAt: number | null = null;

  const portFetch = vi.fn(async () => new Response("vscode-ok", { status: 200 }));
  const execCalls: string[][] = [];
  const container = {
    images: { sandbox: "sandbox-image" },
    running: Boolean(options.running),
    start: vi.fn(() => {
      events.push("container.start");
      container.running = true;
    }),
    destroy: vi.fn(async () => {
      container.running = false;
    }),
    snapshotContainer: vi.fn(async () => {
      events.push("container.snapshot");
      return { id: "snap-new" };
    }),
    setInactivityTimeout: vi.fn(async () => {}),
    getTcpPort: vi.fn(() => ({ fetch: portFetch })),
    exec: vi.fn(async (argv: string[]) => {
      execCalls.push(argv);
      events.push(`exec:${argv[2] ?? argv[0]}`);
      return {
        exitCode: Promise.resolve(options.execExitCode ?? 0),
        output: async () => ({
          exitCode: options.execExitCode ?? 0,
          stdout: new TextEncoder().encode(options.execStdout ?? ""),
          stderr: new TextEncoder().encode(options.execStderr ?? ""),
        }),
      };
    }),
    interceptOutboundHttp: options.interceptOutboundHttp ?? (async (addr: string, binding: Fetcher) => {
      events.push(`interceptHttp:${addr}`);
      calls.push({ addr, binding, https: false });
    }),
    interceptOutboundHttps: options.interceptOutboundHttps ?? (async (addr: string, binding: Fetcher) => {
      events.push(`interceptHttps:${addr}`);
      calls.push({ addr, binding, https: true });
    }),
  };
  if (options.interceptThrows) {
    container.interceptOutboundHttp = async () => {
      throw new Error("boom");
    };
    container.interceptOutboundHttps = async () => {
      throw new Error("boom");
    };
  }

  let blocked: Promise<unknown> | undefined;
  const aiProxyFetch = vi.fn(async () => new Response("ok"));
  const agentFlareFetch = vi.fn(async () => new Response("ok"));
  const env: {
    DEV_SANDBOX: DurableObjectNamespace<DevSandbox>;
    LOCAL_INFERENCE?: Fetcher;
    AI_PROXY?: Fetcher;
    AI_PROXY_HOSTNAME?: string;
    AGENT_FLARE?: Fetcher;
    HERMES_KANBAN_HOSTNAME?: string;
    CODE_IDLE_MINUTES?: string;
  } = {
    DEV_SANDBOX: {} as DurableObjectNamespace<DevSandbox>,
    LOCAL_INFERENCE: { fetch: vi.fn() } as unknown as Fetcher,
    ...(options.withAiProxy ? { AI_PROXY: { fetch: aiProxyFetch } as unknown as Fetcher } : {}),
    ...(options.aiProxyHostname ? { AI_PROXY_HOSTNAME: options.aiProxyHostname } : {}),
    ...(options.withAgentFlare ? { AGENT_FLARE: { fetch: agentFlareFetch } as unknown as Fetcher } : {}),
    ...(options.hermesKanbanHostname ? { HERMES_KANBAN_HOSTNAME: options.hermesKanbanHostname } : {}),
  };

  const ctx = {
    id: { name: "af-user-1" },
    storage: {
      get: vi.fn(async (key: string | string[]) => {
        if (Array.isArray(key)) {
          const out = new Map<string, unknown>();
          for (const k of key) {
            if (storageMap.has(k)) out.set(k, storageMap.get(k));
          }
          return out;
        }
        return storageMap.get(key);
      }),
      put: vi.fn(async (kOrObj: string | Record<string, unknown>, val?: unknown) => {
        if (typeof kOrObj === "string") {
          storageMap.set(kOrObj, val);
        } else {
          for (const [k, v] of Object.entries(kOrObj)) storageMap.set(k, v);
        }
      }),
      delete: vi.fn(async (k: string) => storageMap.delete(k)),
      deleteAll: vi.fn(async () => storageMap.clear()),
      list: vi.fn(async () => new Map(storageMap)),
      getAlarm: vi.fn(async () => alarmAt),
      setAlarm: vi.fn(async (at: number) => {
        alarmAt = at;
      }),
      deleteAlarm: vi.fn(async () => {
        alarmAt = null;
      }),
    },
    container,
    exports: {
      AiProxyGateway: vi.fn(({ props }: { props: { sub: string } }) => ({
        __gatewaySub: props.sub,
        fetch: aiProxyFetch,
      })),
      KanbanProxyGateway: vi.fn(({ props }: { props: { sandboxKey: string; userSub?: string } }) => ({
        __kanbanSandboxKey: props.sandboxKey,
        __kanbanUserSub: props.userSub,
        fetch: agentFlareFetch,
      })),
      SandboxControlGateway: vi.fn(({ props }: { props: { sandboxKey: string } }) => ({
        __sandboxKey: props.sandboxKey,
        fetch: vi.fn(),
      })),
    },
    blockConcurrencyWhile: vi.fn((callback: () => Promise<unknown>) => {
      blocked = callback();
      return blocked;
    }),
  };

  const sandbox = new DevSandbox(ctx as never, env as never);
  return {
    calls,
    events,
    container,
    ctx,
    env,
    sandbox,
    storageMap,
    portFetch,
    execCalls,
    aiProxyFetch,
    getAlarm: () => alarmAt,
    getBlocked: () => blocked,
  };
}

describe("local inference VPC intercept", () => {
  it("registers the intercept on fresh startup", async () => {
    const fake = fakeSandbox({ running: false });

    await (fake.sandbox as any).boot();

    expect(fake.container.start).toHaveBeenCalled();
    expect(fake.calls.some((c) => c.addr === "local-inference.internal")).toBe(true);
    expect(fake.calls.some((c) => c.addr === "sandbox-ctl.internal")).toBe(true);
  });

  it("registers the intercept when restoring from a snapshot", async () => {
    const fake = fakeSandbox({ running: false, snapshotId: "snap-123" });

    await (fake.sandbox as any).boot();

    expect(fake.container.start).toHaveBeenCalledWith(
      expect.objectContaining({ containerSnapshot: { id: "snap-123" } }),
    );
    expect(fake.calls.some((c) => c.addr === "local-inference.internal")).toBe(true);
    expect(fake.calls.some((c) => c.addr === "sandbox-ctl.internal")).toBe(true);
  });

  it("registers the intercept when resuming an already-running container", async () => {
    const fake = fakeSandbox({ running: true });

    await fake.getBlocked();

    expect(fake.calls.some((c) => c.addr === "local-inference.internal")).toBe(true);
    expect(fake.calls.some((c) => c.addr === "sandbox-ctl.internal")).toBe(true);
  });

  it("does not attempt an intercept when unbound", async () => {
    const fake = fakeSandbox({ running: false });
    fake.env.LOCAL_INFERENCE = undefined;

    await (fake.sandbox as any).boot();

    expect(fake.calls.some((c) => c.addr === "local-inference.internal")).toBe(false);
    expect(fake.calls.some((c) => c.addr === "cf-aig-proxy.dev")).toBe(false);
  });

  it("keeps booting and logging when the intercept is unavailable or throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const unavailable = fakeSandbox({ running: false });
    delete (unavailable.container as any).interceptOutboundHttp;

    await (unavailable.sandbox as any).boot();
    expect(warn).toHaveBeenCalledWith("[cf-dev-sandbox] container intercept surface unavailable");

    const throwing = fakeSandbox({ running: false, interceptThrows: true });
    await (throwing.sandbox as any).boot();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("local inference intercept failed: boom"));

    warn.mockRestore();
  });
});

describe("HTTPS AI proxy outbound intercept & AiProxyGateway", () => {
  it("registers interceptOutboundHttps(cf-aig-proxy.dev) BEFORE container.start() and runs inline CA trust after boot", async () => {
    const fake = fakeSandbox({ running: false, withAiProxy: true });
    await (fake.sandbox as any).boot();

    expect(fake.ctx.exports.AiProxyGateway).toHaveBeenCalledWith({ props: { sub: "af-user-1" } });
    expect(fake.calls.some((c) => c.addr === "cf-aig-proxy.dev" && c.https === true)).toBe(true);
    const interceptIdx = fake.events.indexOf("interceptHttps:cf-aig-proxy.dev");
    const startIdx = fake.events.indexOf("container.start");
    expect(interceptIdx).toBeGreaterThanOrEqual(0);
    expect(startIdx).toBeGreaterThan(interceptIdx);
    const caCmd = fake.execCalls.find((argv) => (argv[2] ?? "").includes("cloudflare-containers-ca.crt"))?.[2] ?? "";
    expect(caCmd).toContain("update-ca-certificates");
    expect(caCmd).toContain("trust-cf-ca.sh");
  });

  it("supports custom AI_PROXY_HOSTNAME", async () => {
    const fake = fakeSandbox({ running: false, withAiProxy: true, aiProxyHostname: "ai.custom.dev" });
    await (fake.sandbox as any).boot();

    expect(fake.calls.some((c) => c.addr === "ai.custom.dev" && c.https === true)).toBe(true);
  });

  it("AiProxyGateway stamps X-AF-User and X-AF-Surface: vscode and strips spoofed headers", async () => {
    let forwarded: Request | undefined;
    const aiProxy = {
      fetch: vi.fn(async (req: Request) => {
        forwarded = req;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }),
    };
    const gw = new AiProxyGateway(
      { props: { sub: "af-alice" } } as never,
      { AI_PROXY: aiProxy } as never,
    );

    const res = await gw.fetch(
      new Request("http://ai.internal/v1/models", {
        headers: {
          Authorization: "Bearer spoofed",
          Cookie: "session=evil",
          "X-AF-User": "evil",
          "X-AF-Surface": "hermes",
          "X-AF-Admin": "true",
          "X-AF-Admin-Prefix": "/admin",
          "X-Sandbox-Key": "spoofed-sandbox",
          "CF-Access-Client-Id": "id",
          "CF-Access-Client-Secret": "secret",
          "Cf-Access-Jwt-Assertion": "jwt",
          "cf-access-custom": "spoofed",
          "X-Custom-Keep": "ok",
        },
      }),
    );

    expect(res.status).toBe(200);
    expect(forwarded?.headers.get("X-AF-User")).toBe("af-alice");
    expect(forwarded?.headers.get("X-AF-Surface")).toBe("vscode");
    expect(forwarded?.headers.get("Authorization")).toBeNull();
    expect(forwarded?.headers.get("Cookie")).toBeNull();
    expect(forwarded?.headers.get("X-AF-Admin")).toBeNull();
    expect(forwarded?.headers.get("X-AF-Admin-Prefix")).toBeNull();
    expect(forwarded?.headers.get("X-Sandbox-Key")).toBeNull();
    expect(forwarded?.headers.get("CF-Access-Client-Id")).toBeNull();
    expect(forwarded?.headers.get("CF-Access-Client-Secret")).toBeNull();
    expect(forwarded?.headers.get("Cf-Access-Jwt-Assertion")).toBeNull();
    expect(forwarded?.headers.get("cf-access-custom")).toBeNull();
    expect(forwarded?.headers.get("X-Custom-Keep")).toBe("ok");
  });

  it("AiProxyGateway rejects non-/v1/ paths with 403", async () => {
    const aiProxy = {
      fetch: vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })),
    };
    const gw = new AiProxyGateway(
      { props: { sub: "af-alice" } } as never,
      { AI_PROXY: aiProxy } as never,
    );

    for (const badUrl of [
      "http://ai.internal/admin/users",
      "http://ai.internal/v1",
      "http://ai.internal/v1/../admin/users",
      "http://ai.internal/",
    ]) {
      const res = await gw.fetch(new Request(badUrl));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden path" });
    }
    expect(aiProxy.fetch).not.toHaveBeenCalled();
  });

  it("fails closed when sandbox identity is missing/invalid or AiProxyGateway export is unavailable", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    for (const [label, sandboxKey, idName] of [
      ["missing both", undefined, undefined],
      ["invalid stored key", "bad key!", "af-user-1"],
      ["invalid ctx.id.name", undefined, "invalid/name"],
    ] as const) {
      const fake = fakeSandbox({
        running: false,
        withAiProxy: true,
        ...(sandboxKey ? { initialStorage: { sandboxKey } } : {}),
      });
      (fake.ctx as { id: { name?: string } }).id = { name: idName };

      await (fake.sandbox as any).boot();

      expect(fake.calls.some((c) => c.addr === "cf-aig-proxy.dev"), label).toBe(false);
      expect(fake.calls.some((c) => c.addr === "sandbox-ctl.internal"), label).toBe(false);
      expect(fake.ctx.exports.AiProxyGateway, label).not.toHaveBeenCalled();
      expect(fake.ctx.exports.SandboxControlGateway, label).not.toHaveBeenCalled();
    }

    const noExport = fakeSandbox({ running: false, withAiProxy: true });
    delete (noExport.ctx.exports as { AiProxyGateway?: unknown }).AiProxyGateway;
    await (noExport.sandbox as any).boot();
    expect(noExport.calls.some((c) => c.addr === "cf-aig-proxy.dev")).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      "[cf-dev-sandbox] skipping ai proxy intercept: AiProxyGateway export unavailable",
    );

    warn.mockRestore();
  });

  it("AiProxyGateway returns 503 when AI_PROXY is unbound", async () => {
    const gw = new AiProxyGateway({ props: { sub: "af-alice" } } as never, {} as never);
    const res = await gw.fetch(new Request("http://ai.internal/v1/models"));
    expect(res.status).toBe(503);
  });
});

describe("sandbox-ctl.internal outbound intercept & SandboxControlGateway", () => {
  it("routes /__af/code/status -> /status and /__af/code/* -> /code/* with verified X-Sandbox-Key", async () => {
    const forwarded: Request[] = [];
    const doFetch = vi.fn(async (req: Request) => {
      forwarded.push(req);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const getByName = vi.fn(() => ({ fetch: doFetch }));
    const gw = new SandboxControlGateway(
      { props: { sandboxKey: "af-user-1" } } as never,
      { DEV_SANDBOX: { getByName } } as never,
    );

    const statusRes = await gw.fetch(
      new Request("http://sandbox-ctl.internal/__af/code/status", {
        headers: { "X-Sandbox-Key": "spoofed-key" },
      }),
    );
    expect(statusRes.status).toBe(200);
    expect(getByName).toHaveBeenCalledWith("af-user-1");
    expect(new URL(forwarded[0].url).pathname).toBe("/status");
    expect(forwarded[0].headers.get("X-Sandbox-Key")).toBe("af-user-1");

    for (const op of ["activity", "lease", "stop", "wake"]) {
      const res = await gw.fetch(
        new Request(`http://sandbox-ctl.internal/__af/code/${op}`, {
          method: "POST",
          body: JSON.stringify({ hours: 2 }),
        }),
      );
      expect(res.status).toBe(200);
      expect(new URL(forwarded[forwarded.length - 1].url).pathname).toBe(`/code/${op}`);
      expect(forwarded[forwarded.length - 1].headers.get("X-Sandbox-Key")).toBe("af-user-1");
    }

    const unknownRes = await gw.fetch(new Request("http://sandbox-ctl.internal/__af/code/unknown"));
    expect(unknownRes.status).toBe(404);
  });
});

describe("code-server lazy-start, root proxy, and parked gate", () => {
  it("blocks parked sandboxes even on document loads (mayStart=1)", async () => {
    const fake = fakeSandbox({ running: false, initialStorage: { parked: true } });
    const res = await fake.sandbox.fetch(
      new Request("https://sandbox/", {
        headers: { "X-Sandbox-Surface": "code", "X-Sandbox-May-Start": "1" },
      }),
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ state: "parked", reason: "idle" });
    expect(fake.container.start).not.toHaveBeenCalled();

    const userStopped = fakeSandbox({
      running: false,
      initialStorage: { parked: true, parkedReason: "user-stop" },
    });
    const res2 = await userStopped.sandbox.fetch(
      new Request("https://sandbox/", {
        headers: { "X-Sandbox-Surface": "code", "X-Sandbox-May-Start": "1" },
      }),
    );
    expect(res2.status).toBe(503);
    expect(await res2.json()).toEqual({ state: "parked", reason: "user-stop" });
  });

  it("blocks asleep sandboxes on background/WS requests (mayStart=0)", async () => {
    const fake = fakeSandbox({ running: false });
    const res = await fake.sandbox.fetch(
      new Request("https://sandbox/ws", {
        headers: { "X-Sandbox-Surface": "code", "X-Sandbox-May-Start": "0" },
      }),
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ state: "asleep" });
    expect(fake.container.start).not.toHaveBeenCalled();
  });

  it("wakes asleep sandbox on document load (mayStart=1), runs code-server start script with upgrade & model sync, and proxies to port 3000", async () => {
    const fake = fakeSandbox({ running: false, initialStorage: { antigravityAllowed: true } });
    const res = await fake.sandbox.fetch(
      new Request("https://sandbox/?folder=/workspace", {
        headers: {
          "X-Sandbox-Key": "af-alice",
          "X-Sandbox-Surface": "code",
          "X-Sandbox-May-Start": "1",
        },
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("vscode-ok");
    expect(fake.container.start).toHaveBeenCalledTimes(1);
    const codeStartScript = fake.execCalls.find((argv) => (argv[2] ?? "").includes("/opt/code-server/bin/code-server"))?.[2] ?? "";
    expect(codeStartScript).toContain("rm -rf /opt/openvscode-server /root/.openvscode-server");
    expect(codeStartScript).toContain("curl -fsSL -o /tmp/code-server.tar.gz");
    expect(codeStartScript).toContain(CODE_SERVER_TARBALL_SHA256);
    expect(codeStartScript).toContain("sha256sum -c -");
    expect(codeStartScript).toContain("tar -xzf /tmp/code-server.tar.gz -C /opt/code-server --strip-components=1");
    expect(codeStartScript).toContain("rm -f /tmp/code-server.tar.gz");
    expect(codeStartScript).not.toMatch(/curl[^\n]*\|\s*tar/);
    expect(codeStartScript).toContain("/opt/code-server/bin/code-server --bind-addr 0.0.0.0:3000 --auth none --disable-telemetry --disable-update-check --disable-workspace-trust");
    expect(codeStartScript).toContain("Google.google-antigravity");
    expect(codeStartScript).toContain("AI_PROXY_HOSTNAME");
    expect(codeStartScript).toContain("AF_CODE_USER_DATA_DIR");
    expect(codeStartScript).toContain("NODE_EXTRA_CA_CERTS");
    expect(codeStartScript).toContain("Default Dark Modern");
    expect(codeStartScript).toContain("security.workspace.trust.enabled");
    expect(codeStartScript).toContain("chat.editor.preferCopilotHarness");
    expect(codeStartScript).toContain("chat.defaultToCopilotHarness");
    expect(codeStartScript).toContain("chat.editor.localAgent.enabled");
    expect(codeStartScript).toContain("chat.byokUtilityModelDefault");
    expect(codeStartScript).toContain("mainAgent");
    expect(codeStartScript).toContain('"$settings_changed" = "1"');
    expect(codeStartScript).toContain("builtinChatExtensionEnablementMigration");
    expect(codeStartScript).toContain("extensionsIdentifiers/disabled");
    expect(codeStartScript).toContain('"$state_needs_fix" = "1"');
    expect(codeStartScript).toContain("cloudflare-containers-ca.crt");
    expect(codeStartScript).toContain("update-ca-certificates");
    expect(codeStartScript).toContain('"$ca_changed" = "1"');
    expect(codeStartScript).toContain("/opt/code-server/lib/vscode/extensions/af-sandbox-ttl");
    expect(codeStartScript).toContain("syncAiModels()");
    expect(codeStartScript).toContain(`ext_ver="${TTL_EXT_VERSION}"`);
    expect(codeStartScript).toContain(TTL_EXT_PACKAGE_JSON_B64);
    expect(fake.container.getTcpPort).toHaveBeenCalledWith(3000);
    expect(fake.storageMap.get("codeRunning")).toBe(true);
    expect(fake.storageMap.get("sandboxKey")).toBe("af-alice");
    const proxiedReq = (fake.portFetch.mock.calls[0] as unknown[] | undefined)?.[0] as Request | undefined;
    expect(proxiedReq?.url).toBe("http://sandbox/?folder=/workspace");

    // Subsequent proxy requests fast-path without re-running the code-server startup script.
    const execCountAfterFirst = fake.execCalls.length;
    const res2 = await fake.sandbox.fetch(
      new Request("https://sandbox/static/app.js", {
        headers: { "X-Sandbox-Surface": "code", "X-Sandbox-May-Start": "0" },
      }),
    );
    expect(res2.status).toBe(200);
    expect(fake.execCalls.length).toBe(execCountAfterFirst);
  });

  it("passes HTML responses through directly without legacy openvscode-server rewriting", async () => {
    const fake = fakeSandbox({ running: true, initialStorage: { codeRunning: true } });
    const rawHtml = `<meta id="vscode-workbench-web-configuration" data-settings="{&quot;enableWorkspaceTrust&quot;:true}">`;
    fake.portFetch.mockResolvedValueOnce(
      new Response(rawHtml, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
    );
    const res = await fake.sandbox.fetch(
      new Request("https://code-dev.hermes-test.app/?folder=/workspace", {
        headers: { "X-Sandbox-Surface": "code", "X-Sandbox-May-Start": "1" },
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(rawHtml);
  });

  it("rewrites https://code-dev.hermes-test.app/... to http:// before getTcpPort(3000).fetch()", async () => {
    const fake = fakeSandbox({
      running: true,
      initialStorage: { codeRunning: true },
    });
    const res = await fake.sandbox.fetch(
      new Request("https://code-dev.hermes-test.app/?folder=/workspace", {
        headers: {
          "X-Sandbox-Surface": "code",
          "X-Sandbox-May-Start": "1",
          Upgrade: "websocket",
          Connection: "Upgrade",
        },
      }),
    );
    expect(res.status).toBe(200);
    const proxiedReq = (fake.portFetch.mock.calls[0] as unknown[] | undefined)?.[0] as Request | undefined;
    expect(proxiedReq?.url).toBe("http://code-dev.hermes-test.app/?folder=/workspace");
    expect(proxiedReq?.headers.get("Upgrade")).toBe("websocket");
  });

  it("does not mark passive root proxy traffic as user activity", async () => {
    const initialActivity = 1_000_000;
    const fake = fakeSandbox({
      running: true,
      initialStorage: { codeRunning: true, lastActivity: initialActivity, lastCodeActivity: initialActivity },
    });
    const res = await fake.sandbox.fetch(
      new Request("https://sandbox/oss-websocket", {
        headers: { "X-Sandbox-Surface": "code", "X-Sandbox-May-Start": "0" },
      }),
    );
    expect(res.status).toBe(200);
    expect(fake.storageMap.get("lastActivity")).toBe(initialActivity);
    expect(fake.storageMap.get("lastCodeActivity")).toBe(initialActivity);
  });
});

describe("code control endpoints and alarm TTL", () => {
  it("handles /code/activity, /code/lease, /code/stop, /code/wake, and /status", async () => {
    const fake = fakeSandbox({ running: true, initialStorage: { codeRunning: true } });

    const actRes = await fake.sandbox.fetch(new Request("https://sandbox/code/activity", { method: "POST" }));
    expect(actRes.status).toBe(200);

    const badLease = await fake.sandbox.fetch(
      new Request("https://sandbox/code/lease", {
        method: "POST",
        body: JSON.stringify({ hours: 11 }),
      }),
    );
    expect(badLease.status).toBe(400);

    const goodLease = await fake.sandbox.fetch(
      new Request("https://sandbox/code/lease", {
        method: "POST",
        body: JSON.stringify({ hours: 4 }),
      }),
    );
    expect(goodLease.status).toBe(200);
    const leaseBody = (await goodLease.json()) as { lease: { reason: string } };
    expect(leaseBody.lease.reason).toBe("lease");

    const statusRes = await fake.sandbox.fetch(new Request("https://sandbox/status"));
    const statusBody = (await statusRes.json()) as {
      code_running: boolean;
      parked: boolean;
      last_code_activity: number | null;
      busy: boolean;
      stopping: boolean;
      idle_limit_ms: number;
      lease: { reason: string };
    };
    expect(statusBody.code_running).toBe(true);
    expect(statusBody.parked).toBe(false);
    expect(statusBody.last_code_activity).toEqual(expect.any(Number));
    expect(statusBody.busy).toBe(false);
    expect(statusBody.stopping).toBe(false);
    expect(statusBody.idle_limit_ms).toBe(60 * 60_000);
    expect(statusBody.lease.reason).toBe("lease");

    // Optional { at } is clamped to [now - 120_000, now] and never shifts backwards.
    const futureRes = await fake.sandbox.fetch(
      new Request("https://sandbox/code/activity", {
        method: "POST",
        body: JSON.stringify({ at: Date.now() + 60_000 }),
      }),
    );
    expect(futureRes.status).toBe(200);
    const futureBody = (await futureRes.json()) as { last_activity: number };
    expect(futureBody.last_activity).toBeLessThanOrEqual(Date.now());

    const ancientFake = fakeSandbox({ running: true, initialStorage: { codeRunning: true } });
    const clampedAt = Date.now() - 10 * 60_000;
    const beforeCall = Date.now();
    const pastRes = await ancientFake.sandbox.fetch(
      new Request("https://sandbox/code/activity", {
        method: "POST",
        body: JSON.stringify({ at: clampedAt }),
      }),
    );
    expect(pastRes.status).toBe(200);
    const pastBody = (await pastRes.json()) as { last_activity: number };
    expect(pastBody.last_activity).toBeGreaterThanOrEqual(beforeCall - 120_000);
    expect(pastBody.last_activity).toBeLessThanOrEqual(beforeCall - 115_000);

    const stopRes = await fake.sandbox.fetch(new Request("https://sandbox/code/stop", { method: "POST" }));
    expect(stopRes.status).toBe(200);
    expect(fake.container.snapshotContainer).toHaveBeenCalled();
    expect(fake.container.destroy).toHaveBeenCalledWith("user-stop");
    expect(fake.storageMap.get("parked")).toBe(true);
    expect(fake.storageMap.get("parkedReason")).toBe("user-stop");
    const stoppedStatus = (await (await fake.sandbox.fetch(new Request("https://sandbox/status"))).json()) as {
      parked: boolean;
      parked_reason: string | null;
    };
    expect(stoppedStatus.parked).toBe(true);
    expect(stoppedStatus.parked_reason).toBe("user-stop");

    const wakeRes = await fake.sandbox.fetch(new Request("https://sandbox/code/wake", { method: "POST" }));
    expect(wakeRes.status).toBe(200);
    expect(fake.storageMap.get("parked")).toBeUndefined();
    expect(fake.storageMap.get("parkedReason")).toBeUndefined();
    expect(fake.storageMap.get("codeRunning")).toBe(true);
    const wokenStatus = (await (await fake.sandbox.fetch(new Request("https://sandbox/status"))).json()) as {
      parked: boolean;
      parked_reason: string | null;
    };
    expect(wokenStatus.parked).toBe(false);
    expect(wokenStatus.parked_reason).toBeNull();
  });

  it("alarm respects active leaseUntil, exposes stopping=true during idle save, and parks after 60m VS Code idle", async () => {
    const now = Date.now();
    const fake = fakeSandbox({
      running: true,
      initialStorage: {
        codeRunning: true,
        lastActivity: now - 70 * 60_000,
        lastCodeActivity: now - 70 * 60_000,
        savedAt: now - 75 * 60_000,
        leaseUntil: now + 60 * 60_000,
      },
    });

    await fake.sandbox.alarm();
    expect(fake.container.destroy).not.toHaveBeenCalled();

    let stoppingDuringSave: boolean | undefined;
    fake.container.snapshotContainer.mockImplementationOnce(async () => {
      fake.events.push("container.snapshot");
      const res = await fake.sandbox.fetch(new Request("https://sandbox/status"));
      const body = (await res.json()) as { stopping: boolean };
      stoppingDuringSave = body.stopping;
      return { id: "snap-new" };
    });

    // Now expire the lease and ensure there are unsaved changes: 70m > 60m CODE_IDLE_LIMIT_MS,
    // so alarm() saves (exposing stopping=true), destroys, and parks.
    fake.storageMap.set("leaseUntil", now - 1000);
    fake.storageMap.set("savedAt", now - 75 * 60_000);
    await fake.sandbox.alarm();
    expect(stoppingDuringSave).toBe(true);
    const afterStatus = (await (await fake.sandbox.fetch(new Request("https://sandbox/status"))).json()) as {
      stopping: boolean;
    };
    expect(afterStatus.stopping).toBe(false);
    const dockerStopIdx = fake.events.findIndex((e) => e.includes("docker stop"));
    const snapshotIdx = fake.events.indexOf("container.snapshot");
    expect(dockerStopIdx).toBeGreaterThanOrEqual(0);
    expect(snapshotIdx).toBeGreaterThan(dockerStopIdx);
    expect(fake.container.snapshotContainer).toHaveBeenCalled();
    expect(fake.container.destroy).toHaveBeenCalledWith("idle");
    expect(fake.storageMap.get("parked")).toBe(true);
    expect(fake.storageMap.get("parkedReason")).toBe("idle");
    expect(fake.storageMap.get("codeRunning")).toBe(false);
    const parkedStatus = (await (await fake.sandbox.fetch(new Request("https://sandbox/status"))).json()) as {
      parked: boolean;
      parked_reason: string | null;
    };
    expect(parkedStatus.parked).toBe(true);
    expect(parkedStatus.parked_reason).toBe("idle");
  });
});

describe("code-server tarball integrity in Dockerfile", () => {
  it("pins CODE_SERVER_SHA256, verifies with sha256sum -c -, extracts, cleans up, and avoids curl | tar", async () => {
    const fsSpec = "node:fs";
    const { readFileSync } = (await import(/* @vite-ignore */ fsSpec)) as {
      readFileSync: (path: string, encoding: string) => string;
    };
    const dockerfile = readFileSync("Dockerfile", "utf8");
    expect(dockerfile).toContain(`ARG CODE_SERVER_SHA256=${CODE_SERVER_TARBALL_SHA256}`);
    expect(dockerfile).toContain("curl -fsSL -o /tmp/code-server.tar.gz");
    expect(dockerfile).toContain("sha256sum -c -");
    expect(dockerfile).toContain("tar -xzf /tmp/code-server.tar.gz -C /opt/code-server --strip-components=1");
    expect(dockerfile).toContain("rm -f /tmp/code-server.tar.gz");
    expect(dockerfile).not.toMatch(/curl[\s\S]{0,300}\|\s*tar/);
  });
});

describe("path-based proxy env and X-AF-User-Label", () => {
  it("AiProxyGateway stamps X-AF-User-Label from props.email and strips container-supplied value", async () => {
    let forwardedHeaders: Headers | undefined;
    const gw = new AiProxyGateway(
      { props: { sub: "af-u1", email: "alice@example.com" } } as unknown as ExecutionContext<{ sub: string; email?: string }>,
      {
        AI_PROXY: {
          fetch: vi.fn(async (req: Request) => {
            forwardedHeaders = new Headers(req.headers);
            return new Response("ok", { status: 200 });
          }),
        } as unknown as Fetcher,
      } as never,
    );

    const res = await gw.fetch(
      new Request("https://cf-aig-proxy.dev/v1/models", {
        headers: { "X-AF-User": "spoof", "X-AF-User-Label": "spoof@evil.test" },
      }),
    );
    expect(res.status).toBe(200);
    expect(forwardedHeaders!.get("X-AF-User")).toBe("af-u1");
    expect(forwardedHeaders!.get("X-AF-User-Label")).toBe("alice@example.com");
    expect(forwardedHeaders!.get("X-AF-Surface")).toBe("vscode");
  });

  it("persists X-Sandbox-User-Email, unsets VSCODE_PROXY_URI, and exports AGY_ALLOWED_DOMAINS in ensureCodeServer()", async () => {
    const fake = fakeSandbox({ running: true, withAiProxy: true });
    await fake.sandbox.fetch(
      new Request("https://code-dev.hermes-test.app/?folder=/workspace", {
        headers: {
          "X-Sandbox-Key": "af-u1",
          "X-Sandbox-User-Email": "Alice@Example.com",
          "X-Sandbox-Code-Hostname": "code-dev.hermes-test.app",
          "X-Sandbox-Surface": "code",
          "X-Sandbox-May-Start": "1",
        },
      }),
    );
    expect(fake.storageMap.get("userEmail")).toBe("alice@example.com");
    expect(fake.storageMap.get("codeHostname")).toBe("code-dev.hermes-test.app");

    const calls = fake.container.exec.mock.calls.map((c: unknown[]) => (c[0] as string[]).join(" "));
    const codeStartScript = calls.find((cmd: string) => cmd.includes("/opt/code-server/bin/code-server")) ?? "";
    expect(codeStartScript).toContain("unset VSCODE_PROXY_URI");
    expect(codeStartScript).not.toContain("export VSCODE_PROXY_URI");
    expect(codeStartScript).toContain('code_has_env_prefix "VSCODE_PROXY_URI="');
    expect(codeStartScript).toContain('export AGY_ALLOWED_DOMAINS="code-dev.hermes-test.app"');
    expect(codeStartScript).toContain("code_has_env");
  });
});

describe("agy --hub & Kanban outbound intercept", () => {
  it("persists X-Sandbox-User-Sub and registers interceptOutboundHttps(hermes-kanban.dev) before start and on DO restart", async () => {
    const fake = fakeSandbox({
      running: false,
      withAgentFlare: true,
      initialStorage: { sandboxKey: "af-user-1", userSub: "User-1" },
    });
    await fake.sandbox.fetch(
      new Request("https://sandbox/status", {
        headers: {
          "X-Sandbox-Key": "af-user-1",
          "X-Sandbox-User-Sub": "User-1",
        },
      }),
    );
    expect(fake.storageMap.get("userSub")).toBe("User-1");

    await fake.sandbox.fetch(new Request("https://sandbox/home"));
    const interceptIdx = fake.events.indexOf("interceptHttps:hermes-kanban.dev");
    const startIdx = fake.events.indexOf("container.start");
    expect(interceptIdx).toBeGreaterThanOrEqual(0);
    expect(startIdx).toBeGreaterThan(interceptIdx);

    const restartFake = fakeSandbox({
      running: true,
      withAgentFlare: true,
      initialStorage: { sandboxKey: "af-user-1", userSub: "User-1" },
    });
    await restartFake.getBlocked();
    expect(restartFake.events).toContain("interceptHttps:hermes-kanban.dev");
  });

  it("KanbanProxyGateway strips untrusted headers, stamps X-AF-User-Sub, and falls back to DO lookup", async () => {
    let seenReq: Request | undefined;
    const gw = new KanbanProxyGateway(
      { props: { sandboxKey: "af-u1" } } as unknown as ExecutionContext<{ sandboxKey: string; userSub?: string }>,
      {
        AGENT_FLARE: {
          fetch: vi.fn(async (req: Request) => {
            seenReq = req;
            return Response.json({ ok: true });
          }),
        } as unknown as Fetcher,
        DEV_SANDBOX: {
          getByName: () => ({
            fetch: vi.fn(async () => Response.json({ userSub: "User-From-DO" })),
          }),
        } as unknown as DurableObjectNamespace<DevSandbox>,
      } as never,
    );

    const res = await gw.fetch(
      new Request("https://hermes-kanban.dev/api/plugins/kanban/board", {
        headers: {
          "X-AF-User-Sub": "spoof",
          "X-Sandbox-Key": "spoof",
          "CF-Access-Jwt-Assertion": "bad",
          Authorization: "Bearer bad",
          Cookie: "a=b",
        },
      }),
    );
    expect(res.status).toBe(200);
    expect(seenReq!.headers.get("X-AF-User-Sub")).toBe("User-From-DO");
    expect(seenReq!.headers.get("X-Sandbox-Key")).toBeNull();
    expect(seenReq!.headers.get("CF-Access-Jwt-Assertion")).toBeNull();
    expect(seenReq!.headers.get("Authorization")).toBeNull();
    expect(seenReq!.headers.get("Cookie")).toBeNull();
  });

  it("wakes agy --hub via /agy/wake (no-store), gates agy-hub surface with wakeBlockReason, and applies 60m timer for hubRunning", async () => {
    const fake = fakeSandbox({
      running: false,
      withAgentFlare: true,
      execStdout: "tok-abc-123\n",
      initialStorage: { sandboxKey: "af-u1", userSub: "User-1" },
    });

    // Asleep + may-start=0 blocks agy-hub proxy
    const blockedRes = await fake.sandbox.fetch(
      new Request("https://agents.example.com/", {
        headers: { "X-Sandbox-Surface": "agy-hub", "X-Sandbox-May-Start": "0" },
      }),
    );
    expect(blockedRes.status).toBe(503);

    // Explicit POST /agy/wake starts hub and returns no-store hubUrl
    const wakeRes = await fake.sandbox.fetch(
      new Request("https://sandbox/agy/wake", { method: "POST" }),
    );
    expect(wakeRes.status).toBe(200);
    expect(wakeRes.headers.get("cache-control")).toBe("no-store");
    const wakeBody = (await wakeRes.json()) as { ok: boolean; hub_running: boolean; hubUrl: string };
    expect(wakeBody.ok).toBe(true);
    expect(wakeBody.hub_running).toBe(true);
    expect(wakeBody.hubUrl).toBe("/agy-hub/#t=tok-abc-123");
    expect(fake.storageMap.get("hubRunning")).toBe(true);

    // Once running + hubEnsured, agy-hub routes to port 4401
    const proxyRes = await fake.sandbox.fetch(
      new Request("https://agents.example.com/", {
        headers: { "X-Sandbox-Surface": "agy-hub", "X-Sandbox-May-Start": "0" },
      }),
    );
    expect(proxyRes.status).toBe(200);
    expect(fake.container.getTcpPort).toHaveBeenCalledWith(4401);

    // /status reports hub_running and 60m idle limit
    const st = (await (await fake.sandbox.fetch(new Request("https://sandbox/status"))).json()) as {
      hub_running: boolean;
      idle_limit_ms: number;
    };
    expect(st.hub_running).toBe(true);
    expect(st.idle_limit_ms).toBe(60 * 60_000);

    // 30m idle does NOT stop hubRunning (limit is 60m)
    const now = Date.now();
    fake.storageMap.set("lastActivity", now - 30 * 60_000);
    fake.storageMap.set("lastCodeActivity", now - 30 * 60_000);
    fake.storageMap.set("savedAt", now - 35 * 60_000);
    await fake.sandbox.alarm();
    expect(fake.container.destroy).not.toHaveBeenCalled();

    // 70m idle DOES stop and reset hubRunning
    fake.storageMap.set("lastActivity", now - 70 * 60_000);
    fake.storageMap.set("lastCodeActivity", now - 70 * 60_000);
    await fake.sandbox.alarm();
    expect(fake.container.destroy).toHaveBeenCalledWith("idle");
    expect(fake.storageMap.get("hubRunning")).toBe(false);
  });

  it("persists X-Sandbox-Antigravity-Allowed, invalidates codeEnsured on change, and toggles google.google-antigravity in ensureCodeServer()", async () => {
    const fake = fakeSandbox({ running: true, initialStorage: { codeRunning: true } });

    // Default-deny when header absent/0: skips --install-extension and passes "0" to state.vscdb scripts
    await fake.sandbox.fetch(
      new Request("https://code-dev.hermes-test.app/?folder=/workspace", {
        headers: {
          "X-Sandbox-Surface": "code",
          "X-Sandbox-May-Start": "1",
          "X-Sandbox-Antigravity-Allowed": "0",
        },
      }),
    );
    expect(fake.storageMap.get("antigravityAllowed")).toBe(false);
    const scriptDenied =
      fake.execCalls.find((argv) => (argv[2] ?? "").includes("/opt/code-server/bin/code-server"))?.[2] ?? "";
    expect(scriptDenied).not.toContain('--install-extension "Google.google-antigravity"');
    expect(scriptDenied).toContain('"$state_db" "0"');
    expect(scriptDenied).toContain('filtered.append({"id": "google.google-antigravity"})');

    // Flip to allowed: invalidates codeEnsured, re-runs script with --install-extension and "1"
    const beforeAllowExecs = fake.execCalls.length;
    await fake.sandbox.fetch(
      new Request("https://code-dev.hermes-test.app/?folder=/workspace", {
        headers: {
          "X-Sandbox-Surface": "code",
          "X-Sandbox-May-Start": "1",
          "X-Sandbox-Antigravity-Allowed": "1",
        },
      }),
    );
    expect(fake.storageMap.get("antigravityAllowed")).toBe(true);
    expect(fake.execCalls.length).toBeGreaterThan(beforeAllowExecs);
    const scriptAllowed =
      fake.execCalls
        .slice(beforeAllowExecs)
        .find((argv) => (argv[2] ?? "").includes("/opt/code-server/bin/code-server"))?.[2] ?? "";
    expect(scriptAllowed).toContain('--install-extension "Google.google-antigravity"');
    expect(scriptAllowed).toContain('"$state_db" "1"');
  });
});

describe("DO restart recovery, lock deduplication, and deferred checkpoints", () => {
  it("deduplicates concurrent ensureCodeServer() calls inside the exclusive lock", async () => {
    const fake = fakeSandbox({ running: false, initialStorage: { antigravityAllowed: true } });
    const reqs = [
      fake.sandbox.fetch(
        new Request("https://sandbox/?folder=/workspace", {
          headers: { "X-Sandbox-Surface": "code", "X-Sandbox-May-Start": "1" },
        }),
      ),
      fake.sandbox.fetch(
        new Request("https://sandbox/static/a.js", {
          headers: { "X-Sandbox-Surface": "code", "X-Sandbox-May-Start": "1" },
        }),
      ),
      fake.sandbox.fetch(
        new Request("https://sandbox/static/b.js", {
          headers: { "X-Sandbox-Surface": "code", "X-Sandbox-May-Start": "1" },
        }),
      ),
    ];
    const results = await Promise.all(reqs);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);

    const codeStartExecs = fake.execCalls.filter((argv) =>
      (argv[2] ?? "").includes("/opt/code-server/bin/code-server"),
    );
    expect(codeStartExecs).toHaveLength(1);
  });

  it("fast-recovers proxyCode() after DO restart with zero execs and falls back safely on error", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    // Happy fast-path: DO restarted with container running & codeRunning=true, no config header change.
    const fake = fakeSandbox({ running: true, initialStorage: { codeRunning: true } });
    await fake.getBlocked();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('"event":"do.resume"'));

    const res = await fake.sandbox.fetch(
      new Request("https://sandbox/proxy/33265/icons/js.svg", {
        headers: { "X-Sandbox-Surface": "code", "X-Sandbox-May-Start": "0" },
      }),
    );
    expect(res.status).toBe(200);
    expect(fake.execCalls).toHaveLength(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('"event":"code.fast_recover"'));

    // Fallback on GET: first getTcpPort(3000).fetch throws -> ensureCodeServer(true) -> retry succeeds.
    const retryFake = fakeSandbox({ running: true, initialStorage: { codeRunning: true } });
    retryFake.portFetch
      .mockRejectedValueOnce(new Error("connection refused"))
      .mockResolvedValueOnce(new Response("recovered", { status: 200 }));
    const retryRes = await retryFake.sandbox.fetch(
      new Request("https://sandbox/static/main.js", {
        headers: { "X-Sandbox-Surface": "code", "X-Sandbox-May-Start": "0" },
      }),
    );
    expect(retryRes.status).toBe(200);
    expect(await retryRes.text()).toBe("recovered");
    expect(retryFake.portFetch).toHaveBeenCalledTimes(2);
    expect(
      retryFake.execCalls.filter((argv) => (argv[2] ?? "").includes("/opt/code-server/bin/code-server")),
    ).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"event":"code.fast_recover_failed"'));

    // Non-idempotent POST must NOT auto-retry after fallback ensureCodeServer(true).
    const postFake = fakeSandbox({ running: true, initialStorage: { codeRunning: true } });
    postFake.portFetch.mockRejectedValueOnce(new Error("connection refused"));
    const postRes = await postFake.sandbox.fetch(
      new Request("https://sandbox/proxy/33265/rpc", {
        method: "POST",
        body: "{}",
        headers: { "X-Sandbox-Surface": "code", "X-Sandbox-May-Start": "0" },
      }),
    );
    expect(postRes.status).toBe(500);
    expect(postFake.portFetch).toHaveBeenCalledTimes(1);
    expect(
      postFake.execCalls.filter((argv) => (argv[2] ?? "").includes("/opt/code-server/bin/code-server")),
    ).toHaveLength(1);

    log.mockRestore();
    warn.mockRestore();
  });

  it("fast-recovers proxyAgyHub() after DO restart and returns 503 if relay port fails", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const fake = fakeSandbox({ running: true, initialStorage: { hubRunning: true } });
    const res = await fake.sandbox.fetch(
      new Request("https://agents.example.com/connect-websocket", {
        headers: { "X-Sandbox-Surface": "agy-hub", "X-Sandbox-May-Start": "0" },
      }),
    );
    expect(res.status).toBe(200);
    expect(fake.container.getTcpPort).toHaveBeenCalledWith(4401);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('"event":"hub.fast_recover"'));

    const failing = fakeSandbox({ running: true, initialStorage: { hubRunning: true } });
    failing.portFetch.mockRejectedValueOnce(new Error("relay down"));
    const failRes = await failing.sandbox.fetch(
      new Request("https://agents.example.com/connect-websocket", {
        headers: { "X-Sandbox-Surface": "agy-hub", "X-Sandbox-May-Start": "0" },
      }),
    );
    expect(failRes.status).toBe(503);
    expect(await failRes.json()).toEqual({ state: "asleep" });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"event":"hub.fast_recover_failed"'));

    log.mockRestore();
    warn.mockRestore();
  });

  it("defers 15m checkpoint save() during active UI proxy traffic without mutating activity timestamps", async () => {
    const now = Date.now();
    const initialActivity = now - 5 * 60_000;
    const savedAt = now - 20 * 60_000;
    const fake = fakeSandbox({
      running: true,
      initialStorage: {
        codeRunning: true,
        lastActivity: initialActivity,
        lastCodeActivity: initialActivity,
        savedAt,
      },
    });

    // Record in-memory proxy traffic without changing stored activity timestamps.
    await fake.sandbox.fetch(
      new Request("https://sandbox/static/app.js", {
        headers: { "X-Sandbox-Surface": "code", "X-Sandbox-May-Start": "0" },
      }),
    );
    expect(fake.storageMap.get("lastActivity")).toBe(initialActivity);
    expect(fake.storageMap.get("lastCodeActivity")).toBe(initialActivity);

    // Recent proxy traffic defers checkpoint save().
    await fake.sandbox.alarm();
    expect(fake.container.snapshotContainer).not.toHaveBeenCalled();

    // Once proxy traffic and code activity are older than 2m, checkpoint save() runs.
    (fake.sandbox as any).lastProxyTraffic = now - 3 * 60_000;
    await fake.sandbox.alarm();
    expect(fake.container.snapshotContainer).toHaveBeenCalledTimes(1);

    // If unsaved changes exceed 60m, checkpoint save() runs even with active proxy traffic.
    (fake.sandbox as any).lastProxyTraffic = Date.now();
    fake.storageMap.set("savedAt", Date.now() - 65 * 60_000);
    fake.storageMap.set("lastCodeActivity", Date.now() - 5 * 60_000);
    await fake.sandbox.alarm();
    expect(fake.container.snapshotContainer).toHaveBeenCalledTimes(2);
  });

  it("hardens state_needs_fix SQLite check with timeout=2.0 and locked/busy tolerance", async () => {
    const fake = fakeSandbox({ running: false, initialStorage: { antigravityAllowed: true } });
    await fake.sandbox.fetch(
      new Request("https://sandbox/?folder=/workspace", {
        headers: { "X-Sandbox-Surface": "code", "X-Sandbox-May-Start": "1" },
      }),
    );
    const codeStartScript =
      fake.execCalls.find((argv) => (argv[2] ?? "").includes("/opt/code-server/bin/code-server"))?.[2] ?? "";
    expect(codeStartScript).toContain("timeout=2.0");
    expect(codeStartScript).toContain("except sqlite3.OperationalError as e:");
    expect(codeStartScript).toContain('"locked" in msg or "busy" in msg');
  });
});
