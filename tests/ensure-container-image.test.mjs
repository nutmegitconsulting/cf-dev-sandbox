import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeInputsHash,
  ensureContainerImage,
  lookupManifestDigest,
  parseWranglerJson,
} from "../scripts/ensure-container-image.mjs";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const REPO = "cf-dev-sandbox-devsandbox-sandbox";
const DIGEST = "sha256:2222222222222222222222222222222222222222222222222222222222222222";

const tempDirs = [];
function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), "sb-img-hash-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, "Dockerfile"), "FROM scratch\n");
  mkdirSync(join(dir, "vscode-ext", "af-sandbox-ttl"), { recursive: true });
  writeFileSync(join(dir, "vscode-ext", "af-sandbox-ttl", "extension.js"), "console.log(1);\n");
  writeFileSync(join(dir, "src-only.ts"), "export const x = 1;\n");
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("ensure-container-image", () => {
  it("computes deterministic hash over Dockerfile and vscode-ext only", () => {
    const dir = makeFixture();
    const h1 = computeInputsHash(dir);
    expect(h1).toMatch(/^[a-f0-9]{16}$/);
    expect(computeInputsHash(dir)).toBe(h1);

    writeFileSync(join(dir, "src-only.ts"), "export const x = 2;\n");
    expect(computeInputsHash(dir)).toBe(h1);

    writeFileSync(join(dir, "vscode-ext", "af-sandbox-ttl", "extension.js"), "console.log(2);\n");
    expect(computeInputsHash(dir)).not.toBe(h1);
  });

  it("parses JSON after Wrangler banner lines", () => {
    expect(parseWranglerJson('├ Loading\n{"password":"pw"}\n')).toEqual({ password: "pw" });
  });

  it("returns digest-pinned ref on cache hit without building", async () => {
    const dir = makeFixture();
    const buildAndPush = vi.fn();
    const fetcher = vi.fn(async () => new Response(null, { status: 200, headers: { "docker-content-digest": DIGEST } }));

    const result = await ensureContainerImage({
      accountId: ACCOUNT_ID,
      repo: REPO,
      rootDir: dir,
      getPassword: async () => "pw",
      buildAndPush,
      fetcher,
    });

    expect(result.cacheHit).toBe(true);
    expect(result.ref).toBe(`registry.cloudflare.com/${ACCOUNT_ID}/${REPO}@${DIGEST}`);
    expect(buildAndPush).not.toHaveBeenCalled();
  });

  it("builds, pushes, and returns digest-pinned ref on cache miss", async () => {
    const dir = makeFixture();
    const buildAndPush = vi.fn();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 200, headers: { "docker-content-digest": DIGEST } }));

    const result = await ensureContainerImage({
      accountId: ACCOUNT_ID,
      repo: REPO,
      rootDir: dir,
      getPassword: async () => "pw",
      buildAndPush,
      fetcher,
    });

    expect(result.cacheHit).toBe(false);
    expect(buildAndPush).toHaveBeenCalledTimes(1);
    expect(buildAndPush).toHaveBeenCalledWith({ repo: REPO, tag: `ch-${result.hash}` });
    expect(result.ref).toBe(`registry.cloudflare.com/${ACCOUNT_ID}/${REPO}@${DIGEST}`);
  });

  it("rebuilds when forceRebuild is true", async () => {
    const dir = makeFixture();
    const buildAndPush = vi.fn();
    const fetcher = vi.fn(async () => new Response(null, { status: 200, headers: { "docker-content-digest": DIGEST } }));

    const result = await ensureContainerImage({
      accountId: ACCOUNT_ID,
      repo: REPO,
      rootDir: dir,
      forceRebuild: true,
      getPassword: async () => "pw",
      buildAndPush,
      fetcher,
    });

    expect(result.cacheHit).toBe(false);
    expect(buildAndPush).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("throws on non-404 manifest errors", async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 502 }));
    await expect(
      lookupManifestDigest({ accountId: ACCOUNT_ID, repo: REPO, tag: "ch-x", password: "pw", fetcher }),
    ).rejects.toThrow(/HTTP 502/);
  });
});
