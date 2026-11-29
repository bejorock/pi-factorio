# Factorio subagent tool reference

Delegate only on request. Use configured names from `list_agents({})`. A safe direction in a task is not a permission boundary. See [profile fields, defaults and grants](frontmatter.md) before configuring a child.

## Main-session calls

| Tool | Arguments and result |
| --- | --- |
| `list_agents` | `{}`. `details.agents` lists available profiles without the Markdown body; `details.errors` lists invalid definitions. This is discovery, not a launch. |
| `subagent` | One job: `{ agent, task, cwd?, context?, overrides?, timeoutMs?, record?, continueFrom?, attachedOnly? }`. Batch: `{ tasks: [{ agent, task, cwd?, context?, overrides? }, …], timeoutMs?, record?, attachedOnly? }`. Do not mix `tasks` with single-job fields. See result shapes below. |
| `subagent_reply` | `{ runId, questionId, answer }`. Records a nonblank answer (max 8,000 characters) for one unanswered question. `details.status: "ready"` means stored, not delivered. Then call `subagent_wait`. |
| `subagent_wait` | `{ status: true, runId? }` reads `details.runs` without consuming results. `{ runId, timeoutMs? }` rejoins and delivers recorded replies. `{ runId, cancel: true }` stops unfinished work. Never combine status with cancel or timeout, or cancel with timeout. |
| `subagent_history` | `{}`. Main-agent-only `details.runs` with recent recorded standalone IDs, agent names and outcomes for this session branch. No prompts or tool results are returned. |

A `task` is nonblank text up to 32,000 characters. `cwd` is an existing directory (up to 4,096 characters), absolute or relative to the caller, and defaults to the caller's directory. It does not change agent discovery or sandbox access. `context: "fresh"` shares no conversation; `"fork"` asks the parent model for a short bounded handoff from the current conversation, not raw history or tool results. One summary is shared only among opted-in jobs in a batch. If summarization fails, children proceed without it. Context precedence is call → profile → `fork` for ordinary standalone work. See [per-call overrides](frontmatter.md#per-call-overrides-not-yaml-properties).

A batch preflights every job, starts up to four concurrent children and accepts up to eight tasks. It returns in input order even if completion order differs. An ordinary failure doesn't terminate siblings; unconfirmed cleanup (`unknown`) stops new admissions. Batch cancellation signals active jobs and never starts the remaining queue. For jobs with dependencies, collect the earlier result before sending the next task.

## Results and supervisor handoffs

Status queries return `details.runs: [{ runId, attached, resultsReady, tasks: [{ agent, taskIndex, status }] }]`, or an empty list. `queued` means not started; `reply_ready` means recorded but not delivered; `waiting_for_parent_tool` needs an attached caller; the other states are `running`, `waiting_for_supervisor`, and final outcomes below.

- **Single final result:** `details: { agent, status, historyId? }`; report text is in the tool's text content. **Batch:** `details: { results: [{ agent, status, text, historyId? }, …] }`. Check each status (`completed`, `failed`, `cancelled`, `unknown`); a batch may contain usable completed results even when the envelope is an error. A preflight error is not a completed child result.
- **Child-only `ask_supervisor({ question })`:** nonblank question, up to 2,000 characters. Grant explicitly on the profile; the parent needs `subagent_reply` and `subagent_wait` enabled. It asks the immediate caller, not the human. A paused child occupies a slot while siblings can continue. The parent regains control when every live sibling has paused or finished, even if more work is queued.
- **`details.status: "waiting_for_supervisor"`:** use the returned `runId` and either the single `questionId`, `question`, `agent` fields or the batch's `questions` array (with zero-based `taskIndex`). Record answers by ID, then rejoin. Only answered children resume. One wait can return more questions instead of final results. Never invent a supervisor answer on behalf of the human when their input is required; use the [Ask skill](../../factorio-ask/SKILL.md).
- **`details.status: "wait_timed_out"`:** `runId` is still live. `timeoutMs` on a launch or wait is an integer `1`–`2147483647`, not a runtime limit; the parent must have `subagent_wait` enabled. Time starts after preflight and the fork summary. An already dispatched caller tool can finish before detachment. Children can keep working locally. New caller requests and queued tasks need a live parent wait; rejoin rather than repeatedly polling a child blocked on the caller.

Only one batch may stay open per caller session, including detached results not yet collected. A live run cannot be rejoined after Pi exits. `attachedOnly: true` rejects profile-level `ask_supervisor`, caller wait limits, recording and continuation; use it when the caller must collect final results on this call. Saved workflows enforce it for `activity("subagent", …)`.

## Nested delegation and human Ask

A child with explicit `subagent` and remaining depth can delegate one task at a time. Pass required context in the new task; nesting cannot request `fork`, timeout detach or record a transcript. The enclosing task/process limits still apply: a request that would exceed them fails instead of blocking a slot. An inner `ask_supervisor` goes to the immediate caller, which can answer with its local `subagent_reply`/`subagent_wait`. A child's explicitly granted `ask` routes to the main human UI, where concurrent questions queue. Results go to the immediate caller. Cancelling a caller cancels its descendants; it cannot undo work already performed. Up to 64 calls per child are carried on the private caller connection.

## Retention, continuation and failures

Only record on explicit request. `subagent({ agent, task, record: true })` requires a saved Pi session; recorded batch jobs each have their own `historyId`. Reopen the same session and branch, list IDs, then use `subagent({ agent, task: "New instruction", continueFrom: historyId })` with matching effective profile, overrides and directory. Continue only one child, no new fork and no `record: false`. It starts a fresh Pi process from the stored conversation, not the old process and not the old task. A tool-enabled interrupted attempt or any `unknown` outcome is ineligible. A tool-free interrupted transcript requires a usable snapshot and a gone previous owner. Don't share a writable Pi session between processes.

Transcripts can contain tasks, prompts and tool outputs; they are stored locally in `<parent-session>.factorio-subagents/`, bounded to 16 MiB when reopened, and not automatically pruned. Deleting the parent session doesn't delete this directory. Don't record sensitive work without the user's knowledge.

Watchdogs: 15 seconds for startup; five minutes without meaningful model output or in model recovery; 20 minutes per response even if streaming; ten minutes for native shell calls without an explicit timeout. Model timers don't count tool or approval waits. The environment variables `FACTORIO_SUBAGENT_GENERATION_TIMEOUT_MS`, `FACTORIO_SUBAGENT_GENERATION_HARD_TIMEOUT_MS` and `FACTORIO_SUBAGENT_SHELL_TIMEOUT_SECONDS` adjust relevant defaults. A model stall can get one replacement only for a tool-free attempt without discovered loaders, inherited context or observed calls. Empty or truncated output is a failure, not success. A stop that cannot confirm cleanup within four seconds is `unknown`; don't rerun until you have established the prior effects.
