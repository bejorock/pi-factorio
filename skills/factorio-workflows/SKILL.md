---
name: factorio-workflows
description: Author, validate, run, save, inspect, or recover Factorio JavaScript workflows. Covers inline and saved scripts, tools API, attached subagents, state, live controls, resume, edited reruns, batch relaunch, and replay.
---

# Run Factorio workflows

Use a workflow to coordinate dependent steps, repeated checks, or agent fan-out with collected results. Use standalone `subagent` for a simple independent batch or ordinary Pi tools when orchestration is unnecessary. Workflows are attached; only one runs at a time in a Pi session.

## Read the relevant reference first

- **Writing a script?** [Metadata, runtime, tools, agent output](references/authoring.md) documents the script contract and limits.
- **Calling a tool or explaining the UI?** [Workflow tools and terminal controls](references/calls.md) gives inputs, results, and panel behavior.
- **Continuing or repeating work?** [Recovery and replay](references/recovery.md) covers resume, edited reruns, batch relaunch, and selective replay.

## Pick a mode

**Smoke-test a saved workflow:** Discover with `list_factorio_workflows({})`, validate the exact name with `workflow_validate({ name })`, then run it with `workflow_run({ name })` if no args are needed. If the catalog is empty, report that no saved script was tested.

- **One-off:** Draft with `isolated: true`; validate using `workflow_validate({ source })`, then run with `workflow_run({ source, args })`. Check status and result. Declare required tool names in `meta.tools` (or `tools: []` for pure computation).
- **Saved:** Put scripts at `.pi/extensions/pi-factorio/workflows/<name>.js` in a trusted project. Validate and run by filename stem, not path. Pass exactly one of `name` or `source`. The `/workflows` picker requires a model and enabled `workflow_run`.
- **Save:** Call `workflow_save({ draftId, name })` with the completed inline run's Draft ID. It saves exact source, not args/results, and never overwrites. A `parallelRelaunch` draft cannot be saved.

Inline and saved authored scripts use the same `tools.<name>(input)` surface for declared `meta.tools`. Do not use `activity()` in authored scripts. It is an internal engine concept only. See [exact validation arguments](references/calls.md#validate-a-draft-or-saved-file).

## Author the script

Start with `export const meta = { ... }` as the first statement. Write ordinary JavaScript with top-level `await` and `return`; no exported function. Call declared tools as `tools.<name>(input)`. Optional `phase(title)` must match `meta.phases` exactly and marks progress, not dependencies.

```js
export const meta = {
  name: "read-preview", description: "Preview a project file",
  isolated: true, tools: ["read"], phases: ["Read"],
};
phase("Read");
const result = await tools.read({ path: args?.path ?? "README.md" });
return result.content[0]?.text?.slice(0, 200);
```

See [runtime and tools](references/authoring.md#runtime-and-activities). Isolated scripts have no Node APIs, shell, filesystem, or network API. Child agents still use their own configured tool permissions.

## Choose the right agent operation

Declare `"subagent"` in `meta.tools` and call `tools.subagent({ tasks: [...] })`. Each task names a configured profile and has a unique stable `key` and a `task`. The result is an ordered array, even when tasks execute concurrently. Check each status before reading its value. This is the same single attached batch surface for ordinary use and checkpointed `parallelRelaunch`; there is no standalone-through-workflow route. Standalone root calls use `subagent({ tasks: [...] })` too.

- Ordinary workflows can submit batches and use `Promise.all` to coordinate independent calls; they have at most 16 concurrent children and 1,000 jobs per run. The attached standalone batch limit is 8 tasks and 4 live children.
- For structured output, put `outputSchema` on a task and instruct the child to submit via `structured_output({ value })`. See [structured results](references/authoring.md#structured-results).
- Named `instance` sessions reuse a workspace conversation; recovery may retry an unconfirmed task and repeat effects. See [named instances](references/authoring.md#named-subagent-instances).

## Track progress across resume

For a saved Pi session, set `recoverable: true` and add `"workflow_state"` to `meta.tools`. The script calls `tools.workflow_state({ op, ... })`; there is no separate script `state` helper. New runs start with empty state; only resume reopens the original store. Compare revisions for concurrent mutations. State-bearing interrupted agents can block resume; state cannot be combined with edited reruns, replay, or batch relaunch. See [state contract](references/authoring.md#workflow-run-state).

## Inspect or recover

`list_factorio_workflow_runs({})` lists run history. `factorio_workflow_status({ runId, agentKey? })` shows bounded metadata and activity/agent status, not payloads, live control, or recovery eligibility. Use a real run ID from the workflow result or listing.

Use `/workflow-runs` for live progress and history. The tool card and panel show phases, tool calls, and child stages. The panel can pause eligible runs, stop runs or children, and manually restart eligible children after cleanup. Those controls can repeat or interrupt effects; workflows do not run in the background. See [live controls](references/calls.md#inspect-while-attached).

Select recovery based on intent and eligibility. If refused, inspect effects before starting fresh.

| Goal | Canonical tool and key conditions |
| --- | --- |
| Continue an interruption | `workflow_resume({ runId })` for inline; saved runs additionally pass the original `name` and args. Requires recoverable run and same session/branch. Retries may repeat agent effects; unknown direct-tool outcomes block resume. |
| Change a finished inline script | `workflow_edit_rerun({ runId })` or `{ runId, source }`. Eligible recoverable sequential fresh tool-free subagent workflows only; original args stay fixed. |
| Retry a failed batch | `workflow_relaunch({ runId })`. Requires recoverable inline `parallelRelaunch: true` and `tools: ["subagent"]`. Uses the same `tools.subagent({ tasks: [...] })` calls, preserving successful siblings and retrying failed jobs. |
| Replay an agent or phase | `workflow_replay({ runId, key })` or `{ runId, phase }`. Requires opted-in saved recoverable workflow with `agentReplay: true` and `subagent` grant. Phase must be eligible and agent-only. |

Read [recovery prerequisites and consequences](references/recovery.md) before repeating work.
