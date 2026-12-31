import { describe, expect, it } from "vitest";
import {
  CHECKPOINT_INTERVAL_MS,
  CHECKPOINT_MAX_DEFER_MS,
  CODE_IDLE_LIMIT_MS,
  IDLE_LIMIT_MS,
  KEEPALIVE_AFTER_DAYS,
  LEASE_WARNING_MS,
  UI_ACTIVE_DEFER_MS,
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
} from "../src/schedule";

const DAY = 86_400_000;
const utc = (s: string) => Date.parse(s);

describe("keepaliveDue", () => {
  it("is 09:00 UTC on day 25 when the snapshot was taken before 09:00", () => {
    expect(new Date(keepaliveDue(utc("2026-11-01T03:00:00Z"))).toISOString()).toBe("2026-11-26T09:00:00.000Z");
  });

  it("moves to the next day when day 25 is already past 09:00", () => {
    expect(new Date(keepaliveDue(utc("2026-11-01T15:30:00Z"))).toISOString()).toBe("2026-11-27T09:00:00.000Z");
  });

  it("keeps 09:00 exactly", () => {
    expect(new Date(keepaliveDue(utc("2026-11-01T09:00:00Z"))).toISOString()).toBe("2026-11-26T09:00:00.000Z");
  });

  it("is always after day 25 and before the 30-day expiry", () => {
    for (let h = 0; h < 48; h++) {
      const anchor = utc("2026-12-30T00:00:00Z") + h * 1_800_000;
      const due = keepaliveDue(anchor);
      expect(due).toBeGreaterThanOrEqual(anchor + KEEPALIVE_AFTER_DAYS * DAY);
      expect(due).toBeLessThan(anchor + 30 * DAY);
      expect(new Date(due).getUTCHours()).toBe(9);
    }
  });
});

describe("request checks", () => {
  it("accepts the keys the gateway and the plugin make, and nothing else", () => {
    expect(validKey("af-0a1b2c3d-4e5f-6789-abcd-ef0123456789")).toBe(true);
    expect(validKey("default--task_1")).toBe(true);
    expect(validKey(null)).toBe(false);
    expect(validKey("")).toBe(false);
    expect(validKey("a/b")).toBe(false);
    expect(validKey("x".repeat(65))).toBe(false);
  });

  it("clamps timeouts", () => {
    expect(clampTimeout(undefined)).toBe(120);
    expect(clampTimeout("30")).toBe(30);
    expect(clampTimeout(-1)).toBe(120);
    expect(clampTimeout(99_999)).toBe(3600);
  });

  it("cuts long output and says so", () => {
    const big = new TextEncoder().encode("a".repeat(20)).buffer as ArrayBuffer;
    expect(decodeCapped(big, 100)).toBe("a".repeat(20));
    const cut = decodeCapped(big, 5);
    expect(cut.startsWith("aaaaa\n[cf-dev-sandbox: output cut at 5 bytes of 20]")).toBe(true);
  });

  it("compares tokens", () => {
    expect(sameSecret("abc", "abc")).toBe(true);
    expect(sameSecret("abc", "abd")).toBe(false);
    expect(sameSecret("abc", "abcd")).toBe(false);
  });
});

describe("interactive shell", () => {
  it("takes a sane size and falls back to 80x24", () => {
    expect(ptySize("132", "43")).toEqual({ cols: 132, rows: 43 });
    expect(ptySize(null, "x")).toEqual({ cols: 80, rows: 24 });
    expect(ptySize(0, -5)).toEqual({ cols: 80, rows: 24 });
    expect(ptySize(99999, 2)).toEqual({ cols: 1000, rows: 2 });
  });

  it("starts in an absolute folder, else the workspace", () => {
    expect(ptyCwd("/workspace/app")).toBe("/workspace/app");
    expect(ptyCwd(null)).toBe("/workspace");
    expect(ptyCwd("app")).toBe("/workspace");
    expect(ptyCwd("/a\0b")).toBe("/workspace");
    expect(ptyCwd("/" + "a".repeat(5000))).toBe("/workspace");
  });

  it("reads a resize and ignores any other text frame", () => {
    expect(ptyControl('{"resize":[120,40]}')).toEqual({ resize: { cols: 120, rows: 40 } });
    expect(ptyControl('{"resize":[120]}')).toBeNull();
    expect(ptyControl("ls -la\n")).toBeNull();
    expect(ptyControl('{"exit":0}')).toBeNull();
  });
});

describe("code TTL, leases, and parked wake gate", () => {
  it("enforces a 60m minimum idle timeout for both headless and UI modes", () => {
    expect(IDLE_LIMIT_MS).toBe(60 * 60_000);
    expect(CODE_IDLE_LIMIT_MS).toBe(60 * 60_000);
    expect(codeIdleLimitMs(undefined)).toBe(60 * 60_000);
    expect(codeIdleLimitMs("30")).toBe(60 * 60_000);
    expect(codeIdleLimitMs("90")).toBe(90 * 60_000);
    expect(codeIdleLimitMs("0")).toBe(60 * 60_000);
    expect(codeIdleLimitMs("bad")).toBe(60 * 60_000);
  });

  it("parses integer lease hours 1..10 only", () => {
    for (const h of [1, 2, 4, 8, 10]) {
      expect(parseLeaseHours(h)).toBe(h);
    }
    expect(parseLeaseHours(0)).toBeNull();
    expect(parseLeaseHours(11)).toBeNull();
    expect(parseLeaseHours(1.5)).toBeNull();
    expect(parseLeaseHours("2")).toBeNull();
    expect(parseLeaseHours(null)).toBeNull();
  });

  it("computes nextLease from tap time without stacking", () => {
    const t0 = 1_000_000;
    const first = nextLease(2, t0);
    expect(first).toEqual({ leaseUntil: t0 + 2 * 3_600_000, lastTapAt: t0 });
    const renewed = nextLease(10, t0 + 60_000);
    expect(renewed).toEqual({ leaseUntil: t0 + 60_000 + 10 * 3_600_000, lastTapAt: t0 + 60_000 });
  });

  it("computes leaseView for active leases, idle fallback, warn, and due", () => {
    const now = 10_000_000;
    const active = leaseView({ leaseUntil: now + LEASE_WARNING_MS + 1000 }, now - 1000, CODE_IDLE_LIMIT_MS, now);
    expect(active).toEqual({
      stopsAt: now + LEASE_WARNING_MS + 1000,
      reason: "lease",
      warn: false,
      due: false,
    });

    const warning = leaseView({ leaseUntil: now + 60_000 }, now - 1000, CODE_IDLE_LIMIT_MS, now);
    expect(warning).toEqual({ stopsAt: now + 60_000, reason: "lease", warn: true, due: false });

    const idle = leaseView({}, now - 55 * 60_000, CODE_IDLE_LIMIT_MS, now);
    expect(idle).toEqual({
      stopsAt: now + 5 * 60_000,
      reason: "idle",
      warn: true,
      due: false,
    });

    const due = leaseView({}, now - 65 * 60_000, CODE_IDLE_LIMIT_MS, now);
    expect(due.due).toBe(true);
  });

  it("blocks parked sandboxes unconditionally and asleep sandboxes unless mayStart is 1", () => {
    expect(wakeBlockReason(true, true, "0")).toBeNull();
    expect(wakeBlockReason(false, true, "1")).toBe("parked");
    expect(wakeBlockReason(false, true, "0")).toBe("parked");
    expect(wakeBlockReason(false, false, "0")).toBe("asleep");
    expect(wakeBlockReason(false, false, null)).toBe("asleep");
    expect(wakeBlockReason(false, false, "1")).toBeNull();
  });

  it("defers background checkpoints during active UI traffic up to CHECKPOINT_MAX_DEFER_MS", () => {
    const now = 10_000_000;
    const staleSavedAt = now - CHECKPOINT_INTERVAL_MS - 1_000;
    const recentSavedAt = now - CHECKPOINT_INTERVAL_MS + 1_000;
    const activeUiAt = now - UI_ACTIVE_DEFER_MS + 5_000;
    const pausedUiAt = now - UI_ACTIVE_DEFER_MS - 5_000;
    const maxDeferredSavedAt = now - CHECKPOINT_MAX_DEFER_MS - 1_000;

    // Clean, in-use, or inside CHECKPOINT_INTERVAL_MS never checkpoints.
    expect(shouldCheckpoint(now, staleSavedAt, 0, false, false)).toBe(false);
    expect(shouldCheckpoint(now, staleSavedAt, 0, true, true)).toBe(false);
    expect(shouldCheckpoint(now, recentSavedAt, 0, false, true)).toBe(false);

    // Defers while UI traffic occurred within UI_ACTIVE_DEFER_MS and unsaved <= CHECKPOINT_MAX_DEFER_MS.
    expect(shouldCheckpoint(now, staleSavedAt, activeUiAt, false, true)).toBe(false);

    // Runs once UI traffic pauses past UI_ACTIVE_DEFER_MS.
    expect(shouldCheckpoint(now, staleSavedAt, pausedUiAt, false, true)).toBe(true);

    // Runs when no UI traffic has been recorded.
    expect(shouldCheckpoint(now, staleSavedAt, 0, false, true)).toBe(true);

    // Forces checkpoint past CHECKPOINT_MAX_DEFER_MS even during active UI traffic.
    expect(shouldCheckpoint(now, maxDeferredSavedAt, activeUiAt, false, true)).toBe(true);

    // Parses env var overrides cleanly and honors custom intervalMs / maxDeferMs.
    expect(checkpointIntervalMs(undefined)).toBe(CHECKPOINT_INTERVAL_MS);
    expect(checkpointIntervalMs("")).toBe(CHECKPOINT_INTERVAL_MS);
    expect(checkpointIntervalMs("0")).toBe(CHECKPOINT_INTERVAL_MS);
    expect(checkpointIntervalMs("bad")).toBe(CHECKPOINT_INTERVAL_MS);
    expect(checkpointIntervalMs("5")).toBe(5 * 60_000);
    expect(checkpointIntervalMs("0.5")).toBe(60_000);

    expect(checkpointMaxDeferMs(undefined)).toBe(CHECKPOINT_MAX_DEFER_MS);
    expect(checkpointMaxDeferMs("5")).toBe(5 * 60_000);
    expect(checkpointMaxDeferMs("0")).toBe(CHECKPOINT_MAX_DEFER_MS);
    expect(
      shouldCheckpoint(now, now - 6 * 60_000, activeUiAt, false, true, 5 * 60_000, 5 * 60_000),
    ).toBe(true);
    expect(
      shouldCheckpoint(now, now - 4 * 60_000, activeUiAt, false, true, 5 * 60_000, 5 * 60_000),
    ).toBe(false);
  });
});
