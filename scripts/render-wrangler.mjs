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
//   SANDBOX_WRANGLER_IN            optional input config path (default: wrangler.jsonc)
//   SANDBOX_WRANGLER_OUT           optional output config path (default: wrangler.local.jsonc)
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SLOT = "// LOCAL_INFERENCE_VPC_SLOT";
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export function renderWranglerConfig(templateText, serviceId) {
  if (!templateText.includes(SLOT)) {
    throw new Error(`template does not contain ${SLOT}`);
  }
  const trimmed = (serviceId ?? "").trim();
  if (!trimmed) {
    return templateText.replace(new RegExp(`^[ \\t]*${SLOT}\\r?\\n`, "m"), "");
  }
  if (!UUID_RE.test(trimmed)) {
    throw new Error(`LOCAL_INFERENCE service ID "${trimmed}" does not look like a UUID`);
  }
  const block = `"vpc_services": [{ "binding": "LOCAL_INFERENCE", "service_id": "${trimmed}", "remote": true }],`;
  return templateText.replace(SLOT, block);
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
    const rendered = renderWranglerConfig(readFileSync(input, "utf8"), serviceId);
    writeFileSync(output, rendered);
    console.log(`wrote ${output} from ${input}${serviceId.trim() ? " (with LOCAL_INFERENCE)" : " (without LOCAL_INFERENCE)"}`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
