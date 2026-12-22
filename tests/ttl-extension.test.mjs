import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  TTL_EXT_JS_B64,
  TTL_EXT_PACKAGE_JSON_B64,
  TTL_EXT_VERSION,
} from "../src/ttl-extension.ts";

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
    expect(diskJs).not.toContain("onDidWriteTerminalData");
    expect(Buffer.from(TTL_EXT_PACKAGE_JSON_B64, "base64").toString("utf8")).toBe(diskPkg);
    expect(Buffer.from(TTL_EXT_JS_B64, "base64").toString("utf8")).toBe(diskJs);
  });
});
