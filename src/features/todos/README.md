# Todo

Factorio’s `todo` tool tracks concrete work on the current Pi session branch. Ask Pi to make a checklist, or pass `{"action":"create","tasks":[{"subject":"Test the parser"},{"subject":"Document the parser"}]}` to the tool. See the [agent guide](../../../skills/factorio-todos/SKILL.md) for the complete call shape and dependency rules.

The English-language widget shows active work first, then pending tasks. It drops completed rows first when space is tight and reports hidden counts by status. Rows show dependency IDs; newly completed rows remain visible until the next Pi turn. Use **Ctrl+Shift+T** by default or click the heading in Pi's fullscreen mode to collapse it. Pi's tool-output expansion key expands the list while leaving room for the editor; `/todos` always lets you browse every task.

Use **`/factorio-config` → Todo display** for common row limits and shortcuts. For another Pi key, a larger compact limit, or custom model guidance, edit Factorio’s user settings (`~/.pi/agent/factorio-settings.json` by default) and `/reload`. For example, merge these settings into the existing object:

```json
{
  "todoDisplay": { "rows": 16, "shortcut": "alt+t" },
  "todoGuidance": {
    "promptSnippet": "Track concrete work on the current branch.",
    "promptGuidelines": ["Create one task per concrete step.", "Do not mark unverified work complete."]
  }
}
```

The compact budget defaults to 12 lines (heading and overflow included); `0` hides only the widget. Set `shortcut` to `"off"` to disable the binding without disabling mouse collapse. Prefer a modified key that does not conflict with another shortcut. Invalid settings for individual Todo values fall back to defaults; blank or invalid custom guidance does not replace the built-in text.

Open **`/todos`** to browse the current branch without changing it. **F** cycles through All, Open, Blocked and Completed, **D** shows or hides deleted tasks, and **Enter** inspects a task, including its dependencies and dependents. **Esc** goes back or closes the panel. Todo also works without a TUI. Statuses do not control subagent or workflow execution.

Each real change appends one `factorio.todo.v1` custom entry to Pi's current branch, including calls made from another Pi tool. Reopening or switching branches restores that branch’s latest snapshot; `--no-session` keeps it in memory only. Factorio sets no task-count, batch-size, or snapshot-size caps. Nothing is written to the workspace or shared across Pi sessions by Todo. Send batches as arrays of objects. For compatibility, JSON-encoded arrays and JSON-encoded task objects within a batch are normalized before validation. An invalid member rejects the entire call.

## Moshi Chat View

Install or update the [stock Moshi Pi hook](https://getmoshi.app/docs/chat-view-pi) with `moshi-hook install --target pi` and restart Pi in a Moshi-connected terminal. In `/factorio-config` → **Todo integrations** → **Moshi checklists**, select **On**, then `/reload`. Disable `pi-tasks` first if installed: it uses the same Moshi-recognized `task_update` tool name. Factorio handles `task_update` with the same arguments and state as `todo`; callers using `ctx.executeTool("todo", …)` keep the existing name. `/todos` and the terminal widget are unchanged.

On successful mutations or a `list` call, Factorio writes a display-only `pi-tasks:event` projection to the saved Pi transcript. It contains task names and statuses, not Todo descriptions, owners, metadata, or dependency links. Moshi reads this through its existing transcript gateway; the installed Moshi Pi hook maps the terminal to the transcript. There is no separate network call, no write-back from the checklist, and no projection for `--no-session`. This setting defaults to off. Turning it off stops writing new records; it does not remove existing transcript entries. Empty lists do not produce a checkbox card in Moshi 0.4.71. Factorio’s own branch snapshot remains authoritative and is not replaced by the projection.

## Switch from RPIV Todo

Disable `@juicesharp/rpiv-todo` in Pi’s package configuration before using Factorio Todo, or remove it with `pi remove npm:@juicesharp/rpiv-todo` if it was installed at the default user scope. Then `/reload` or start a fresh Pi session. Both extensions use `todo` and `/todos`; do not enable both. Factorio does not change your configuration or import RPIV's old entries. The familiar task actions are based on the [RPIV Todo reference](https://github.com/juicesharp/rpiv-mono/blob/main/packages/rpiv-todo/docs/tool-schema.md), not an RPIV runtime dependency.

## Observe Todo from another extension

See the [versioned change, reset, and snapshot contract](../../../skills/factorio-todos/references/events.md). This reaches extensions in the same Pi process only. It neither exposes a remote endpoint nor accepts writes.
