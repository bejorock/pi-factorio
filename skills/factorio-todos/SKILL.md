---
name: factorio-todos
description: Track concrete multi-step work with Factorio's todo tool; create, update, and inspect session-branch tasks and dependencies.
---

# Factorio Todo

Use `todo` for a concrete checklist or multi-step work. Skip it for trivial requests or long-term project plans. Mark the next task `in_progress` **before** starting, keep one foreground task in progress, and mark it `completed` only when finished and verified. A test failure is not completion. Record a blocker as a separate task, and add its ID as a dependency if appropriate.

## Tool calls

Use the exposed Todo tool: normally `todo`, or `task_update` if Moshi checklist compatibility is enabled. The schema below is identical. In codemode and when calling through another Pi tool, the callable name is still `todo`.

| Action | Arguments beyond `action` |
| --- | --- |
| `create` | Either `subject` plus optional fields, or `tasks: [{subject, ...fields}, …]`, not both. Each batch item has its own fields. |
| `update` | `id` and at least one field to change: `subject`, `description`, `activeForm`, `owner`, `metadata`, `status`, `addBlockedBy`, or `removeBlockedBy`. |
| `list` | Optional `view: "compact"` for short in-progress, ready and blocked groups and counts. `"full"` (default) keeps every matching task. Also accepts `status` and `includeDeleted` (default `false`). |
| `get` | `id`. Returns the task, any unfinished prerequisites, and the IDs that depend on it. |
| `delete` | `id`. Keeps a tombstone. |
| `clear` | No other fields. Drops the entire branch list and resets IDs to 1. Use `delete` to remove an individual task instead. |

```json
{"action":"create","tasks":[{"subject":"Test the parser"},{"subject":"Document the parser"}]}
```

```json
{"action":"update","id":1,"status":"in_progress","activeForm":"testing the parser"}
```

Use short imperative subjects. On create, optional per-task fields are `description`, `activeForm` (present-continuous label), `owner`, `metadata` (JSON object), and `blockedBy` (existing task IDs). `update` merges metadata by key; `null` removes that key. It changes dependencies additively; do not resend the whole list. Create prerequisites first: a batch cannot refer to sibling IDs that do not exist yet. A bad item rejects the whole batch. Unknown or deleted dependency targets, self-dependencies, and cycles are rejected.

Tasks start `pending`. `pending` and `in_progress` can move between each other or to `completed` or `deleted`; `completed` can move only to `deleted`, and `deleted` cannot change status. Repeating an already satisfied update does not create a new revision. Use `{"action":"list","view":"compact"}` to choose the next task; use `get` or a full list when you need the rest. Finished prerequisites do not block; if a prerequisite was deleted, remove or replace that link explicitly. Call `list` before reusing old IDs: the list belongs to the current Pi session branch, and IDs can be reused after `clear` or on another branch.

In the terminal, `/todos` opens the read-only browser. `F` filters All/Open/Blocked/Completed, `D` toggles deleted tasks, and Enter opens task details and dependencies. By default `Ctrl+Shift+T` collapses the widget; `/factorio-config` → Todo display changes its limit and shortcut after `/reload`. Newly completed rows are visible until the next turn. These display choices never change stored tasks. See the [extension event contract](references/events.md) when implementing another Pi extension that observes Todo.

Optional: `/factorio-hub` manages pairing and sync. `connect` pairs the current Pi session. Titles, descriptions, status and prerequisites then mirror to the agent's board. Complete keeps a Done row; delete and clear remove only owned rows. `status` shows grants, links and sync problems; `retry` keeps the original ID and version. When connected, pass a `notes` search hit's `ref` to `read`; add `limit` for lines or use the returned `ref` and `nextOffset` to continue. To link a handoff note, put its `handoffLink` on its own line near the start of the Todo `description`; use `get` first to preserve existing details. A link grants no access. Use the read reference to edit a session draft, or publish a reviewed page to an explicit destination. `disconnect` removes Wiki access; Todos still work locally.
