/**
 * Pure rules for the sandbox lifecycle, kept apart from the Durable Object so they can be tested
 * without a container.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How often a running sandbox is checked. */
export const CHECK_INTERVAL_MS = MINUTE;
/** A headless sandbox with no command for this long is saved and stopped (60m minimum). */
export const IDLE_LIMIT_MS = 60 * MINUTE;
/** A sandbox running VS Code or agy --hub with no real input for this long is saved and stopped. */
export const CODE_IDLE_LIMIT_MS = 60 * MINUTE;
/** Warn in the status bar when this much time remains before a lease or idle stop. */
export const LEASE_WARNING_MS = 10 * MINUTE;
/** Maximum manual keep-awake lease in hours. No hard session cap: active work stays up. */
export const MAX_LEASE_HOURS = 10;
/** A sandbox in use is saved at most this often, so a crash loses little. */
export const CHECKPOINT_INTERVAL_MS = 15 * MINUTE;
/** Defer background checkpoints while UI traffic happened within this window. */
export const UI_ACTIVE_DEFER_MS = 2 * MINUTE;
/** Force a background checkpoint once unsaved changes reach this age, even during active UI use. */
export const CHECKPOINT_MAX_DEFER_MS = 60 * MINUTE;
/** Backstop: the platform stops the instance if the checks themselves stop. Longer than a check. */
export const INACTIVITY_TIMEOUT_MS = 5 * MINUTE;

/**
 * Container snapshots expire 30 days after they are created or last restored. A sandbox that
 * nobody uses is woken (restored, which resets the 30 days) after this many days, at this hour UTC,
 * and stopped again this long later without a new save.
 */
export const KEEPALIVE_AFTER_DAYS = 25;
export const KEEPALIVE_HOUR_UTC = 9; // 4 AM EST / 5 AM EDT
export const KEEPALIVE_HOLD_MS = 5 * MINUTE;

export const MAX_COMMAND_BYTES = 1024 * 1024;
export const MAX_STDIN_BYTES = 8 * 1024 * 1024;
export const MAX_OUTPUT_BYTES = 1024 * 1024;
export const DEFAULT_TIMEOUT_S = 120;
export const MAX_TIMEOUT_S = 3600;

/** Interactive shells open at once in one sandbox. */
export const MAX_PTY_SESSIONS = 8;
/** A shell with input or output this recently counts as a command in flight: no save, no stop. */
export const PTY_ACTIVE_MS = MINUTE;
/** How often an open shell's traffic is written down as activity. */
export const PTY_ACTIVITY_WRITE_MS = 5_000;
export const PTY_DEFAULT_CWD = "/workspace";

/**
 * When to wake a stopped sandbox whose snapshot was created or last restored at `anchor`: the first
 * KEEPALIVE_HOUR_UTC on or after anchor + KEEPALIVE_AFTER_DAYS. Always inside the 30-day window.
 */
export function keepaliveDue(anchor: number): number {
  const earliest = anchor + KEEPALIVE_AFTER_DAYS * DAY;
  const due = new Date(earliest);
  due.setUTCHours(KEEPALIVE_HOUR_UTC, 0, 0, 0);
  if (due.getTime() < earliest) due.setUTCDate(due.getUTCDate() + 1);
  return due.getTime();
}

const KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** A sandbox key names a Durable Object. Anything else is refused, not cleaned up. */
export function validKey(key: string | null): key is string {
  return key !== null && KEY_RE.test(key);
}

export function clampTimeout(value: unknown): number {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_S;
  return Math.min(n, MAX_TIMEOUT_S);
}

/** Decodes command output, cut at MAX_OUTPUT_BYTES with a note so the caller knows. */
export function decodeCapped(bytes: ArrayBuffer, limit = MAX_OUTPUT_BYTES): string {
  if (bytes.byteLength <= limit) return new TextDecoder().decode(bytes);
  const head = new TextDecoder().decode(bytes.slice(0, limit));
  return `${head}\n[cf-dev-sandbox: output cut at ${limit} bytes of ${bytes.byteLength}]\n`;
}

/** Constant-time comparison for the optional bearer token. */
export function sameSecret(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

const clampInt = (value: unknown, low: number, high: number, fallback: number): number => {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= low ? Math.min(n, high) : fallback;
};

export interface PtySize {
  cols: number;
  rows: number;
}

export function ptySize(cols: unknown, rows: unknown): PtySize {
  return { cols: clampInt(cols, 2, 1000, 80), rows: clampInt(rows, 2, 1000, 24) };
}

/** Where a shell starts: an absolute path, or the workspace. The shell itself falls back when it is missing. */
export function ptyCwd(value: string | null): string {
  if (!value || !value.startsWith("/") || value.length > 4096 || value.includes("\0")) return PTY_DEFAULT_CWD;
  return value;
}

/** A text frame from the client. Keystrokes travel as binary frames, so text is only ever control. */
export function ptyControl(text: string): { resize: PtySize } | null {
  try {
    const message = JSON.parse(text) as { resize?: unknown };
    if (Array.isArray(message.resize) && message.resize.length === 2) {
      return { resize: ptySize(message.resize[0], message.resize[1]) };
    }
  } catch {
    // not JSON
  }
  return null;
}

export interface LeaseState {
  /** Epoch ms when an explicit keep-awake lease expires. */
  leaseUntil?: number;
  /** Epoch ms when the user last tapped a keep-awake control. */
  lastTapAt?: number;
}

export interface LeaseView {
  /** Epoch ms when this sandbox is due to stop on its own, or null if unknown. */
  stopsAt: number | null;
  reason: "lease" | "idle" | null;
  /** True inside the final LEASE_WARNING_MS before stopsAt. */
  warn: boolean;
  /** True once now >= stopsAt. */
  due: boolean;
}

/** Parses CODE_IDLE_MINUTES env var with a 60m minimum (CODE_IDLE_LIMIT_MS). */
export function codeIdleLimitMs(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return CODE_IDLE_LIMIT_MS;
  const minutes = Number(value);
  return Number.isFinite(minutes) && minutes > 0 ? Math.max(CODE_IDLE_LIMIT_MS, minutes * MINUTE) : CODE_IDLE_LIMIT_MS;
}

/** Accepts integer hours 1..10 only. Anything else is refused. */
export function parseLeaseHours(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  if (value < 1 || value > MAX_LEASE_HOURS) return null;
  return value;
}

/** Counted from now (the tap), so renewing never stacks past MAX_LEASE_HOURS. */
export function nextLease(hours: number, now: number): Required<LeaseState> {
  return { leaseUntil: now + hours * HOUR, lastTapAt: now };
}

/** Computes when the sandbox will stop next: active lease takes precedence over idle timeout. */
export function leaseView(state: LeaseState, idleAnchor: number, idleLimitMs: number, now: number): LeaseView {
  let stopsAt: number | null = null;
  let reason: LeaseView["reason"] = null;
  if (typeof state.leaseUntil === "number" && state.leaseUntil > 0) {
    stopsAt = state.leaseUntil;
    reason = "lease";
  } else if (idleAnchor > 0) {
    stopsAt = idleAnchor + idleLimitMs;
    reason = "idle";
  }
  return {
    stopsAt,
    reason,
    warn: stopsAt !== null && now >= stopsAt - LEASE_WARNING_MS,
    due: stopsAt !== null && now >= stopsAt,
  };
}

export function checkpointIntervalMs(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return CHECKPOINT_INTERVAL_MS;
  const minutes = Number(value);
  return Number.isFinite(minutes) && minutes > 0
    ? Math.max(MINUTE, Math.floor(minutes * MINUTE))
    : CHECKPOINT_INTERVAL_MS;
}

export function checkpointMaxDeferMs(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return CHECKPOINT_MAX_DEFER_MS;
  const minutes = Number(value);
  return Number.isFinite(minutes) && minutes > 0
    ? Math.max(MINUTE, Math.floor(minutes * MINUTE))
    : CHECKPOINT_MAX_DEFER_MS;
}

export function shouldCheckpoint(
  now: number,
  savedAt: number,
  lastUiTrafficAt: number,
  inUse: boolean,
  changed: boolean,
  intervalMs = CHECKPOINT_INTERVAL_MS,
  maxDeferMs = CHECKPOINT_MAX_DEFER_MS,
): boolean {
  if (inUse || !changed || now - savedAt <= intervalMs) return false;
  if (
    lastUiTrafficAt > 0 &&
    now - lastUiTrafficAt < UI_ACTIVE_DEFER_MS &&
    now - savedAt <= maxDeferMs
  ) {
    return false;
  }
  return true;
}

/**
 * Anti-reconnect gate for VS Code requests:
 * - A parked container never wakes from HTTP/WS traffic (only explicit POST /code/wake).
 * - An asleep (unparked) container only wakes on document loads (X-Sandbox-May-Start: 1).
 */
export function wakeBlockReason(
  running: boolean,
  parked: boolean,
  mayStart: string | null,
): "parked" | "asleep" | null {
  if (running) return null;
  if (parked) return "parked";
  if (mayStart !== "1") return "asleep";
  return null;
}
