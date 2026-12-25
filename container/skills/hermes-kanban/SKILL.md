---
name: hermes-kanban
description: >-
  Manage Hermes Agent Kanban boards, tasks, comments, attachments, dispatches,
  active workers, runs, and orchestration settings using the hermes-kanban MCP tools.
---

# Hermes Kanban Skill

Use the `hermes-kanban` MCP server (`kanban_read`, `kanban_write`, `kanban_file`) to inspect and orchestrate Hermes Kanban work without guessing endpoints.

## Available Tools

- **`kanban_read({ path, query? })`** — `GET /api/plugins/kanban/<path>`
- **`kanban_write({ method, path, query?, body? })`** — `POST` / `PATCH` / `PUT` / `DELETE /api/plugins/kanban/<path>`
- **`kanban_file({ action, file_path, task_id?, attachment_id?, board? })`** — Upload or download task attachments (`file_path` under `/workspace` or `/tmp`)

Read [references/api.md](./references/api.md) (or MCP resource `kanban://api-reference`) for all 47 HTTP routes, query parameters, and exact JSON request bodies.

## Common Workflow

1. **Inspect board:** `kanban_read({ path: "board" })` (add `query: { board: "<slug>" }` to target a non-active board, or `include_archived: true`).
2. **List boards / assignees / profiles:** `kanban_read({ path: "boards" })`, `kanban_read({ path: "assignees" })`, `kanban_read({ path: "profiles" })`.
3. **Create a task:** `kanban_write({ method: "POST", path: "tasks", body: { title: "...", body: "...", assignee: "...", priority: 0 } })`.
4. **Update / move / complete a task:** `kanban_write({ method: "PATCH", path: "tasks/<task_id>", body: { status: "ready" | "in_progress" | "review" | "done" | "blocked", summary: "..." } })`.
5. **Comment on a task:** `kanban_write({ method: "POST", path: "tasks/<task_id>/comments", body: { body: "..." } })`.
6. **Dispatch queued work:** `kanban_write({ method: "POST", path: "dispatch", query: { dry_run: false } })`.
7. **Monitor & control runs:** `kanban_read({ path: "workers/active" })`, `kanban_read({ path: "runs/<run_id>/inspect" })`, `kanban_read({ path: "tasks/<task_id>/log", query: { tail: 20000 } })`, `kanban_write({ method: "POST", path: "runs/<run_id>/terminate", body: { reason: "..." } })`.

## Handling Errors

- **`HTTP 503: go wake the sandbox`**: The user's Hermes container (`AgentSandbox`) is asleep or parked. Do **not** retry in a loop — tell the user to wake Hermes in their browser and try again.
- **No `pause`/`resume` REST routes**: In Hermes `a6a70598`, stop/reclaim running work via `POST runs/{run_id}/terminate` or `POST tasks/{task_id}/reclaim`, or change task status via `PATCH tasks/{task_id}`.
- **Destructive actions** (`DELETE boards/{slug}?delete=true`, `DELETE tasks/{task_id}`, `POST tasks/bulk`, `runs/{run_id}/terminate`): Confirm with the user before deleting data or terminating unrelated runs.
