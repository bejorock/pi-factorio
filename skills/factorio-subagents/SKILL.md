---
name: factorio-subagents
description: Configure and delegate to Factorio subagents, discover persistent named sessions, run independent batches or nested tasks, and handle overrides, waits, supervisor replies, and transcript continuation.
---

# Delegate with Factorio subagents

Choose the shortest path to the goal. Delegate when an independent investigation, a separate implementation task, or a fresh review would save time or improve the result. Work directly when the handoff would cost more than it helps. Use `/factorio-status` to check whether Factorio is loaded.

- **Creating or changing a profile?** Read the [agent frontmatter reference](references/frontmatter.md) first. It includes a complete YAML example, all recognized keys, required fields, accepted values, defaults, and scope of each grant.
- **Delegating or troubleshooting a child?** Read the [subagent calls reference](references/calls.md) for exact inputs, output/status shapes, supervisor handoffs, nesting, retention and watchdogs.

1. Call `list_agents({})` to choose a configured profile by its description and grants. If none fit, work directly. Factorio bundles no profiles.
2. Give each child the goal, relevant files or context, constraints, and a deliverable you can check. Use `context: "fresh"` to share no conversation, or `fork` when a bounded summary is useful. Without a call setting, Factorio uses the profile's `defaultContext` or defaults to `fork`. `cwd` sets the child's working directory, not a filesystem boundary.
3. Use **`subagent_run({ agent, task })`** for one task with an unchanged profile. Use advanced `subagent` via Pi codemode or when directly enabled for batches, overrides, named instances, or continuation. Run independent jobs together with distinct scopes, especially if they edit files. Await dependencies, then check and integrate the results. A human can also start a fresh task from **`/subagents`**.

An advanced batch can have up to eight entries and at most four live children, with results in input order. Put `context`, `cwd`, and `overrides` on each entry. Example arguments for advanced `subagent`:

```js
subagent({
  agent: "requirements-reviewer", // Use a name returned by list_agents.
  task: "Review docs/requirements.md for contradictions. Report concrete findings with line references. Do not edit files.",
  context: "fresh",
});
```

`tasks` replaces the top-level `agent`, `task`, `cwd`, `context`, and `overrides` fields. Read `details.results` for a batch; inspect each entry's status. Ordinary failures don't stop siblings; an `unknown` cleanup stops new admissions. Use `attachedOnly: true` when you need the call itself to return final results: it rejects wait limits, `ask_supervisor` profiles, and `continueFrom`. Transcripts are still recorded. Workflows using `activity("subagent", …)` enforce attached-only automatically.

Choose a configured profile whose tools fit the task. Task instructions describe scope, not tool permissions. Pi built-ins run in the child, outside the caller's tool hooks. Omitted profile `tools` uses Pi defaults; `tools: []` grants no tools. Explicitly grant `questionnaire` to ask the human in the caller, including via the stock Moshi hook. The caller must keep `questionnaire` active. `ask_supervisor` is child-only and asks the immediate calling agent, not the human.

Optional `overrides` replaces supported profile settings for one call, including tools, budgets, model, model category, and `instructions` (the Markdown body). Configure shared `high`, `medium`, and `low` mappings with `/factorio-config`. A profile's `modelCategory` wins over `model`; clear it for a call with `overrides.modelCategory: null` to use an exact model instead. It cannot change `name` or `allowOverride`; normal capability checks still apply. Read the [exact fields, defaults, and isolated restrictions](references/frontmatter.md#per-call-overrides-not-yaml-properties) before supplying overrides. If the profile rejects overrides, retry without them only when the original settings are acceptable.

## Finish or rejoin a run

- Child: call `ask_supervisor({ question })` if explicitly granted. Parent: on `waiting_for_supervisor`, use `subagent_reply({ runId, questionId, answer })` with the IDs returned by the run, then `subagent_wait({ runId })` to deliver recorded replies. A batch returns `questions` with a distinct ID and `taskIndex` per question. Enable both parent tools before starting this kind of run. Ask the human only if their input is needed.
- Put `timeoutMs` on the top-level `subagent` call or on `subagent_wait` to give up waiting without killing a child. On `wait_timed_out`, the run did not stop. Rejoin it with `subagent_wait({ runId })`. Use `subagent_wait({ status: true })` to find the open run, or `{ runId, cancel: true }` to stop it. Don't start duplicates or repeatedly poll a child waiting for a parent tool.
- Failed, cancelled, and unknown are different outcomes. Don't retry an unknown result until you've checked for effects. A timed wait is not a hard task deadline, and a live run cannot reattach across Pi restarts.
- Find existing named sessions with `list_subagent_instances({})` or `/subagent-instances`. Use `instance: "bob"` when a task benefits from keeping or reusing that conversation; omit it for an independent task. A name keeps its conversation, not a running process. Same-name jobs queue; ordinary jobs and other names can run in parallel. See [named instances](references/calls.md#named-instances) before handling a stalled or interrupted instance.
- `/subagent-runs` is the read-only terminal panel for live standalone tasks and recent workspace history, including the confirmed model when known. Use `subagent_wait` to rejoin or cancel a run. Workflow-owned runs are separate.
- Every launched child records a private Pi transcript in the workspace. `subagent_history({})` lists recent standalone children and storage directories; `subagent({ agent, task: newTask, continueFrom: historyId })` continues one eligible transcript in a new process, with matching effective settings and cwd and no new fork. It does not rerun the original task. Transcripts can retain prompts and tool outputs and are not automatically pruned. See [recording and continuation](references/calls.md#retention-continuation-and-failures).

## Configure agents and advanced behavior

- **Main-agent mode:** `/factorio-mode` shows the current mode; add `default` or `ultracode` to change it. Child profiles and tool grants are independent of the mode.
- **Profiles:** Read [the complete frontmatter reference](references/frontmatter.md) before creating or editing a Markdown profile. Put profiles in `.pi/extensions/pi-factorio/agents/` under the trusted launching workspace. Factorio does not discover personal profiles or the old `.pi/agents/` directory. `name`, `description`, and a nonblank Markdown body define the agent. `package` is a label, not an installer.
- **Models and prompt:** The profile reference explains `model`, `fallbackModels`, `thinking`, `systemPromptMode`, and `allowOverride`; see [context and cwd](references/calls.md#main-session-calls) for `defaultContext`. Profile model fallback is not a general retry and does not repeat actions after tool use.
- **Local capabilities and context:** The profile reference covers exact `tools`, `extensions` and `subagentOnlyExtensions`, explicit `mcp:server/tool` or `mcp:server` grants, `inheritProjectContext`, `inheritSkills`, `skill`/`skills`, and `memory`. Use only trusted child extensions; their startup code runs with OS privileges even with `tools: []`. `skillPath` and `defaultReads` are parsed but do not load files.
- **Nesting:** Grant `subagent` explicitly and respect `maxSubagentDepth`. A child submits one fresh task to its own `subagent` tool and can use `subagent_reply` and `subagent_wait` for that task. Nested tasks share depth and process limits, cannot detach by timeout, and stop with their caller. Human questions go to the main UI; supervisor decisions and results go to the immediate caller. See [nested delegation](references/calls.md#nested-delegation-and-human-ask).
- **Budgets and stalls:** The profile's `timeoutMs` is a hard child deadline, distinct from a caller wait limit. `turnBudget` and `toolBudget` bound agent work, and `completionGuard` adds a prompt reminder. [Watchdog defaults and overrides](references/calls.md#retention-continuation-and-failures) explain idle/hard response limits, shell timeouts, the single eligible tool-free stall replacement, and what an `unknown` shutdown means.
