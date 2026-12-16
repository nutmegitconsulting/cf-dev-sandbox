import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => {
  class MockDurableObject {
    constructor(
      public ctx: unknown,
      public env: unknown,
    ) {}
  }
  return { DurableObject: MockDurableObject };
});

import { DevSandbox, type Env } from "../src/index";


function fakeSandbox(options: {
  interceptOutboundHttp?: (addr: string, binding: Fetcher) => Promise<void> | void;
  interceptThrows?: boolean;
  running?: boolean;
  snapshotId?: string;
}) {
  const calls: Array<{ addr: string; binding: Fetcher }> = [];
  const container = {
    images: { sandbox: "sandbox-image" },
    running: Boolean(options.running),
    start: vi.fn(async () => {
      container.running = true;
    }),
    setInactivityTimeout: vi.fn(async () => {}),
    interceptOutboundHttp: options.interceptOutboundHttp ?? (async (addr: string, binding: Fetcher) => {
      calls.push({ addr, binding });
    }),
  };
  if (options.interceptThrows) {
    container.interceptOutboundHttp = async () => {
      throw new Error("boom");
    };
  }

  let blocked: Promise<unknown> | undefined;
  const ctx = {
    storage: {
      get: vi.fn(async () => new Map(options.snapshotId ? [["snapshotId", options.snapshotId]] : [])),
      put: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
      list: vi.fn(async () => new Map()),
    },
    container,
    blockConcurrencyWhile: vi.fn((callback: () => Promise<unknown>) => {
      blocked = callback();
      return blocked;
    }),
  };

  const env: {
    DEV_SANDBOX: DurableObjectNamespace<DevSandbox>;
    LOCAL_INFERENCE?: Fetcher;
  } = {
    DEV_SANDBOX: {} as DurableObjectNamespace<DevSandbox>,
    LOCAL_INFERENCE: { fetch: vi.fn() } as unknown as Fetcher,
  };
  const sandbox = new DevSandbox(ctx as never, env as never);
  return { calls, container, ctx, env, sandbox, getBlocked: () => blocked };
}

describe("local inference VPC intercept", () => {
  it("registers the intercept on fresh startup", async () => {
    const fake = fakeSandbox({ running: false });

    await (fake.sandbox as any).boot();

    expect(fake.container.start).toHaveBeenCalled();
    expect(fake.calls).toEqual([{ addr: "local-inference.internal", binding: fake.env.LOCAL_INFERENCE }]);
  });

  it("registers the intercept when restoring from a snapshot", async () => {
    const fake = fakeSandbox({ running: false, snapshotId: "snap-123" });

    await (fake.sandbox as any).boot();

    expect(fake.container.start).toHaveBeenCalledWith(
      expect.objectContaining({ containerSnapshot: { id: "snap-123" } }),
    );
    expect(fake.calls).toEqual([{ addr: "local-inference.internal", binding: fake.env.LOCAL_INFERENCE }]);
  });

  it("registers the intercept when resuming an already-running container", async () => {
    const fake = fakeSandbox({ running: true });

    await fake.getBlocked();

    expect(fake.calls).toEqual([{ addr: "local-inference.internal", binding: fake.env.LOCAL_INFERENCE }]);
  });

  it("does not attempt an intercept when unbound", async () => {
    const fake = fakeSandbox({ running: false });
    fake.env.LOCAL_INFERENCE = undefined;

    await (fake.sandbox as any).boot();

    expect(fake.calls).toEqual([]);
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
