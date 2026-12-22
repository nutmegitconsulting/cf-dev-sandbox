"use strict";

const vscode = require("vscode");

const ACTIVITY_INTERVAL_MS = 60_000;
const STATUS_POLL_INTERVAL_MS = 60_000;
const LEASE_HOURS = [1, 2, 4, 8, 10];

function resolveBaseUrl() {
  if (typeof process !== "undefined" && process.env && process.env.AF_SANDBOX_RELAY_URL) {
    return process.env.AF_SANDBOX_RELAY_URL.replace(/\/+$/, "");
  }
  if (typeof self !== "undefined" && self.location && self.location.origin && self.location.origin !== "null") {
    return self.location.origin;
  }
  return "";
}

async function apiFetch(path, options = {}) {
  const base = resolveBaseUrl();
  const url = `${base}${path}`;
  if (!base && !url.startsWith("http")) {
    return null;
  }
  const headers = Object.assign({ "Content-Type": "application/json" }, options.headers || {});
  return fetch(url, {
    method: options.method || "GET",
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    credentials: "same-origin",
  });
}

function formatRemaining(ms) {
  if (ms <= 0) return "stopping soon";
  const totalMinutes = Math.ceil(ms / 60_000);
  if (totalMinutes < 60) return `${totalMinutes}m left`;
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return mins > 0 ? `${hours}h ${mins}m left` : `${hours}h left`;
}

function activate(context) {
  let dirty = false;
  let lastSentAt = 0;
  let sending = false;

  const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.text = "$(clock) Sandbox";
  statusItem.tooltip = "Sandbox TTL & Keep-Awake Controls";
  context.subscriptions.push(statusItem);

  function markActive() {
    dirty = true;
    const now = Date.now();
    if (!sending && now - lastSentAt >= ACTIVITY_INTERVAL_MS) {
      void flushActivity();
    }
  }

  async function flushActivity() {
    if (!dirty || sending) return;
    const now = Date.now();
    if (now - lastSentAt < ACTIVITY_INTERVAL_MS) return;
    dirty = false;
    sending = true;
    try {
      const res = await apiFetch("/__af/code/activity", { method: "POST", body: {} });
      if (res && res.ok) {
        lastSentAt = Date.now();
      }
    } catch {
      // Fail-soft: network errors must not disrupt the editor.
    } finally {
      sending = false;
    }
  }

  async function refreshStatus() {
    try {
      const res = await apiFetch("/__af/code/status", { method: "GET" });
      if (!res || !res.ok) {
        statusItem.text = "$(clock) Sandbox";
        statusItem.backgroundColor = undefined;
        statusItem.tooltip = "Sandbox TTL status unavailable - click for controls.";
        return;
      }
      const data = await res.json();
      const lease = data && data.lease;
      if (lease && typeof lease.stopsAt === "number") {
        const remaining = lease.stopsAt - Date.now();
        const icon = lease.warn ? "$(warning)" : lease.reason === "lease" ? "$(shield)" : "$(clock)";
        const label = formatRemaining(remaining);
        statusItem.text = `${icon} Sandbox: ${label}`;
        statusItem.backgroundColor = lease.warn
          ? new vscode.ThemeColor("statusBarItem.warningBackground")
          : undefined;
        statusItem.tooltip =
          lease.reason === "lease"
            ? `Keep-awake lease active (${label}). Click for sandbox controls.`
            : `Idle timeout (${label}). Click for sandbox controls.`;
      } else {
        statusItem.text = "$(clock) Sandbox";
        statusItem.backgroundColor = undefined;
      }
    } catch {
      statusItem.text = "$(clock) Sandbox";
      statusItem.backgroundColor = undefined;
      statusItem.tooltip = "Sandbox TTL status unavailable - click for controls.";
    }
  }

  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.contentChanges && event.contentChanges.length > 0) {
        markActive();
      }
    }),
    vscode.window.onDidChangeTextEditorSelection(() => {
      markActive();
    }),
    vscode.window.onDidChangeActiveTextEditor(() => {
      markActive();
    }),
    vscode.window.onDidOpenTerminal(() => {
      markActive();
    }),
    vscode.window.onDidChangeActiveTerminal(() => {
      markActive();
    }),
  );

  if (typeof vscode.window.onDidStartTerminalShellExecution === "function") {
    try {
      context.subscriptions.push(
        vscode.window.onDidStartTerminalShellExecution(() => {
          markActive();
        }),
      );
    } catch {
      // Optional terminal shell-integration event; ignore if unavailable.
    }
  }

  const hermesUrl =
    typeof process !== "undefined" && process.env && process.env.AF_HERMES_URL
      ? process.env.AF_HERMES_URL.trim()
      : "";

  const menuCmd = vscode.commands.registerCommand("afSandboxTtl.openMenu", async () => {
    const items = [
      ...LEASE_HOURS.map((hours) => ({
        label: `$(shield) Keep awake ${hours}h`,
        description: `Hold off idle sleep for ${hours} hour${hours === 1 ? "" : "s"}`,
        action: "lease",
        hours,
      })),
      {
        label: "$(debug-stop) Save & Stop",
        description: "Snapshot and stop the sandbox now",
        action: "stop",
      },
      ...(hermesUrl
        ? [
            {
              label: "$(link-external) Open Hermes",
              description: "Open the Agent Flare launcher / Hermes",
              action: "hermes",
            },
          ]
        : []),
    ];

    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: "Sandbox TTL & Controls",
    });
    if (!picked) return;

    if (picked.action === "lease") {
      try {
        const res = await apiFetch("/__af/code/lease", {
          method: "POST",
          body: { hours: picked.hours },
        });
        if (res && res.ok) {
          vscode.window.showInformationMessage(`Sandbox kept awake for ${picked.hours}h.`);
          await refreshStatus();
        } else {
          vscode.window.showErrorMessage("Failed to update sandbox keep-awake lease.");
        }
      } catch {
        vscode.window.showErrorMessage("Failed to update sandbox keep-awake lease.");
      }
    } else if (picked.action === "stop") {
      try {
        const res = await apiFetch("/__af/code/stop", { method: "POST", body: {} });
        if (res && res.ok) {
          vscode.window.showInformationMessage("Sandbox is saving and stopping.");
        } else {
          vscode.window.showErrorMessage("Failed to stop sandbox.");
        }
      } catch {
        vscode.window.showErrorMessage("Failed to stop sandbox.");
      }
    } else if (picked.action === "hermes" && hermesUrl) {
      await vscode.env.openExternal(vscode.Uri.parse(hermesUrl));
    }
  });
  context.subscriptions.push(menuCmd);
  statusItem.command = "afSandboxTtl.openMenu";
  statusItem.show();

  const activityTimer = setInterval(() => {
    void flushActivity();
  }, ACTIVITY_INTERVAL_MS);
  const statusTimer = setInterval(() => {
    void refreshStatus();
  }, STATUS_POLL_INTERVAL_MS);

  context.subscriptions.push({
    dispose() {
      clearInterval(activityTimer);
      clearInterval(statusTimer);
    },
  });

  void refreshStatus();
}

function deactivate() {}

module.exports = { activate, deactivate };
