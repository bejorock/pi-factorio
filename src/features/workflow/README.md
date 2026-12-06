# Workflows

Start a new run with `workflow_run({ name, args? })` for a saved workflow or `workflow_run({ source, args? })` for an isolated inline workflow. Pass exactly one of `name` or `source`. To continue an interrupted run, use `workflow_resume` instead.

Upgrading from 0.4.0: replace `workflow_run_inline({ source, args? })` with `workflow_run({ source, args? })`. Update any name-based tool lists or permission rules that referenced the old name. A rule for `workflow_run` now applies to both entry paths; review any rules that treated them differently.

## Validate before running

The main Pi agent can discover runnable saved scripts with `list_factorio_workflows({})`. It can call `workflow_validate({ source })` for a draft or `workflow_validate_saved({ name: "readme" })` for a saved workflow in a trusted project. It checks syntax, metadata, supported tool grants, and visible agent overrides, returning `valid` and diagnostic details with locations where available. It never executes the script, calls its tools, or writes a file.

Read the diagnostics even when `valid` is true: intentional literal overrides are warnings, and recognizable invalid or forbidden overrides are errors. The validator inspects direct `agent`, `agent_group`, and `subagent` activities without displaying override values. Computed values, indirect calls, and unresolved profiles may only be checked at runtime. A valid result is not a safety check or a guarantee about runtime behavior.

## Run an inline draft, then optionally save it

Ask Pi to draft and run a workflow without creating a file. The main agent can pass source and optional JSON arguments to `workflow_run({ source, args? })`. For example:

```js
export const meta = {
  name: "read-preview",
  description: "Preview a project file",
  isolated: true,
  tools: ["read"],
};
const result = await activity("read", { path: args?.path ?? "README.md" });
return result.content[0]?.text.slice(0, 200);
```

Passing `source` starts the inline script directly. Factorio does not add a source-review or approval dialog; Pi tool policy still applies. Inline runs work without a terminal or a saved file, and `tools: []` permits a pure computation with no Pi calls.

Drafts run in a disposable QuickJS/Wasm worker with no Node globals, host module loader, filesystem or network API. Declare `tools: ["agent"]` to fan out to configured agents with `activity("agent", …)` and join results with `Promise.all`, just like the [saved workflow example](#run-attached-workflow-agents). The same queue runs up to 16 children at once and accepts up to 1,000 distinct jobs. Direct `read` activities use the caller's Pi policy. Children use their own definitions: a child granted `bash` can run it locally, outside the caller's tool hooks. Isolation limits the script, not the tools available to children, and does not restrict reads to the project. There is no direct Bash activity or background execution in this mode.

Limits are 16 KiB of source, a 16 MiB guest heap, about 500 ms of guest JavaScript time, 15 seconds of cumulative wall time outside agent execution, 32 reads per run (up to 8 pending), and 64 KiB per JSON exchange. Join or reduce large fan-outs to a compact result instead of returning every full report. The runtime is a narrow execution boundary, not a guarantee against runtime vulnerabilities. Only request execution of code and agent work you intend to run.

For recovery without a workflow file, add `recoverable: true` and run in a saved Pi session. The exact source, JSON arguments, and checkpoint results stay in the Pi session file; leave recovery off for sensitive drafts. If interrupted, find the ID in `/workflow-runs`, reopen the same session and working directory, and ask Pi to resume it with `workflow_resume({ runId })`. It uses the original recorded snapshot without asking for confirmation. It reuses confirmed results and can retry interrupted agents, even if they had tools. Retrying may repeat earlier changes. Unknown outcomes of direct Pi tools such as `read` still block resume. Await direct reads one at a time. In recoverable isolated scripts, pass timestamps or seeds as args instead of using the current clock or built-in randomness.

To keep the last completed draft, ask Pi to save it using `workflow_save({ draftId, name })` in a trusted project. The separate save call writes the exact source that ran to `.pi/extensions/pi-factorio/workflows/<name>.js`, without arguments, output, or an overwrite. The draft ID is only usable in the current session branch until saved, replaced, or the session is left. Saved drafts retain `isolated: true` and run with the same isolation by name or through `/workflows`.

## Edit and rerun an inline workflow

For a finished recoverable inline workflow, find its run ID in `/workflow-runs` and ask Pi to edit and rerun it. `workflow_edit_rerun({ runId })` opens the original in Pi's editor; `workflow_edit_rerun({ runId, source })` proposes replacement source directly. The original arguments stay fixed. Both scripts must grant only `agent`, call agents sequentially, and use agent definitions with no native tool or caller endpoint grants. The original must have recorded outcomes and cannot have unknown attempts, manual agent stops or restarts, or direct Pi activities.

Factorio checks the edited source and matching successful prefix without launching children. It then reuses that prefix and runs the first changed or failed agent and all later steps fresh, even if a later task's text did not change. The runtime still enforces the sequential, tool-free restriction. If a definition changes between preflight and use, the run refuses to launch further agents.

The rerun gets a new linked run ID and leaves the original history intact. Its reused results are journaled, so an interruption can be resumed using the new ID under the same restrictions. This isn't a retry of direct tools or a replay of parallel branches.

### Relaunch a failed parallel group

For a recoverable **inline** workflow, declare `parallelRelaunch: true` and `tools: ["agent"]`. Await each group before submitting the next; agents within a group run concurrently on the existing 16-slot scheduler. Each group accepts 1–32 fresh, tool-free agents with distinct stable keys, and the run remains capped at 1,000 agents. Group inputs and combined outputs must each fit within the 64 KiB isolated activity limit.

```js
export const meta = {
  name: "parallel-check", description: "Review two areas, then summarize",
  isolated: true, recoverable: true, parallelRelaunch: true, tools: ["agent"],
};
const reviews = await activity("agent_group", [
  { key: "api", agent: "reviewer", task: "Review the supplied API notes: " + args.api },
  { key: "docs", agent: "reviewer", task: "Review the supplied documentation notes: " + args.docs },
]);
const [summary] = await activity("agent_group", [
  { key: "summary", agent: "reviewer", task: "Summarize: " + JSON.stringify(reviews.map(r => r.value)) },
]);
return summary.value;
```

A confirmed failure stops the workflow at the group boundary. To retry it, ask the main agent to call `workflow_relaunch({ runId })` using the failed run ID. The linked run keeps the original args, reuses confirmed successes from earlier groups and successful siblings in the failed group, reruns only the failed members there, and computes later groups from the new results. Changed checkpointed agent configuration, unknown outcomes, cancellation, and explicit stops are not eligible. The original run is unchanged. This mode does not rerun multiple workflows at once, allow direct tools or per-agent controls, infer dependencies from `Promise.all`, or automatically retry failed groups.

## Run a saved script in Pi

Save this as `.pi/extensions/pi-factorio/workflows/readme.js` in the project you opened in Pi. Move any existing saved scripts from `.pi/workflows/`; Factorio no longer scans that folder. Pi does not load the nested workflow files as extensions.

```js
export const meta = { name: "readme", description: "Read a project file", phases: ["Read"] };

phase("Read");
const result = await activity("read", { path: args?.path ?? "README.md" });
return result.content[0]?.text;
```

Open **`/workflows`**, pick `readme`, and enter `{"path":"README.md"}` at the JSON argument prompt (or leave it blank). You can also ask Pi to run the workflow by name. Both paths use `workflow_run`; the picker needs a configured model and an enabled `workflow_run` tool because Pi commands cannot dispatch nested tools themselves. The launcher requires a trusted project but does not ask for approval. Factorio runs a source snapshot and rejects a picker selection if the file changed before launch. Saved scripts are selected by name, not arbitrary paths or symlinks. Non-isolated scripts run with Pi's host privileges and are limited to 256 KiB; JSON arguments are capped at 1,024 characters. Long output is truncated.

**Only run code you trust.** Saved scripts without `isolated: true` run with Pi's host privileges. The dialog lists the script's `meta.tools` grants, which apply to `activity` calls, not to what the JavaScript can do directly. Supported names are `read`, `ls`, `find`, `grep`, `bash`, `subagent`, and the Factorio `agent` and `workflow_state` activities. Omit `tools` for the original `read` grant or set `tools: []` for no Pi activities. Listing a tool does not enable a disabled tool or bypass Pi's validation and permission hooks.

## Script authoring

Write a JavaScript body with top-level `await` and `return`; no exported function, graph, or transformation nodes. Both trusted saved scripts and isolated drafts support ordinary JavaScript, including `for`, `for…of`, `while`, `if`/`else`, `try`/`catch`, and `JSON.parse`/`JSON.stringify`. Use `activity(name, input)` for side effects so the adapter owns dispatch and policy. Isolated scripts do not have Node APIs, and their execution limits still apply to loops.

Save this as `.pi/extensions/pi-factorio/workflows/preflight.js` to run a project check and send its output to a configured [standalone subagent](../subagents/README.md) named `reviewer`. Adjust the command and agent name for your project.

```js
export const meta = {
  name: "preflight",
  description: "Check the changes, then ask a reviewer to inspect the output",
  phases: ["Check", "Review"],
  tools: ["bash", "subagent"],
};

phase("Check");
const check = await activity("bash", { command: "npm run check", timeout: 120 });
const output = check.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");

phase("Review");
const review = await activity("subagent", { agent: "reviewer", task: `Review this check output:\n${output.slice(-8000)}` });
return review.content[0]?.text;
```

A failed check rejects the `activity` call, so this example stops unless the script catches the error. The subagent activity uses the same discovery, execution, and tool hooks as standalone delegation. It waits for final results; timed detachment and agents granted `ask_supervisor` are not supported inside a workflow. Children still use the tool grants declared in their own definitions; native tools run in the child, not under the caller's hooks. Use one `activity("subagent", { tasks: [...] })` for a parallel batch rather than overlapping multiple delegation calls; standalone delegation allows one open batch at a time.

Factorio supplies `args`, `activity`, and `phase`; trusted scripts also receive `signal`. `compileWorkflow(source, filename?)` in `./script.ts` validates the JavaScript and returns the metadata without running the body. Call `compiled.run(args, { dispatch, signal?, onProgress? })` to execute it against an injected adapter.

`meta` must be the first statement and a plain object literal. Its `phases` field is optional, but if used it lists unique titles in display order. `phase(title)` must match a declaration exactly. Phases are progress markers: scripts can skip, revisit, or enter them out of order. A run publishes read-only snapshots when it starts, changes phase, and settles. Each row is `pending`, `active`, or `visited`; after successful completion, never-entered phases are `skipped`. On failure or cancellation they stay `pending`. `visited` means the script entered the phase, not that its work succeeded. Progress observers don't affect the run outcome. The terminal tool card shows the current phase, active Pi tools and each visible child's live stage, including Starting, Waiting for provider, Generating response, Running tool and Waiting for human. This covers both workflow `agent` activities and direct `subagent` activities. Live stage labels contain no prompts, streamed text or tool arguments; the final card shows the outcome instead.

## Run attached workflow agents

Declare `"agent"` in `meta.tools` and call `activity("agent", { key, agent, task, cwd?, context?, overrides?, outputSchema? })`. Use a unique, stable key for each job. Named agents are resolved using the same project/user definitions and tool rules as standalone subagents. Native tools run in the child's Pi session and working directory. Grant `questionnaire` to the child to use the main Pi dispatcher and human UI; it is not a direct workflow `activity()` grant. This also applies to attached `activity("subagent", …)` calls. Workflow-owned agents cannot ask the main model for a supervisor decision or detach. In a non-recoverable run, an agent explicitly granted `subagent` can delegate to a grandchild. That grandchild can ask its immediate caller for a decision using an explicit `ask_supervisor` grant; human Ask still goes to the main Pi UI. Nested processes share the 16-live-process and 1,000-agent admission bounds and are cancelled with their caller. Recoverable workflows and replay do not support nested delegation. Non-recoverable runs follow `context` → agent `defaultContext` → `fork`. A fork sends selected parent conversation text to the parent model for a short handoff, shared only with forked children. Recoverable workflows, edited reruns, and replay require `fresh`, the default for those paths; set it explicitly when the profile specifies `fork`. Those paths suppress discovery of personal extensions and reject `inheritProjectContext` and `inheritSkills` because their discovered contents are not checkpointed. Explicit child extensions still load and count as tool-bearing capabilities. Configured memory text is included in the agent fingerprint; changing it invalidates reuse. Direct calls such as `activity("bash", …)` still work with their own grants.

If an older profile or workflow override granted `ask`, replace it with `questionnaire` and start a fresh run: changing a recorded grant can make that run ineligible for resume or replay. Past run records remain unchanged.

`overrides` follows the [standalone profile override rules](../subagents/README.md#override-profile-settings-for-one-call) on individual agent activities and requests in `agent_group`. A profile with `allowOverride: false` rejects overrides rather than ignoring them. Trusted host workflows can replace profile grants under the normal launch checks. Isolated workflows can only narrow configured tools and extensions; they cannot enable new inherited skills or project context or select a new memory file. Recovery and replay check the effective launch settings, so a change can invalidate reuse. Opting into selective replay records the override input, including any instructions.

```js
export const meta = { name: "review", description: "Review selected files", tools: ["agent"] };
const jobs = await Promise.all(args.paths.map((path, i) =>
  activity("agent", { key: `review-${i}`, agent: "reviewer", task: `Review ${path}` })
));
return jobs;
```

The workflow queue runs at most 16 children concurrently and accepts up to 1,000 keys. Completed agents return `{ status: "completed", value }`: `value` is text by default, or validated JSON when `outputSchema` is supplied. Failures return `{ status: "failed", message }`. Check the status before using the value. `activity("subagent", …)` remains available with the standalone 8-task / 4-child limit. No agent runs in the background after the workflow returns.

### Reuse a named subagent session

In a workflow, pass `instance` to reuse the same workspace conversation that standalone `subagent` calls use:

```js
const review = await activity("agent", {
  key: "review", agent: "reviewer", instance: "bob", task: "Continue the parser review"
});
if (review.status !== "completed") throw new Error(review.message ?? review.status);
return review.value;
```

This also works with `activity("subagent", { agent, instance, task })` in a trusted saved script. `key` identifies a job within one workflow run; `instance` identifies the saved conversation across runs. Keep the same effective profile and child directory. `fresh` or `fork` applies only on creation. Calls for one name queue across Pi processes; other jobs don't wait for that name. Each workflow keeps its child transcript snapshot under its own run directory. Named instances require Linux with `flock`. In a recoverable workflow, a committed result is reused without sending the old instruction again. If an interrupted named step has no result checkpoint, requesting resume retries the task in the same named conversation; the conversation alone cannot prove the old task finished. A deliberate new call can also reopen a valid interrupted conversation. Check the transcript and actual tool effects before deciding whether to retry. Named instances are not supported in selective replay, edited reruns, grouped relaunch or nested delegation. The run panel can stop or manually restart a named `agent` job under the same rules as a fresh job.

### Get a structured result

```js
export const meta = { name: "review", description: "Return a typed verdict", tools: ["agent"] };
const review = await activity("agent", {
  key: "review",
  agent: "reviewer",
  task: "Review the change and report the verdict and number of issues.",
  outputSchema: {
    type: "object",
    properties: {
      verdict: { type: "string", enum: ["pass", "revise"] },
      issueCount: { type: "integer", minimum: 0 },
    },
    required: ["verdict", "issueCount"],
    additionalProperties: false,
  },
});
if (review.status !== "completed") throw new Error("Review did not complete");
return review.value;
```

`outputSchema` is a strict, self-contained JSON Schema draft-07 object (up to 16 KiB). Schema identifiers, references, and custom formats are not supported. Its root `type` can describe an object, array, or scalar. Only that child gets the `structured_output` tool. It must call `structured_output({ value: … })` on its own to finish. Values are checked without coercion and must fit in 48 KiB of JSON. The child can correct a rejected submission in the same session; prose or JSON in a message does not count. Factorio does not relaunch a child for an invalid result. Recovery checks the schema fingerprint and validates recorded values again before returning them.

## Store progress in workflow run state

Opt in with `recoverable: true` and include `"workflow_state"` in `meta.tools`. This works in both saved and isolated workflows, but requires a saved **Pi session**. A new run starts empty, even with the same source and arguments. Resume uses the same run ID and store. There is no shared state between runs.

```js
export const meta = {
  name: "track-progress", description: "Record review progress",
  isolated: true, recoverable: true, tools: ["workflow_state", "agent"],
};
const current = await state.get("report/status");
const update = await state.set("report/status", { done: false }, {
  expectedRevision: current.found ? current.revision : null,
});
if (!update.ok) throw new Error("Progress changed concurrently.");
const result = await activity("agent", {
  key: "review", agent: args.agent, state: true,
  task: "Use workflow_state to read report/status and record incremental review progress under review/.",
});
if (result.status !== "completed") throw new Error("Review did not complete.");
return (await state.list({ prefix: "review/" })).keys;
```

Use `state.get(key)`, `state.set(key, value, { expectedRevision }?)`, `state.delete(key, { expectedRevision }?)`, or `state.list({ prefix?, after?, limit? }?)`. `get` returns `{ found: false }` or `{ found: true, value, revision }`; `null` is a value. Mutations allow an exact revision or `null` to require absence. A stale write returns `{ ok: false, revision }` rather than overwriting. Successful `set` returns `{ ok: true, revision }`; `delete` returns `{ ok: true, deleted }`. `list` returns `{ keys: [{ key, revision }], next }`; pass `next` as `after` for the next page. Without `expectedRevision`, the last committed write wins.

The underlying activity is `activity("workflow_state", { op, ... })`. Await each direct state operation. Concurrent workflow-owned agents may use the same state through their private `workflow_state` tool only when their request has `state: true`. No tool grant changes to profiles are needed. The tool is not available to standalone subagents, agents without that flag, or ordinary Pi tools such as Bash. Factorio does not hand those tools database paths or implicit access to state; scripts can explicitly pass the inputs they need.

State stays in a private SQLite file under the workspace workflow run directory, separate from the activity journal. The store permits 256 live keys, 16 KiB per JSON value, and 4,096 operation receipts per run. Keys use 1–128 letters, digits or `_.:/-`; lists default to 32 keys per page, at most 64. Do not store secrets or return secret values from the workflow or its agents. SQLite state is supported on Unix-like systems with compatible local storage permissions and syncing.

**Recovery:** State checkpoints are checked before continuing. The journal is checked again under the session lock. A replayed read returns its original value and revision, even if they have since changed. A committed write is reused, not repeated; missing or corrupt state is not recreated. An interrupted tool-bearing agent in a stateful workflow still blocks resume, as does an interrupted direct `subagent` activity in a stateful run. Manual agent restart, selective replay, edited reruns, and parallel relaunch are unavailable for stateful runs. A cancelled call does not undo a committed write.

## Inspect and recover a run

Open **`/workflow-runs`** in the Pi terminal to inspect recent workflows in the current workspace, including runs from a different Pi session. Each run writes `journal.jsonl` under `.pi/extensions/pi-factorio/runs/workflows/<runId>/`, whether or not recovery is enabled. Child Pi transcripts, including children launched through the `subagent` activity, and opt-in SQLite state live under that run directory. No automatic pruning is performed. Protect this directory: transcripts and opted-in checkpoints can contain prompts, inputs, and tool output. Do not commit or share it.

`recoverable: true` still controls checkpoint permissions. Inspection from another Pi session does not authorize resume or replay: those operations still require the original eligible Pi branch. For new runs, the branch and workspace checkpoint must agree before replay. If a workflow is running, the panel opens its details immediately and updates the current phase and activity statuses as work proceeds. Otherwise it opens the list of the 15 most recent runs. Use ↑/↓ to choose a run, Enter to inspect, ↑/↓ or Page Up/Down to scroll details, ← to return to the list, and Esc to close. Closing the panel does not cancel a workflow.

On the attached saved run, **`p`** pauses or resumes admission of new Pi activities and workflow-agent attempts. Work already admitted can finish (including tools called by an active agent); this does not suspend JavaScript or keep the run alive after Pi exits. Isolated workflows cannot pause admission. **`x`** from the run detail or run list stops the whole run immediately; it cancels pending work, signals active work, and waits for cleanup. An explicitly stopped run is not resumable.

The panel shows run IDs, recorded Pi activities, and counts of workflow-owned agents by status. From run details, press **Enter** to list workflow agents, then select a key and press **Enter** again for its status, elapsed execution time, and a short failure explanation if available. Agents are grouped by the phase active when they were submitted, with submission order preserved within each group. Press **`f`** in the agent list to cycle through the statuses present in the run and back to **all**. Filters update live; an open agent detail stays visible if its status changes. Queued agents have no elapsed execution time; an interrupted checkpoint without a recorded result is **unknown**, not failed or cancelled. Use ← to go back one level.

On a running workflow agent, **`x`** stops just that agent; its `activity("agent", …)` resolves with `{ status: "cancelled" }` and siblings keep running. **`r`** aborts that attempt and launches a new child process with the same task and grants, only after the old child exits and its tools finish cleanup. A named child reopens its existing conversation. The replacement waits if the run is paused. Restart can repeat side effects and does not undo edits; it is manual and limited to five restarts per agent. The detail view shows the current or final attempt number.

**Possible stall** is a live advisory in `/workflow-runs` for workflow-owned `activity("agent", …)` attempts. It appears after five minutes without progress during a model turn. New streamed output clears the warning. Time spent queued, starting a child, waiting on a tool or approval, or in Pi-reported retry or compaction does not count. This is not a provider health check: a slow model can be quiet even when it is still working. The warning itself does not change the run or its history. Separately, the shared child runner enforces a five-minute model output idle watchdog, a 20-minute hard cap per model response, a five-minute recovery watchdog, and a ten-minute default native shell timeout (see [subagent watchdogs](../subagents/README.md#check-or-rejoin-a-long-run)). A generation stall can start one replacement only for a tool-free child with no discovered loaders or observed tool calls. The replacement is shown in the agent detail and is part of the same logical activity. A tool-bearing stall fails without automatically repeating the task; if shutdown cannot confirm cleanup, Factorio records the outcome as `unknown` and stops the scheduler rather than repeating the attempt.

Agent detail shows metadata by default. Press **`v`** to toggle bounded, terminal-only previews of the task, the last eight tool names reported by the child, and a successful result. Tool arguments, tool results, hidden reasoning, and agent instructions are not shown. Live previews stay in memory until the next workflow or session shutdown, without adding journal records. For older runs, the panel can only show results already retained by `recoverable: true` and task prompts retained by `agentReplay: true`. The model status tools remain metadata-only. For the recorded child conversation, press **`T`** from a workflow run or an agent detail. The run view lists child sessions (including direct `subagent` activities); an agent detail filters to that agent's recorded sessions. Older unlabelled recordings are available from the run view. The read-only viewer shows recent task messages, replies, call names, and text tool results; it omits hidden reasoning and tool arguments. Press **`R`** to refresh a running transcript and **Esc** to go back. Interrupted recoverable runs show the agent checkpoints already recorded in the current session branch. Historical results are never edited. Eligible completed runs can be used as the source for a new phase replay. Standalone subagent runs are not listed or individually controlled here; the `subagent` activity appears as a single Pi activity row.

To make a script resumable, add `recoverable: true` to `meta`. Use a saved Pi session and await direct Pi activities one at a time; workflow-owned agents can run in parallel. Keep decisions deterministic and place side effects behind `activity()`: **the JavaScript body runs again from the top**, so direct shell, file, network, time, or random operations in the body aren't recovered. Successful activity outputs are written to the Pi session file. Don't opt in for workflows whose results should not be retained there. Recovery supports JSON data, up to 64 KiB per result, 512 KiB of results per run, and 256 recorded activities. An ordinary Pi activity result outside those limits can still be used in the live run, but it blocks recovery. Recoverable agent attempts store start and outcome records separately, bounded at 64 KiB per record and 8 MiB of agent results per run. A write failure stops admission and drains active agents. On resume, agent results are matched by key and fingerprint regardless of completion order. If an attempt has a start but no settlement, a resume request can start another attempt when the checkpoint still matches. Factorio records the new attempt without fabricating a result for the old one. For recoverable runs, a stop or restart decision is journaled before signalling the child. If Pi exits with that control still pending, recovery does not reissue it.

After an interruption, reopen the **same** session and branch. Find the run in `/workflow-runs`. For a saved script, ask Pi to resume it by name and ID with the **original arguments**, for example: **Resume workflow `preflight` from run `<id>` with no arguments.** For an inline draft, give Pi **only the run ID**; the journal supplies the original source and arguments. Recovery requires a `workflow_resume` call with `runId`; reopening Pi alone does not start it. Factorio checks the journal and rechecks it under lock. The source, arguments, activity sequence, activity inputs, and phase labels must still match. Factorio reuses matching recorded results and sends new activities through current Pi policy. If an eligible agent start has no recorded result, resume retries it, including tool-enabled fresh or named agents. A retry may repeat prior tool actions or changes. An interrupted `activity("subagent", …)` retries the entire call (including all tasks in a batch). Unknown outcomes of direct tools such as Bash, recorded cleanup uncertainty, and the stateful cases above still block resume. Completed, explicitly failed, stopped, and cancelled runs cannot be resumed.

### Ask Pi about workflow history

Ask Pi **What happened in my last workflow?** The main agent can use `list_factorio_workflow_runs({})` to find the latest 15 runs in the workspace (with relative storage directories for new runs), `factorio_workflow_status({ runId })` for a summary and a bounded sample of agents and activities, or `factorio_workflow_agent_status({ runId, agentKey })` for one agent’s latest recorded attempt. It shows metadata and outcomes, not stored inputs or results. It cannot be granted to children or called by another tool. A recorded status is not a recovery eligibility check.

Between turns, Pi can use those IDs to resume an interrupted run or selectively replay recorded work. While an attached workflow occupies the main agent’s turn, use the live controls in `/workflow-runs`; Factorio does not start another main-agent turn or detach the workflow.

### Replay an agent or an agent-only phase

For saved workflows that already declare `recoverable: true` and grant `agent`, add `agentReplay: true` to `meta` to keep individual agent inputs for future replay. This stores the original task, agent name, optional directory and output schema in the session journal, in addition to the recorded result. Do not opt in for sensitive tasks. Older runs cannot be retroactively enabled.

Use the run ID and recorded agent key from `/workflow-runs` with `workflow_replay_agent({ runId, key })`. For example: **Replay only agent `review-api` from workflow run `<id>`.** Replay starts without a confirmation dialog. The saved source and prepared definition, model, directories, tools and schema must still match. Work with an unknown prior outcome is refused rather than repeated.

Replay starts a fresh child with the same tool grants and routing. It does not run the workflow script, siblings, or downstream activities, and does not update their old results. It can repeat side effects against the current workspace. The result appears under a new run ID linked to the original in `/workflow-runs`. Once a linked replay is journaled, full continuation of the original interrupted run is blocked so it cannot silently consume stale results.

To replay a phase, open a completed opted-in run in `/workflow-runs` and press **Shift+R** from its details. Choose an eligible phase to start replay; there is no separate confirmation. You can also ask Pi to call `workflow_replay_phase({ runId, phase })` with the exact phase title. A phase must contain recorded workflow agents and no direct Pi activities. A cancelled agent in that phase, an unknown outcome anywhere in the original history, or more than 128 KiB of recorded phase inputs makes it ineligible. All agent configurations are checked before any child launches.

Phase replay starts a new linked run and uses the original inputs, not recomputed results. Agents run one at a time in original submission order. It can repeat side effects, but does not rerun the script, other phases, or downstream work, and does not update the original run.

On Linux with util-linux `flock` and a local filesystem that supports locking and hard links, the kernel releases the claim when Pi exits, including after a hard kill. Reopening the session needs no manual cleanup for these claims. Do not delete the stable `.factorio-workflow.flock` file while Pi could be using the session. Older PID-only locks, and locks on systems without this support, are not reclaimed automatically. If Factorio reports a legacy marker, close other copies of Pi and verify the former owner has exited before removing **only** the `.factorio-workflow.lock` marker named in the error. Clearing a lock does not make an unfinished activity safe to repeat. This is local checkpoint recovery, not background execution, live child adoption, or exactly-once delivery. Do not share a writable session between Pi processes.

## Internal engine

The compiler wraps the script body for the existing `runWorkflow` function. Internal callers can also use that function directly:

```ts
import { runWorkflow } from "./engine.ts";

const result = await runWorkflow(async (input, { activity }) => {
  if (!input.items.length) return [];
  return Promise.all(input.items.map((item) => activity("format", item)));
}, { items: ["a", "b"] }, {
  dispatch: ({ name, input }) => {
    if (name !== "format" || typeof input !== "string") {
      throw new Error("Unsupported activity or input");
    }
    return input.toUpperCase();
  },
});
// { status: "completed", value: ["A", "B"] }
```

## Lifecycle

- Each dispatch carries the name, input, and a run-local sequence number in call order. The adapter owns input validation and can settle synchronously or asynchronously. The in-process engine has no scheduler or automatic retries. The saved-script journal additionally requires sequential activity calls for recoverable runs.
- An activity failure rejects its call, so a script can catch it. An uncaught error fails the run, signals pending siblings, and waits for their cleanup. Join work before returning: a return with activities still pending fails the run. The context cannot start new work once the script exits.
- An optional caller `AbortSignal` prevents new dispatch and reaches active adapters. The final result is `cancelled` even if the script catches cancellation and returns a value. Cancellation is cooperative: scripts and adapters must settle, and adapters must not settle before cleanup is finished. The engine does not forcibly stop JavaScript or detach work that ignores its signal.

## Internal agent scheduler

`./agents.ts` prepares named agents using the shared child runner and dispatches them through the run-local queue in `./agent-scheduler.ts`. It fingerprints the prepared task, model, instructions, directory, phase, native tool names, caller endpoint definitions, and optional output schema. Recoverable runs commit starts and results through the existing locked, branch-scoped session journal before launch and before returning results. The queue aborts and drains children and their forwarded tools before releasing the turn.

## Internal Pi tool adapter

Inside a Pi tool's live `execute()` call, an integration can use `createPiToolDispatcher(ctx, ["read"])` from `./pi-tools.ts` as the dispatcher. Pass the calling tool's `signal` to `compiled.run`. A script can then call `await activity("read", { path: "README.md" })` and use the returned Pi result (`content`, `details`, and `structuredContent` when supplied). The integration supplies the exact tool names it grants; Pi still decides which tools are callable and runs its normal validation and hooks. Tool failures reject with `PiToolActivityError`, which retains the finalized result. A cancelled call waits for the nested tool to settle before reporting cancellation. Do not retain the dispatcher after the originating Pi call ends.

The compiler accepts JavaScript source text, not file paths, and does not sandbox it. The engine and compiler do not persist activity state themselves; only the saved-workflow launcher installs the session journal.
