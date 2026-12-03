# Factorio workflow authoring reference

Start with `export const meta = { … }` as the first statement, followed by ordinary JavaScript with top-level `await` and `return`. No additional static imports or exports. Ordinary control flow, functions, loops, `JSON`, `try`/`catch` and `Promise.all` work. In `meta` use distinct literal properties only (no spread, computed keys or variables). There is no graph declaration or transformation node.

| `meta` property | Meaning and default |
| --- | --- |
| `name` | Required nonblank display name string; not the saved filename or run ID. |
| `description` | Required nonblank string; explain the workflow's purpose. |
| `phases` | Optional array of distinct nonblank strings, default `[]`. `phase(title)` requires an exact match. Phases track progress, not dependencies or transaction boundaries. They are `pending`, `active`, or `visited`; unvisited phases are `skipped` only after success. `visited` alone does not mean the phase succeeded. |
| `tools` | Optional array of distinct exact grants. Omitted means `["read"]`; `[]` means none. Saved host scripts support `read`, `ls`, `find`, `grep`, `bash`, `subagent`, `agent` and `workflow_state`. Isolated scripts allow only `read`, `agent` and `workflow_state`. `workflow_state` requires `recoverable: true` and a saved Pi session. `agent_group` is enabled by `parallelRelaunch`, not by adding it to this list. |
| `isolated` | Boolean, default `false`. Required `true` for inline source. Saved scripts may also select it, e.g. a saved draft. |
| `recoverable` | Boolean, default `false`. Opts into checkpoint retention and constrained recovery. See [recovery](recovery.md) before opting in. |
| `agentReplay` | Boolean, default `false`. Saved host workflow only, with `recoverable: true` and `"agent"` granted. Stores original agent inputs for selective replay. |
| `parallelRelaunch` | Boolean, default `false`. Inline only, with `isolated: true`, `recoverable: true` and precisely `tools: ["agent"]`. Every step uses awaited `activity("agent_group", requests)`, even a one-agent report. Ordinary `activity("agent", …)` is not available in this mode. Use fresh tool-free profiles. |

## Runtime and activities

- `args`: separate optional JSON input, not a string to splice into the script. Args are limited to 1,024 characters of JSON. Use plain serializable inputs and compact outputs.
- `phase(title)`: changes the displayed phase; can revisit labels. The phase at submission is associated with each activity.
- `signal`: an abort signal in trusted scripts. Honor it for cooperative cancellation. Isolated code is stopped through its worker; don't depend on a Node AbortSignal there.
- `activity(name, input)`: await it or join all submitted work explicitly. Direct named Pi activities run with current caller permissions, schema validation and result hooks. Results are Pi tool results with `content`, `details` and sometimes `structuredContent`. A failed call rejects rather than returning success; propagate errors unless the workflow has a deliberate alternative. Read current Pi tool schemas rather than guessing. Examples: `activity("read", { path: "README.md" })`; `activity("bash", { command: "npm test" })` only if Bash is a declared grant for a saved host script.
- `activity("subagent", { agent, task, … })` or `{ tasks: [...] }` uses the standalone [call contract](../../factorio-subagents/references/calls.md) with attached-only mode forced. No wait timeout, supervisor handoff, recording or continuation. One Pi activity row, not separate workflow-owned agents. Do not overlap standalone batches in one workflow.

A trusted saved script runs with host privileges: activity grants **do not sandbox** arbitrary script code. Prefer `activity()` for effects; in a recoverable workflow, only dispatched work can be checkpointed. An isolated draft has no Node globals, host imports, filesystem or network APIs. Child agents still have their own grants, and those tools aren't confined to the project's files just because the script is isolated.

Isolated limits: 16 KiB source, 16 MiB guest heap, about 500 ms guest JS time, 15 s cumulative wall time outside agent execution, at most 32 reads with up to eight pending, 64 KiB per JSON exchange. Aggregate large results. Saved host source is limited to 256 KiB. A workflow is always attached; it does not keep running after Pi exits.

## Workflow run state

With `recoverable: true` and `"workflow_state"` in `meta.tools`, the script has a run-scoped `state` API. Only resume reopens the same store; launching any new run starts empty. On a saved Pi session:

```js
export const meta = { name: "track-progress", description: "Save progress", isolated: true, recoverable: true, tools: ["workflow_state"] };
const prior = await state.get("review/status");
const next = await state.set("review/status", { done: true }, { expectedRevision: prior.found ? prior.revision : null });
if (!next.ok) throw new Error("Progress changed concurrently");
return next;
```

- `await state.get(key)` returns `{ found: false }` or `{ found: true, value, revision }`. JSON `null` is a value, not absence.
- `await state.set(key, value, { expectedRevision }?)` returns `{ ok: true, revision }` or `{ ok: false, revision }` on conflict.
- `await state.delete(key, { expectedRevision }?)` returns `{ ok: true, deleted }` or the same conflict. Missing keys have `revision: null` in a conflict.
- `await state.list({ prefix?, after?, limit? }?)` returns `{ keys: [{ key, revision }], next }`. Pass a non-null `next` as `after`. Default page size 32, maximum 64.
- Pass `expectedRevision: null` to require absence, a positive revision to require an exact match, or omit it for an unconditional mutation. For shared counters or decisions, use compare-and-set and handle conflicts explicitly. Await each script state call before submitting the next direct activity.

The equivalent direct activity is `activity("workflow_state", { op, ... })`, with `op: "get" | "set" | "delete" | "list"` and the same fields. A workflow-owned `activity("agent", { …, state: true })` can give one child access to the same store through its private `workflow_state` tool. Give the child a key prefix to work on as an instruction, not as a permission boundary; the grant accesses the entire run. Ask children to inspect the tool's JSON result, including `ok` and the revision. Do not declare this tool on the agent profile. Standalone agents, ungranted children, and ordinary Pi tools don't get implicit access. Use the script to pass explicit inputs to such tools if needed.

Limits: 256 live keys, 16 KiB per JSON value, 4,096 operation receipts per run; keys are 1–128 ASCII letters, digits or `_.:/-`. Avoid secrets. See [how state follows resume](recovery.md#workflow-run-state).

## Workflow-owned agents

After `list_agents({})`, use `activity("agent", { key, agent, task, instance?, cwd?, context?, overrides?, outputSchema?, state? })` with an `agent` grant. A key is unique within the run and stable across checkpoints: 1–128 ASCII characters, first letter/digit, then letters, digits, underscore, hyphen, period or colon. Use a nonblank task at most 32,000 characters and configured agent `name`. `cwd` is an existing directory (up to 4,096 characters), defaults to the caller directory, and does not sandbox access. See [per-call profile overrides](../../factorio-subagents/references/frontmatter.md#per-call-overrides-not-yaml-properties). Isolated workflows can narrow, not expand, the selected profile's capabilities. Ordinary workflow calls default to `fork` if neither call nor profile specifies context; recoverable runs and replay use `fresh` (pass it explicitly if the profile defaults to `fork`). A fork shares a bounded summary, not the full session, and it can be unavailable. Grant `questionnaire` to a child to reach the human in the main Pi UI; it is not a direct `activity()` grant. `ask_supervisor` is incompatible with attached workflow agents. Nonrecoverable work can use explicitly granted nesting (descendants count toward both workflow admission limits); recoverable work and replay cannot nest or inherit project context or skills. Recoverable paths suppress personal extension discovery, but explicit extensions still load. Configured memory contributes to the fingerprint, so changes can invalidate reuse. Read the [profile reference](../../factorio-subagents/references/frontmatter.md) before configuring a child.

### Named subagent instances

From the main agent, call `list_subagent_instances({})` to find saved workspace conversations and their bound profiles and working directories. Humans can open `/subagent-instances`. This inventory is read-only and isn't a workflow activity.

Set `instance: "bob"` on `activity("agent", { key, agent, instance, task })` or the trusted saved `activity("subagent", { agent, instance, task })` (including individual batch jobs). An isolated script uses `agent`, not `subagent`. This requires Linux with `flock`. Recoverable workflows reuse a confirmed result. If an eligible interrupted step has no result checkpoint, an explicit resume request can retry it in the same named conversation without confirmation; earlier effects may repeat. A `key` identifies a job within a workflow; an `instance` identifies the durable workspace conversation, shared with standalone calls. Use the same effective profile and child `cwd`. The initial call alone applies `fresh` or `fork`; later calls reopen the same Pi session in a new process. Same-name jobs queue without taking an active slot while they wait. Don't use `instance` for selective replay, edited reruns, grouped relaunch, nested calls, or an independent conversation. The same model fallback and manual restart rules apply to named and unnamed jobs. If the previous task is unconfirmed, inspect the transcript and actual effects. A new instruction can use the saved conversation without repeating the previous task.

At most 16 active children and 1,000 keys. Fan out independent calls with `Promise.all`, then fan in by checking each result before using it:

| Outcome | Shape and action |
| --- | --- |
| `completed` | `{ status: "completed", value }`: prose unless schema supplied; only then consume `value`. |
| `failed` | `{ status: "failed", message }`: use the reason to decide whether to abort, report partial results, or pursue a safe alternative. |
| `cancelled` | `{ status: "cancelled" }`: never treat as a result. |
| `unknown` | `{ status: "unknown" }`: effects or cleanup could not be confirmed; don't blindly rerun. |

For example, in a saved host or isolated workflow with `tools: ["agent"]`:

```js
export const meta = {
  name: "compare-notes", description: "Summarize two notes independently",
  isolated: true, tools: ["agent"], phases: ["Summarize"],
};
phase("Summarize");
const notes = [args.first, args.second];
const results = await Promise.all(notes.map((note, index) => activity("agent", {
  key: `summary-${index}`, agent: args.agent, context: "fresh",
  task: `Summarize this note in one sentence:\n${note}`,
})));
if (results.some((result) => result.status !== "completed")) {
  throw new Error(`Incomplete summaries: ${results.map((result) => result.status).join(", ")}`);
}
return results.map((result) => result.value);
```

Malformed requests, duplicate keys and failed preflight can reject rather than produce a child outcome. Await dependencies in code and don't assume order of completion. `agent_group` returns results in input order when the group succeeds; a failed group stops the workflow at a durable group boundary. See [group contract and example](recovery.md#parallel-group-relaunch).

### Structured results

```js
export const meta = {
  name: "review-status", description: "Get a typed review verdict",
  isolated: true, tools: ["agent"],
};
const result = await activity("agent", {
  key: "review", agent: args.agent, context: "fresh",
  task: "Review the requirements in the task context. Submit the verdict with structured_output.",
  outputSchema: {
    type: "object",
    properties: { verdict: { type: "string", enum: ["pass", "revise"] } },
    required: ["verdict"], additionalProperties: false,
  },
});
if (result.status !== "completed") throw new Error(`Review: ${result.status}`);
return result.value.verdict;
```

Supply a real configured name as `args.agent`. `outputSchema` is strict self-contained JSON Schema draft-07, up to 16 KiB. No schema IDs, references or custom formats. The root can be an object, array or scalar. Only this child gets `structured_output({ value })`; call it alone as the terminal action, with up to 48 KiB of JSON and no type coercion. Fix a rejected submission in that same child. Prose or a JSON-looking text reply is not a result, and invalid output does not start another child. Recorded values must validate again before reuse. Workflow schema is independent of profile YAML and isn't a standalone `subagent` argument.
