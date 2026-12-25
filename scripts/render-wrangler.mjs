#!/usr/bin/env node
// Renders a deployable wrangler config from wrangler.jsonc or wrangler.prod.jsonc,
// injecting the optional LOCAL_INFERENCE Workers VPC Service binding when
// AF_LOCAL_INFERENCE_SERVICE_ID (or LOCAL_INFERENCE_SERVICE_ID) is set.
//
// Usage:
//   node scripts/render-wrangler.mjs [--config wrangler.jsonc] [--out wrangler.local.jsonc]
//
// Environment variables:
//   AF_LOCAL_INFERENCE_SERVICE_ID  (or LOCAL_INFERENCE_SERVICE_ID) optional VPC Service UUID
//   AF_IMAGE                       (or SANDBOX_IMAGE) optional digest-pinned registry image ref
//   SANDBOX_WRANGLER_IN            optional input config path (default: wrangler.jsonc)
//   SANDBOX_WRANGLER_OUT           optional output config path (default: wrangler.local.jsonc)
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SLOT = "// LOCAL_INFERENCE_VPC_SLOT";
const SERVICES_SLOT = "// SERVICES_SLOT";
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const WORKER_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;
const DIGEST_IMAGE_RE = /^registry\.cloudflare\.com\/[a-f0-9]{32}\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*@sha256:[a-f0-9]{64}$/;
const DOCKERFILE_IMAGE_RE = /"images"\s*:\s*\{\s*"sandbox"\s*:\s*\{\s*"dockerfile"\s*:\s*"\.\/Dockerfile"\s*\}\s*\}/;

function isForbiddenSyntheticHostname(host) {
  const lower = host.toLowerCase();
  return lower.endsWith(".internal") || lower.endsWith(".local");
}

export function renderWranglerConfig(
  templateText,
  serviceId,
  aiProxyWorker = "",
  aiProxyHostname = "",
  sandboxImage = "",
  codeHostname = "",
  agentFlareWorker = "",
  hermesKanbanHostname = "",
) {
  if (!templateText.includes(SLOT)) {
    throw new Error(`template does not contain ${SLOT}`);
  }
  let out = templateText;
  const trimmed = (serviceId ?? "").trim();
  if (!trimmed) {
    out = out.replace(new RegExp(`^[ \\t]*${SLOT}\\r?\\n`, "m"), "");
  } else {
    if (!UUID_RE.test(trimmed)) {
      throw new Error(`LOCAL_INFERENCE service ID "${trimmed}" does not look like a UUID`);
    }
    const block = `"vpc_services": [{ "binding": "LOCAL_INFERENCE", "service_id": "${trimmed}", "remote": true }],`;
    out = out.replace(SLOT, block);
  }

  if (out.includes(SERVICES_SLOT)) {
    const services = [];
    const proxyName = (aiProxyWorker ?? "").trim();
    if (proxyName) {
      if (!WORKER_RE.test(proxyName)) {
        throw new Error(`AI_PROXY worker name "${proxyName}" is invalid`);
      }
      services.push({ binding: "AI_PROXY", service: proxyName });
    }
    const afName = (agentFlareWorker ?? "").trim();
    if (afName) {
      if (!WORKER_RE.test(afName)) {
        throw new Error(`AGENT_FLARE worker name "${afName}" is invalid`);
      }
      services.push({ binding: "AGENT_FLARE", service: afName, entrypoint: "KanbanGateway" });
    }
    if (services.length === 0) {
      out = out.replace(new RegExp(`^[ \\t]*${SERVICES_SLOT}\\r?\\n`, "m"), "");
    } else {
      out = out.replace(SERVICES_SLOT, `"services": ${JSON.stringify(services)},`);
    }
  }

  const host = (aiProxyHostname ?? "").trim();
  if (host) {
    if (!HOSTNAME_RE.test(host)) {
      throw new Error(`AI_PROXY_HOSTNAME "${host}" is invalid`);
    }
    out = out.replace(/"AI_PROXY_HOSTNAME":\s*"[^"]*"/, `"AI_PROXY_HOSTNAME": "${host}"`);
  }

  const kanbanHost = (hermesKanbanHostname ?? "").trim();
  if (kanbanHost) {
    if (!HOSTNAME_RE.test(kanbanHost) || isForbiddenSyntheticHostname(kanbanHost)) {
      throw new Error(`HERMES_KANBAN_HOSTNAME "${kanbanHost}" is invalid (must be a public-TLD hostname)`);
    }
    if (/"HERMES_KANBAN_HOSTNAME"\s*:/.test(out)) {
      out = out.replace(/"HERMES_KANBAN_HOSTNAME":\s*"[^"]*"/, `"HERMES_KANBAN_HOSTNAME": "${kanbanHost}"`);
    } else {
      out = out.replace(
        /("AI_PROXY_HOSTNAME":\s*"[^"]*")/,
        `$1,\n    "HERMES_KANBAN_HOSTNAME": "${kanbanHost}"`,
      );
    }
  }

  const codeHost = (codeHostname ?? "").trim();
  if (codeHost) {
    if (!HOSTNAME_RE.test(codeHost)) {
      throw new Error(`CODE_HOSTNAME "${codeHost}" is invalid`);
    }
    if (/"CODE_HOSTNAME"\s*:/.test(out)) {
      out = out.replace(/"CODE_HOSTNAME":\s*"[^"]*"/, `"CODE_HOSTNAME": "${codeHost}"`);
    } else {
      out = out.replace(
        /("AI_PROXY_HOSTNAME":\s*"[^"]*")/,
        `$1,\n    "CODE_HOSTNAME": "${codeHost}"`,
      );
    }
  }

  const img = (sandboxImage ?? "").trim();
  if (img) {
    if (!DIGEST_IMAGE_RE.test(img)) {
      throw new Error(
        `AF_IMAGE "${img}" must be a digest-pinned Cloudflare managed registry image (registry.cloudflare.com/<account-id>/<repo>@sha256:<64-hex>)`,
      );
    }
    if (!DOCKERFILE_IMAGE_RE.test(out)) {
      throw new Error('template does not contain "images": { "sandbox": { "dockerfile": "./Dockerfile" } }');
    }
    out = out.replace(DOCKERFILE_IMAGE_RE, `"images": { "sandbox": { "image": "${img}" } }`);
  }

  return out;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--config" && argv[i + 1]) {
      args.config = argv[++i];
    } else if (argv[i] === "--out" && argv[i + 1]) {
      args.out = argv[++i];
    } else {
      throw new Error(`unknown argument: ${argv[i]}`);
    }
  }
  return args;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const input = args.config || process.env.SANDBOX_WRANGLER_IN || "wrangler.jsonc";
    const output = args.out || process.env.SANDBOX_WRANGLER_OUT || "wrangler.local.jsonc";
    const serviceId = process.env.AF_LOCAL_INFERENCE_SERVICE_ID || process.env.LOCAL_INFERENCE_SERVICE_ID || "";
    const aiProxyWorker = process.env.AF_AI_PROXY_WORKER || process.env.AI_PROXY_WORKER || "";
    const aiProxyHostname = process.env.AF_AI_PROXY_HOSTNAME || process.env.AI_PROXY_HOSTNAME || "";
    const sandboxImage = process.env.AF_IMAGE || process.env.SANDBOX_IMAGE || "";
    const codeHostname = process.env.AF_CODE_HOSTNAME || process.env.CODE_HOSTNAME || "";
    const agentFlareWorker = process.env.AF_AGENT_FLARE_WORKER || process.env.AGENT_FLARE_WORKER || "";
    const hermesKanbanHostname = process.env.AF_HERMES_KANBAN_HOSTNAME || process.env.HERMES_KANBAN_HOSTNAME || "";
    const rendered = renderWranglerConfig(
      readFileSync(input, "utf8"),
      serviceId,
      aiProxyWorker,
      aiProxyHostname,
      sandboxImage,
      codeHostname,
      agentFlareWorker,
      hermesKanbanHostname,
    );
    writeFileSync(output, rendered);
    console.log(
      `wrote ${output} from ${input}${serviceId.trim() ? " (with LOCAL_INFERENCE)" : " (without LOCAL_INFERENCE)"}${aiProxyWorker.trim() ? " (with AI_PROXY)" : ""}${agentFlareWorker.trim() ? " (with AGENT_FLARE)" : ""}${sandboxImage.trim() ? " (with pinned image)" : ""}${codeHostname.trim() ? " (with CODE_HOSTNAME)" : ""}${hermesKanbanHostname.trim() ? " (with HERMES_KANBAN_HOSTNAME)" : ""}`,
    );
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
