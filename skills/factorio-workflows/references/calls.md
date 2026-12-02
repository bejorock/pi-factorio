# Factorio workflow tools and terminal controls

Use the main Pi agent's tools below on user request. Factorio runs, resumes, relaunches, replays and saves without approval dialogs. Pi's existing tool policy still applies. Never convert a refusal to a fresh execution, write a workaround file, or use status as permission. Workflow names are 1–64 character filename stems: start with a lowercase ASCII letter or digit, then use lowercase letters, digits, hyphens or underscores. Use the **Run ID** labeled `factorio_workflow_status` in the execution result, or `runs[].runId` from `list_factorio_workflow_runs({})`. Use the **Draft ID** labeled `workflow_save only` exclusively for saving the inline source. They are different even for the same execution. An agent key comes from `firstAgents[].key` or the panel, not the profile name.

| Tool | Arguments and details |
| --- | --- |
| `list_factorio_workflows` | `{}` lists runnable saved scripts with exact names, descriptions, mode and declared grants. This is a script catalog, not run history. |
| `workflow_validate` | `{ source }` checks exact JavaScript without executing it. |
| `workflow_validate_saved` | `{ name }` checks an existing saved script without executing it. |
| `workflow_run` | `{ name, args? }` starts a new run of a saved script. |
| `workflow_run_inline` | `{ source, args? }` starts a new isolated script without saving it. |
| `workflow_resume` | `{ runId }` for inline, `{ runId, name, args? }` for saved; use the original name and args. |
| `workflow_edit_rerun` | `{ runId, source? }`; optional source replaces the original, otherwise open Pi's terminal editor. |
| `workflow_relaunch` | `{ runId }` for an eligible failed group run. See [eligibility and examples](recovery.md) for all recovery operations. |
| `workflow_save` | `{ draftId, name }`, explicit user request. Saves the current completed inline draft in the same trusted project and session/branch. Never overwrites; keeps exact executed source and isolation. No args or results written to the workflow file. `parallelRelaunch` drafts cannot be saved. |
| `list_factorio_workflow_runs` | `{}` lists the latest 15 runs in this workspace, including storage directories when available. |
| `factorio_workflow_status` | `{ runId }` returns `details.run`, `firstAgents`, `latestActivities` (up to 12 each), and omitted counts. |
| `factorio_workflow_agent_status` | `{ runId, agentKey }` returns `details.run` and `details.agent` for one agent's latest recorded attempt. Status tools expose metadata, not payloads, live control or eligibility. |
| `workflow_replay_agent` | `{ runId, key }`. Only that settled agent from an eligible saved run, using its recorded input. |
| `workflow_replay_phase` | `{ runId, phase }`. Use the exact recorded title; omit `phase` only for the guarded `/workflow-runs` picker handoff. Eligible completed agent-only phase, using recorded inputs. |

Run/replay results have `details.status: "completed" | "failed" | "cancelled"`. Main output is text (possibly serialized script return value) bounded to roughly 8 KiB of text, plus labeled run metadata. A run ID is supplied when journaled; a resumed run also supplies `resumed`. A rerun/replay can include `replayOf`. A savable inline run returns `draftId` only after successful completion and while its snapshot remains current. `workflow_save` returns the status and path in the text on success. Check actual results instead of assuming journaling or saving happened.

## Validate a draft or saved file

Validation checks syntax, metadata, grants and visible agent overrides without running the body, calling tools or writing. `details` contains `valid`, `mode: "static"`, `diagnostics`, optional `path`, and `meta` and `grants` once compilation and grant checks pass. Diagnostics include location when available. Override diagnostics use `code: "override"` and `severity: "warning"` or `"error"`; `valid: true` can include warnings. Validation does not prove runtime correctness, tool availability or safety.

Inline: call `workflow_validate` with only `source`, as in this literal argument object. `meta.name` stays inside the JavaScript; do not copy it into the tool arguments.

```json
{"source":"export const meta = { name: \"preview\", description: \"Check a draft\", isolated: true, tools: [] }; return 1;"}
```

Saved: call `workflow_validate_saved` with only `name`, as in `{"name":"preview"}`. That refers to an existing trusted project file, not a display label. Don't send both fields, use an empty placeholder, or pass `args` to validation. Check `details.valid` and read `details.diagnostics`. When `details.valid` is false, correct the input or script and validate again. For direct `activity("agent", …)`, `activity("agent_group", …)`, and `activity("subagent", …)` calls (including inline batches), literal overrides are listed by field name, without values. Malformed literal settings and overrides that visibly violate profile locks or isolated grant restrictions are errors. Computed requests, aliases and unresolved profiles may only be checked at runtime, before the affected child starts. Remove unintended overrides; report deliberate ones even if the validator passes.

## Run or save

- **Saved:** Use `list_factorio_workflows({})` to discover scripts before choosing one; if none exist, report no saved script was tested. Put the JavaScript file in `.pi/extensions/pi-factorio/workflows/<name>.js` of a trusted project. Use a stem, not a path; arbitrary files and symlinks aren't supported. Older `.pi/workflows/` files must be moved manually. `/workflows` selects by name and prompts for optional JSON. The picker requires a working model and enabled `workflow_run`; it asks the main agent to launch the selected snapshot and rejects a changed file. Host scripts run with full host privileges.
- **Inline or saved isolated:** Validate first. These workflows also work in RPC and headless mode. Pi policies or child communication can still prompt where the mode supports it. Draft persistence and saved source are distinct; saving requires a current `draftId` and a separate save call. Use the [authoring reference](authoring.md) to choose a mode and write the script.

## Inspect while attached

Only one workflow runs at a time. `/workflow-runs` opens the live run or recent history in interactive terminal Pi; the transcript tool card shows the phase, active Pi tools, and child stages such as Waiting for provider or Generating response. It expands to the detailed report. The panel excludes standalone runs (a workflow `subagent` activity is one history row, but its active children appear on the live tool card). Arrow keys choose/scroll, PgUp/PgDn scroll details, Enter drills in, ← goes back, and Esc closes only the panel. Agent rows are grouped by the phase at submission, then ordered by submission within that phase. `f` cycles status filters. A filter change doesn't retarget an open detail. `T` opens the read-only child transcript viewer from a run or agent detail; `R` refreshes and Esc returns. This is terminal-only. Model status tools do not expose transcript contents.

- **`v`** toggles a bounded terminal-only view of task, last eight reported tool names, and successful result where available. No tool arguments or outputs, hidden reasoning, or profile instructions. The live cache lasts until the next workflow or shutdown; history only shows results or tasks already retained by the relevant opt-in.
- **`p`** pauses/resumes admission on eligible attached saved host runs. Work already started can finish; this does not freeze JS. Isolated runs aren't pausable.
- **`x`** stops the whole run or the selected running agent immediately, without asking for confirmation. Individual stop returns a cancelled outcome to the script; siblings continue. Whole-run stop drains/aborts work and isn't resumable. Parallel-relaunch mode does not allow per-agent controls.
- **`r`** requests replacement of the selected running eligible agent immediately, up to five manual restarts. The replacement waits for the previous attempt to clean up and for any pause to end. It can repeat effects and doesn't undo anything.
- **Shift+R** selects an eligible recorded phase to replay while idle. Choosing the phase starts replay without another prompt.
- **Possible stall** is advisory after five minutes of quiet model time; streamed progress clears it, and queued/startup/tool/approval/retry/compaction time doesn't count. The shared [child watchdogs](../../factorio-subagents/references/calls.md#retention-continuation-and-failures) are separate. A bounded tool-free replacement stays in the same logical activity; unknown cleanup stops admission rather than repeating effects.

The main agent can use tools between turns. While its turn is occupied by an attached workflow, the human uses the panel; don't promise a concurrent main turn, background execution or automatic recovery.
