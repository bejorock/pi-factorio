# Workflows

Start a run with `workflow_run({ name, args? })` for a saved script or `workflow_run({ source, args? })` for an isolated inline script. Pass exactly one of `name` or `source`. Continue an interrupted eligible run with `workflow_resume`.

## Validate before running

Discover saved scripts with `list_factorio_workflows({})`. Validate either a draft or saved file with `workflow_validate({ source })` or `workflow_validate({ name })`. Validation checks syntax, metadata, grants, and visible agent overrides without executing the script or writing a file. Read diagnostics even when `valid` is true: warnings may flag overrides and runtime checks cannot resolve computed requests or profiles. Validation is not a safety guarantee.

## Run an inline draft, then optionally save it

Inline scripts declare `isolated: true` and can run without a workflow file:

```js
export const meta = {
  name: "read-preview", description: "Preview a project file",
  isolated: true, tools: ["read"],
};
const result = await tools.read({ path: args?.path ?? "README.md" });
return result.content[0]?.text.slice(0, 200);
```

Declare tools in `meta.tools`; call them as `tools.<name>(input)`. The same surface is used by trusted saved scripts. Inline scripts run in a disposable QuickJS/Wasm worker with no Node globals, host module loader, filesystem, or network API. Supported isolated grants are `read`, `subagent`, and `workflow_state`. Child agents retain their own configured permissions; isolation limits the script, not child tools or project access. There is no direct Bash activity or background execution.

Limits: 16 KiB source, 16 MiB guest heap, about 500 ms guest JavaScript time, 15 seconds cumulative wall time outside agent execution, 32 reads (up to 8 pending), and 64 KiB per JSON exchange. Use compact outputs. The execution boundary is not a guarantee against runtime vulnerabilities; only request code and agent work you intend to run.

For recovery without a file, set `recoverable: true` and use a saved Pi session. The exact source, JSON arguments, and checkpoints stay in the Pi session file; do not enable recovery for sensitive drafts. If interrupted, find the run ID in `/workflow-runs`, reopen the same session and branch, and call `workflow_resume({ runId })`. The script starts at the top, reuses confirmed results, and may retry interrupted agents; retries can repeat effects. Unknown outcomes of direct Pi tools block resume. Await direct tool calls one at a time. In recoverable isolated scripts, pass timestamps or seeds as args instead of using clocks or randomness.

Save a completed inline draft with `workflow_save({ draftId, name })` in a trusted project. It writes the exact isolated source to `.pi/extensions/pi-factorio/workflows/<name>.js`, without args or results and without overwriting. The draft ID is session-branch scoped until saved, replaced, or leaving the session.

## Edit and rerun an inline workflow

`workflow_edit_rerun({ runId })` opens the original inline script in Pi's editor; `{ runId, source }` supplies replacement source. The original args remain fixed. Both scripts must be recoverable, grant only `subagent`, call tools sequentially in a single-agent-per-call pattern, and use fresh tool-free agents. Direct tools, unknown attempts, manual agent controls, named instances, and parallel groups are ineligible.

Preflight checks the source and matching successful prefix without launching children. The linked run reuses that prefix, then runs the first changed or failed agent and all subsequent steps fresh. It leaves the original history intact; an interruption may be resumed under the same restrictions.

### Relaunch a failed parallel group

For recoverable **inline** workflows, set `parallelRelaunch: true` and `tools: ["subagent"]`. Each awaited `tools.subagent({ tasks: [...] })` call is one checkpointed batch; tasks within it run concurrently and return an ordered array. Await each batch before submitting the next. Batches have 1–32 fresh, tool-free tasks with distinct stable keys; the run allows 1,000 unique jobs total. Inputs and combined results must fit the 64 KiB isolated exchange limit.

```js
export const meta = {
  name: "parallel-check", description: "Review two areas, then summarize",
  isolated: true, recoverable: true, parallelRelaunch: true, tools: ["subagent"],
};
const reviews = await tools.subagent({ tasks: [
  { key: "api", agent: "reviewer", task: "Review the API notes: " + args.api },
  { key: "docs", agent: "reviewer", task: "Review the documentation notes: " + args.docs },
] });
const [summary] = await tools.subagent({ tasks: [
  { key: "summary", agent: "reviewer", task: "Summarize: " + JSON.stringify(reviews.map(r => r.value)) },
] });
return summary.value;
```

A confirmed failure stops at the batch boundary. `workflow_relaunch({ runId })` creates a linked run that reuses confirmed earlier results and successful siblings in the failed batch, retries only failed members, then computes later batches from new results. Changed checkpointed configuration, unknown outcomes, cancellation, and explicit stops are ineligible. The original run is unchanged. Do not manually skip successful siblings or turn one batch into separate calls. This mode has no per-task controls and does not automatically retry.

## Run a saved script in Pi

Save scripts as `.pi/extensions/pi-factorio/workflows/<name>.js` in a trusted project; `.pi/workflows/` is not scanned. Pi does not load workflow files as extensions. Example:

```js
export const meta = { name: "readme", description: "Read a project file", phases: ["Read"] };
phase("Read");
const result = await tools.read({ path: args?.path ?? "README.md" });
return result.content[0]?.text;
```

Open `/workflows`, select a script, and enter JSON args, or ask Pi to call `workflow_run({ name })`. The picker requires a configured model and enabled `workflow_run`, plus a trusted project; it does not ask for approval. Saved scripts run from a source snapshot. Non-isolated scripts have Pi's host privileges and are limited to 256 KiB source; JSON args are limited to 1,024 characters. Long output is truncated.

**Only run code you trust.** `meta.tools` grants apply to calls through `tools.<name>(input)`, not arbitrary trusted JavaScript. Supported host tools are `read`, `ls`, `find`, `grep`, `bash`, `subagent`, and `workflow_state`. Omitted `tools` grants `read`; `tools: []` grants none. A grant does not enable a disabled Pi tool or bypass policy and validation hooks.

## Script authoring

Write a JavaScript body with top-level `await` and `return`; no exported function, graph, or transformation nodes. Use `tools.<name>(input)` for side effects. `meta` must be the first statement and a plain object literal; `phases` is optional, and `phase(title)` must match a declared title. Phases are progress markers, not dependencies or transaction boundaries. Trusted scripts also receive `signal`.

A failed tool call rejects its promise; catch only when the script has a real alternative. Direct tools return Pi results (`content`, `details`, sometimes `structuredContent`). Join submitted work before returning. Saved scripts are not sandboxed, so effects in JavaScript itself are not checkpointed.

### Run attached workflow agents

Declare `"subagent"` in `meta.tools`. Use one call for an ordered batch:

```js
export const meta = { name: "review", description: "Review selected files", tools: ["subagent"] };
const results = await tools.subagent({ tasks: args.paths.map((path, i) => ({
  key: `review-${i}`, agent: "reviewer", task: `Review ${path}`,
})) });
if (results.some(result => result.status !== "completed")) throw new Error("Review failed");
return results.map(result => result.value);
```

Each call takes 1–32 tasks. Each task names a configured agent and includes a distinct stable `key` and nonblank `task`; optional fields include `cwd`, `context`, `instance`, `overrides`, `outputSchema`, and `state`. The returned ordered array has `{ status: "completed", value }`, `{ status: "failed", message }`, or `{ status: "cancelled" }` per job. At most 16 children run concurrently per workflow, and a run accepts up to 1,000 jobs. No child keeps running after the workflow returns. These jobs belong to the workflow, not the standalone queue.

Children use their own configured grants; native tools execute in the child, not under the caller's hooks. Children cannot detach or request supervisor decisions. In non-recoverable workflows, explicit child delegation may nest within shared process/job limits; recovery and replay do not support nesting. Recoverable, edited, and replay paths require fresh context and reject inherited project context or skills. See the [standalone profile override rules](../subagents/README.md#override-profile-settings-for-one-call).

For structured output, supply `outputSchema` in the task and instruct the child to finish with `structured_output({ value })`. Only that child receives the submission tool; prose or JSON-looking text is not a valid submission. The schema is strict self-contained JSON Schema draft-07, up to 16 KiB; submitted JSON is limited to 48 KiB. Invalid output does not relaunch a child.

Named `instance` sessions reuse a workspace conversation across runs and require Linux with `flock`. A committed checkpoint result is reused; an interrupted task without a result can be retried in the same conversation and may repeat effects. Inspect transcript and effects before retry. Named instances are not supported in selective replay, edited reruns, parallel relaunch, or nested delegation.

## Store progress in workflow run state

Declare `recoverable: true` and `"workflow_state"` in `meta.tools`. State is run-scoped and requires a saved Pi session; new runs start empty. Access it through the declared tool, not a separate script helper:

```js
const current = await tools.workflow_state({ op: "get", key: "report/status" });
const update = await tools.workflow_state({ op: "set", key: "report/status", value: { done: false },
  expectedRevision: current.found ? current.revision : null });
if (!update.ok) throw new Error("Progress changed concurrently.");
```

Operations are `get`, `set`, `delete`, and `list`. `get` returns `{ found: false }` or `{ found: true, value, revision }`; `null` is a value. Mutations support compare-and-set via `expectedRevision`; conflicts return `{ ok: false, revision }`. `list` is paginated. Limits are 256 live keys, 16 KiB per value and 4,096 operation receipts. Avoid secrets. An agent task can opt into state access with `state: true`; this exposes the whole run store to that child. State-bearing interrupted agents can block resume; manual restart, edited reruns, selective replay, and parallel relaunch are unavailable for stateful runs. A committed mutation is not undone by cancellation.

## Inspect and recover a run

Use `/workflow-runs` to inspect workspace workflow history and live progress. It shows phases, direct tool calls, and individual workflow-owned tasks; standalone runs are not included. The panel supports pause/resume where eligible, stopping runs or individual children, and manual child restart after cleanup. Stop/restart can repeat side effects. `Possible stall` is advisory, separate from the child watchdog. Child transcripts, journal and optional state live under `.pi/extensions/pi-factorio/runs/workflows/<runId>/`; protect them and do not commit or share them.

Recovery requires the same session and branch. The workflow body runs again from the top, so keep decisions deterministic and put effects behind tool calls. A recoverable run reuses each confirmed agent result by its key and may retry eligible interrupted attempts. Retries can repeat effects. Direct tool results have limits; unknown outcomes of direct calls such as Bash block resume. Completed, failed, stopped, and cancelled runs cannot be resumed.

New recoverable runs with a `subagent` grant record Pi’s enabled personal extension selection before running the script. Profiles that omit `extensions` use that selection, including for agents reached later. Resume, replay, edited reruns, and parallel relaunch refuse a different selection, Pi version, or changed entry files/package manifests. Restore the original setup or start a new run. This check does not pin imported files, dependency trees, or other extension state. Older recoverable runs keep their original explicit-only behavior. For tool-free agents, use `tools: []` and `extensions: []` with no `subagentOnlyExtensions` or inherited skills or project context.

### Ask Pi about workflow history

`list_factorio_workflow_runs({})` lists recent runs. `factorio_workflow_status({ runId, agentKey? })` returns run metadata and bounded activity/agent status; it does not expose stored inputs/results or determine recovery eligibility. Use the exact `runId` from a result or listing. Status is metadata-only.

### Replay an agent or an agent-only phase

Use `workflow_replay({ runId, key })` for one recorded agent or `workflow_replay({ runId, phase })` for an exact phase title. Replay requires an opted-in saved recoverable workflow with `agentReplay: true` and the `subagent` grant. Phase replay requires a completed run, an agent-only phase, and eligible recorded inputs. It checks configuration before launching, runs only the selected work in a linked run, and can repeat effects; it does not run the script or downstream work. The `/workflow-runs` Shift+R picker also selects a phase. Unknown outcomes are refused rather than blindly repeated.

On Linux with supported local filesystem locks and `flock`, Pi releases the session claim on exit. Do not remove `.factorio-workflow.flock` while Pi could use the session. Legacy PID-only locks may need manual cleanup only as directed by the error. This is checkpoint recovery, not background execution or exactly-once delivery.

## Internal engine

The compiler wraps the script body for the existing `runWorkflow` function. Internal callers can also use that function directly:

```ts
import { runWorkflow } from "./engine.ts";

const result = await runWorkflow(async (input, { activity }) => {
  if (!input.items.length) return [];
  return Promise.all(input.items.map((item) => activity("format", item)));
}, { items: ["a", "b"] }, {
  dispatch: ({ name, input }) => {
    if (name !== "format" || typeof input !== "string") throw new Error("Unsupported activity or input");
    return input.toUpperCase();
  },
});
// { status: "completed", value: ["A", "B"] }
```

Here `activity` is an internal engine journaling/dispatch concept. It is not the authored JavaScript surface; scripts call declared `tools.<name>(input)`.

## Lifecycle

- Each internal dispatch carries name, input, and run-local sequence. The in-process engine has no scheduler or automatic retries.
- A failed dispatch rejects its promise. An uncaught error fails the run and drains pending work; returning with pending work fails.
- An optional abort signal prevents new dispatch and reaches adapters. Cancellation is cooperative; adapters must settle only after cleanup.

## Internal agent scheduler

`./agents.ts` prepares named agents using the shared child runner and dispatches them through the run-local queue in `./agent-scheduler.ts`. Recoverable runs journal starts and results before launch and return. The queue aborts and drains children and forwarded tools before releasing the turn.

## Internal Pi tool adapter

Inside a Pi tool's live `execute()` call, `createPiToolDispatcher(ctx, ["read"])` from `./pi-tools.ts` can provide a dispatcher. The authored surface remains `tools.read({ path: "README.md" })`; integrations inject dispatch and Pi applies its normal policy and hooks. Do not retain the dispatcher after the originating Pi call ends.
