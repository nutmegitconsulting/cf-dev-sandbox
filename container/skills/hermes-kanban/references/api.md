# Hermes Kanban API Reference (`a6a70598`)

All paths are relative to `/api/plugins/kanban/`. Pass them without a leading slash to `kanban_read` (`GET`) or `kanban_write` (`POST` / `PATCH` / `PUT` / `DELETE`).

---

## Boards & Projects

| Method | Path | Query | Body / Notes |
|---|---|---|---|
| `GET` | `board` | `tenant`, `include_archived`, `board`, `workflow_template_id`, `current_step_key` | Returns `{ columns, tenants, assignees, latest_event_id, now }`. |
| `GET` | `projects` | `all_agents` (bool) | Lists projects available to link to boards/tasks. |
| `GET` | `boards` | `include_archived` (bool) | Lists all Kanban boards with counts/metadata. |
| `POST` | `boards` | — | `{ slug, name?, description?, icon?, color?, default_workdir?, project_id?, project_profile?, switch? }` |
| `PATCH` | `boards/{slug}` | — | `{ name?, description?, icon?, color?, default_workdir?, project_id?, project_profile? }` (`""` clears `default_workdir`/`project_id`). |
| `DELETE` | `boards/{slug}` | `delete` (bool) | Archives board by default; `?delete=true` hard-deletes. |
| `POST` | `boards/{slug}/export` | — | `{ output?: "", attachments?: true, logs?: false }` (backend filesystem path). |
| `POST` | `boards/import` | — | `{ archive: "<path.tar.gz>", slug?, switch?: false }` (backend filesystem path). |
| `POST` | `boards/{slug}/switch` | — | Switches the active default board. |

---

## Tasks, Comments, Links & Bulk

| Method | Path | Query | Body / Notes |
|---|---|---|---|
| `GET` | `tasks/{task_id}` | `board`, `run_state_type` (`status`\|`outcome`), `run_state_name` | Full task detail, comments, events, attachments, links, runs, diagnostics. |
| `POST` | `tasks` | `board` | `CreateTaskBody` (see below). |
| `PATCH` | `tasks/{task_id}` | `board` | `UpdateTaskBody` (see below). |
| `DELETE` | `tasks/{task_id}` | `board` | Deletes task. |
| `POST` | `tasks/bulk` | `board` | `BulkTaskBody` (see below). |
| `POST` | `tasks/{task_id}/comments` | `board` | `{ body: string, author?: string }` |
| `POST` | `tasks/{task_id}/reclaim` | `board` | `{ reason?: string }` |
| `POST` | `tasks/{task_id}/specify` | `board` | `{ author?: string }` |
| `POST` | `tasks/{task_id}/reassign` | `board` | `{ profile?: string, reclaim_first?: false, reason?: string }` |
| `POST` | `estimate` | — | `{ title?: "", body?: string }` |
| `POST` | `tasks/{task_id}/estimate` | `board` | Estimates an existing task (no body). |
| `POST` | `tasks/{task_id}/decompose` | `board` | `{ author?: string }` — fans a triage task out into child tasks. |
| `GET` | `tasks/{task_id}/log` | `tail` (`1..2000000`), `board` | Returns task run log. |
| `POST` | `links` | `board` | `{ parent_id: string, child_id: string }` |
| `DELETE` | `links` | `parent_id` (req), `child_id` (req), `board` | Removes parent/child link. |

### `CreateTaskBody`
```json
{
  "title": "string (required)",
  "body": "string | null",
  "assignee": "string | null",
  "tenant": "string | null",
  "priority": 0,
  "workspace_kind": "string | null",
  "workspace_path": "string | null",
  "parents": ["task_id"],
  "triage": false,
  "idempotency_key": "string | null",
  "max_runtime_seconds": null,
  "skills": ["skill-name"],
  "goal_mode": false,
  "goal_max_turns": null,
  "model_override": "string | null",
  "provider_override": "string | null",
  "reasoning_effort": "none|minimal|low|medium|high|xhigh|ultra | null",
  "project_id": "string | null"
}
```

### `UpdateTaskBody`
```json
{
  "status": "string | null",
  "assignee": "string | null",
  "priority": null,
  "title": "string | null",
  "body": "string | null",
  "result": "string | null",
  "block_reason": "string | null",
  "summary": "string | null",
  "metadata": {},
  "model_override": "string | null",
  "provider_override": "string | null",
  "clear_model_override": false,
  "reasoning_effort": "string | null",
  "clear_reasoning_effort": false
}
```

### `BulkTaskBody`
```json
{
  "ids": ["task_id"],
  "status": "string | null",
  "assignee": "string | null",
  "priority": null,
  "archive": false,
  "result": "string | null",
  "summary": "string | null",
  "metadata": {},
  "reclaim_first": false,
  "model_override": "string | null",
  "provider_override": "string | null",
  "clear_model_override": false,
  "reasoning_effort": "string | null",
  "clear_reasoning_effort": false
}
```

---

## Attachments (Use `kanban_file` for Upload/Download)

| Method | Path | Query | Notes |
|---|---|---|---|
| `GET` | `tasks/{task_id}/attachments` | `board` | List attachments on a task (`kanban_read`). |
| `POST` | `tasks/{task_id}/attachments` | `board` | Multipart upload — use `kanban_file(action="upload_attachment", task_id, file_path)`. |
| `GET` | `attachments/{attachment_id}` | `board` | Binary download — use `kanban_file(action="download_attachment", attachment_id, file_path)`. |
| `DELETE` | `attachments/{attachment_id}` | `board` | Delete attachment (`kanban_write`). |

---

## Dispatch, Workers & Runs

| Method | Path | Query | Body / Notes |
|---|---|---|---|
| `POST` | `dispatch` | `dry_run` (bool), `max` (int), `board` | Dispatches ready tasks to workers. |
| `GET` | `workers/active` | `board` | Lists currently executing workers. |
| `GET` | `runs/{run_id}` | `board` | Fetches a single run record. |
| `GET` | `runs/{run_id}/inspect` | `board` | Detailed run inspection. |
| `POST` | `runs/{run_id}/terminate` | `board` | `{ reason?: string }` — terminates an in-flight run (SIGTERM -> SIGKILL). |

---

## Diagnostics, Config, Home Channels, Profiles & Orchestration

| Method | Path | Query | Body / Notes |
|---|---|---|---|
| `GET` | `diagnostics` | `board`, `severity` (`warning`\|`error`\|`critical`) | Board/task diagnostic warnings. |
| `GET` | `config` | — | Kanban configuration summary. |
| `GET` | `stats` | `board` | Aggregate task/run statistics. |
| `GET` | `assignees` | `board` | Available assignees/profiles. |
| `GET` | `model-options` | — | Model/provider options for overrides. |
| `GET` | `home-channels` | `task_id`, `board` | Configured home notification channels. |
| `POST` | `tasks/{task_id}/home-subscribe/{platform}` | `board` | Subscribe a home channel to task updates. |
| `DELETE` | `tasks/{task_id}/home-subscribe/{platform}` | `board` | Unsubscribe a home channel. |
| `GET` | `profiles` | — | Installed Hermes profile roster and descriptions. |
| `PATCH` | `profiles/{profile_name}` | — | `{ description?: string }` |
| `POST` | `profiles/{profile_name}/describe-auto` | — | `{ overwrite?: false }` |
| `GET` | `workflow` | — | Board columns and allowed manual transitions. |
| `GET` | `orchestration` | — | Reads orchestration settings. |
| `PUT` | `orchestration` | — | `{ orchestrator_profile?, default_assignee?, auto_decompose?, auto_promote_children? }` |

*(Note: WebSocket `/events` is intentionally blocked by `KanbanGateway`.)*
