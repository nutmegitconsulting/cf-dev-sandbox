#!/usr/bin/env node
// Content-hashed container image helper for cf-dev-sandbox CI/CD.
//
// Computes a deterministic SHA-256 hash over Dockerfile inputs (Dockerfile,
// vscode-ext/), checks whether tag `ch-<hash16>` already exists in Cloudflare's
// managed registry, builds + pushes only on a cache miss (or --force-rebuild),
// and emits a digest-pinned `@sha256:...` ref required by Wrangler for
// `scheduling_policy: "durable_object"`.
//
// Usage:
//   node scripts/ensure-container-image.mjs --repo <name> [options]
//
// Options:
//   --repo <name>              Managed registry repository name (required unless --override-image)
//   --pin-digest               Emit digest-pinned `@sha256:...` ref as `ref` (default: true)
//   --no-pin-digest            Emit tag ref `:ch-<hash16>` as `ref`
//   --force-rebuild            Skip cache check and rebuild + push
//   --check-only               Check cache only; never invoke docker/wrangler build
//   --override-image <ref>     Use an explicit image reference without hashing or building
//
// Environment:
//   CLOUDFLARE_ACCOUNT_ID      Required unless --override-image is set
//   FORCE_REBUILD              "true" or "1" enables --force-rebuild
//   GITHUB_OUTPUT              If set, appends ref/tag_ref/digest_ref/hash/tag/cache_hit outputs
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_INPUT_ENTRIES = ["Dockerfile", "vscode-ext"];
export const REGISTRY_HOST = "registry.cloudflare.com";
const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

const ACCOUNT_ID_RE = /^[a-f0-9]{32}$/;
const REPO_RE = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;

function collectFiles(absPath, out) {
  const st = statSync(absPath);
  if (st.isFile()) {
    out.push(absPath);
    return;
  }
  if (!st.isDirectory()) return;
  for (const name of readdirSync(absPath)) {
    collectFiles(join(absPath, name), out);
  }
}

export function computeInputsHash(rootDir = process.cwd(), entries = DEFAULT_INPUT_ENTRIES) {
  const dockerfilePath = join(rootDir, "Dockerfile");
  if (!existsSync(dockerfilePath) || !statSync(dockerfilePath).isFile()) {
    throw new Error(`Dockerfile not found at ${dockerfilePath}`);
  }

  const files = [];
  for (const entry of entries) {
    const abs = join(rootDir, entry);
    if (!existsSync(abs)) continue;
    collectFiles(abs, files);
  }

  const relFiles = files
    .map((f) => ({ abs: f, rel: relative(rootDir, f).split(sep).join("/") }))
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  const hash = createHash("sha256");
  for (const { abs, rel } of relFiles) {
    const content = readFileSync(abs);
    hash.update(`${rel}\0${content.byteLength}\0`);
    hash.update(content);
  }
  return hash.digest("hex").slice(0, 16);
}

export function parseWranglerJson(stdout) {
  const text = String(stdout ?? "");
  const start = text.indexOf("{");
  if (start === -1) {
    throw new Error("Wrangler output did not contain a JSON object");
  }
  return JSON.parse(text.slice(start));
}

export function getPullPassword({ cwd = process.cwd() } = {}) {
  const out = execFileSync(
    "npx",
    ["wrangler", "containers", "registries", "credentials", REGISTRY_HOST, "--pull", "--json"],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  const parsed = parseWranglerJson(out);
  if (!parsed || typeof parsed.password !== "string" || !parsed.password) {
    throw new Error("Registry credentials response did not contain a password");
  }
  return parsed.password;
}

export async function lookupManifestDigest({
  accountId,
  repo,
  tag,
  password,
  fetcher = globalThis.fetch,
}) {
  const auth = Buffer.from(`v1:${password}`).toString("base64");
  const url = `https://${REGISTRY_HOST}/v2/${accountId}/${repo}/manifests/${tag}`;
  const res = await fetcher(url, {
    method: "HEAD",
    headers: {
      Authorization: `Basic ${auth}`,
      Accept: MANIFEST_ACCEPT,
    },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`Registry manifest HEAD failed for ${repo}:${tag} (HTTP ${res.status})`);
  }
  const digest = res.headers.get("docker-content-digest");
  if (!digest || !/^sha256:[a-f0-9]{64}$/.test(digest)) {
    throw new Error(`Registry manifest response for ${repo}:${tag} missing valid Docker-Content-Digest`);
  }
  return digest;
}

export function defaultBuildAndPush({ repo, tag, cwd = process.cwd() }) {
  execFileSync(
    "npx",
    ["wrangler", "containers", "build", ".", "-t", `${repo}:${tag}`, "--push"],
    { cwd, stdio: "inherit" },
  );
}

export async function ensureContainerImage({
  accountId,
  repo,
  rootDir = process.cwd(),
  entries = DEFAULT_INPUT_ENTRIES,
  pinDigest = true,
  forceRebuild = false,
  checkOnly = false,
  overrideImage = "",
  getPassword = () => getPullPassword({ cwd: rootDir }),
  buildAndPush = ({ repo: r, tag: t }) => defaultBuildAndPush({ repo: r, tag: t, cwd: rootDir }),
  fetcher = globalThis.fetch,
}) {
  const override = (overrideImage ?? "").trim();
  if (override) {
    return {
      ref: override,
      tagRef: override,
      digestRef: override.includes("@sha256:") ? override : null,
      hash: "",
      tag: "",
      cacheHit: true,
    };
  }

  const cleanAccountId = (accountId ?? "").trim();
  if (!ACCOUNT_ID_RE.test(cleanAccountId)) {
    throw new Error("CLOUDFLARE_ACCOUNT_ID must be a 32-character lowercase hex account ID");
  }
  const cleanRepo = (repo ?? "").trim();
  if (!REPO_RE.test(cleanRepo)) {
    throw new Error(`Invalid repository name "${cleanRepo}"`);
  }

  const hash = computeInputsHash(rootDir, entries);
  const tag = `ch-${hash}`;
  const tagRef = `${REGISTRY_HOST}/${cleanAccountId}/${cleanRepo}:${tag}`;

  const password = await getPassword();
  let digest = null;
  let cacheHit = false;

  if (!forceRebuild) {
    digest = await lookupManifestDigest({
      accountId: cleanAccountId,
      repo: cleanRepo,
      tag,
      password,
      fetcher,
    });
    if (digest) cacheHit = true;
  }

  if (!cacheHit) {
    if (checkOnly) {
      return { ref: tagRef, tagRef, digestRef: null, hash, tag, cacheHit: false };
    }
    await buildAndPush({ repo: cleanRepo, tag });
    digest = await lookupManifestDigest({
      accountId: cleanAccountId,
      repo: cleanRepo,
      tag,
      password,
      fetcher,
    });
    if (!digest) {
      throw new Error(`Image ${cleanRepo}:${tag} was pushed but manifest lookup returned 404`);
    }
  }

  const digestRef = `${REGISTRY_HOST}/${cleanAccountId}/${cleanRepo}@${digest}`;
  return {
    ref: pinDigest ? digestRef : tagRef,
    tagRef,
    digestRef,
    hash,
    tag,
    cacheHit,
  };
}

function parseArgs(argv) {
  const opts = {
    repo: "",
    pinDigest: true,
    forceRebuild: process.env.FORCE_REBUILD === "true" || process.env.FORCE_REBUILD === "1",
    checkOnly: false,
    overrideImage: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--repo" && argv[i + 1] !== undefined) {
      opts.repo = argv[++i];
    } else if (arg === "--pin-digest") {
      opts.pinDigest = true;
    } else if (arg === "--no-pin-digest") {
      opts.pinDigest = false;
    } else if (arg === "--force-rebuild") {
      opts.forceRebuild = true;
    } else if (arg === "--check-only") {
      opts.checkOnly = true;
    } else if (arg === "--override-image" && argv[i + 1] !== undefined) {
      opts.overrideImage = argv[++i];
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const result = await ensureContainerImage({
      accountId: process.env.CLOUDFLARE_ACCOUNT_ID || "",
      repo: opts.repo,
      pinDigest: opts.pinDigest,
      forceRebuild: opts.forceRebuild,
      checkOnly: opts.checkOnly,
      overrideImage: opts.overrideImage,
    });
    console.log(`ref=${result.ref}`);
    console.log(`tag_ref=${result.tagRef}`);
    console.log(`digest_ref=${result.digestRef ?? ""}`);
    console.log(`hash=${result.hash}`);
    console.log(`tag=${result.tag}`);
    console.log(`cache_hit=${result.cacheHit}`);
    if (process.env.GITHUB_OUTPUT) {
      const lines = [
        `ref=${result.ref}`,
        `tag_ref=${result.tagRef}`,
        `digest_ref=${result.digestRef ?? ""}`,
        `hash=${result.hash}`,
        `tag=${result.tag}`,
        `cache_hit=${result.cacheHit}`,
      ].join("\n") + "\n";
      appendFileSync(process.env.GITHUB_OUTPUT, lines);
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
