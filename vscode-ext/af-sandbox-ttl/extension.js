"use strict";

const fs = require("fs");
const path = require("path");

let vscode = null;
try {
  vscode = require("vscode");
} catch {
  // Allows plain Node invocation (pre-launch model sync and unit tests).
}

const ACTIVITY_INTERVAL_MS = 60_000;
const STATUS_POLL_INTERVAL_MS = 60_000;
const RENDER_TICK_INTERVAL_MS = 10_000;
const IDLE_VISUAL_THRESHOLD_MS = 60_000;
const LEASE_WARNING_MS = 10 * 60_000;
const URGENT_WARNING_MS = 2 * 60_000;
const URGENT_STATUS_POLL_MS = 15_000;
const MODEL_SYNC_INTERVAL_MS = 15 * 60_000;
const MODEL_FETCH_TIMEOUT_MS = 5_000;
const LEASE_HOURS = [1, 2, 4, 8, 10];
const CF_AI_GROUP_NAME = "Cloudflare AI Gateway";
const INTERNAL_AI_GROUP_NAME = "Internal AI";
const MANAGED_GROUP_NAMES = new Set([CF_AI_GROUP_NAME, INTERNAL_AI_GROUP_NAME]);
const USER_DOCUMENT_SCHEMES = new Set([
  "file",
  "untitled",
  "vscode-remote",
  "vscode-chat-input",
  "vscode-interactive-input",
]);

function isUserDocument(doc) {
  if (!doc || !doc.uri || typeof doc.uri.scheme !== "string") {
    return false;
  }
  const scheme = doc.uri.scheme;
  if (!USER_DOCUMENT_SCHEMES.has(scheme)) {
    return false;
  }
  if (scheme === "file" || scheme === "vscode-remote") {
    const docPath = String(doc.uri.fsPath || doc.uri.path || "");
    if (docPath.includes("/.local/share/code-server/")) {
      return false;
    }
  }
  return true;
}

function resolveBaseUrl() {
  if (typeof process !== "undefined" && process.env && process.env.AF_SANDBOX_RELAY_URL) {
    return process.env.AF_SANDBOX_RELAY_URL.replace(/\/+$/, "");
  }
  if (typeof self !== "undefined" && self.location && self.location.origin && self.location.origin !== "null") {
    return self.location.origin;
  }
  return "";
}

function resolveUserDataDir(overrideDir) {
  if (overrideDir) return overrideDir;
  if (typeof process !== "undefined" && process.env && process.env.AF_CODE_USER_DATA_DIR) {
    return process.env.AF_CODE_USER_DATA_DIR;
  }
  return "/root/.local/share/code-server";
}

function resolveModelSources(env = typeof process !== "undefined" ? process.env : {}) {
  const aiProxyHost = (env && env.AI_PROXY_HOSTNAME ? env.AI_PROXY_HOSTNAME : "cf-aig-proxy.dev").trim() || "cf-aig-proxy.dev";
  return [
    {
      name: CF_AI_GROUP_NAME,
      modelsUrl: `https://${aiProxyHost}/v1/models`,
      completionsUrl: `https://${aiProxyHost}/v1/chat/completions`,
    },
    {
      name: INTERNAL_AI_GROUP_NAME,
      modelsUrl: "http://local-inference.internal/v1/models",
      completionsUrl: "http://local-inference.internal/v1/chat/completions",
    },
  ];
}

function mapModelEntry(model, completionsUrl) {
  if (!model || typeof model !== "object" || typeof model.id !== "string") {
    return null;
  }
  const id = model.id.trim();
  if (!id) return null;
  const name = typeof model.name === "string" && model.name.trim() ? model.name.trim() : id;
  const ctx =
    typeof model.context_length === "number" && Number.isFinite(model.context_length) && model.context_length > 0
      ? Math.max(8192, Math.floor(model.context_length) - 16384)
      : 128000;
  return {
    id,
    name,
    url: completionsUrl,
    toolCalling: true,
    vision: true,
    streaming: true,
    maxInputTokens: ctx,
    maxOutputTokens: 16384,
  };
}

function buildManagedGroups(existingGroups, sourceResults) {
  const safeExisting = Array.isArray(existingGroups)
    ? existingGroups.filter((g) => g && typeof g === "object" && !Array.isArray(g))
    : [];
  const managedNames = new Set(MANAGED_GROUP_NAMES);
  for (const result of sourceResults) {
    if (result && typeof result.name === "string") {
      managedNames.add(result.name);
    }
  }

  const preserved = safeExisting.filter((g) => !managedNames.has(g.name));
  const managed = [];

  for (const result of sourceResults) {
    if (!result || typeof result.name !== "string") continue;
    if (result.ok) {
      if (Array.isArray(result.models) && result.models.length > 0) {
        managed.push({
          name: result.name,
          vendor: "customendpoint",
          apiKey: "sandbox-proxy",
          apiType: "chat-completions",
          models: result.models,
        });
      }
      // If fetch succeeded with 0 models, intentionally omit the group.
    } else {
      // Transient failure: preserve any previously written group for this source.
      const prev = safeExisting.find((g) => g.name === result.name);
      if (prev) {
        managed.push(prev);
      }
    }
  }

  return [...managed, ...preserved];
}

async function fetchSourceModels(source, fetchImpl, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(source.modelsUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res || !res.ok) {
      return { name: source.name, ok: false, models: [], count: 0 };
    }
    const payload = await res.json();
    const rawList = Array.isArray(payload)
      ? payload
      : Array.isArray(payload && payload.data)
        ? payload.data
        : Array.isArray(payload && payload.models)
          ? payload.models
          : null;
    if (!rawList) {
      return { name: source.name, ok: false, models: [], count: 0 };
    }
    const seen = new Set();
    const mapped = [];
    for (const entry of rawList) {
      const m = mapModelEntry(entry, source.completionsUrl);
      if (m && !seen.has(m.id)) {
        seen.add(m.id);
        mapped.push(m);
      }
    }
    return { name: source.name, ok: true, models: mapped, count: mapped.length };
  } catch {
    return { name: source.name, ok: false, models: [], count: 0 };
  } finally {
    clearTimeout(timer);
  }
}

async function syncAiModels(options = {}) {
  const fetchImpl = options.fetchImpl || (typeof fetch === "function" ? fetch : null);
  const userDataDir = resolveUserDataDir(options.userDataDir);
  const sources = options.sources || resolveModelSources(options.env);
  const timeoutMs = options.timeoutMs || MODEL_FETCH_TIMEOUT_MS;
  const configPath = path.join(userDataDir, "User", "chatLanguageModels.json");

  let existingRaw = null;
  let existingGroups = [];
  try {
    existingRaw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(existingRaw);
    if (Array.isArray(parsed)) {
      existingGroups = parsed;
    }
  } catch {
    existingRaw = null;
    existingGroups = [];
  }

  if (!fetchImpl) {
    return { changed: false, path: configPath, results: [] };
  }

  const results = await Promise.all(sources.map((src) => fetchSourceModels(src, fetchImpl, timeoutMs)));
  const nextGroups = buildManagedGroups(existingGroups, results);
  const nextRaw = JSON.stringify(nextGroups, null, 2) + "\n";

  let changed = false;
  if (nextRaw !== existingRaw) {
    try {
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, nextRaw, "utf8");
      changed = true;
    } catch {
      // Fail-soft: filesystem errors must not disrupt the editor.
    }
  }

  return {
    changed,
    path: configPath,
    results: results.map(({ name, ok, count }) => ({ name, ok, count })),
  };
}

async function primeLanguageModels(context, maxAttempts = 10, delayMs = 2_000) {
  if (!vscode || !vscode.lm || typeof vscode.lm.selectChatModels !== "function") {
    return 0;
  }
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const copilotExt =
        vscode.extensions && typeof vscode.extensions.getExtension === "function"
          ? vscode.extensions.getExtension("GitHub.copilot-chat")
          : undefined;
      if (copilotExt && !copilotExt.isActive) {
        await copilotExt.activate();
      } else if (
        !copilotExt &&
        context &&
        context.globalState &&
        !context.globalState.get("af.copilotEnabledOnce") &&
        vscode.commands &&
        typeof vscode.commands.executeCommand === "function"
      ) {
        await context.globalState.update("af.copilotEnabledOnce", true);
        try {
          await vscode.commands.executeCommand("workbench.extensions.action.enableAll");
        } catch {
          // Best-effort fallback when GitHub.copilot-chat is initially disabled.
        }
      }
      const models = await vscode.lm.selectChatModels({ vendor: "customendpoint" });
      if (Array.isArray(models) && models.length > 0) {
        return models.length;
      }
    } catch {
      // Copilot extension may still be initializing; retry fail-soft.
    }
    if (attempt + 1 < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return 0;
}

async function apiFetch(apiPath, options = {}) {
  const base = resolveBaseUrl();
  const url = `${base}${apiPath}`;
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

function formatDurationCompact(ms) {
  if (ms <= 0) return "0m";
  if (ms < 60_000) return "<1m";
  const totalMinutes = Math.floor(ms / 60_000);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

function formatElapsed(ms) {
  if (ms < 60_000) return "<1m";
  const totalMinutes = Math.floor(ms / 60_000);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

function formatStatusPresentation(data, localState = {}, now = Date.now()) {
  if (localState.stopping === true || (data && data.stopping === true)) {
    return {
      state: "stopping",
      text: "$(sync~spin) Sandbox: Saving & stopping…",
      tooltip: "Sandbox is snapshotting and shutting down.",
      backgroundColorId: "statusBarItem.errorBackground",
      colorId: undefined,
    };
  }

  if (!data && localState.initialized === false) {
    return {
      state: "checking",
      text: "$(sync~spin) Sandbox: Checking…",
      tooltip: "Checking sandbox TTL status…",
      backgroundColorId: undefined,
      colorId: undefined,
    };
  }

  if (!data) {
    return {
      state: "offline",
      text: "$(error) Sandbox: Offline",
      tooltip: "Sandbox TTL status unavailable - click for controls.",
      backgroundColorId: "statusBarItem.errorBackground",
      colorId: undefined,
    };
  }

  if (data.parked === true || data.running === false) {
    return {
      state: "asleep",
      text: "$(circle-slash) Sandbox: Asleep",
      tooltip: "Sandbox is saved and asleep. Click for sandbox controls.",
      backgroundColorId: "statusBarItem.warningBackground",
      colorId: undefined,
    };
  }

  const lease = data.lease;
  if (!lease || typeof lease.stopsAt !== "number") {
    return {
      state: "unknown",
      text: "$(clock) Sandbox",
      tooltip: "Sandbox TTL & Keep-Awake Controls",
      backgroundColorId: undefined,
      colorId: undefined,
    };
  }

  const remaining = lease.stopsAt - now;
  if (remaining <= 0) {
    return {
      state: "stopping",
      text: "$(sync~spin) Sandbox: Saving & stopping…",
      tooltip: "Sandbox idle limit or lease reached — saving and stopping now.",
      backgroundColorId: "statusBarItem.errorBackground",
      colorId: undefined,
    };
  }

  const rem = formatDurationCompact(remaining);
  const urgent = remaining <= URGENT_WARNING_MS;
  const warn = Boolean(lease.warn || remaining <= LEASE_WARNING_MS);

  if (lease.reason === "lease") {
    if (urgent) {
      return {
        state: "lease-urgent",
        text: `$(warning) Sandbox: Lease ends in ${rem}!`,
        tooltip: `Keep-awake lease ending in ${rem}. Click to extend or mark active.`,
        backgroundColorId: "statusBarItem.errorBackground",
        colorId: undefined,
      };
    }
    if (warn) {
      return {
        state: "lease-warn",
        text: `$(warning) Sandbox: Lease · ${rem} left`,
        tooltip: `Keep-awake lease ending soon (${rem} left). Click for sandbox controls.`,
        backgroundColorId: "statusBarItem.warningBackground",
        colorId: undefined,
      };
    }
    return {
      state: "lease",
      text: `$(shield) Sandbox: Awake ${rem}`,
      tooltip: `Keep-awake lease active (${rem} left). Click for sandbox controls.`,
      backgroundColorId: undefined,
      colorId: "charts.blue",
    };
  }

  const lastAct = Math.max(
    typeof data.last_code_activity === "number" ? data.last_code_activity : 0,
    typeof data.last_activity === "number" ? data.last_activity : 0,
    typeof localState.lastLocalActivityAt === "number" ? localState.lastLocalActivityAt : 0,
  );
  const idleForMs = lastAct > 0 ? Math.max(0, now - lastAct) : 0;
  const isActive = Boolean(data.busy || (lastAct > 0 && idleForMs < IDLE_VISUAL_THRESHOLD_MS));
  const idleLabel = formatElapsed(idleForMs);

  if (urgent && !isActive) {
    return {
      state: "idle-urgent",
      text: `$(warning) Sandbox: Sleeping in ${rem}!`,
      tooltip: `Idle for ${idleLabel}. Sandbox will save & stop in ${rem}. Click to keep awake or mark active.`,
      backgroundColorId: "statusBarItem.errorBackground",
      colorId: undefined,
    };
  }

  if (warn && !isActive) {
    return {
      state: "idle-warn",
      text: `$(warning) Sandbox: Idle · sleeps in ${rem}`,
      tooltip: `Idle for ${idleLabel}. Sleeping in ${rem}. Click for sandbox controls.`,
      backgroundColorId: "statusBarItem.warningBackground",
      colorId: undefined,
    };
  }

  if (!isActive) {
    return {
      state: "idle",
      text: `$(clock) Sandbox: Idle ${idleLabel} · sleeps in ${rem}`,
      tooltip: `No recent editor/terminal activity for ${idleLabel}. Sleeps in ${rem}. Click for controls.`,
      backgroundColorId: undefined,
      colorId: "charts.yellow",
    };
  }

  const activeAge = lastAct > 0 ? `last activity ${idleLabel} ago` : "activity detected";
  return {
    state: "active",
    text: `$(pulse) Sandbox: Active · ${rem}`,
    tooltip: `Sandbox active (${activeAge}). Idle sleep in ${rem}. Click for controls.`,
    backgroundColorId: undefined,
    colorId: "charts.green",
  };
}

function formatSyncSummary(results) {
  const parts = results.map((r) => (r.ok ? `${r.name}: ${r.count}` : `${r.name}: unavailable`));
  return parts.length > 0 ? `AI models synced (${parts.join(", ")})` : "AI models checked.";
}

function activate(context) {
  if (!vscode) {
    throw new Error("vscode API is unavailable");
  }

  let dirty = false;
  let lastSentAt = 0;
  let lastLocalActivityAt = 0;
  let lastStatusData = null;
  let sending = false;
  let initialized = false;
  let localStopping = false;
  let submittingStop = false;
  let lastStatusPollAt = 0;
  let urgentNotifiedStopsAt = 0;

  const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.text = "$(sync~spin) Sandbox: Checking…";
  statusItem.tooltip = "Checking sandbox TTL status…";
  context.subscriptions.push(statusItem);

  async function touchActiveNow() {
    try {
      const res = await apiFetch("/__af/code/activity", { method: "POST", body: {} });
      if (res && res.ok) {
        lastLocalActivityAt = Date.now();
        lastSentAt = lastLocalActivityAt;
        dirty = false;
        urgentNotifiedStopsAt = 0;
        await refreshStatus();
      } else {
        vscode.window.showErrorMessage("Failed to mark sandbox active.");
      }
    } catch {
      vscode.window.showErrorMessage("Failed to mark sandbox active.");
    }
  }

  async function extendLease(hours) {
    try {
      const res = await apiFetch("/__af/code/lease", {
        method: "POST",
        body: { hours },
      });
      if (res && res.ok) {
        urgentNotifiedStopsAt = 0;
        vscode.window.showInformationMessage(`Sandbox kept awake for ${hours}h.`);
        await refreshStatus();
      } else {
        vscode.window.showErrorMessage("Failed to update sandbox keep-awake lease.");
      }
    } catch {
      vscode.window.showErrorMessage("Failed to update sandbox keep-awake lease.");
    }
  }

  function renderStatus() {
    const now = Date.now();
    const view = formatStatusPresentation(
      lastStatusData,
      { lastLocalActivityAt, initialized, stopping: localStopping },
      now,
    );
    statusItem.text = view.text;
    statusItem.tooltip = view.tooltip;
    statusItem.backgroundColor = view.backgroundColorId ? new vscode.ThemeColor(view.backgroundColorId) : undefined;
    statusItem.color = view.colorId ? new vscode.ThemeColor(view.colorId) : undefined;

    if (view.state === "idle-urgent" || view.state === "lease-urgent") {
      const stopsAt =
        lastStatusData && lastStatusData.lease && typeof lastStatusData.lease.stopsAt === "number"
          ? lastStatusData.lease.stopsAt
          : 0;
      if (stopsAt > 0 && urgentNotifiedStopsAt !== stopsAt) {
        urgentNotifiedStopsAt = stopsAt;
        const rem = formatDurationCompact(Math.max(0, stopsAt - now));
        const msg =
          view.state === "lease-urgent"
            ? `Sandbox keep-awake lease ends in ${rem}.`
            : `Sandbox has been idle and will save & sleep in ${rem}.`;
        void Promise.resolve(
          vscode.window.showWarningMessage(msg, "Keep awake 1h", "Mark Active Now"),
        )
          .then((choice) => {
            if (choice === "Keep awake 1h") {
              void extendLease(1);
            } else if (choice === "Mark Active Now") {
              void touchActiveNow();
            }
          })
          .catch(() => {});
      }
    } else if (view.state === "active" || view.state === "lease") {
      urgentNotifiedStopsAt = 0;
    }

    return view;
  }

  function markActive() {
    const now = Date.now();
    lastLocalActivityAt = now;
    dirty = true;
    renderStatus();
    if (!sending && now - lastSentAt >= ACTIVITY_INTERVAL_MS) {
      void flushActivity();
    }
  }

  async function flushActivity() {
    if (!dirty || sending) return;
    const now = Date.now();
    if (now - lastSentAt < ACTIVITY_INTERVAL_MS) return;
    const activityAt = lastLocalActivityAt || now;
    dirty = false;
    sending = true;
    try {
      const res = await apiFetch("/__af/code/activity", {
        method: "POST",
        body: { at: activityAt },
      });
      if (res && res.ok) {
        lastSentAt = Date.now();
        void refreshStatus();
      }
    } catch {
      // Fail-soft: network errors must not disrupt the editor.
    } finally {
      sending = false;
    }
  }

  async function refreshStatus() {
    lastStatusPollAt = Date.now();
    try {
      const res = await apiFetch("/__af/code/status", { method: "GET" });
      if (!res || !res.ok) {
        lastStatusData = null;
        return;
      }
      lastStatusData = await res.json();
      if (
        !submittingStop &&
        lastStatusData &&
        !lastStatusData.stopping &&
        !lastStatusData.parked &&
        lastStatusData.running !== false
      ) {
        localStopping = false;
      }
    } catch {
      lastStatusData = null;
    } finally {
      initialized = true;
      lastStatusPollAt = Date.now();
      renderStatus();
    }
  }

  async function runRefreshModels() {
    const summary = await syncAiModels();
    await primeLanguageModels(context, 3, 1_000);
    vscode.window.showInformationMessage(formatSyncSummary(summary.results));
  }

  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event && event.contentChanges && event.contentChanges.length > 0 && isUserDocument(event.document)) {
        markActive();
      }
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (isUserDocument(doc)) {
        markActive();
      }
    }),
    vscode.workspace.onDidCreateFiles(() => {
      markActive();
    }),
    vscode.workspace.onDidDeleteFiles(() => {
      markActive();
    }),
    vscode.workspace.onDidRenameFiles(() => {
      markActive();
    }),
    vscode.window.onDidChangeTextEditorSelection((event) => {
      if (!event || !event.textEditor || !isUserDocument(event.textEditor.document)) {
        return;
      }
      const kindEnum = vscode.TextEditorSelectionChangeKind;
      const isUserSelection = kindEnum
        ? event.kind === kindEnum.Keyboard || event.kind === kindEnum.Mouse
        : event.kind !== undefined;
      if (isUserSelection) {
        markActive();
      }
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor && isUserDocument(editor.document)) {
        markActive();
      }
    }),
    vscode.window.onDidOpenTerminal(() => {
      markActive();
    }),
    vscode.window.onDidChangeActiveTerminal(() => {
      markActive();
    }),
  );

  const optionalSubscriptions = [
    [vscode.workspace, "onDidChangeNotebookDocument", () => markActive()],
    [vscode.window, "onDidChangeActiveNotebookEditor", () => markActive()],
    [
      vscode.window,
      "onDidChangeWindowState",
      (state) => {
        if (state && state.focused) {
          renderStatus();
          void refreshStatus();
        }
      },
    ],
    [vscode.window, "onDidStartTerminalShellExecution", () => markActive()],
  ];

  for (const [target, eventName, listener] of optionalSubscriptions) {
    if (target && typeof target[eventName] === "function") {
      try {
        context.subscriptions.push(target[eventName](listener));
      } catch {
        // Optional event; ignore if unavailable.
      }
    }
  }

  const hermesUrl =
    typeof process !== "undefined" && process.env && process.env.AF_HERMES_URL
      ? process.env.AF_HERMES_URL.trim()
      : "";

  const refreshModelsCmd = vscode.commands.registerCommand("afSandboxTtl.refreshModels", async () => {
    await runRefreshModels();
  });
  context.subscriptions.push(refreshModelsCmd);

  const menuCmd = vscode.commands.registerCommand("afSandboxTtl.openMenu", async () => {
    const items = [
      {
        label: "$(pulse) Mark Active Now",
        description: "Reset the idle countdown now",
        action: "touch",
      },
      ...LEASE_HOURS.map((hours) => ({
        label: `$(shield) Keep awake ${hours}h`,
        description: `Hold off idle sleep for ${hours} hour${hours === 1 ? "" : "s"}`,
        action: "lease",
        hours,
      })),
      {
        label: "$(sync) Refresh AI Models",
        description: "Sync models from Cloudflare AI Gateway & Internal AI",
        action: "refreshModels",
      },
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

    if (picked.action === "touch") {
      await touchActiveNow();
    } else if (picked.action === "lease") {
      await extendLease(picked.hours);
    } else if (picked.action === "refreshModels") {
      await runRefreshModels();
    } else if (picked.action === "stop") {
      submittingStop = true;
      localStopping = true;
      renderStatus();
      try {
        const res = await apiFetch("/__af/code/stop", { method: "POST", body: {} });
        if (res && res.ok) {
          vscode.window.showInformationMessage("Sandbox is saving and stopping.");
        } else {
          localStopping = false;
          renderStatus();
          vscode.window.showErrorMessage("Failed to stop sandbox.");
        }
      } catch {
        localStopping = false;
        renderStatus();
        vscode.window.showErrorMessage("Failed to stop sandbox.");
      } finally {
        submittingStop = false;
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
  const renderTimer = setInterval(() => {
    const view = renderStatus();
    if (
      (view.state === "idle-urgent" || view.state === "lease-urgent" || view.state === "stopping") &&
      Date.now() - lastStatusPollAt >= URGENT_STATUS_POLL_MS
    ) {
      void refreshStatus();
    }
  }, RENDER_TICK_INTERVAL_MS);
  const modelSyncTimer = setInterval(() => {
    void syncAiModels();
  }, MODEL_SYNC_INTERVAL_MS);

  context.subscriptions.push({
    dispose() {
      clearInterval(activityTimer);
      clearInterval(statusTimer);
      clearInterval(renderTimer);
      clearInterval(modelSyncTimer);
    },
  });

  void refreshStatus();
  void syncAiModels().then(() => primeLanguageModels(context));
}

function deactivate() {}

module.exports = {
  activate,
  deactivate,
  syncAiModels,
  primeLanguageModels,
  buildManagedGroups,
  formatStatusPresentation,
  formatDurationCompact,
  formatElapsed,
  isUserDocument,
  MANAGED_GROUP_NAMES,
};
