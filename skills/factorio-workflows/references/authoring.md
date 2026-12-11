# Factorio workflow authoring reference

Start with `export const meta = { ... }` as the first statement, then ordinary JavaScript with top-level `await` and `return`. No additional static imports or exports. Use literal metadata properties; there are no graph declarations or transformation nodes.

| `meta` property | Meaning/default |
| --- | --- |
| `name` | Required nonblank display name; not filename or run ID. |
| `description` | Required nonblank purpose. |
| `phases` | Optional distinct nonblank labels. `phase(title)` must match; labels track progress, not dependencies or transaction boundaries. |
| `tools` | Exact distinct grants. Omitted means `["read"]`; `[]` means none. Host scripts support `read`, `ls`, `find`, `grep`, `bash`, `subagent`, and `workflow_state`; isolated scripts support `read`, `subagent`, and `workflow_state`. |
| `isolated` | Boolean, default false. Required true for inline source. |
| `recoverable` | Boolean, default false. Enables checkpoints; requires a saved Pi session. See [recovery](recovery.md). |
| `agentReplay` | Saved host workflow only; requires recoverable and `subagent`. Retains agent inputs for selective replay. |
| `parallelRelaunch` | Inline only; requires isolated, recoverable, and exactly `tools: ["subagent"]`. Each batch call is a checkpoint boundary. |

## Runtime and activities

- `args` is optional JSON input, limited to 1,024 characters.
- `phase(title)` marks progress; declared labels can be revisited.
- `signal` is available in trusted scripts for cooperative cancellation.
- Call declared tools as `tools.<name>(input)`, e.g. `await tools.read({ path: "README.md" })` or, in a saved host script with Bash granted, `await tools.bash({ command: "npm test" })`. Tool failures reject; catch only for a deliberate alternative. Direct Pi tools return result objects such as `content`, `details`, and optional `structuredContent`.
- Join submitted work before returning. A trusted saved script has host privileges; grants do not sandbox arbitrary JavaScript. Effects performed directly in script code are not checkpointed. Isolated scripts have no Node globals, host module loader, filesystem, or network API.

Isolated limits: 16 KiB source, 16 MiB guest heap, about 500 ms guest JavaScript time, 15 seconds cumulative wall time outside subagent execution, 32 reads with up to eight pending, and 64 KiB per JSON exchange. Keep outputs compact. Saved host source is limited to 256 KiB. Workflows are attached and do not keep running after Pi exits.

## Workflow run state

With `recoverable: true` and `"workflow_state"` in `meta.tools`, call the tool directly. There is no separate `state` helper in the authored script. State is run-scoped, requires a saved Pi session, and new runs start empty.

```js
export const meta = { name: "track-progress", description: "Save progress", isolated: true, recoverable: true, tools: ["workflow_state"] };
const prior = await tools.workflow_state({ op: "get", key: "review/status" });
const next = await tools.workflow_state({ op: "set", key: "review/status", value: { done: true },
  expectedRevision: prior.found ? prior.revision : null });
if (!next.ok) throw new Error("Progress changed concurrently");
return next;
```

Operations are `get`, `set`, `delete`, and `list`. `get` returns `{ found: false }` or `{ found: true, value, revision }`; JSON `null` is a value. Mutations accept optional `expectedRevision` and return `{ ok: true, ... }` or `{ ok: false, revision }` on conflict. `list` returns paginated `{ keys: [{ key, revision }], next }`. Await direct state calls sequentially; use compare-and-set for shared decisions.

A workflow-owned task can set `state: true` to receive private access through its child `workflow_state` tool. That grant exposes the whole run store, not a key prefix. Standalone agents and ordinary Pi tools do not get implicit access. Limits: 256 live keys, 16 KiB per value, 4,096 operation receipts; keys are 1–128 ASCII letters, digits or `_.:/-`. Avoid secrets. See [state recovery](recovery.md#workflow-run-state).

## Workflow-owned agents

Call `tools.subagent({ tasks: [...] })` with `"subagent"` granted. Each task has a unique stable `key`, configured `agent` name, nonblank `task` (up to 32,000 characters), and optional `instance`, `cwd`, `context`, `overrides`, `outputSchema`, or `state`. `cwd` must exist and does not sandbox access. Use `list_agents({})` to discover configured names. Isolated workflows cannot add capabilities to a profile.

A call takes 1–32 tasks and returns an array in input order. Each result is `{ status: "completed", value }`, `{ status: "failed", message }`, or `{ status: "cancelled" }`. Without schema, completed `value` is text; with schema it is validated JSON. Check status before consuming value. At most 16 children run concurrently per workflow, up to 1,000 jobs per run. These tasks belong to the workflow, not the standalone queue. No child continues after workflow completion.

In ordinary mode, use `Promise.all` to coordinate independent batches or tools. Do not assume completion order. Named children use the same workspace-conversation queue as standalone subagents. Child-native tools run under the child's grants, not the caller's hooks. Children cannot detach or ask the workflow for a supervisor decision. Non-recoverable scripts can permit explicit nested delegation; recoverable runs and replay cannot nest. Recoverable/edit/replay paths use fresh context and reject inherited project context or skills. Review the [subagent profile rules](../../factorio-subagents/references/frontmatter.md).

### Named subagent instances

Use `instance: "bob"` on a task to reopen a saved workspace conversation. Discover instances with `list_subagent_instances({})`; this inventory is not a workflow tool. Named instances require Linux with `flock`, and the same effective profile and child directory. The initial call's `fresh` or `fork` context applies only at creation. Confirmed results are reused on resume; an interrupted step without a checkpoint may be retried in that same conversation and repeat effects. Inspect transcript and actual effects first. Named instances are unavailable in selective replay, edited reruns, batch relaunch, and nested delegation.

### Structured results

```js
const [result] = await tools.subagent({ tasks: [{
  key: "review", agent: args.agent, context: "fresh",
  task: "Review the change and submit a verdict with structured_output.",
  outputSchema: {
    type: "object",
    properties: { verdict: { type: "string", enum: ["pass", "revise"] } },
    required: ["verdict"], additionalProperties: false,
  },
}] });
if (result.status !== "completed") throw new Error(`Review: ${result.status}`);
return result.value.verdict;
```

`outputSchema` is strict self-contained JSON Schema draft-07 up to 16 KiB; no identifiers, references, or custom formats. The root may be object, array, or scalar. Only that child gets `structured_output({ value })`; its submitted JSON is limited to 48 KiB and is not coerced. The child must submit; prose or JSON-looking text is not a result. Invalid output does not relaunch a child.
