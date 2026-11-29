---
name: factorio-subagents
description: Use Factorio subagents to delegate bounded work to configured Pi agents, run an independent batch, or handle child status, supervisor replies, and transcript continuation.
---

# Delegate with Factorio subagents

1. Call `list_agents({})` to find configured agent names, their grants, and any invalid definitions. Don't assume `reviewer` or any other name exists: Factorio bundles no agent profiles.
2. Give each child a self-contained task and a clear deliverable. Use `context: "fresh"` to avoid sharing a conversation summary; choose `fork` only when a bounded summary helps and sharing it is appropriate. Without a call setting, Factorio uses the profile's `defaultContext` or defaults to `fork`. `cwd` sets the child's working directory, not a filesystem boundary.
3. Call `subagent({ agent, task, context?, cwd?, overrides? })` for one task. For independent work, use `subagent({ tasks: [...] })` with up to eight entries and at most four live children. Put `context`, `cwd`, and `overrides` on each entry. Results are returned in input order. If one job needs another's output, await the first job before starting the next.

```js
subagent({
  agent: "requirements-reviewer", // Use a name returned by list_agents.
  task: "Review docs/requirements.md for contradictions. Report concrete findings with line references. Do not edit files.",
  context: "fresh",
});
```

Use the least-privileged configured profile that fits. Asking a child not to edit isn't a permission boundary. Pi built-ins run in the child, outside the caller's tool hooks. Omitted profile `tools` uses Pi defaults; `tools: []` grants no tools. Only explicitly granted `ask` routes to the human's UI. `ask_supervisor` is child-only and asks the immediate calling agent, not the human.

Optional `overrides: { model?, instructions? }` applies only to that call. `instructions` replaces the profile's Markdown body; `systemPromptMode` still controls whether Pi's base prompt stays. The override does not change grants. An explicit model does not use profile fallback models. If `allowOverride: false` rejects the call, don't silently switch to profile defaults; retry without `overrides` only when those settings are acceptable.

## Finish or rejoin a run

- `waiting_for_supervisor`: use the returned `runId` and `questionId` with `subagent_reply({ runId, questionId, answer })`, then `subagent_wait({ runId })` to deliver the reply. For a batch, use each question's own ID. Ask the human only if their input is needed.
- `wait_timed_out`: the run did not stop. Rejoin it with `subagent_wait({ runId })`. Use `subagent_wait({ status: true })` to find the open run, or `{ runId, cancel: true }` to stop it. Don't start duplicates or repeatedly poll a child waiting for a parent tool.
- Failed, cancelled, and unknown are different outcomes. Don't retry an unknown result until you've checked for effects. A timed wait is not a hard task deadline, and a live run cannot reattach across Pi restarts.
- For requested transcript retention, use `record: true` in a saved session. `subagent_history({})` lists recorded children; `subagent({ agent, task: newTask, continueFrom: historyId })` continues an eligible transcript in a new process, with matching effective settings and cwd. It does not rerun the original task. Don't record sensitive work without the user's knowledge.

For profile authoring and advanced settings, see [Standalone subagents](../../src/features/subagents/README.md).
