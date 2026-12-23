import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderWranglerConfig } from "../scripts/render-wrangler.mjs";

const SAMPLE_UUID = "11111111-2222-3333-4444-555555555555";
const SAMPLE_DIGEST_IMAGE =
  "registry.cloudflare.com/0123456789abcdef0123456789abcdef/cf-dev-sandbox-devsandbox-sandbox@sha256:1111111111111111111111111111111111111111111111111111111111111111";

function stripJsoncComments(text) {
  return text.replace(/^\s*\/\/.*$/gm, "");
}

describe("renderWranglerConfig", () => {
  for (const file of ["wrangler.jsonc", "wrangler.prod.jsonc"]) {
    it(`injects LOCAL_INFERENCE vpc_services into ${file} when service ID is set`, () => {
      const template = readFileSync(file, "utf8");
      const rendered = renderWranglerConfig(template, SAMPLE_UUID);
      const parsed = JSON.parse(stripJsoncComments(rendered));

      expect(parsed.vpc_services).toEqual([
        { binding: "LOCAL_INFERENCE", service_id: SAMPLE_UUID, remote: true },
      ]);
    });

    it(`omits vpc_services and services from ${file} when unset`, () => {
      const template = readFileSync(file, "utf8");
      const rendered = renderWranglerConfig(template, "", "");
      const parsed = JSON.parse(stripJsoncComments(rendered));

      expect(parsed.vpc_services).toBeUndefined();
      expect(parsed.services).toBeUndefined();
      expect(parsed.vars.CODE_IDLE_MINUTES).toBe("60");
      expect(parsed.vars.AI_PROXY_HOSTNAME).toBe("cf-aig-proxy.dev");
      expect(parsed.containers[0].images.sandbox).toEqual({ dockerfile: "./Dockerfile" });
      expect(rendered).not.toContain("LOCAL_INFERENCE_VPC_SLOT");
      expect(rendered).not.toContain("AI_PROXY_SERVICE_SLOT");
    });

    it(`injects AI_PROXY service binding and custom AI_PROXY_HOSTNAME into ${file} when set`, () => {
      const template = readFileSync(file, "utf8");
      const rendered = renderWranglerConfig(template, "", "cf-ai-proxy", "ai.custom.dev");
      const parsed = JSON.parse(stripJsoncComments(rendered));

      expect(parsed.services).toEqual([{ binding: "AI_PROXY", service: "cf-ai-proxy" }]);
      expect(parsed.vars.AI_PROXY_HOSTNAME).toBe("ai.custom.dev");
    });

    it(`replaces images.sandbox dockerfile with digest-pinned registry image in ${file}`, () => {
      const template = readFileSync(file, "utf8");
      const rendered = renderWranglerConfig(template, "", "", "", SAMPLE_DIGEST_IMAGE);
      const parsed = JSON.parse(stripJsoncComments(rendered));

      expect(parsed.containers[0].images.sandbox).toEqual({ image: SAMPLE_DIGEST_IMAGE });
      expect(parsed.containers[0].images.sandbox.dockerfile).toBeUndefined();
    });

    it(`injects CODE_HOSTNAME into ${file} when set`, () => {
      const template = readFileSync(file, "utf8");
      const rendered = renderWranglerConfig(template, "", "", "", "", "code-dev.hermes-test.app");
      const parsed = JSON.parse(stripJsoncComments(rendered));

      expect(parsed.vars.CODE_HOSTNAME).toBe("code-dev.hermes-test.app");
    });
  }

  it("rejects non-UUID service IDs", () => {
    const template = readFileSync("wrangler.jsonc", "utf8");
    expect(() => renderWranglerConfig(template, "not-a-uuid")).toThrow(/UUID/);
  });

  it("rejects invalid AI_PROXY worker names and hostnames", () => {
    const template = readFileSync("wrangler.jsonc", "utf8");
    expect(() => renderWranglerConfig(template, "", "BAD_WORKER")).toThrow(/invalid/);
    expect(() => renderWranglerConfig(template, "", "", "not a host")).toThrow(/invalid/);
  });

  it("rejects tag-only or non-Cloudflare registry image refs", () => {
    const template = readFileSync("wrangler.jsonc", "utf8");
    expect(() =>
      renderWranglerConfig(
        template,
        "",
        "",
        "",
        "registry.cloudflare.com/0123456789abcdef0123456789abcdef/cf-dev-sandbox-devsandbox-sandbox:ch-0123456789abcdef",
      ),
    ).toThrow(/digest-pinned/);
    expect(() =>
      renderWranglerConfig(
        template,
        "",
        "",
        "",
        "docker.io/library/node@sha256:1111111111111111111111111111111111111111111111111111111111111111",
      ),
    ).toThrow(/digest-pinned/);
  });
});
