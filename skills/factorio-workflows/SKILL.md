---
name: factorio-workflows
description: Author, validate, run, inspect, or recover Factorio JavaScript workflows. Use for repeatable multi-step work, approved inline scripts, or coordinator-led agent fan-out with a joined result.
---

# Run Factorio workflows

Use a workflow for a repeatable sequence, agent fan-out and join, or visible progress across several steps. Use `subagent` instead for a straightforward delegation or independent batch that needs no script.

## Pick a mode

- **One-off:** Prefer an inline `isolated: true` draft. Call `workflow_validate({ source })`, then `workflow_run({ source, args })`. Inline activities are `read` and `agent`; declare only the grants you need. The script cannot use Node APIs or call Bash directly. Child agents still have their own tool grants. The user reviews the exact source and separately approves the run. If they decline, stop.
- **Saved:** Use `.pi/extensions/pi-factorio/workflows/<name>.js` in the project. Call `workflow_validate({ name })`, then `workflow_run({ name, args })`, or ask the user to open `/workflows`. Saved scripts without `isolated: true` have Pi's host privileges. Prefer explicit `meta.tools` and `activity(...)` so Pi can apply normal tool policy; the grants do not sandbox trusted JavaScript.
- **Save a finished draft:** On request, call `workflow_save({ draftId, name })` with the actual ID from that run. Saving has its own approval, never overwrites, and preserves the exact reviewed source and isolation.

## Author the script

Start with literal `export const meta` including `name` and `description`. Write ordinary JavaScript with top-level `await` and `return`, not an exported function. Use `args` for JSON inputs and `activity(name, input)` for dispatched work. Optional `phase(title)` labels must match `meta.phases` exactly; they show progress, not a dependency graph.

```js
export const meta = {
  name: "read-preview", description: "Preview a project file",
  isolated: true, tools: ["read"], phases: ["Read"],
};
phase("Read");
const result = await activity("read", { path: args?.path ?? "README.md" });
return result.content[0]?.text?.slice(0, 200);
```

For workflow-owned agents, use `list_agents({})` before drafting, declare `tools: ["agent"]`, and call `activity("agent", { key, agent, task })`. Use a distinct, stable `key` per job. `Promise.all` can join independent jobs within one workflow (up to 16 active children and 1,000 jobs total); await all work before returning. Check each returned `status` rather than treating every resolved promise as success. Use `outputSchema` when the script needs validated JSON data; otherwise expect prose in `value`. Workflow-owned children stay attached to the run. For an optional per-call `overrides: { model?, instructions? }`, follow the [subagent override rules](../factorio-subagents/SKILL.md); a locked profile rejects the request. Direct calls to `activity("subagent", ...)` in trusted saved workflows use different standalone batch limits; don't mix up the two interfaces.

## Inspect or recover

- `/workflow-runs` is the human's live inspector and control panel. `workflow_status({ runId?, agentKey? })` reads recorded status in the main session; it does not control a live run.
- For a run explicitly configured as `recoverable`, find its real ID, reopen the same saved Pi session and branch, and request resume using `workflow_run({ resumeId })` for an inline run or `workflow_run({ name, args, resumeId })` for a saved script. Review the approval. Factorio may reuse confirmed results; it refuses uncertain tool outcomes. Never bypass that refusal or imply the work was undone.
- Edited rerun, failed-group relaunch, and selective replay have separate eligibility rules. Use the [Workflows guide](../../src/features/workflow/README.md) before proposing one of those paths. Don't silently convert a refused recovery into a fresh execution.
