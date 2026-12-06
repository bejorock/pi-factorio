---
name: factorio-workflows
description: Author, validate, run, save, inspect, or recover Factorio JavaScript workflows. Covers inline and saved scripts, Pi tools and Bash, attached agents and structured results, live controls, resume, edited reruns, group relaunch, and selective replay.
---

# Run Factorio workflows

Use a workflow when a script makes dependent steps, repeated checks, or agent fan-out and result collection easier to manage. Use `subagent_run` for a single handoff, advanced `subagent` for a simple independent batch, or ordinary Pi tools when no orchestration is useful. Only one workflow runs at a time in a Pi session; no workflow runs in the background.

## Read the relevant reference first

- **Writing a script?** [Metadata, runtime, activities, and agent output](references/authoring.md) includes every metadata field, defaults, runtime limits and a structured result example.
- **Calling a tool or explaining the UI?** [Workflow tools and terminal controls](references/calls.md) gives inputs, results and panel behavior.
- **Continuing or repeating work?** [Recovery and replay](references/recovery.md) separates resume, edited reruns, parallel relaunch, and selective replay, with prerequisites and examples.

## Pick a mode

**Smoke-test a saved workflow:** Start with `list_factorio_workflows({})`, not run history or a filesystem search. Validate the chosen exact name with `workflow_validate_saved({ name })`, then use `workflow_run({ name })` if validation succeeds and no inputs are needed. If the catalog is empty, say no saved script was tested. A separate, pure inline smoke test can verify the engine, not a saved workflow.

- **One-off:** Draft with `isolated: true`, call `workflow_validate({ source })`, fix any errors, then use `workflow_run({ source, args })` for execution. Check the run's status and output against the intended result. Declare `read`, `agent`, or the opt-in `workflow_state` grant as needed (`tools: []` for pure computation). The script has no Node APIs, shell, filesystem or network API; child agents still have their own tool grants.
- **Saved:** Use `.pi/extensions/pi-factorio/workflows/<name>.js` in a trusted project. Discover it with `list_factorio_workflows({})`. Pass a filename stem, not a path: `workflow_validate_saved({ name })`, then `workflow_run({ name, args })`. Pass `name` or `source`, not both. The terminal picker is `/workflows` (requires a model and enabled `workflow_run`). Non-isolated scripts have Pi's host privileges. Their supported direct grants are `read`, `ls`, `find`, `grep`, `bash`, and `subagent`, plus the separate workflow-owned `agent` and `workflow_state` grants. Omitted `tools` grants `read`, `[]` grants none. These grants apply to `activity()` calls, not to arbitrary trusted JavaScript. See the [saved-script guide](references/calls.md#run-or-save).
- **Save for reuse:** Call `workflow_save({ draftId, name })` with the `draftId` in the completed inline run's details. The draft must still be current on this session branch in the same trusted project. A parallel-relaunch workflow is inline-only and does not return a savable draft ID. Save never overwrites, and preserves the exact source that ran and its isolation, not the args or results. [See draft saving](references/calls.md#run-or-save).

**Inline calls must omit the tool argument `name`.** The `name` inside `export const meta` is a display label, not a saved filename. For inline validation the argument object has exactly one key, `source`, containing the full script. Do not supply placeholder keys (`null` or `""`) or move the source into the saved validation tool. See [exact JSON arguments](references/calls.md#validate-a-draft-or-saved-file).

For draft-only work, call `workflow_validate` on the final script without running or saving it. Check `details.valid` and `details.diagnostics`: `valid: true` can still include warnings and deferred runtime checks. Match the phases to the actual work; parallel jobs launched together share the phase active at submission.

## Author the script

Start with `export const meta = { … }` as the first statement, with literal `name`, `description`, and any optional metadata. Write ordinary JavaScript with top-level `await` and `return`, not an exported function. Use `args` for JSON inputs and `activity(name, input)` for dispatched work. A failed direct Pi tool rejects the activity; catch it only if the script has a real alternative. Optional `phase(title)` labels must match `meta.phases` exactly; they show progress, not a dependency graph. See [script authoring](references/authoring.md#runtime-and-activities) for Pi tool calls, phase state, and `signal` in trusted scripts.

```js
export const meta = {
  name: "read-preview", description: "Preview a project file",
  isolated: true, tools: ["read"], phases: ["Read"],
};
phase("Read");
const result = await activity("read", { path: args?.path ?? "README.md" });
return result.content[0]?.text?.slice(0, 200);
```

## Choose the right agent activity

- **Workflow-owned (ordinary mode):** Use `list_agents({})` to confirm a concrete configured profile before launch. If the draft takes the profile name as an input, keep it as an input rather than inventing or hard-coding a name. Declare `"agent"` in `meta.tools`, then call `activity("agent", { key, agent, task, instance?, cwd?, context?, overrides?, outputSchema? })`. Use a distinct, stable key per job. Join independent jobs with `Promise.all` (16 active, 1,000 total); await them before returning. Read `value` only when `status === "completed"`. For per-call profile changes use the [subagent override rules](../factorio-subagents/references/frontmatter.md#per-call-overrides-not-yaml-properties). Isolated drafts cannot add grants to a profile. A workflow-owned child cannot use `ask_supervisor` to park the main workflow. Non-recoverable runs can use explicitly granted nested delegation with the same shared limits. Recoverable runs require `fresh` and restrict nesting, inherited context and skills; read the [agent setup and recovery restrictions](references/authoring.md#workflow-owned-agents) before choosing a profile.
- **Structured output:** Add `outputSchema` to that agent request when the script needs validated JSON, and tell the child what to submit. The child must finish with a standalone call to its child-only `structured_output({ value: … })`, for example `structured_output({ value: { verdict: "pass" } })`. Prose or a JSON-looking chat reply is not a submission. The script reads the validated value from `result.value` after checking status. Without a schema, the value is prose. Use the [schema example and limits](references/authoring.md#structured-results).
- **Standalone within a saved workflow:** Grant `"subagent"` and call `activity("subagent", { agent, task })` or `activity("subagent", { tasks: [...] })`. This is one Pi activity, not a list of individually inspectable workflow agents. Use one batch rather than overlapping calls (8 tasks, 4 live). It requires final attached results; no wait limits, supervisor handoff, or `continueFrom`. Child transcripts go under the workflow run directory.
- **Named session:** Find existing conversations with `list_subagent_instances({})` or `/subagent-instances`; `list_agents` lists profiles instead. Pass `instance: "bob"` to keep or reuse the same workspace conversation and queue as standalone calls. Recovery reuses confirmed results and can retry an interrupted task in that conversation. Selective replay, edited reruns and grouped relaunch do not support named sessions. See [named instance rules](references/authoring.md#named-subagent-instances).

## Track progress across resume

For a saved Pi session, set `recoverable: true` and add `"workflow_state"` to `meta.tools` for the [run-scoped `state` API](references/authoring.md#workflow-run-state). Use `state.get/set/delete/list` and compare revisions before concurrent mutations. Give an individual workflow-owned agent `state: true` only if it needs the run's private `workflow_state` tool. New runs start empty; only resume reopens the original store. Committed operations replay their original results, and unconfirmed state-bearing agent attempts block resume. Do not use selective replay, edited reruns, or parallel relaunch with state.

## Inspect or recover

**Find real IDs:** `list_factorio_workflow_runs({})` lists recent runs and their storage directories; `factorio_workflow_status({ runId })` reads a run; `factorio_workflow_agent_status({ runId, agentKey })` reads one recorded agent attempt. Only the original eligible Pi branch can resume or replay a run. It is main-agent, metadata-only status, not a live control or an eligibility check.

**Live monitoring:** The transcript tool card shows phase and agent progress; expand it for the report. Use `/workflow-runs` for details and history (not standalone runs). Enter drills into a run or agent, ← goes back, and Esc only closes the panel. Agents are grouped by phase; `f` filters status and `v` toggles bounded prompts, recent tool names, and successful result previews when available. The human can use `p` to pause/resume admission on an eligible saved run, `x` to stop the run or selected agent, and `r` to restart a running selected agent after confirmed cleanup. A restart can repeat side effects; it does not undo work. **Possible stall** is advisory; the shared child watchdog is separate. See [controls, diagnostics, and preview retention](references/calls.md#inspect-while-attached).

Choose the recovery action that matches the goal and check its eligibility. If recovery is refused, inspect the run and its effects; a fresh run can repeat work and does not recover checkpoints.

| Goal | Tool call and prerequisites |
| --- | --- |
| Continue an interrupted run | `workflow_resume({ runId })` for inline; `workflow_resume({ runId, name, args })` for saved with the same name and original args (omit if originally omitted). Requires `recoverable: true` and the same saved session and branch. It reuses confirmed results and retries eligible interrupted agents, including tool-enabled ones; prior changes may repeat. Unknown outcomes of direct tools such as Bash still block resume. Read [recovery and storage rules](references/recovery.md#resume-an-interruption) for exceptions and persistence. |
| Change a finished inline script | `workflow_edit_rerun({ runId })` opens the terminal editor; `workflow_edit_rerun({ runId, source })` uses exact replacement source directly. Only [recoverable sequential tool-free agent drafts](references/recovery.md#edit-and-rerun-an-inline-workflow) qualify. Original args stay fixed. After preflight, matching successful prefix results are reused; the changed/failed step and downstream steps run fresh in a linked run. |
| Retry a confirmed failed parallel group | `workflow_relaunch({ runId })` only. Requires an inline recoverable workflow with `parallelRelaunch: true`, `tools: ["agent"]`, and awaited `activity("agent_group", [requests])` calls. [Each group](references/recovery.md#parallel-group-relaunch) uses 1–32 fresh, tool-free jobs with distinct keys. Every step is a group, even a single downstream report; do not call `activity("agent", …)` in this mode. After preflight, a linked run keeps successful siblings, retries failed members, and recomputes downstream groups. Ordinary `Promise.all` is not itself a relaunch checkpoint. |
| Replay only one agent or one phase | `workflow_replay_agent({ runId, key })` or `workflow_replay_phase({ runId, phase })`; users can also press **Shift+R** in eligible run details for phase selection. Requires a saved recoverable workflow with `agentReplay: true` and `"agent"` granted. [Replay rules](references/recovery.md#replay-exactly-one-agent-or-one-phase) include exact original inputs and config checks. Replay starts without confirmation and can repeat side effects. A phase must be agent-only and come from a completed run. Replay creates a linked run; it never runs the script or recalculates downstream work. |
