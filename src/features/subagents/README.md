# Standalone subagents

Pi can delegate when a focused investigation, implementation task, or review helps reach the goal. `list_agents` finds matching profiles. Call `subagent({ tasks: [{ agent, task }] })` for one job, or include up to eight jobs in the same list. Independent calls can overlap; standalone calls share four live worker slots. Each child starts a separate Pi session in the parent's working directory by default.

For direct terminal use, open `/subagents`, pick a profile, and enter a task. The command starts in fresh context and displays the result without a parent-model call. Press Esc to cancel. Profiles with `questionnaire` or `ask_supervisor` require chat delegation because a Pi command cannot dispatch caller tools.

The chat tool card shows each task’s live stage: Starting, Waiting for provider, Generating response (once Pi sees streamed output), Running tool, Waiting for human or supervisor, and recovery or cleanup when applicable. The stage is replaced by the final status; live updates contain no streamed text or tool arguments. The card also shows the `provider/model` confirmed by child Pi, per task for a parallel batch. If a fallback takes over, the card updates to that model. A task that never reaches model selection may not show a model. Open **`/subagent-runs`** to inspect live standalone tasks in this Pi and up to 20 recent standalone history entries in the workspace. Use ↑/↓ to select, Enter for status, model and IDs, **`T`** for the child transcript, R to refresh workspace history, and Esc to go back or close. Older records may not have a model. The list and details remain metadata-only; the separate transcript viewer is read-only and does not control the child or expose workflow-owned children. Use `/workflow-runs` for workflows.

## Define an agent

Put agent profiles in `.pi/extensions/pi-factorio/agents/` under the workspace where you launch Pi. Standalone and workflow agents use the same directory. Factorio does not search personal agent directories or the old `.pi/agents/`; move any profiles you want to keep into the new directory. Duplicate names are rejected. Factorio does not bundle agents.

Factorio follows Pi’s [project trust decision](https://docs.pi.dev/latest/security#understand-project-trust). If Pi marks the workspace untrusted, Factorio does not load its profiles. Factorio does not add a separate approval prompt.

```markdown
---
name: requirements-reviewer
description: Review requirements and clarify ambiguities
tools: [read, questionnaire]
---
Review the requirements identified in the task. If an important decision remains open, use questionnaire. Return a short list of findings.
```

Omit `tools` to use the child Pi’s default selection (`read`, `bash`, `edit`, `write` unless Pi’s settings change it). Use `tools: []` or a blank `tools:` for a model-only agent. An explicit nonempty list replaces the defaults; use exact tool names as YAML items or comma-separated text. Workflow recovery does not treat omitted `tools` as tool-free, even if Pi is currently configured with no default tools. Pi built-ins (`read`, `bash`, `powershell`, `edit`, `write`, `grep`, `find`, `ls`) run in the child and don't need to be active in the caller. `questionnaire` must be active in the caller; it supports the stock Moshi hook in the main Pi terminal. `ask_supervisor` is a separate, child-only grant. Explicitly loaded child extensions can supply custom tools. Use `mcp:server/tool` to grant one tool or `mcp:server` to grant all tools from that server. Grant `subagent` explicitly to enable nested delegation, subject to the depth limit below. An unknown tool grant prevents the child from starting its task. Only grant tools the agent needs; the list is not an OS sandbox.

- `package` is an optional label shown by `list_agents`. It does not install anything or affect execution.
- `model` selects the child model when no `modelCategory` is active. `thinking` accepts `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. A thinking suffix in the selected `model` (such as `:high`) takes priority. Omit `thinking` or use `false` to leave Pi’s thinking level unchanged. `fallbackModels` lists up to eight alternate selectors in priority order; omitted or empty means no fallback. Factorio only switches on recognized model failures before any tool call and does not switch when extensions or skills may have loaded (use `extensions: []` to disable inherited extensions), so switching cannot repeat a child action. The child’s deadline covers all attempts.
- `systemPromptMode` defaults to `append`. `replace` uses the Markdown body instead of Pi’s normal system prompt. A workflow’s structured-output instructions still apply.
- `allowOverride` defaults to `true`. Set `allowOverride: false` to reject calls that supply `overrides`, even `{}`. A rejected call starts no child and does not retry automatically. The caller can omit `overrides` and still provide any task.
- Omit `extensions` to let Pi discover personal extensions in the child. `extensions: []` disables that discovery; a nonempty list replaces it. `subagentOnlyExtensions` adds local JavaScript or TypeScript files in either mode. Pi does not automatically approve workspace extensions for the child. Relative paths are based on `.pi/extensions/pi-factorio/`, the parent of `agents/`. Name any custom tool you need in `tools`; the child waits for startup and gives asynchronously registered tools up to two more seconds to appear before failing without prompting the model. New recoverable workflows record the personal selection before the run and refuse drift during recovery. Extension code runs with the child’s OS privileges, including at startup with `tools: []`; only configure trusted code. Workflow recovery does not treat such agents as tool-free.
- Agent frontmatter `timeoutMs` is an optional hard deadline for each child process. It is different from the `subagent` and `subagent_wait` arguments named `timeoutMs`, which only stop the caller from waiting.
- `turnBudget` defaults to `{ maxTurns: 50, graceTurns: 2 }`. If you set `maxTurns` and omit `graceTurns`, it defaults to one. Once the child completes `maxTurns`, further tool calls are blocked; if it cannot finalize within the grace turns, the runner stops it.
- `toolBudget` is optional. `hard` is required, `soft` sends one wrap-up reminder, and `block` selects which tools are denied after `hard` is exceeded. The default is `[read, grep, find, ls]`; use `"*"` for every tool. `completionGuard: true` adds a prompt reminder, not a test of output quality.

The selected model and its credentials must work in a fresh Pi CLI without loading the parent's extensions. The child starts without prior messages unless you explicitly continue a recorded child transcript. MCP is off unless the profile explicitly selects a server. The child connects only to selected, enabled servers from Pi’s personal `mcp.json` and, for a trusted caller project, `.pi/mcp.json`. Selected tools run directly in the child under Pi’s native dispatcher; no caller proxy, MCP resource tools, or tool discovery are needed. A missing server or tool prevents the child from starting its task. Selecting MCP means the agent is not tool-free for recovery. `inheritProjectContext: true` lets Pi load its usual context files from the configured agent directory and the child working directory’s ancestors. This requires a trusted caller project. The default is false, except for an agent named `delegate`; set `false` to override it. `inheritSkills: true` enables Pi’s native skill discovery; omitted or false disables it. `skills` accepts a list or comma-separated names. As in pi-workflow, a nonempty list requires `read` if tools are explicitly listed, but the list does not itself load skill files. `skillPath` and `defaultReads` are parsed for compatibility and do not read files. Optional `memory: { scope: project | user, path: … }` appends UTF-8 text (up to 32 KiB) to the child prompt: project paths are relative to the child directory inside a trusted project, user paths to the home directory. Missing or empty memory files are ignored. Do not store secrets there. It uses the same local Pi model configuration and process environment; model requests can still use the network.

## Choose a model category

Set `modelCategory: high`, `medium`, or `low` in frontmatter. `/factorio-config` lets you pick or clear the model for each category. The user-wide mapping lives in `$PI_CODING_AGENT_DIR/factorio-settings.json` (`~/.pi/agent/factorio-settings.json` by default) under `modelCategories`, for example `{ "modelCategories": { "medium": "provider/model-id" } }`. These are model labels, not thinking levels.

| `modelCategory` | `model` | Selected model |
| --- | --- | --- |
| Omitted | Omitted | Pi’s configured default, or the caller’s current model if there is no explicit default |
| Omitted | Set | The frontmatter `model` |
| Set | Omitted | The model mapped to the category |
| Set | Set | The model mapped to the category |

A selected category with no mapping or an unknown model fails before launch instead of silently using the profile model. A mapping change takes effect on future launches and invalidates recovery if the resolved model changes.

## Set task context and directory

```json
{
  "tasks": [{
    "agent": "requirements-reviewer",
    "task": "Review the API against the decisions we just made.",
    "context": "fork",
    "cwd": "packages/api"
  }]
}
```

- **`context`** overrides `defaultContext: fresh | fork` in the agent definition. If neither is set, standalone tasks default to `fork`. Pi asks the parent model once per batch for a bounded summary of the active conversation. Forked children get only that summary, not raw messages, images, tool calls or results, or a session path. With no eligible text or if summarization fails, the child proceeds without a summary. Use `fresh` to avoid the extra request and share no parent conversation. This setting is separate from `inheritProjectContext`.
- **`cwd`** defaults to the parent directory. Use an existing directory, absolute or relative to the parent. Native tools resolve relative paths and run commands from this child directory. Agent discovery still belongs to the caller. `cwd` does not limit which other directories the child can access.

Set either field on each `tasks` entry. Only opted-in entries receive the summary, and they share one summary request per call. All directories and tool grants are preflighted before launching any child in that call.

## Override profile settings for one call

```js
subagent({ tasks: [{
  agent: "requirements-reviewer",
  task: "Review the login flow.",
  overrides: {
    model: "provider/model-id",
    instructions: "Report only missing requirements.",
    tools: ["read", "grep"],
    turnBudget: { maxTurns: 8 },
  },
}] });
```

`overrides` can replace any supported frontmatter setting except `name` and `allowOverride`, without editing the profile. Omitted fields keep their profile values. Supplied lists and budget objects replace whole fields, not individual entries. Tool grants, extensions, and memory still have to pass the normal launch checks. See the [frontmatter and override reference](../../../skills/factorio-subagents/references/frontmatter.md#per-call-overrides-not-yaml-properties) for the full contract.

`instructions` replaces the Markdown body, not the task or Factorio's runtime instructions. Override `systemPromptMode` as well if you want to change whether Pi's base prompt stays. A model or category override disables inherited fallback models; supply `fallbackModels` on the same call if you want fallback. A category still wins over `overrides.model`; set `overrides.modelCategory: null` to clear the category for that call and use the explicit model or Pi default instead.

Use `overrides` on each task in a parallel batch or on a nested call. If a standalone batch contains a rejected override, no child starts. Repeat the same effective settings if you later continue a recorded child.

## How tools work

The child sees granted tools with their real names and parameter schemas. Native tools use the child Pi dispatcher. Caller tool hooks do **not** see or enforce policy on child-local calls. The private channel is for caller-session communication: `questionnaire` goes through the caller's Pi dispatcher and hooks, opens its UI, and returns only the requesting child's answer. `ask_supervisor` uses the same channel but addresses the calling agent, not the human. The runner does not import Ask, and Ask works without subagents.

## Nested delegation

A child granted `subagent` can delegate one task at a time and receives `subagent_reply` and `subagent_wait` for that task. `maxSubagentDepth` can lower the inherited ceiling: the default is 2 (main → child → grandchild), and 0 or 1 prevents the first child from delegating. At the ceiling the delegation tools are not available. Nested tasks start fresh; pass needed context in the task. An `ask_supervisor` question goes to the immediate caller, while `questionnaire` goes to the main Pi UI. Results go back only to the immediate caller.

Standalone nested runs count toward the enclosing batch's eight tasks and the same four live worker slots shared across standalone calls. A nested request that would exceed either limit fails rather than waiting for a slot held by its caller. Nested runs cannot detach by timer and are cancelled when their caller exits. A non-recoverable workflow-owned agent can also delegate; see [Workflow agents](../workflow/README.md).

## Let a child ask its supervisor

Add `ask_supervisor` to that agent's explicit `tools` list (for example, `tools: [read, ask_supervisor]`). Leave it out to keep it unavailable. Factorio never registers `ask_supervisor` in the main agent; it is a normal tool in the granted child's model interface only. Use it for a decision the child needs from the **parent agent**, not for a human questionnaire. Grant `questionnaire` separately if the child should be able to ask the human.

1. A child calls `ask_supervisor` with `{ "question": "…" }` and pauses without opening a human UI. Other children in a batch can keep working. A paused child holds its slot. Once all live children have paused, even if some tasks are still queued, the parent call returns `waiting_for_supervisor` with a `runId`. A single run returns `questionId`, `question`, and `agent`; a batch returns `questions`, an array of those same fields plus a zero-based `taskIndex`.
2. The parent records a decision with `subagent_reply({ runId, questionId, answer })`. It can answer questions in any order, even when multiple tasks use the same agent definition.
3. The parent calls `subagent_wait({ runId })` to deliver the recorded replies. Only children with replies resume. The call returns once the remaining children have paused or finished, with either the still-pending questions or the final results in original task order. Use `subagent_wait({ runId, cancel: true })` to stop all unfinished children instead.

If you restrict the parent's active tools, enable both `subagent_reply` and `subagent_wait` before starting a supervised run.

## Check or rejoin a long run

- **Wait normally:** omit `timeoutMs` from `subagent` and `subagent_wait`. There is no whole-task deadline unless one is set in the agent profile. Separate watchdogs cover startup (15 seconds), model output idle time or recovery (five minutes), a hard cap per model response (20 minutes), and native Bash/PowerShell calls without an explicit timeout (ten minutes). A model stall can get one fresh attempt only with no tool grants, extension/skill loaders, inherited project context, or observed tool calls. Missing, empty, or output-limited responses fail. A stop that cannot confirm cleanup within four seconds reports `unknown` rather than claiming it was safe.
- **Stop waiting without stopping the child:** set a top-level wait limit in milliseconds, for example `subagent({ tasks: [{ agent: "reader", task: "Review the package" }], timeoutMs: 30000 })`. This starts counting after preflight and any context summary. You can also set `timeoutMs` on `subagent_wait`. If the wait ends first, its result is `wait_timed_out` with the `runId`, not an error. A forwarded tool already in progress (such as `questionnaire`) is allowed to finish before detaching, so this is not a hard wall-clock limit.
- **Check progress:** `subagent_wait({ status: true })` shows open run IDs and per-task state, including queued work, supervisor waits, and whether results are ready. Add `runId` to check a specific run. Status does not rejoin, deliver replies, or consume results.
- **Collect or cancel:** `subagent_wait({ runId })` rejoins the same run; `subagent_wait({ runId, cancel: true })` instead stops any unfinished work. While detached, live children can keep making model calls and using native tools, but new caller-session requests and unstarted batch tasks wait for a rejoin. Rejoin rather than polling if a child is `waiting_for_parent_tool`.

Several runs can be open. When detached runs hold all worker slots, an otherwise queued call can return `waiting_for_admission` with `waitingFor` run IDs. Rejoin or cancel those runs, then collect the queued run without resubmitting its tasks. Open runs and pending questions are in memory and cannot be reattached after Pi exits.

## Record and continue a child

Standalone runs always record their child Pi sessions under `.pi/extensions/pi-factorio/runs/subagents/<historyId>/`, even if the caller uses `--no-session`. A per-task `cwd` changes where the child works, not where its transcript lives. `subagent_history({})` lists recent IDs, outcomes, and relative storage directories from any Pi session started in that workspace.

Ask Pi to continue an eligible run with `subagent({ tasks: [{ agent, task: "New instruction" }], continueFrom: "…" })`. This starts a **new** process with a copy of the child transcript and a new history ID. It does not rerun the original task or modify the original transcript. Effective settings and child `cwd` must match. Unconfirmed tool-enabled attempts and explicit `unknown` outcomes cannot continue. An interrupted tool-free child can continue only if its previous owner is gone and there is a usable transcript.

Transcripts retain prompts and tool outputs; the history tool only shows metadata. Continuation reads at most 16 MiB. Workspace recordings are not automatically pruned or removed when the caller session is deleted. Never share a writable Pi session between processes.

## Reuse a named instance

Run `/subagent-instances` in Pi to browse saved conversations in the current trusted workspace, or ask the main agent to call `list_subagent_instances({})`. Both list the instance name, bound profile, and child working directory for standalone and workflow sessions. The list and model tool show only metadata. In the terminal press **`T`** on a named instance to open the saved conversation read-only. Browsing doesn't start children or check whether a session is idle or can be reopened. `list_agents({})` lists profiles, not conversations.

Call `subagent({ tasks: [{ agent: "worker", instance: "bob", task: "Review the parser changes" }] })`, then use the same `agent` and `instance` for Bob's next task. Factorio opens Bob's existing **Pi session** in a new process. Nothing runs between calls. `context: "fork"` (or the profile default) only applies when Bob first gets a session; later calls do not inject caller context again.

- Names are workspace-local, 1–64 characters: lowercase ASCII letters, digits, `_`, or `-`, starting with a letter or digit. A name is bound to its effective profile and working directory. Use the same settings or choose a different name.
- Set `instance` per entry in a mixed batch. Calls for one name queue FIFO across Pi processes; a waiting task does not take a child slot. Other names and unnamed children can run while it waits. Queued work belongs to the live caller, not an offline job queue.
- The live session is `.pi/extensions/pi-factorio/runs/subagents/instances/<name>/session.jsonl`. Each task still gets a history ID; `continueFrom` can copy an eligible completed snapshot without changing Bob. Do not combine `instance` and `continueFrom`.
- Named instances currently require Linux with util-linux `flock`. [Workflows](../workflow/README.md#reuse-a-named-subagent-session) share the same sessions and queue; nested calls cannot use them. Named tasks use the same configured model fallback as other tasks, only for eligible failures before any tool call. After an interruption, a deliberate new call can use a valid saved conversation, but it does not confirm or replay the old task. Inspect its transcript and any tool effects before asking it to finish or repeat work. A damaged transcript is not silently replaced.
- The live transcript is checked against its last recorded revision before use and is bounded to 16 MiB. Don't edit it manually or open it in writable Pi while Factorio manages it.

For both standalone and Workflow children, `FACTORIO_SUBAGENT_GENERATION_TIMEOUT_MS`, `FACTORIO_SUBAGENT_GENERATION_HARD_TIMEOUT_MS`, and `FACTORIO_SUBAGENT_SHELL_TIMEOUT_SECONDS` override the watchdog defaults. Nonempty streamed text, thinking or tool-argument deltas reset the idle timer, not the hard cap. Model timers don't count time spent in tools or waiting for Ask. A retry never undoes external effects.

## Run independent tasks together

Use the same `tasks` array for one task or several independent tasks:

```json
{
  "tasks": [
    { "agent": "reader", "task": "Summarize the README" },
    { "agent": "reader", "task": "Summarize the test setup" }
  ]
}
```

A batch validates every agent and tool grant before any child starts. Ready tasks start in input order as slots open; waiting named instances do not block later ready tasks. Results stay in input order as `details.results` entries with `{ agent, status, text }`. An ordinary child failure does not stop its siblings. An `unknown` cleanup outcome stops the batch from admitting more work. Cancelling the batch stops live children and marks queued tasks cancelled without launching them. Different working directories do not sandbox tasks, so avoid parallel writes to the same files.

If more than one child calls `questionnaire`, the parent shows one dialog at a time in request order. Esc dismisses the visible questionnaire and returns cancellation to that child only. Cancelling a `subagent` call stops only its children and their queued questions. Shutting down the parent stops all its runs.

Each child can make up to 64 calls to the caller and has its own private connection, separate from the public event bus. No prompt/answer files or reconnect support are used. Cancellation cannot undo actions a tool already took.
