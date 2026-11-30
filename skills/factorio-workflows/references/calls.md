# Factorio workflow tools and terminal controls

Use the main Pi agent's tools below on user request. Factorio runs, resumes, relaunches, replays and saves without approval dialogs. Pi's existing tool policy still applies. Never convert a refusal to a fresh execution, write a workaround file, or use status as permission. Workflow names are 1–64 character filename stems: start with a lowercase ASCII letter or digit, then use lowercase letters, digits, hyphens or underscores. `runId`, `draftId`, and agent `key` come from actual results or history, not the display name.

| Tool | Arguments and details |
| --- | --- |
| `workflow_validate` | Exactly `{ source }` or `{ name }`. Checks syntax, metadata, grants, and visible agent overrides without running the body, calling tools, or writing. `details` has `valid`, `mode: "static"`, `diagnostics`, optional `path`, and `meta` and `grants` once compilation and grant checks pass. Diagnostics include a message and a location when available. Override diagnostics use `code: "override"` and `severity: "warning"` or `"error"`; `valid: true` can include warnings. This does not prove runtime correctness, tool availability or safety. |
| `workflow_run` | New: `{ name, args? }` or `{ source, args? }`. Resume saved: `{ name, args?, resumeId }` with original args. Resume inline: `{ resumeId }` only. Edited rerun: `{ editFromId, source? }` only. Failed group relaunch: `{ relaunchFromId }` only. See [eligibility and examples](recovery.md). |
| `workflow_save` | `{ draftId, name }`, explicit user request. Saves the current completed inline draft in the same trusted project and session/branch. Never overwrites; keeps exact executed source and isolation. No args or results written to the workflow file. `parallelRelaunch` drafts cannot be saved. |
| `workflow_status` | `{}` lists the latest 15 runs in the workspace, including their storage directories when available; `{ runId }` returns `details.run` plus `firstAgents`, `latestActivities` (up to 12 each), and omitted counts; `{ runId, agentKey }` shows `details.run` and `details.agent` for one agent's latest recorded attempt. Main-agent metadata only, not payloads, live control or eligibility. |
| `workflow_replay_agent` | `{ runId, key }`. Only that settled agent from an eligible saved run, using its recorded input. |
| `workflow_replay_phase` | `{ runId, phase }`. Use the exact recorded title; omit `phase` only for the guarded `/workflow-runs` picker handoff. Eligible completed agent-only phase, using recorded inputs. |

Run/replay results have `details.status: "completed" | "failed" | "cancelled"`. Main output is text (possibly serialized script return value) truncated after 8,192 characters. A run ID is supplied when journaled; a resumed run also supplies `resumed`. A rerun/replay can include `replayOf`. A savable inline run returns `draftId` only after successful completion and while its snapshot remains current. `workflow_save` returns the status and path in the text on success. Check actual results instead of assuming journaling or saving happened.

## Validate a draft or saved file

Inline: send only `source`, as in this literal argument object. `meta.name` stays inside the JavaScript; do not copy it into the tool arguments.

```json
{"source":"export const meta = { name: \"preview\", description: \"Check a draft\", isolated: true, tools: [] }; return 1;"}
```

Saved: send only `name`, as in `{"name":"preview"}`. That refers to an existing trusted project file, not a display label. Don't send both fields, use an empty placeholder, or pass `args` to validation. Check `details.valid` and read `details.diagnostics`. When `details.valid` is false, correct the input or script and validate again. For direct `activity("agent", …)`, `activity("agent_group", …)`, and `activity("subagent", …)` calls (including inline batches), literal overrides are listed by field name, without values. Malformed literal settings and overrides that visibly violate profile locks or isolated grant restrictions are errors. Computed requests, aliases and unresolved profiles may only be checked at runtime, before the affected child starts. Remove unintended overrides; report deliberate ones even if the validator passes.

## Run or save

- **Saved:** Put the JavaScript file in `.pi/extensions/pi-factorio/workflows/<name>.js` of a trusted project. Use a stem, not a path; arbitrary files and symlinks aren't supported. Older `.pi/workflows/` files must be moved manually. `/workflows` selects by name and prompts for optional JSON. The picker requires a working model and enabled `workflow_run`; it asks the main agent to launch the selected snapshot and rejects a changed file. Host scripts run with full host privileges.
- **Inline or saved isolated:** Validate first. These workflows also work in RPC and headless mode. Pi policies or child communication can still prompt where the mode supports it. Draft persistence and saved source are distinct; saving requires a current `draftId` and a separate save call. Use the [authoring reference](authoring.md) to choose a mode and write the script.

## Inspect while attached

Only one workflow runs at a time. `/workflow-runs` opens the live run or recent history in interactive terminal Pi; the small widget shows phase progress. It excludes standalone runs (a `subagent` activity is one row). Arrow keys choose/scroll, PgUp/PgDn scroll details, Enter drills in, ← goes back, and Esc closes only the panel. Agent rows are grouped by the phase at submission, then ordered by submission within that phase. `f` cycles status filters. A filter change doesn't retarget an open detail.

- **`v`** toggles a bounded terminal-only view of task, last eight reported tool names, and successful result where available. No tool arguments or outputs, hidden reasoning, or profile instructions. The live cache lasts until the next workflow or shutdown; history only shows results or tasks already retained by the relevant opt-in.
- **`p`** pauses/resumes admission on eligible attached saved host runs. Work already started can finish; this does not freeze JS. Isolated runs aren't pausable.
- **`x`** stops the whole run or the selected running agent immediately, without asking for confirmation. Individual stop returns a cancelled outcome to the script; siblings continue. Whole-run stop drains/aborts work and isn't resumable. Parallel-relaunch mode does not allow per-agent controls.
- **`r`** requests replacement of the selected running eligible agent immediately, up to five manual restarts. The replacement waits for the previous attempt to clean up and for any pause to end. It can repeat effects and doesn't undo anything.
- **Shift+R** selects an eligible recorded phase to replay while idle. Choosing the phase starts replay without another prompt.
- **Possible stall** is advisory after five minutes of quiet model time; streamed progress clears it, and queued/startup/tool/approval/retry/compaction time doesn't count. The shared [child watchdogs](../../factorio-subagents/references/calls.md#retention-continuation-and-failures) are separate. A bounded tool-free replacement stays in the same logical activity; unknown cleanup stops admission rather than repeating effects.

The main agent can use tools between turns. While its turn is occupied by an attached workflow, the human uses the panel; don't promise a concurrent main turn, background execution or automatic recovery.
