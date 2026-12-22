import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  TTL_EXT_JS_B64,
  TTL_EXT_PACKAGE_JSON_B64,
  TTL_EXT_VERSION,
} from "../src/ttl-extension.ts";

const require = createRequire(import.meta.url);

describe("af-sandbox-ttl extension parity", () => {
  it("targets workspace Node host (no browser entrypoint) and matches embedded base64", () => {
    const extDir = resolve(process.cwd(), "vscode-ext/af-sandbox-ttl");
    const diskPkg = readFileSync(resolve(extDir, "package.json"), "utf8");
    const diskJs = readFileSync(resolve(extDir, "extension.js"), "utf8");
    const parsed = JSON.parse(diskPkg);

    expect(parsed.main).toBe("./extension.js");
    expect(parsed.browser).toBeUndefined();
    expect(parsed.extensionKind).toEqual(["workspace"]);
    expect(parsed.version).toBe(TTL_EXT_VERSION);
    expect(parsed.contributes.commands.map((c) => c.command)).toContain("afSandboxTtl.openMenu");
    expect(parsed.contributes.commands.map((c) => c.command)).toContain("afSandboxTtl.refreshModels");
    expect(diskJs).not.toContain("onDidWriteTerminalData");
    expect(Buffer.from(TTL_EXT_PACKAGE_JSON_B64, "base64").toString("utf8")).toBe(diskPkg);
    expect(Buffer.from(TTL_EXT_JS_B64, "base64").toString("utf8")).toBe(diskJs);
  });

  it("syncs managed AI model groups into chatLanguageModels.json while preserving user groups and failing soft", async () => {
    const extPath = resolve(process.cwd(), "vscode-ext/af-sandbox-ttl/extension.js");
    const { syncAiModels } = require(extPath);
    const tmpDir = mkdtempSync(join(tmpdir(), "af-ttl-models-"));

    try {
      const userDir = join(tmpDir, "User");
      mkdirSync(userDir, { recursive: true });
      const configPath = join(userDir, "chatLanguageModels.json");

      const userGroup = {
        name: "My Custom Provider",
        vendor: "customendpoint",
        apiKey: "${input:chat.lm.secret.12345}",
        apiType: "chat-completions",
        models: [
          {
            id: "custom-model",
            name: "Custom Model",
            url: "https://example.invalid/v1/chat/completions",
            toolCalling: true,
            vision: false,
            streaming: true,
            maxInputTokens: 64000,
            maxOutputTokens: 8192,
          },
        ],
      };
      writeFileSync(configPath, JSON.stringify([userGroup], null, 2) + "\n", "utf8");

      const firstFetch = async (url) => {
        if (url === "https://cf-aig-proxy.dev/v1/models") {
          return {
            ok: true,
            json: async () => ({
              object: "list",
              data: [
                { id: "gpt-test", name: "GPT Test", context_length: 200000 },
                { id: "claude-test", name: "Claude Test" },
              ],
            }),
          };
        }
        if (url === "http://local-inference.internal/v1/models") {
          return {
            ok: true,
            json: async () => ({
              object: "list",
              data: [{ id: "qwen-local", context_length: 32768 }],
            }),
          };
        }
        throw new Error(`unexpected url: ${url}`);
      };

      const res1 = await syncAiModels({
        userDataDir: tmpDir,
        fetchImpl: firstFetch,
        env: { AI_PROXY_HOSTNAME: "cf-aig-proxy.dev" },
      });
      expect(res1.changed).toBe(true);
      expect(res1.results).toEqual([
        { name: "Cloudflare AI Gateway", ok: true, count: 2 },
        { name: "Internal AI", ok: true, count: 1 },
      ]);

      const written1 = JSON.parse(readFileSync(configPath, "utf8"));
      expect(written1).toHaveLength(3);
      expect(written1.find((g) => g.name === "My Custom Provider")).toEqual(userGroup);
      const cfGroup = written1.find((g) => g.name === "Cloudflare AI Gateway");
      expect(cfGroup.vendor).toBe("customendpoint");
      expect(cfGroup.apiKey).toBe("sandbox-proxy");
      expect(cfGroup.apiType).toBe("chat-completions");
      expect(cfGroup.models[0]).toMatchObject({
        id: "gpt-test",
        name: "GPT Test",
        url: "https://cf-aig-proxy.dev/v1/chat/completions",
        toolCalling: true,
        vision: true,
        streaming: true,
        maxInputTokens: 200000 - 16384,
        maxOutputTokens: 16384,
      });
      expect(cfGroup.models[1].maxInputTokens).toBe(128000);

      const internalGroup = written1.find((g) => g.name === "Internal AI");
      expect(internalGroup.models[0]).toMatchObject({
        id: "qwen-local",
        name: "qwen-local",
        url: "http://local-inference.internal/v1/chat/completions",
        maxInputTokens: 16384,
      });

      // Re-sync with identical data does not rewrite the file.
      const resNoop = await syncAiModels({
        userDataDir: tmpDir,
        fetchImpl: firstFetch,
        env: { AI_PROXY_HOSTNAME: "cf-aig-proxy.dev" },
      });
      expect(resNoop.changed).toBe(false);

      // Transient failure on Internal AI preserves previous Internal AI group.
      // Cloudflare AI Gateway returning 0 models removes its managed group.
      const flakyFetch = async (url) => {
        if (url === "https://cf-aig-proxy.dev/v1/models") {
          return { ok: true, json: async () => ({ data: [] }) };
        }
        throw new Error("vpc unreachable");
      };
      const res2 = await syncAiModels({
        userDataDir: tmpDir,
        fetchImpl: flakyFetch,
        env: { AI_PROXY_HOSTNAME: "cf-aig-proxy.dev" },
      });
      expect(res2.changed).toBe(true);
      const written2 = JSON.parse(readFileSync(configPath, "utf8"));
      expect(written2.find((g) => g.name === "Cloudflare AI Gateway")).toBeUndefined();
      expect(written2.find((g) => g.name === "Internal AI")).toEqual(internalGroup);
      expect(written2.find((g) => g.name === "My Custom Provider")).toEqual(userGroup);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("formats checking, active, idle, warning, urgent, lease, asleep, stopping, and offline status bar states clearly", () => {
    const extPath = resolve(process.cwd(), "vscode-ext/af-sandbox-ttl/extension.js");
    const { formatStatusPresentation, formatDurationCompact, isUserDocument } = require(extPath);
    const now = 1_700_000_000_000;
    const min = 60_000;

    expect(formatDurationCompact(59 * min + 30_000)).toBe("59m");
    expect(formatDurationCompact(60 * min)).toBe("1h");
    expect(formatDurationCompact(65 * min)).toBe("1h 5m");
    expect(formatDurationCompact(30_000)).toBe("<1m");

    expect(formatStatusPresentation(null, { initialized: false }, now)).toMatchObject({
      state: "checking",
      text: "$(sync~spin) Sandbox: Checking…",
      backgroundColorId: undefined,
      colorId: undefined,
    });

    expect(formatStatusPresentation(null, { initialized: true }, now)).toMatchObject({
      state: "offline",
      text: "$(error) Sandbox: Offline",
      backgroundColorId: "statusBarItem.errorBackground",
    });

    expect(formatStatusPresentation({ running: false, parked: true }, {}, now)).toMatchObject({
      state: "asleep",
      text: "$(circle-slash) Sandbox: Asleep",
      backgroundColorId: "statusBarItem.warningBackground",
    });

    expect(
      formatStatusPresentation(
        { running: true, parked: false, stopping: true, lease: { stopsAt: now + 5 * min, reason: "idle", warn: true } },
        {},
        now,
      ),
    ).toMatchObject({
      state: "stopping",
      text: "$(sync~spin) Sandbox: Saving & stopping…",
      backgroundColorId: "statusBarItem.errorBackground",
    });

    expect(
      formatStatusPresentation(
        { running: true, parked: false, lease: { stopsAt: now + 5 * min, reason: "idle", warn: true } },
        { stopping: true },
        now,
      ),
    ).toMatchObject({
      state: "stopping",
      text: "$(sync~spin) Sandbox: Saving & stopping…",
      backgroundColorId: "statusBarItem.errorBackground",
    });

    expect(
      formatStatusPresentation(
        { running: true, parked: false, lease: { stopsAt: now - 1000, reason: "idle", warn: true } },
        {},
        now,
      ),
    ).toMatchObject({
      state: "stopping",
      text: "$(sync~spin) Sandbox: Saving & stopping…",
      backgroundColorId: "statusBarItem.errorBackground",
    });

    expect(
      formatStatusPresentation(
        {
          running: true,
          parked: false,
          last_activity: now - 30_000,
          lease: { stopsAt: now + 59 * min + 30_000, reason: "idle", warn: false },
        },
        {},
        now,
      ),
    ).toMatchObject({
      state: "active",
      text: "$(pulse) Sandbox: Active · 59m",
      colorId: "charts.green",
    });

    // Transitions to yellow Idle after >= 60s even if localState.dirty is still true.
    expect(
      formatStatusPresentation(
        {
          running: true,
          parked: false,
          last_activity: now - 65_000,
          lease: { stopsAt: now + 58 * min + 55_000, reason: "idle", warn: false },
        },
        { dirty: true },
        now,
      ),
    ).toMatchObject({
      state: "idle",
      text: "$(clock) Sandbox: Idle 1m · sleeps in 58m",
      colorId: "charts.yellow",
    });

    expect(
      formatStatusPresentation(
        {
          running: true,
          parked: false,
          last_activity: now - 12 * min,
          lease: { stopsAt: now + 48 * min, reason: "idle", warn: false },
        },
        {},
        now,
      ),
    ).toMatchObject({
      state: "idle",
      text: "$(clock) Sandbox: Idle 12m · sleeps in 48m",
      colorId: "charts.yellow",
    });

    expect(
      formatStatusPresentation(
        {
          running: true,
          parked: false,
          last_activity: now - 52 * min,
          lease: { stopsAt: now + 8 * min, reason: "idle", warn: true },
        },
        {},
        now,
      ),
    ).toMatchObject({
      state: "idle-warn",
      text: "$(warning) Sandbox: Idle · sleeps in 8m",
      backgroundColorId: "statusBarItem.warningBackground",
    });

    expect(
      formatStatusPresentation(
        {
          running: true,
          parked: false,
          last_activity: now - 58 * min - 30_000,
          lease: { stopsAt: now + 90_000, reason: "idle", warn: true },
        },
        {},
        now,
      ),
    ).toMatchObject({
      state: "idle-urgent",
      text: "$(warning) Sandbox: Sleeping in 1m!",
      backgroundColorId: "statusBarItem.errorBackground",
    });

    expect(
      formatStatusPresentation(
        {
          running: true,
          parked: false,
          lease: { stopsAt: now + 2 * 60 * min, reason: "lease", warn: false },
        },
        {},
        now,
      ),
    ).toMatchObject({
      state: "lease",
      text: "$(shield) Sandbox: Awake 2h",
      colorId: "charts.blue",
    });

    expect(
      formatStatusPresentation(
        {
          running: true,
          parked: false,
          lease: { stopsAt: now + 5 * min, reason: "lease", warn: true },
        },
        {},
        now,
      ),
    ).toMatchObject({
      state: "lease-warn",
      text: "$(warning) Sandbox: Lease · 5m left",
      backgroundColorId: "statusBarItem.warningBackground",
    });

    expect(
      formatStatusPresentation(
        {
          running: true,
          parked: false,
          lease: { stopsAt: now + 90_000, reason: "lease", warn: true },
        },
        {},
        now,
      ),
    ).toMatchObject({
      state: "lease-urgent",
      text: "$(warning) Sandbox: Lease ends in 1m!",
      backgroundColorId: "statusBarItem.errorBackground",
    });

    expect(isUserDocument({ uri: { scheme: "file", path: "/workspace/app.ts" } })).toBe(true);
    expect(isUserDocument({ uri: { scheme: "untitled", path: "Untitled-1" } })).toBe(true);
    expect(isUserDocument({ uri: { scheme: "vscode-remote", path: "/workspace/README.md" } })).toBe(true);
    expect(isUserDocument({ uri: { scheme: "vscode-chat-input", path: "/input" } })).toBe(true);
    expect(isUserDocument({ uri: { scheme: "output", path: "extension-output" } })).toBe(false);
    expect(isUserDocument({ uri: { scheme: "git", path: "/workspace/app.ts" } })).toBe(false);
    expect(isUserDocument({ uri: { scheme: "vscode-userdata", path: "/User/settings.json" } })).toBe(false);
    expect(
      isUserDocument({
        uri: { scheme: "file", path: "/root/.local/share/code-server/User/chatLanguageModels.json" },
      }),
    ).toBe(false);
    expect(isUserDocument(null)).toBe(false);
  });
});
