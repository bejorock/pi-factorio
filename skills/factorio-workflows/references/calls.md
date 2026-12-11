# Factorio workflow tools and terminal controls

These main-Pi tools use Pi's normal policy; there is no separate workflow approval dialog. A fresh run does not recover checkpoints. Workflow names are filename stems. Use the Run ID from a workflow result or `runs[].runId` from `list_factorio_workflow_runs({})`, never a Draft ID or child session ID.

| Tool | Arguments |
| --- | --- |
| `list_factorio_workflows` | `{}` lists saved scripts and declared grants. |
| `workflow_validate` | Exactly one of `{ source }` or `{ name }`; static validation only. |
| `workflow_run` | `{ name, args? }` or `{ source, args? }`; pass exactly one of name/source. |
| `workflow_resume` | Inline `{ runId }`; saved `{ runId, name, args? }` using original name/args. |
| `workflow_edit_rerun` | `{ runId, source? }`; omission opens terminal editor. |
| `workflow_relaunch` | `{ runId }` for eligible failed parallel batch. |
| `workflow_save` | `{ draftId, name }`; saves current completed inline draft, never overwrites. |
| `list_factorio_workflow_runs` | `{}` lists recent runs. |
| `factorio_workflow_status` | `{ runId, agentKey? }`; run metadata and bounded status only. |
| `workflow_replay` | `{ runId, key }` for one agent or `{ runId, phase }` for one phase. |

Run/replay results carry `details.status: "completed" | "failed" | "cancelled"`; a journaled run has a `runId`. Long output is bounded. Inline draft `draftId`, when returned, is only for `workflow_save`.

## Validate a draft or saved file

Validation checks syntax, metadata, grants and visible overrides without running or saving. Review `details.valid` and `details.diagnostics`; `valid: true` can include warnings. It is not a runtime or safety guarantee.

Inline: pass the full source in the sole argument field:

```json
{"source":"export const meta = { name: \"preview\", description: \"Check a draft\", isolated: true, tools: [] }; return 1;"}
```

Saved: use the exact existing filename stem, e.g. `{"name":"preview"}`. Both forms use `workflow_validate`; there is no separate saved-validation tool. Do not pass args or placeholder fields. Visible literal overrides may be reported without values; computed or unresolved requests may only be checked at runtime.

## Run or save

- **Saved:** Discover using `list_factorio_workflows({})`, then call `workflow_run({ name, args? })`. Store scripts in `.pi/extensions/pi-factorio/workflows/<name>.js` in a trusted project. `/workflows` selects by name and prompts for JSON args; it requires a model and enabled `workflow_run`. Host scripts have full host privileges.
- **Inline:** Validate with `workflow_validate({ source })`, then run with `workflow_run({ source, args? })`. Inline scripts must set `isolated: true`; no source file is written. The exact source snapshot runs.
- **Saving:** A successful inline run may return `draftId`; saving is a separate `workflow_save({ draftId, name })` call. It preserves source and isolation, not args/results. Parallel-relaunch drafts are not savable.

Authored scripts invoke declared tools through `tools.<name>(input)`. Do not use `activity()` in a workflow script. That name is internal engine terminology. For agents, the canonical workflow surface is `tools.subagent({ tasks: [...] })`; it returns an ordered task-result array. Root standalone subagent use also has the `{ tasks: [...] }` envelope.

## Inspect while attached

`/workflow-runs` opens the active run or recent history. The transcript card reports phase, active tools, and child stage. The panel drills into runs and children; arrows/PgUp/PgDn navigate, Enter drills in, ← returns, Esc only closes. Agent jobs are grouped by phase. `f` filters status; `T` opens the read-only child transcript viewer and `R` refreshes it.

- **`v`** toggles bounded terminal previews of task, recent tool names, and successful result where retained. Arguments, tool outputs, hidden reasoning, and profile instructions are not shown.
- **`p`** pauses/resumes admission on eligible attached saved host runs; already-started work may finish. Isolated workflows cannot pause.
- **`x`** stops a run or selected child. A child stop returns cancelled while siblings continue; a run stop drains work and is not resumable.
- **`r`** manually restarts an eligible selected child after cleanup (up to five attempts). It may repeat effects; batch-relaunch mode has no per-child controls.
- **Shift+R** selects an eligible recorded phase for `workflow_replay`; selection starts replay without another prompt.
- **Possible stall** is advisory after five minutes of quiet model generation, excluding queue, startup, tool, approval, retry, and compaction time. Shared child watchdogs are separate. Tool-free replacement is bounded; uncertain cleanup stops admission instead of repeating work.

A workflow is attached, not background execution. While the main agent's turn is occupied, use the panel; do not expect a concurrent main-agent turn. See [recovery rules](recovery.md) before retrying work.
